//! LaMa 消除：把蒙版内的内容抹掉并补全背景。
//!
//! 模型（Carve/LaMa-ONNX，`lama_fp32.onnx`）实测契约（2026-12-06）：
//! - 输入 `image`：float32 `[1,3,512,512]`，RGB，值域 `[0,1]`
//! - 输入 `mask`：float32 `[1,1,512,512]`，`1` = 需要消除的区域
//! - 输出 `output`：float32 `[1,3,512,512]`，RGB，值域 `[0,255]`（整图重建，蒙版外与输入一致）
//!
//! 为了在大于 512 的图上保住细节，这里**不做整图缩放**，而是：
//! 1. 取蒙版包围盒并向外扩一圈上下文；
//! 2. 只把这一块裁出来缩放到 512 送进模型；
//! 3. 结果缩放回原尺寸，只在蒙版内按蒙版灰度做软合成。
//! 这样大图上小区域的消除仍然清晰。

use std::path::Path;

use image::imageops::FilterType;
use image::{DynamicImage, GrayImage, RgbImage};

use super::common::{decode_luma, decode_rgb, encode_png, nchw_to_rgb, rgb_to_nchw};

/// LaMa 固定的输入边长
pub const LAMA_SIZE: u32 = 512;

/// 蒙版包围盒向外扩的上下文比例（太小模型看不到足够背景，太大浪费分辨率）
const CONTEXT_RATIO: f32 = 0.35;
const CONTEXT_MIN: u32 = 48;

#[derive(Debug)]
pub struct InpaintOutput {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
    /// 蒙版内像素占比（0 表示没画东西）
    pub covered: f32,
    pub note: Option<String>,
}

fn mask_bbox(mask: &GrayImage, threshold: u8) -> Option<(u32, u32, u32, u32)> {
    let (w, h) = mask.dimensions();
    let (mut x1, mut y1, mut x2, mut y2) = (w, h, 0u32, 0u32);
    let mut found = false;
    for (x, y, p) in mask.enumerate_pixels() {
        if p[0] > threshold {
            found = true;
            x1 = x1.min(x);
            y1 = y1.min(y);
            x2 = x2.max(x);
            y2 = y2.max(y);
        }
    }
    if !found {
        return None;
    }
    Some((x1, y1, x2 + 1, y2 + 1))
}

/// 扩上下文并夹到图内
fn expand_box(
    bbox: (u32, u32, u32, u32),
    width: u32,
    height: u32,
) -> (u32, u32, u32, u32) {
    let (x1, y1, x2, y2) = bbox;
    let pad = ((x2 - x1).max(y2 - y1) as f32 * CONTEXT_RATIO).round() as u32;
    let pad = pad.max(CONTEXT_MIN);
    (
        x1.saturating_sub(pad),
        y1.saturating_sub(pad),
        (x2 + pad).min(width),
        (y2 + pad).min(height),
    )
}

/// 执行消除。`image_bytes` 与 `mask_bytes` 任意可解码格式；蒙版**白色 = 要消除**。
pub fn inpaint(
    model_path: &Path,
    image_bytes: &[u8],
    mask_bytes: &[u8],
) -> Result<InpaintOutput, String> {
    let img = decode_rgb(image_bytes)?;
    let mask = decode_luma(mask_bytes)?;
    let (width, height) = img.dimensions();

    if mask.dimensions() != (width, height) {
        return Err(format!(
            "蒙版尺寸（{}×{}）与图片尺寸（{width}×{height}）不一致",
            mask.width(),
            mask.height()
        ));
    }

    let Some(bbox) = mask_bbox(&mask, 32) else {
        // 没画任何东西：原样返回，不做无意义推理
        let png = encode_png(&DynamicImage::ImageRgb8(img))?;
        return Ok(InpaintOutput {
            png,
            width,
            height,
            covered: 0.0,
            note: Some("蒙版为空：没有需要消除的区域，已原样返回".to_string()),
        });
    };

    let (bx1, by1, bx2, by2) = expand_box(bbox, width, height);
    let (bw, bh) = (bx2 - bx1, by2 - by1);

    let crop_img = image::imageops::crop_imm(&img, bx1, by1, bw, bh).to_image();
    let crop_mask = image::imageops::crop_imm(&mask, bx1, by1, bw, bh).to_image();

    let small_img = image::imageops::resize(&crop_img, LAMA_SIZE, LAMA_SIZE, FilterType::Lanczos3);
    let small_mask = image::imageops::resize(&crop_mask, LAMA_SIZE, LAMA_SIZE, FilterType::Triangle);

    // 二值化：模型要的是 0/1，不是 0..255 的灰度
    let mask_tensor: Vec<f32> = small_mask
        .pixels()
        .map(|p| if p[0] > 127 { 1.0 } else { 0.0 })
        .collect();

    let out = super::session::run_first(
        model_path,
        vec![
            (
                "image",
                vec![1, 3, LAMA_SIZE as i64, LAMA_SIZE as i64],
                rgb_to_nchw(&small_img, 1.0 / 255.0),
            ),
            (
                "mask",
                vec![1, 1, LAMA_SIZE as i64, LAMA_SIZE as i64],
                mask_tensor,
            ),
        ],
    )?;

    let filled_small = nchw_to_rgb(&out.dims, &out.data, 1.0)?;
    let filled = image::imageops::resize(&filled_small, bw, bh, FilterType::CatmullRom);

    let mut result: RgbImage = img;
    let mut covered = 0u32;
    for y in 0..bh {
        for x in 0..bw {
            let alpha = crop_mask.get_pixel(x, y)[0];
            if alpha == 0 {
                continue;
            }
            covered += 1;
            let a = alpha as f32 / 255.0;
            let src = filled.get_pixel(x, y);
            let dst = result.get_pixel_mut(bx1 + x, by1 + y);
            for c in 0..3 {
                dst[c] = ((src[c] as f32) * a + (dst[c] as f32) * (1.0 - a))
                    .round()
                    .clamp(0.0, 255.0) as u8;
            }
        }
    }

    let png = encode_png(&DynamicImage::ImageRgb8(result))?;
    Ok(InpaintOutput {
        png,
        width,
        height,
        covered: covered as f32 / (width as f32 * height as f32),
        note: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{GrayImage, Luma, Rgb, RgbImage};

    #[test]
    fn 空蒙版没有包围盒() {
        let mask = GrayImage::new(8, 8);
        assert!(mask_bbox(&mask, 32).is_none());
    }

    #[test]
    fn 包围盒覆盖所有白点且不越界() {
        let mut mask = GrayImage::new(10, 10);
        mask.put_pixel(2, 3, Luma([255]));
        mask.put_pixel(7, 8, Luma([255]));
        mask.put_pixel(5, 5, Luma([10])); // 低于阈值，不算
        assert_eq!(mask_bbox(&mask, 32), Some((2, 3, 8, 9)));
    }

    #[test]
    fn 扩上下文不越界() {
        let (x1, y1, x2, y2) = expand_box((0, 0, 10, 10), 100, 100);
        assert_eq!((x1, y1), (0, 0));
        assert!(x2 <= 100 && y2 <= 100);
        assert!(x2 >= 10 && y2 >= 10);

        let (x1, y1, x2, y2) = expand_box((90, 90, 100, 100), 100, 100);
        assert_eq!((x2, y2), (100, 100));
        assert!(x1 < 90 && y1 < 90);
    }

    #[test]
    fn 蒙版尺寸不符时报错() {
        let img = RgbImage::new(4, 4);
        let mut png = std::io::Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(img)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let mut mask_png = std::io::Cursor::new(Vec::new());
        DynamicImage::ImageLuma8(GrayImage::new(2, 2))
            .write_to(&mut mask_png, image::ImageFormat::Png)
            .unwrap();

        let err = inpaint(Path::new("/nonexistent.onnx"), &png.into_inner(), &mask_png.into_inner())
            .unwrap_err();
        assert!(err.contains("不一致"), "{err}");
    }

    #[test]
    fn 空蒙版直接原样返回不碰模型() {
        let mut img = RgbImage::new(6, 6);
        for p in img.pixels_mut() {
            *p = Rgb([10, 20, 30]);
        }
        let mut a = std::io::Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(img.clone())
            .write_to(&mut a, image::ImageFormat::Png)
            .unwrap();
        let mut b = std::io::Cursor::new(Vec::new());
        DynamicImage::ImageLuma8(GrayImage::new(6, 6))
            .write_to(&mut b, image::ImageFormat::Png)
            .unwrap();

        // 模型路径不存在也能返回，说明确实没走推理
        let out = inpaint(Path::new("/nonexistent.onnx"), &a.into_inner(), &b.into_inner()).unwrap();
        assert_eq!((out.width, out.height), (6, 6));
        assert_eq!(out.covered, 0.0);
        assert!(out.note.is_some());
        let back = image::load_from_memory(&out.png).unwrap().to_rgb8();
        assert_eq!(back.get_pixel(3, 3), &Rgb([10, 20, 30]));
    }
}
