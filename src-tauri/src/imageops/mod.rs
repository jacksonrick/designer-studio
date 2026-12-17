//! 纯本地图像处理工具集（不依赖任何模型）。
//!
//! 覆盖：格式转换 / 压缩 / 调整大小 / 裁剪 / 旋转翻转 / 色彩调整 / 水印。
//!
//! - 只依赖 `image` crate（png / jpeg / webp / gif），不引入 avif / heic（需要系统库）；
//! - 批量处理由前端按步骤链式调用本模块（每步一次 `image_op`），不在 Rust 侧遍历目录；
//! - 水印文字由前端 Canvas 2D 渲染成透明 PNG 后作为叠加层传入，避免在 Rust 侧引入字体依赖。

use std::io::Cursor;

use image::{DynamicImage, ExtendedColorType, ImageEncoder, ImageFormat};
use serde::Serialize;

#[derive(Serialize)]
pub struct ImageOpSpec {
    pub id: &'static str,
    pub label: &'static str,
}

pub const IMAGE_OPS: &[ImageOpSpec] = &[
    ImageOpSpec { id: "convert", label: "格式转换" },
    ImageOpSpec { id: "compress", label: "压缩" },
    ImageOpSpec { id: "resize", label: "调整大小" },
    ImageOpSpec { id: "crop", label: "裁剪" },
    ImageOpSpec { id: "rotate", label: "旋转翻转" },
    ImageOpSpec { id: "color-adjust", label: "色彩调整" },
    ImageOpSpec { id: "watermark", label: "水印" },
];

/// 支持的输出格式（avif / heic 需要系统库，刻意不做）
pub const OUTPUT_FORMATS: &[&str] = &["png", "jpg", "webp", "gif"];

/// 路径校验：拒绝目录穿越（AGENTS.md §5.7）。**跨平台**（2026-12-09 Windows 适配）：
/// - 绝对路径一律拒绝：POSIX `/x`、Windows 盘符 `C:\x` / `C:/x`、UNC `\\server\share`；
/// - `/` 与 `\` **都当分隔符**（Windows 上给的相对路径常带反斜杠，原来直接判非法，等于 Windows 不能用）；
/// - 任何一段是 `..` / `.` / 空串都拒绝（`a//b`、`a/` 也算脏路径）。
pub fn is_safe_relative_path(path: &str) -> bool {
    if path.is_empty() || path.contains('\0') {
        return false;
    }
    if path.starts_with('/') || path.starts_with('\\') {
        return false;
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return false;
    }
    !path
        .split(['/', '\\'])
        .any(|seg| seg == ".." || seg == "." || seg.is_empty())
}

/* ============================================================
   参数读取
   ============================================================ */

pub type Params = serde_json::Map<String, serde_json::Value>;

fn num(params: &Params, key: &str) -> Option<f64> {
    params.get(key).and_then(|v| v.as_f64())
}

fn text<'a>(params: &'a Params, key: &str) -> Option<&'a str> {
    params
        .get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn clamp_i32(value: f64, min: i32, max: i32) -> i32 {
    if !value.is_finite() {
        return min;
    }
    (value.round() as i32).clamp(min, max)
}

fn quality_of(params: &Params, default: u8) -> u8 {
    clamp_i32(num(params, "quality").unwrap_or(default as f64), 1, 100) as u8
}

/* ============================================================
   编解码
   ============================================================ */

fn decode(bytes: &[u8]) -> Result<DynamicImage, String> {
    image::load_from_memory(bytes)
        .map_err(|e| format!("无法解码图片（仅支持 PNG / JPEG / WebP / GIF）：{e}"))
}

fn mime_of(format: &str) -> &'static str {
    match format {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => "image/png",
    }
}

fn encode(img: &DynamicImage, format: &str, quality: u8) -> Result<Vec<u8>, String> {
    let mut buf: Vec<u8> = Vec::new();
    match format {
        "jpg" | "jpeg" => {
            let rgb = img.to_rgb8();
            let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality);
            encoder
                .write_image(rgb.as_raw(), rgb.width(), rgb.height(), ExtendedColorType::Rgb8)
                .map_err(|e| format!("JPEG 编码失败：{e}"))?;
        }
        "webp" => {
            // image 0.25 的 WebP 编码器只有无损模式，quality 不生效（结果里会如实说明）
            let rgba = img.to_rgba8();
            let encoder = image::codecs::webp::WebPEncoder::new_lossless(&mut buf);
            encoder
                .write_image(rgba.as_raw(), rgba.width(), rgba.height(), ExtendedColorType::Rgba8)
                .map_err(|e| format!("WebP 编码失败：{e}"))?;
        }
        "gif" => {
            let rgba = img.to_rgba8();
            let encoder = image::codecs::gif::GifEncoder::new(&mut buf);
            encoder
                .write_image(rgba.as_raw(), rgba.width(), rgba.height(), ExtendedColorType::Rgba8)
                .map_err(|e| format!("GIF 编码失败：{e}"))?;
        }
        "png" => {
            img.write_to(&mut Cursor::new(&mut buf), ImageFormat::Png)
                .map_err(|e| format!("PNG 编码失败：{e}"))?;
        }
        other => {
            return Err(format!(
                "不支持的输出格式：{other}（支持 png / jpg / webp / gif）"
            ))
        }
    }
    Ok(buf)
}

fn flatten_on_white(img: &DynamicImage) -> DynamicImage {
    let rgba = img.to_rgba8();
    let mut out = image::RgbaImage::from_pixel(
        rgba.width(),
        rgba.height(),
        image::Rgba([255, 255, 255, 255]),
    );
    image::imageops::overlay(&mut out, &rgba, 0, 0);
    DynamicImage::ImageRgba8(out)
}

/* ============================================================
   各项操作
   ============================================================ */

type OpOut = (DynamicImage, String, u8);

fn op_convert(img: DynamicImage, params: &Params) -> Result<OpOut, String> {
    let format = text(params, "target_format").unwrap_or("webp").to_lowercase();
    if !OUTPUT_FORMATS.contains(&format.as_str()) {
        return Err(format!(
            "不支持的输出格式：{format}（支持 png / jpg / webp / gif）"
        ));
    }
    let quality = quality_of(params, 85);
    // JPEG 不支持透明通道：透明图转 JPEG 时先铺白底
    let img = if format == "jpg" || format == "jpeg" {
        flatten_on_white(&img)
    } else {
        img
    };
    Ok((img, format, quality))
}

fn op_compress(img: DynamicImage, params: &Params) -> Result<OpOut, String> {
    let format = text(params, "target_format")
        .map(|s| s.to_lowercase())
        .unwrap_or_else(|| "jpg".to_string());
    if !OUTPUT_FORMATS.contains(&format.as_str()) {
        return Err(format!(
            "不支持的输出格式：{format}（支持 png / jpg / webp / gif）"
        ));
    }
    let quality = quality_of(params, 80);
    let img = if format == "jpg" || format == "jpeg" {
        flatten_on_white(&img)
    } else {
        img
    };
    Ok((img, format, quality))
}

fn op_resize(img: DynamicImage, params: &Params) -> Result<OpOut, String> {
    let mode = text(params, "mode").unwrap_or("longest");
    let (w, h) = (img.width().max(1), img.height().max(1));

    let (target_w, target_h, exact) = match mode {
        "pixel" => {
            let tw = num(params, "width").ok_or("按像素缩放需要 width")?;
            let th = num(params, "height").ok_or("按像素缩放需要 height")?;
            (
                clamp_i32(tw, 1, 16384) as u32,
                clamp_i32(th, 1, 16384) as u32,
                // 按像素是「要多大就多大」，不保持比例（会拉伸）
                true,
            )
        }
        "scale" => {
            let percent = clamp_i32(
                num(params, "value").ok_or("按比例缩放需要 value（百分比）")?,
                1,
                800,
            );
            let factor = percent as f64 / 100.0;
            (
                ((w as f64 * factor).round() as u32).max(1),
                ((h as f64 * factor).round() as u32).max(1),
                false,
            )
        }
        _ => {
            let longest =
                clamp_i32(num(params, "value").ok_or("按最长边缩放需要 value")?, 1, 16384) as u32;
            if w >= h {
                let ratio = longest as f64 / w as f64;
                (longest, ((h as f64 * ratio).round() as u32).max(1), false)
            } else {
                let ratio = longest as f64 / h as f64;
                (((w as f64 * ratio).round() as u32).max(1), longest, false)
            }
        }
    };

    let out = if exact {
        img.resize_exact(target_w, target_h, image::imageops::FilterType::Lanczos3)
    } else {
        img.resize(target_w, target_h, image::imageops::FilterType::Lanczos3)
    };
    Ok((out, "png".to_string(), 100))
}

fn op_crop(img: DynamicImage, params: &Params) -> Result<OpOut, String> {
    let (w, h) = (img.width(), img.height());

    // 给了比例 → 居中裁到该比例；否则按像素框裁
    if let Some(ratio) = text(params, "ratio") {
        if ratio != "free" {
            let (rw, rh) = ratio
                .split_once(':')
                .and_then(|(a, b)| Some((a.parse::<f64>().ok()?, b.parse::<f64>().ok()?)))
                .ok_or_else(|| format!("无法解析裁剪比例：{ratio}"))?;
            if rw <= 0.0 || rh <= 0.0 {
                return Err(format!("裁剪比例必须为正数：{ratio}"));
            }
            let target = rw / rh;
            let current = w as f64 / h as f64;
            let (cw, ch) = if current > target {
                (((h as f64 * target).round() as u32).max(1), h)
            } else {
                (w, ((w as f64 / target).round() as u32).max(1))
            };
            let x = (w - cw) / 2;
            let y = (h - ch) / 2;
            return Ok((img.crop_imm(x, y, cw, ch), "png".to_string(), 100));
        }
    }

    let x = clamp_i32(num(params, "x").unwrap_or(0.0), 0, w as i32) as u32;
    let y = clamp_i32(num(params, "y").unwrap_or(0.0), 0, h as i32) as u32;
    let cw = clamp_i32(num(params, "width").ok_or("裁剪需要 width")?, 1, 16384) as u32;
    let ch = clamp_i32(num(params, "height").ok_or("裁剪需要 height")?, 1, 16384) as u32;
    if x + cw > w || y + ch > h {
        return Err(format!(
            "裁剪区域超出图片范围：图片 {w}×{h}，请求 ({x}, {y}) {cw}×{ch}"
        ));
    }
    Ok((img.crop_imm(x, y, cw, ch), "png".to_string(), 100))
}

fn op_rotate(img: DynamicImage, params: &Params) -> Result<OpOut, String> {
    let action = text(params, "action").unwrap_or("cw90");
    let out = match action {
        "cw90" => img.rotate90(),
        "ccw90" => img.rotate270(),
        "rotate180" => img.rotate180(),
        "flipH" => img.fliph(),
        "flipV" => img.flipv(),
        other => return Err(format!("不支持的旋转操作：{other}")),
    };
    Ok((out, "png".to_string(), 100))
}

fn op_color_adjust(img: DynamicImage, params: &Params) -> Result<OpOut, String> {
    let brightness = clamp_i32(num(params, "brightness").unwrap_or(0.0), -100, 100) as f32 / 100.0;
    let contrast = clamp_i32(num(params, "contrast").unwrap_or(0.0), -100, 100) as f32 / 100.0;
    let saturation = clamp_i32(num(params, "saturation").unwrap_or(0.0), -100, 100) as f32 / 100.0;
    let temperature = clamp_i32(num(params, "temperature").unwrap_or(0.0), -100, 100) as f32 / 100.0;

    if brightness == 0.0 && contrast == 0.0 && saturation == 0.0 && temperature == 0.0 {
        return Ok((img, "png".to_string(), 100));
    }

    let mut rgba = img.to_rgba8();
    for pixel in rgba.pixels_mut() {
        let [r, g, b, a] = pixel.0;
        let (mut rf, mut gf, mut bf) = (r as f32, g as f32, b as f32);

        // 亮度：整体乘性偏移
        let b_factor = 1.0 + brightness;
        rf *= b_factor;
        gf *= b_factor;
        bf *= b_factor;

        // 对比度：围绕中灰拉伸
        if contrast != 0.0 {
            let c_factor = 1.0 + contrast;
            rf = (rf - 128.0) * c_factor + 128.0;
            gf = (gf - 128.0) * c_factor + 128.0;
            bf = (bf - 128.0) * c_factor + 128.0;
        }

        // 饱和度：与灰度混合
        if saturation != 0.0 {
            let gray = 0.299 * rf + 0.587 * gf + 0.114 * bf;
            let s_factor = 1.0 + saturation;
            rf = gray + (rf - gray) * s_factor;
            gf = gray + (gf - gray) * s_factor;
            bf = gray + (bf - gray) * s_factor;
        }

        // 色温：暖 = 加红减蓝，冷 = 减红加蓝
        if temperature != 0.0 {
            rf += temperature * 40.0;
            bf -= temperature * 40.0;
        }

        pixel.0 = [
            rf.clamp(0.0, 255.0) as u8,
            gf.clamp(0.0, 255.0) as u8,
            bf.clamp(0.0, 255.0) as u8,
            a,
        ];
    }

    Ok((DynamicImage::ImageRgba8(rgba), "png".to_string(), 100))
}

fn op_watermark(img: DynamicImage, params: &Params) -> Result<OpOut, String> {
    use base64::Engine;

    let overlay_b64 = text(params, "overlay_base64").ok_or("水印需要叠加层（overlay_base64）")?;
    let overlay_bytes = base64::engine::general_purpose::STANDARD
        .decode(overlay_b64.trim())
        .map_err(|e| format!("水印叠加层 base64 解码失败：{e}"))?;
    let mut overlay = decode(&overlay_bytes)?.to_rgba8();

    let opacity = clamp_i32(num(params, "opacity").unwrap_or(40.0), 0, 100) as f32 / 100.0;
    let position = text(params, "position").unwrap_or("br");
    let margin = clamp_i32(num(params, "margin").unwrap_or(24.0), 0, 4096) as i64;

    if opacity < 1.0 {
        for pixel in overlay.pixels_mut() {
            pixel.0[3] = ((pixel.0[3] as f32) * opacity).round().clamp(0.0, 255.0) as u8;
        }
    }

    let (w, h) = (img.width() as i64, img.height() as i64);
    let (ow, oh) = (overlay.width() as i64, overlay.height() as i64);
    let x = match position {
        "tl" | "bl" => margin,
        "tc" | "bc" => (w - ow) / 2,
        _ => w - ow - margin,
    };
    let y = match position {
        "tl" | "tr" | "tc" => margin,
        _ => h - oh - margin,
    };

    let mut base = img.to_rgba8();
    image::imageops::overlay(&mut base, &overlay, x, y);
    Ok((DynamicImage::ImageRgba8(base), "png".to_string(), 100))
}

/* ============================================================
   入口
   ============================================================ */

pub struct ImageOpResult {
    pub bytes: Vec<u8>,
    pub mime: &'static str,
    pub width: u32,
    pub height: u32,
    /// WebP 只有无损编码、PNG / GIF 无损：quality 不生效时如实说明
    pub note: Option<String>,
}

/// 执行一次图像处理：输入字节 + 参数 → 输出字节。
pub fn run(op: &str, input: &[u8], params: &Params) -> Result<ImageOpResult, String> {
    if input.is_empty() {
        return Err("输入图片为空".to_string());
    }
    let img = decode(input)?;
    let (out, format, quality) = match op {
        "convert" => op_convert(img, params)?,
        "compress" => op_compress(img, params)?,
        "resize" => op_resize(img, params)?,
        "crop" => op_crop(img, params)?,
        "rotate" => op_rotate(img, params)?,
        "color-adjust" => op_color_adjust(img, params)?,
        "watermark" => op_watermark(img, params)?,
        other => return Err(format!("未知的图像处理操作：{other}")),
    };

    let bytes = encode(&out, &format, quality)?;
    let note = match format.as_str() {
        "webp" => Some("WebP 目前只有无损编码，质量参数不生效".to_string()),
        "png" | "gif" => Some(format!("{} 为无损格式，质量参数不生效", format.to_uppercase())),
        _ => None,
    };

    Ok(ImageOpResult {
        bytes,
        mime: mime_of(&format),
        width: out.width(),
        height: out.height(),
        note,
    })
}

/// 只读探测：宽高与 mime（不解码像素，水印渲染需要知道原图尺寸）。
pub fn info(input: &[u8]) -> Result<(u32, u32, &'static str), String> {
    if input.is_empty() {
        return Err("输入图片为空".to_string());
    }
    let format = image::guess_format(input)
        .map_err(|e| format!("无法识别图片格式（仅支持 PNG / JPEG / WebP / GIF）：{e}"))?;
    let (width, height) = image::ImageReader::new(Cursor::new(input))
        .with_guessed_format()
        .map_err(|e| format!("无法读取图片尺寸：{e}"))?
        .into_dimensions()
        .map_err(|e| format!("无法读取图片尺寸：{e}"))?;
    let mime = match format {
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::WebP => "image/webp",
        ImageFormat::Gif => "image/gif",
        ImageFormat::Png => "image/png",
        _ => "application/octet-stream",
    };
    Ok((width, height, mime))
}

/* ============================================================
   测试
   ============================================================ */

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(w: u32, h: u32) -> DynamicImage {
        let mut img = image::RgbaImage::new(w, h);
        for (x, y, pixel) in img.enumerate_pixels_mut() {
            pixel.0 = [(x % 256) as u8, (y % 256) as u8, 128, 255];
        }
        DynamicImage::ImageRgba8(img)
    }

    fn png_bytes(img: &DynamicImage) -> Vec<u8> {
        encode(img, "png", 100).expect("png 编码")
    }

    fn params(json: &str) -> Params {
        match serde_json::from_str::<serde_json::Value>(json).expect("json") {
            serde_json::Value::Object(map) => map,
            _ => panic!("参数必须是对象"),
        }
    }

    #[test]
    fn 格式互转() {
        let src = png_bytes(&sample(32, 24));
        for (format, mime) in [
            ("jpg", "image/jpeg"),
            ("webp", "image/webp"),
            ("gif", "image/gif"),
            ("png", "image/png"),
        ] {
            let out = run(
                "convert",
                &src,
                &params(&format!(r#"{{"target_format":"{format}"}}"#)),
            )
            .unwrap_or_else(|e| panic!("{format} 转换失败：{e}"));
            assert_eq!(out.mime, mime);
            assert_eq!((out.width, out.height), (32, 24));
            assert!(!out.bytes.is_empty());
            // 输出必须能被自己解回来
            assert!(decode(&out.bytes).is_ok(), "{format} 输出无法解码");
        }
    }

    #[test]
    fn 不支持的格式与未知操作报错() {
        let src = png_bytes(&sample(8, 8));
        assert!(run("convert", &src, &params(r#"{"target_format":"avif"}"#)).is_err());
        assert!(run("convert", &src, &params(r#"{"target_format":"heic"}"#)).is_err());
        assert!(run("nope", &src, &Params::new()).is_err());
        assert!(run("convert", &[], &Params::new()).is_err());
        assert!(run("convert", b"not an image", &Params::new()).is_err());
    }

    #[test]
    fn 缩放_最长边与比例与像素() {
        let src = png_bytes(&sample(400, 200));

        let longest = run("resize", &src, &params(r#"{"mode":"longest","value":100}"#)).unwrap();
        assert_eq!((longest.width, longest.height), (100, 50));

        let scale = run("resize", &src, &params(r#"{"mode":"scale","value":50}"#)).unwrap();
        assert_eq!((scale.width, scale.height), (200, 100));

        let pixel = run(
            "resize",
            &src,
            &params(r#"{"mode":"pixel","width":64,"height":64}"#),
        )
        .unwrap();
        assert_eq!((pixel.width, pixel.height), (64, 64));

        // 缺参数要报错，而不是静默按原图返回
        assert!(run("resize", &src, &params(r#"{"mode":"pixel"}"#)).is_err());
        assert!(run("resize", &src, &params(r#"{"mode":"longest"}"#)).is_err());
    }

    #[test]
    fn 裁剪_像素框与比例_越界报错() {
        let src = png_bytes(&sample(100, 100));

        let cut = run(
            "crop",
            &src,
            &params(r#"{"x":10,"y":20,"width":30,"height":40}"#),
        )
        .unwrap();
        assert_eq!((cut.width, cut.height), (30, 40));

        let ratio = run("crop", &src, &params(r#"{"ratio":"16:9"}"#)).unwrap();
        assert_eq!(ratio.width, 100);
        assert_eq!(ratio.height, 56);

        assert!(run("crop", &src, &params(r#"{"x":90,"y":90,"width":30,"height":30}"#)).is_err());
        assert!(run("crop", &src, &params(r#"{"ratio":"abc"}"#)).is_err());
    }

    #[test]
    fn 旋转与翻转() {
        let src = png_bytes(&sample(40, 20));

        let cw = run("rotate", &src, &params(r#"{"action":"cw90"}"#)).unwrap();
        assert_eq!((cw.width, cw.height), (20, 40));

        let ccw = run("rotate", &src, &params(r#"{"action":"ccw90"}"#)).unwrap();
        assert_eq!((ccw.width, ccw.height), (20, 40));

        let flip = run("rotate", &src, &params(r#"{"action":"flipH"}"#)).unwrap();
        assert_eq!((flip.width, flip.height), (40, 20));

        assert!(run("rotate", &src, &params(r#"{"action":"sideways"}"#)).is_err());
    }

    #[test]
    fn 色彩调整_零参数不变_亮度变亮() {
        let img = sample(16, 16);
        let src = png_bytes(&img);

        let same = run("color-adjust", &src, &Params::new()).unwrap();
        assert_eq!(same.bytes, src, "零参数应当原样返回");

        let brighter = run("color-adjust", &src, &params(r#"{"brightness":60}"#)).unwrap();
        let before = decode(&src).unwrap().to_rgba8();
        let after = decode(&brighter.bytes).unwrap().to_rgba8();
        let b0 = before.get_pixel(5, 5).0;
        let b1 = after.get_pixel(5, 5).0;
        assert!(b1[0] > b0[0], "亮度 +60 后红色通道应更亮：{b0:?} → {b1:?}");
        assert_eq!(b1[3], b0[3], "alpha 不应变化");
    }

    #[test]
    fn 水印_叠加层改变像素_缺叠加层报错() {
        use base64::Engine;

        let src = png_bytes(&sample(64, 64));
        let overlay = png_bytes(&sample(16, 16));
        let overlay_b64 = base64::engine::general_purpose::STANDARD.encode(&overlay);

        let out = run(
            "watermark",
            &src,
            &params(&format!(
                r#"{{"overlay_base64":"{overlay_b64}","opacity":100,"position":"br"}}"#
            )),
        )
        .unwrap();
        assert_eq!((out.width, out.height), (64, 64));
        assert_ne!(out.bytes, src, "叠加水印后字节应当变化");

        assert!(run("watermark", &src, &Params::new()).is_err());
    }

    #[test]
    fn 水印_不透明度控制叠加强度() {
        use base64::Engine;

        let black = DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(8, 8, image::Rgba([0, 0, 0, 255])));
        let white = DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(8, 8, image::Rgba([255, 255, 255, 255])));
        let src = png_bytes(&black);
        let overlay_b64 = base64::engine::general_purpose::STANDARD.encode(png_bytes(&white));

        let full = run(
            "watermark",
            &src,
            &params(&format!(r#"{{"overlay_base64":"{overlay_b64}","opacity":100,"position":"tl","margin":0}}"#)),
        )
        .unwrap();
        let half = run(
            "watermark",
            &src,
            &params(&format!(r#"{{"overlay_base64":"{overlay_b64}","opacity":50,"position":"tl","margin":0}}"#)),
        )
        .unwrap();
        let full_px = decode(&full.bytes).unwrap().to_rgba8().get_pixel(0, 0).0;
        let half_px = decode(&half.bytes).unwrap().to_rgba8().get_pixel(0, 0).0;
        assert_eq!(full_px[0], 255, "100% 不透明度应完全覆盖：{full_px:?}");
        assert!(
            half_px[0] > 100 && half_px[0] < 160,
            "50% 不透明度应落在中间亮度：{half_px:?}"
        );
    }

    #[test]
    fn 路径校验拒绝穿越() {
        assert!(is_safe_relative_path("a/b.png"));
        // Windows 相对路径（反斜杠是合法分隔符，不再一刀切判非法）
        assert!(is_safe_relative_path("a\\b.png"));
        assert!(!is_safe_relative_path("../secret"));
        assert!(!is_safe_relative_path("..\\secret"));
        assert!(!is_safe_relative_path("a/../b.png"));
        assert!(!is_safe_relative_path("/etc/passwd"));
        // Windows 绝对路径：盘符 + UNC
        assert!(!is_safe_relative_path("C:\\Windows\\system32"));
        assert!(!is_safe_relative_path("c:/Windows"));
        assert!(!is_safe_relative_path("\\\\server\\share\\x.png"));
        assert!(!is_safe_relative_path("a//b.png"));
        assert!(!is_safe_relative_path("a/"));
        assert!(!is_safe_relative_path(""));
    }

    #[test]
    fn 只读探测尺寸与格式() {
        let png = png_bytes(&sample(120, 60));
        let (w, h, mime) = info(&png).unwrap();
        assert_eq!((w, h), (120, 60));
        assert_eq!(mime, "image/png");

        let jpg = encode(&sample(20, 10), "jpg", 90).unwrap();
        let (w2, h2, mime2) = info(&jpg).unwrap();
        assert_eq!((w2, h2), (20, 10));
        assert_eq!(mime2, "image/jpeg");

        assert!(info(&[]).is_err());
        assert!(info(b"not an image").is_err());
    }
}
