//! BiRefNet 抠图：输出带透明通道的 PNG。
//!
//! 模型（onnx-community/BiRefNet_lite-ONNX）契约（`preprocessor_config.json` 实测）：
//! - 输入：RGB，`rescale_factor = 1/255`，`image_mean = [0.485,0.456,0.406]`、
//!   `image_std = [0.229,0.224,0.225]`，`size = 1024×1024`，双线性缩放；
//! - 输出：显著性 logits（未过 sigmoid），需自行 `1/(1+e^-x)`，再缩放回原图尺寸。
//!
//! 透明通道保留原图 RGB，只替换 alpha，这样边缘不会发黑。

use std::path::Path;

use image::imageops::FilterType;
use image::{DynamicImage, RgbaImage};

use super::common::{decode_rgb, encode_png};

/// 模型固定输入边长
pub const MATTING_SIZE: u32 = 1024;

const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
const STD: [f32; 3] = [0.229, 0.224, 0.225];

#[derive(Debug)]
pub struct MattingOutput {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
    /// 前景占比（alpha > 127 的像素比例），用于提示用户「是不是抠错了」
    pub foreground: f32,
}

/// ImageNet 归一化后的 NCHW
fn normalize(img: &image::RgbImage) -> Vec<f32> {
    let (w, h) = img.dimensions();
    let plane = (w as usize) * (h as usize);
    let mut data = vec![0f32; 3 * plane];
    for y in 0..h as usize {
        for x in 0..w as usize {
            let p = img.get_pixel(x as u32, y as u32);
            let idx = y * w as usize + x;
            for c in 0..3 {
                data[c * plane + idx] = (p[c] as f32 / 255.0 - MEAN[c]) / STD[c];
            }
        }
    }
    data
}

fn sigmoid(x: f32) -> f32 {
    if x >= 0.0 {
        1.0 / (1.0 + (-x).exp())
    } else {
        let e = x.exp();
        e / (1.0 + e)
    }
}

/// 抠图：返回 RGBA PNG（透明背景）
pub fn matting(model_path: &Path, image_bytes: &[u8]) -> Result<MattingOutput, String> {
    let img = decode_rgb(image_bytes)?;
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return Err("图片尺寸为 0".to_string());
    }

    let small = image::imageops::resize(&img, MATTING_SIZE, MATTING_SIZE, FilterType::Triangle);
    let out = super::session::run_auto(
        model_path,
        vec![1, 3, MATTING_SIZE as i64, MATTING_SIZE as i64],
        normalize(&small),
    )?;

    // 输出可能是 [1,1,H,W] 或 [1,H,W]
    let (oh, ow) = match out.dims.len() {
        4 if out.dims[1] == 1 => (out.dims[2] as usize, out.dims[3] as usize),
        3 => (out.dims[1] as usize, out.dims[2] as usize),
        _ => return Err(format!("抠图模型输出形状异常：{:?}", out.dims)),
    };
    if out.data.len() < oh * ow {
        return Err(format!(
            "抠图模型输出数据不足：需要 {}，实际 {}",
            oh * ow,
            out.data.len()
        ));
    }

    let mut alpha_small = image::GrayImage::new(ow as u32, oh as u32);
    for y in 0..oh {
        for x in 0..ow {
            let v = sigmoid(out.data[y * ow + x]);
            alpha_small.put_pixel(
                x as u32,
                y as u32,
                image::Luma([(v * 255.0).round().clamp(0.0, 255.0) as u8]),
            );
        }
    }

    let alpha = image::imageops::resize(&alpha_small, w, h, FilterType::Triangle);

    let mut rgba = RgbaImage::new(w, h);
    let mut foreground = 0u64;
    for (x, y, p) in img.enumerate_pixels() {
        let a = alpha.get_pixel(x, y)[0];
        if a > 127 {
            foreground += 1;
        }
        rgba.put_pixel(x, y, image::Rgba([p[0], p[1], p[2], a]));
    }

    let png = encode_png(&DynamicImage::ImageRgba8(rgba))?;
    Ok(MattingOutput {
        png,
        width: w,
        height: h,
        foreground: foreground as f32 / (w as f32 * h as f32),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 归一化符合_imagenet_约定() {
        let mut img = image::RgbImage::new(1, 1);
        img.put_pixel(0, 0, image::Rgb([255, 0, 128]));
        let data = normalize(&img);
        assert_eq!(data.len(), 3);
        assert!((data[0] - (1.0 - MEAN[0]) / STD[0]).abs() < 1e-5);
        assert!((data[1] - (0.0 - MEAN[1]) / STD[1]).abs() < 1e-5);
        assert!((data[2] - (128.0 / 255.0 - MEAN[2]) / STD[2]).abs() < 1e-5);
    }

    #[test]
    fn sigmoid_数值稳定且单调() {
        assert!((sigmoid(0.0) - 0.5).abs() < 1e-6);
        assert!(sigmoid(50.0) > 0.999);
        assert!(sigmoid(-50.0) < 0.001);
        // 极端值不产生 NaN
        assert!(sigmoid(1e30).is_finite());
        assert!(sigmoid(-1e30).is_finite());
        assert!(sigmoid(-1e30) < sigmoid(0.0));
        assert!(sigmoid(1e30) > sigmoid(0.0));
    }
}
