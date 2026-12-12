//! Real-ESRGAN 高清化（realesr-general-x4v3，动态尺寸修正版）。
//!
//! 模型实测契约（2026-12-06）：
//! - 输入 `input`：float32 `[N,3,H,W]`，RGB，值域 `[0,1]`，H/W 任意（已验证 37×50、64×64、256×256）
//! - 输出 `output`：float32 `[N,3,4H,4W]`，值域约 `[0,1]`（略有越界，需夹紧）
//!
//! 2× 由 4× 结果用 Lanczos3 缩回，保证只下一个模型。
//!
//! 大图走**分块 + 线性重叠混合**，避免一次性把整张 4K 图塞进模型（内存与耗时都不可控），
//! 同时用斜坡权重消除分块接缝。

use std::path::Path;

use image::imageops::FilterType;
use image::{DynamicImage, RgbImage};

use super::common::{decode_rgb, encode_png, rgb_to_nchw};

/// 模型固定放大倍数
pub const MODEL_SCALE: u32 = 4;
/// 分块边长（输入像素）
const TILE: u32 = 256;
/// 相邻分块重叠（输入像素），用线性斜坡混合
const OVERLAP: u32 = 32;
/// 单边输出上限，防止 4× 之后超出编码器能力
const MAX_OUTPUT_EDGE: u32 = 8192;

#[derive(Debug)]
pub struct UpscaleOutput {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub scale: u32,
    pub tiles: u32,
    pub note: Option<String>,
}

/// 分块起点：保证每块尽量是完整 `TILE`，最后一块贴到边上
pub fn tile_starts(len: u32) -> Vec<u32> {
    if len <= TILE {
        return vec![0];
    }
    let stride = TILE - OVERLAP;
    let mut starts = Vec::new();
    let mut pos = 0u32;
    loop {
        let start = pos.min(len - TILE);
        if starts.last() != Some(&start) {
            starts.push(start);
        }
        if start + TILE >= len {
            break;
        }
        pos += stride;
    }
    starts
}

/// 重叠区的线性权重：贴着**图像内部**的边才衰减，贴着图像外边界的边保持 1
fn edge_weight(index: u32, len: u32, at_start: bool, at_end: bool) -> f32 {
    let ramp = OVERLAP * MODEL_SCALE;
    let mut w = 1.0f32;
    if at_start && index < ramp {
        w = w.min((index as f32 + 1.0) / ramp as f32);
    }
    if at_end && len > 0 && index + ramp >= len {
        let from_end = len - 1 - index;
        w = w.min((from_end as f32 + 1.0) / ramp as f32);
    }
    w.max(1e-4)
}

fn run_tile(model_path: &Path, tile: &RgbImage) -> Result<RgbImage, String> {
    let (w, h) = tile.dimensions();
    let out = super::session::run_first(
        model_path,
        vec![(
            "input",
            vec![1, 3, h as i64, w as i64],
            rgb_to_nchw(tile, 1.0 / 255.0),
        )],
    )?;
    super::common::nchw_to_rgb(&out.dims, &out.data, 255.0)
}

/// 高清化。`scale` 只接受 2 或 4；其它值报错而不是悄悄取整。
pub fn upscale(model_path: &Path, image_bytes: &[u8], scale: u32) -> Result<UpscaleOutput, String> {
    if scale != 2 && scale != 4 {
        return Err(format!("高清化倍数只支持 2 或 4，收到 {scale}"));
    }

    let img = decode_rgb(image_bytes)?;
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return Err("图片尺寸为 0".to_string());
    }

    let out_w = w * MODEL_SCALE;
    let out_h = h * MODEL_SCALE;
    if out_w > MAX_OUTPUT_EDGE || out_h > MAX_OUTPUT_EDGE {
        return Err(format!(
            "图片 {w}×{h} 放大 {MODEL_SCALE}× 后为 {out_w}×{out_h}，超过单边 {MAX_OUTPUT_EDGE} 上限；请先缩小原图"
        ));
    }

    let xs = tile_starts(w);
    let ys = tile_starts(h);
    let mut tiles = 0u32;

    let mut acc = vec![0f32; 3 * out_w as usize * out_h as usize];
    let mut wsum = vec![0f32; out_w as usize * out_h as usize];
    let plane = out_w as usize * out_h as usize;

    for &y0 in &ys {
        for &x0 in &xs {
            let tw = TILE.min(w - x0);
            let th = TILE.min(h - y0);
            let crop = image::imageops::crop_imm(&img, x0, y0, tw, th).to_image();
            let out = run_tile(model_path, &crop)?;
            tiles += 1;

            let (ow, oh) = out.dimensions();
            let at_start_x = x0 > 0;
            let at_end_x = x0 + tw < w;
            let at_start_y = y0 > 0;
            let at_end_y = y0 + th < h;

            for ty in 0..oh {
                let wy = edge_weight(ty, oh, at_start_y, at_end_y);
                let gy = y0 * MODEL_SCALE + ty;
                for tx in 0..ow {
                    let wx = edge_weight(tx, ow, at_start_x, at_end_x);
                    let weight = wx * wy;
                    let gx = x0 * MODEL_SCALE + tx;
                    let gi = gy as usize * out_w as usize + gx as usize;
                    let p = out.get_pixel(tx, ty);
                    acc[gi] += p[0] as f32 * weight;
                    acc[plane + gi] += p[1] as f32 * weight;
                    acc[2 * plane + gi] += p[2] as f32 * weight;
                    wsum[gi] += weight;
                }
            }
        }
    }

    let mut big = RgbImage::new(out_w, out_h);
    for y in 0..out_h {
        for x in 0..out_w {
            let i = y as usize * out_w as usize + x as usize;
            let d = wsum[i].max(1e-6);
            let conv = |v: f32| -> u8 { (v / d).round().clamp(0.0, 255.0) as u8 };
            big.put_pixel(
                x,
                y,
                image::Rgb([conv(acc[i]), conv(acc[plane + i]), conv(acc[2 * plane + i])]),
            );
        }
    }

    let (final_img, note) = if scale == MODEL_SCALE {
        (big, None)
    } else {
        let small = image::imageops::resize(&big, w * scale, h * scale, FilterType::Lanczos3);
        (
            small,
            Some(format!("模型固定 {MODEL_SCALE}×，{scale}× 结果由 {MODEL_SCALE}× 缩回")),
        )
    };

    let (fw, fh) = final_img.dimensions();
    let png = encode_png(&DynamicImage::ImageRgb8(final_img))?;
    Ok(UpscaleOutput {
        png,
        width: fw,
        height: fh,
        scale,
        tiles,
        note,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 小图只有一个分块() {
        assert_eq!(tile_starts(100), vec![0]);
        assert_eq!(tile_starts(TILE), vec![0]);
        assert_eq!(tile_starts(1), vec![0]);
    }

    #[test]
    fn 大图分块覆盖全图且最后一块贴边() {
        let starts = tile_starts(1000);
        assert_eq!(starts[0], 0);
        // 最后一块贴到右/下边界，保证边缘也被覆盖
        assert_eq!(starts.last().copied(), Some(1000 - TILE));
        // 相邻起点间距不超过 stride（最后一块为了贴边会被往前挪）
        for pair in starts.windows(2) {
            assert!(pair[1] - pair[0] <= TILE - OVERLAP, "间距过大：{:?}", starts);
            assert!(pair[1] > pair[0]);
        }
        // 覆盖：任意像素都被至少一块覆盖
        let mut covered = vec![false; 1000];
        for &s in &starts {
            for i in s..(s + TILE).min(1000) {
                covered[i as usize] = true;
            }
        }
        assert!(covered.iter().all(|c| *c), "分块没有覆盖全图");
    }

    #[test]
    fn 分块起点不重复且单调() {
        for len in [257u32, 300, 511, 512, 513, 2000, 4096] {
            let starts = tile_starts(len);
            assert!(starts.windows(2).all(|p| p[1] > p[0]), "len={len} 起点应严格递增");
            assert!(starts.iter().all(|s| *s + TILE <= len.max(TILE)));
        }
    }

    #[test]
    fn 图像边界处权重不衰减() {
        // 贴着图像左边界的块：起始权重应为 1（不衰减）
        assert!((edge_weight(0, 100, false, false) - 1.0).abs() < 1e-6);
        // 贴着图像内部边界的块：最外一圈权重最小但为正
        let w0 = edge_weight(0, 100, true, false);
        assert!(w0 > 0.0 && w0 < 0.1, "w0={w0}");
        // 远离边界：权重回到 1
        let far = OVERLAP * MODEL_SCALE + 10;
        assert!((edge_weight(far, 1000, true, true) - 1.0).abs() < 1e-6);
    }

    #[test]
    fn 非法倍数直接报错() {
        let err = upscale(Path::new("/nonexistent.onnx"), b"", 3).unwrap_err();
        assert!(err.contains("只支持 2 或 4"), "{err}");
    }

    #[test]
    fn 超大图在推理前就被拒绝() {
        // 构造一张 3000×3000 的 PNG（压缩后很小），4× 后超上限
        let img = RgbImage::new(3000, 3000);
        let mut buf = std::io::Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(img)
            .write_to(&mut buf, image::ImageFormat::Png)
            .unwrap();
        let err = upscale(Path::new("/nonexistent.onnx"), &buf.into_inner(), 4).unwrap_err();
        assert!(err.contains("上限"), "{err}");
    }
}
