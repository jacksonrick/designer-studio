//! 推理前后处理的公共工具：解码、归一化、张量互转、编码。

use image::{DynamicImage, GrayImage, ImageFormat, Luma, Rgb, RgbImage};

/// 把任意图片解码成 RGB（带透明通道的图会先合成到白底，避免透明区被当成黑色）
pub fn decode_rgb(bytes: &[u8]) -> Result<RgbImage, String> {
    let img = image::load_from_memory(bytes)
        .map_err(|e| format!("无法解码图片（仅支持 PNG / JPEG / WebP / GIF）：{e}"))?;
    Ok(flatten_on_white(&img))
}

/// 把任意图片解码成单通道（蒙版 / 标注层）
pub fn decode_luma(bytes: &[u8]) -> Result<GrayImage, String> {
    let img = image::load_from_memory(bytes)
        .map_err(|e| format!("无法解码图片（仅支持 PNG / JPEG / WebP / GIF）：{e}"))?;
    Ok(img.to_luma8())
}

/// RGBA 合成到白底
pub fn flatten_on_white(img: &DynamicImage) -> RgbImage {
    let rgba = img.to_rgba8();
    let mut out = RgbImage::new(rgba.width(), rgba.height());
    for (x, y, p) in rgba.enumerate_pixels() {
        let a = p[3] as f32 / 255.0;
        let blend = |c: u8| -> u8 { ((c as f32) * a + 255.0 * (1.0 - a)).round().clamp(0.0, 255.0) as u8 };
        out.put_pixel(x, y, Rgb([blend(p[0]), blend(p[1]), blend(p[2])]));
    }
    out
}

/// RGB → NCHW f32，`scale` 乘在每个通道上（`1/255` 得到 [0,1]）
pub fn rgb_to_nchw(img: &RgbImage, scale: f32) -> Vec<f32> {
    let (w, h) = img.dimensions();
    let mut data = vec![0f32; 3 * (w as usize) * (h as usize)];
    let plane = (w as usize) * (h as usize);
    for y in 0..h as usize {
        for x in 0..w as usize {
            let p = img.get_pixel(x as u32, y as u32);
            let idx = y * w as usize + x;
            data[idx] = p[0] as f32 * scale;
            data[plane + idx] = p[1] as f32 * scale;
            data[2 * plane + idx] = p[2] as f32 * scale;
        }
    }
    data
}

/// 单通道 → 1×1×H×W f32，`scale` 乘在每个像素上
pub fn luma_to_nchw(img: &GrayImage, scale: f32) -> Vec<f32> {
    img.pixels().map(|p| p[0] as f32 * scale).collect()
}

/// NCHW f32（形状 `[1,3,H,W]`）→ RGB，`scale` 乘在每个值上再夹到 0..255
pub fn nchw_to_rgb(dims: &[i64], data: &[f32], scale: f32) -> Result<RgbImage, String> {
    if dims.len() != 4 || dims[1] != 3 {
        return Err(format!("输出形状不是 1×3×H×W：{dims:?}"));
    }
    let (h, w) = (dims[2] as usize, dims[3] as usize);
    let plane = h * w;
    if data.len() < 3 * plane {
        return Err(format!("输出数据长度不足：需要 {}，实际 {}", 3 * plane, data.len()));
    }
    let mut out = RgbImage::new(w as u32, h as u32);
    for y in 0..h {
        for x in 0..w {
            let idx = y * w + x;
            let conv = |v: f32| -> u8 { (v * scale).round().clamp(0.0, 255.0) as u8 };
            out.put_pixel(
                x as u32,
                y as u32,
                Rgb([
                    conv(data[idx]),
                    conv(data[plane + idx]),
                    conv(data[2 * plane + idx]),
                ]),
            );
        }
    }
    Ok(out)
}

/// NCHW f32（形状 `[1,1,H,W]` 或 `[1,H,W]`）→ 单通道 0..255
pub fn nchw_to_luma(dims: &[i64], data: &[f32], scale: f32) -> Result<GrayImage, String> {
    let (h, w) = match dims.len() {
        4 if dims[1] == 1 => (dims[2] as usize, dims[3] as usize),
        3 => (dims[1] as usize, dims[2] as usize),
        _ => return Err(format!("输出形状不是单通道：{dims:?}")),
    };
    if data.len() < h * w {
        return Err(format!("输出数据长度不足：需要 {}，实际 {}", h * w, data.len()));
    }
    let mut out = GrayImage::new(w as u32, h as u32);
    for y in 0..h {
        for x in 0..w {
            let v = (data[y * w + x] * scale).round().clamp(0.0, 255.0) as u8;
            out.put_pixel(x as u32, y as u32, Luma([v]));
        }
    }
    Ok(out)
}

/// 编码成 PNG（带透明通道时保留 alpha）
pub fn encode_png(img: &DynamicImage) -> Result<Vec<u8>, String> {
    let mut buf = std::io::Cursor::new(Vec::new());
    img.write_to(&mut buf, ImageFormat::Png)
        .map_err(|e| format!("编码 PNG 失败：{e}"))?;
    Ok(buf.into_inner())
}

/// 向上取整到 `m` 的倍数
pub fn round_up(v: u32, m: u32) -> u32 {
    if m == 0 {
        return v;
    }
    v.div_ceil(m) * m
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_rgb() -> RgbImage {
        let mut img = RgbImage::new(4, 2);
        for (x, y, p) in img.enumerate_pixels_mut() {
            *p = Rgb([(x * 10) as u8, (y * 20) as u8, 30]);
        }
        img
    }

    #[test]
    fn rgb_nchw_往返一致() {
        let img = sample_rgb();
        let data = rgb_to_nchw(&img, 1.0 / 255.0);
        assert_eq!(data.len(), 3 * 4 * 2);
        // 通道顺序：R 平面在前
        assert!((data[0] - 0.0).abs() < 1e-6);
        assert!((data[1] - 10.0 / 255.0).abs() < 1e-6);
        let back = nchw_to_rgb(&[1, 3, 2, 4], &data, 255.0).unwrap();
        assert_eq!(back.dimensions(), (4, 2));
        assert_eq!(back.get_pixel(1, 0)[0], 10);
        assert_eq!(back.get_pixel(0, 1)[1], 20);
        assert_eq!(back.get_pixel(3, 1)[2], 30);
    }

    #[test]
    fn 输出形状非法时报错而不是崩溃() {
        assert!(nchw_to_rgb(&[1, 4, 2, 2], &[0.0; 16], 1.0).is_err());
        assert!(nchw_to_rgb(&[1, 3, 2, 4], &[0.0; 4], 1.0).is_err());
        assert!(nchw_to_luma(&[1, 3, 2, 2], &[0.0; 12], 1.0).is_err());
    }

    #[test]
    fn 单通道支持两种形状() {
        let data: Vec<f32> = (0..8).map(|v| v as f32).collect();
        let a = nchw_to_luma(&[1, 1, 2, 4], &data, 1.0).unwrap();
        let b = nchw_to_luma(&[1, 2, 4], &data, 1.0).unwrap();
        assert_eq!(a.dimensions(), (4, 2));
        assert_eq!(a.get_pixel(1, 0)[0], 1);
        assert_eq!(b.get_pixel(1, 0)[0], 1);
    }

    #[test]
    fn 数值夹到合法范围() {
        let img = nchw_to_rgb(&[1, 3, 1, 1], &[2.0, -1.0, 0.5], 255.0).unwrap();
        assert_eq!(img.get_pixel(0, 0)[0], 255);
        assert_eq!(img.get_pixel(0, 0)[1], 0);
        assert_eq!(img.get_pixel(0, 0)[2], 128);
    }

    #[test]
    fn 透明像素合成到白底() {
        let mut rgba = image::RgbaImage::new(2, 1);
        rgba.put_pixel(0, 0, image::Rgba([0, 0, 0, 0]));
        rgba.put_pixel(1, 0, image::Rgba([10, 20, 30, 255]));
        let flat = flatten_on_white(&DynamicImage::ImageRgba8(rgba));
        assert_eq!(flat.get_pixel(0, 0)[0], 255);
        assert_eq!(flat.get_pixel(1, 0)[0], 10);
    }

    #[test]
    fn 向上取整() {
        assert_eq!(round_up(1, 8), 8);
        assert_eq!(round_up(8, 8), 8);
        assert_eq!(round_up(9, 8), 16);
        assert_eq!(round_up(5, 0), 5);
    }
}
