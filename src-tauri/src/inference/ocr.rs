//! PP-OCRv5 文字检测 + 识别（本地 OCR）。
//!
//! 模型实测契约（2026-12-06，`xberg-io/paddleocr-onnx-models`）：
//!
//! **检测** `ocr_det.onnx`（DBNet）
//! - 输入 `x`：float32 `[N,3,H,W]`，**H/W 必须是 32 的倍数**（否则 ONNX Runtime 广播报错），
//!   RGB，ImageNet 归一化（mean `[0.485,0.456,0.406]` / std `[0.229,0.224,0.225]`）
//! - 输出：概率图 `[N,1,H,W]`，值域 `[0,1]`
//!
//! **识别** `ocr_rec.onnx`（PP-OCRv5 server）
//! - 输入 `x`：float32 `[N,3,48,W]`，RGB，归一化 `(x/255 - 0.5) / 0.5`
//! - 输出：`[N,T,18385]`，**blank 下标 = 0**，其余下标 `i` 直接对应字典第 `i` 行
//!   （实测 `Hello Studio 2026` 解码正确）
//!
//! 后处理：连通域 → 凸包 → 最小外接矩形 → unclip 外扩 → 分数过滤；
//! 识别前把旋转矩形仿射拉正成水平条带。

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use image::imageops::FilterType;
use image::{Rgb, RgbImage};
use serde::Serialize;

use super::common::decode_rgb;

/* ============================================================
   对外结构
   ============================================================ */

#[derive(Serialize, Clone, Debug)]
pub struct TextBox {
    /// 四个角点（顺时针，左上 → 右上 → 右下 → 左下），**原图坐标**
    pub points: [[f32; 2]; 4],
    /// 轴对齐包围盒 `[x1, y1, x2, y2]`，原图坐标
    pub bbox: [f32; 4],
    /// 旋转角（弧度，0 表示水平）
    pub angle: f32,
    /// 检测置信度（连通域内概率均值）
    pub score: f32,
}

#[derive(Serialize, Clone, Debug)]
pub struct TextLine {
    #[serde(rename = "box")]
    pub text_box: TextBox,
    pub text: String,
    /// 识别置信度
    pub confidence: f32,
}

#[derive(Debug)]
pub struct OcrOutput {
    pub width: u32,
    pub height: u32,
    pub lines: Vec<TextLine>,
}

/* ============================================================
   几何（纯函数，可单测）
   ============================================================ */

/// Andrew 单调链凸包（返回逆时针序，不含重复点）
pub fn convex_hull(points: &[(f32, f32)]) -> Vec<(f32, f32)> {
    if points.len() <= 2 {
        return points.to_vec();
    }
    let mut pts: Vec<(f32, f32)> = points.to_vec();
    pts.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap().then(a.1.partial_cmp(&b.1).unwrap()));
    pts.dedup();
    if pts.len() <= 2 {
        return pts;
    }

    let cross = |o: (f32, f32), a: (f32, f32), b: (f32, f32)| {
        (a.0 - o.0) * (b.1 - o.1) - (a.1 - o.1) * (b.0 - o.0)
    };

    let mut lower: Vec<(f32, f32)> = Vec::new();
    for &p in &pts {
        while lower.len() >= 2 && cross(lower[lower.len() - 2], lower[lower.len() - 1], p) <= 0.0 {
            lower.pop();
        }
        lower.push(p);
    }
    let mut upper: Vec<(f32, f32)> = Vec::new();
    for &p in pts.iter().rev() {
        while upper.len() >= 2 && cross(upper[upper.len() - 2], upper[upper.len() - 1], p) <= 0.0 {
            upper.pop();
        }
        upper.push(p);
    }
    lower.pop();
    upper.pop();
    lower.extend(upper);
    lower
}

/// 最小外接矩形：返回 `([cx, cy, angle], 面积)`，`angle` 是宽方向与 x 轴的夹角
pub fn min_area_rect(hull: &[(f32, f32)]) -> Option<([f32; 3], f32)> {
    if hull.is_empty() {
        return None;
    }
    if hull.len() == 1 {
        return Some(([hull[0].0, hull[0].1, 0.0], 0.0));
    }

    let mut best: Option<([f32; 3], f32)> = None;
    let n = hull.len();
    for i in 0..n {
        let a = hull[i];
        let b = hull[(i + 1) % n];
        let (dx, dy) = (b.0 - a.0, b.1 - a.1);
        let len = (dx * dx + dy * dy).sqrt();
        if len < 1e-6 {
            continue;
        }
        let (ux, uy) = (dx / len, dy / len);
        let (vx, vy) = (-uy, ux);

        let (mut umin, mut umax) = (f32::MAX, f32::MIN);
        let (mut vmin, mut vmax) = (f32::MAX, f32::MIN);
        for &(x, y) in hull {
            let u = x * ux + y * uy;
            let v = x * vx + y * vy;
            umin = umin.min(u);
            umax = umax.max(u);
            vmin = vmin.min(v);
            vmax = vmax.max(v);
        }
        let (w, h) = (umax - umin, vmax - vmin);
        let area = w * h;
        if best.map(|b| area < b.1).unwrap_or(true) {
            let cu = (umin + umax) / 2.0;
            let cv = (vmin + vmax) / 2.0;
            let cx = cu * ux + cv * vx;
            let cy = cu * uy + cv * vy;
            best = Some(([cx, cy, uy.atan2(ux)], area));
        }
    }
    best
}

/// unclip：把矩形按 `area * ratio / perimeter` 向外等距扩一圈。
///
/// `rect` 为 `[cx, cy, ux, uy, w, h]`（`u` 是宽方向单位向量），输出扩完的四个角点
/// （顺时针：左上 → 右上 → 右下 → 左下）。
pub fn unclip_rect(rect: &[f32; 6], ratio: f32) -> [[f32; 2]; 4] {
    let [cx, cy, ux, uy, w, h] = *rect;
    let perimeter = 2.0 * (w + h);
    let distance = if perimeter > 1e-6 {
        w * h * ratio / perimeter
    } else {
        0.0
    };
    let (nw, nh) = (w + 2.0 * distance, h + 2.0 * distance);
    let (vx, vy) = (-uy, ux);
    let corner = |sx: f32, sy: f32| -> [f32; 2] {
        [
            cx + ux * sx * nw / 2.0 + vx * sy * nh / 2.0,
            cy + uy * sx * nw / 2.0 + vy * sy * nh / 2.0,
        ]
    };
    // 图像坐标系 y 向下：v = (-uy, ux) 指向「下方」当 u 指向右
    [corner(-1.0, -1.0), corner(1.0, -1.0), corner(1.0, 1.0), corner(-1.0, 1.0)]
}

/// 轴对齐包围盒
pub fn axis_bbox(points: &[[f32; 2]; 4]) -> [f32; 4] {
    let mut b = [f32::MAX, f32::MAX, f32::MIN, f32::MIN];
    for p in points {
        b[0] = b[0].min(p[0]);
        b[1] = b[1].min(p[1]);
        b[2] = b[2].max(p[0]);
        b[3] = b[3].max(p[1]);
    }
    b
}

/// 规范化四角点顺序，供 [`crop_rotated`] 使用：
/// 1. 以 `x + y` 最小的点作为起点（图像意义上的「左上」）；
/// 2. 保证绕行方向一致（图像坐标系下顺时针）；
/// 3. 若起点出发的两条边里**短的那条**是「宽」，把起点挪一格 ——
///
///    这样识别时文字永远沿宽度方向排布（竖排文字会被转成横排再识别）。
pub fn normalize_quad(points: &[[f32; 2]; 4]) -> [[f32; 2]; 4] {
    let mut p = *points;
    let dist = |a: [f32; 2], b: [f32; 2]| ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2)).sqrt();

    // 起点：x + y 最小
    let mut start = 0usize;
    for i in 1..4 {
        if p[i][0] + p[i][1] < p[start][0] + p[start][1] {
            start = i;
        }
    }
    p = [p[start], p[(start + 1) % 4], p[(start + 2) % 4], p[(start + 3) % 4]];

    // 绕行方向：图像坐标 y 向下时，「左上 → 右上 → 右下」的叉积为**正**；
    // 若为负说明是逆时针，需要把 1/3 两点对调。
    let cross = (p[1][0] - p[0][0]) * (p[2][1] - p[0][1]) - (p[1][1] - p[0][1]) * (p[2][0] - p[0][0]);
    if cross < 0.0 {
        p.swap(1, 3);
    }

    // 让「宽」是较长的一边
    if dist(p[0], p[1]) < dist(p[0], p[3]) {
        p = [p[1], p[2], p[3], p[0]];
    }
    p
}

/* ============================================================
   检测
   ============================================================ */

/// 检测输入长边上限（再大既慢又没收益）
const DET_MAX_SIDE: u32 = 960;
const DET_BINARIZE: f32 = 0.3;
const DET_BOX_THRESH: f32 = 0.5;
const DET_UNCLIP_RATIO: f32 = 1.5;
const DET_MIN_SIDE: f32 = 3.0;

fn det_size(width: u32, height: u32) -> (u32, u32) {
    let longest = width.max(height).max(1);
    let ratio = if longest > DET_MAX_SIDE {
        DET_MAX_SIDE as f32 / longest as f32
    } else {
        1.0
    };
    let w = ((width as f32 * ratio) as u32).max(32);
    let h = ((height as f32 * ratio) as u32).max(32);
    (
        w.div_ceil(32).max(1) * 32,
        h.div_ceil(32).max(1) * 32,
    )
}

const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
const STD: [f32; 3] = [0.229, 0.224, 0.225];

fn normalize_imagenet(img: &RgbImage) -> Vec<f32> {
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

/// 概率图 → 文字框（坐标已换算回原图）
pub fn boxes_from_prob_map(
    prob: &[f32],
    map_w: usize,
    map_h: usize,
    scale_x: f32,
    scale_y: f32,
) -> Vec<TextBox> {
    let mut visited = vec![false; map_w * map_h];
    let mut out = Vec::new();
    let mut stack: Vec<usize> = Vec::new();

    for start in 0..(map_w * map_h) {
        if visited[start] || prob[start] <= DET_BINARIZE {
            continue;
        }
        // 8 邻域连通域
        let mut points: Vec<(f32, f32)> = Vec::new();
        let mut score_sum = 0f32;
        let mut count = 0usize;
        stack.push(start);
        visited[start] = true;

        while let Some(idx) = stack.pop() {
            let (x, y) = (idx % map_w, idx / map_w);
            points.push((x as f32, y as f32));
            score_sum += prob[idx];
            count += 1;
            for dy in -1i32..=1 {
                for dx in -1i32..=1 {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let nx = x as i32 + dx;
                    let ny = y as i32 + dy;
                    if nx < 0 || ny < 0 || nx >= map_w as i32 || ny >= map_h as i32 {
                        continue;
                    }
                    let nidx = ny as usize * map_w + nx as usize;
                    if !visited[nidx] && prob[nidx] > DET_BINARIZE {
                        visited[nidx] = true;
                        stack.push(nidx);
                    }
                }
            }
        }

        if count < 4 {
            continue;
        }
        let score = score_sum / count as f32;
        if score < DET_BOX_THRESH {
            continue;
        }

        let hull = convex_hull(&points);
        let Some(([cx, cy, angle], _area)) = min_area_rect(&hull) else {
            continue;
        };
        // 由凸包重新算一次宽高（min_area_rect 只返回角度与中心）
        let (ux, uy) = (angle.cos(), angle.sin());
        let (vx, vy) = (-uy, ux);
        let (mut umin, mut umax) = (f32::MAX, f32::MIN);
        let (mut vmin, mut vmax) = (f32::MAX, f32::MIN);
        for &(x, y) in &hull {
            let u = x * ux + y * uy;
            let v = x * vx + y * vy;
            umin = umin.min(u);
            umax = umax.max(u);
            vmin = vmin.min(v);
            vmax = vmax.max(v);
        }
        let (w, h) = (umax - umin, vmax - vmin);
        if w < DET_MIN_SIDE || h < DET_MIN_SIDE {
            continue;
        }

        let quad = unclip_rect(&[cx, cy, ux, uy, w, h], DET_UNCLIP_RATIO);
        let scaled: [[f32; 2]; 4] = normalize_quad(&quad.map(|p| [p[0] * scale_x, p[1] * scale_y]));
        out.push(TextBox {
            bbox: axis_bbox(&scaled),
            points: scaled,
            angle,
            score,
        });
    }

    // 阅读顺序：先按行（y 分桶），再按 x
    out.sort_by(|a, b| {
        let ay = a.bbox[1];
        let by = b.bbox[1];
        let row = ((ay - by) / (a.bbox[3] - a.bbox[1]).max(1.0).max((b.bbox[3] - b.bbox[1]).max(1.0)))
            .abs();
        if row > 0.5 {
            ay.partial_cmp(&by).unwrap()
        } else {
            a.bbox[0].partial_cmp(&b.bbox[0]).unwrap()
        }
    });
    out
}

pub fn detect(model_path: &Path, img: &RgbImage) -> Result<Vec<TextBox>, String> {
    let (w, h) = img.dimensions();
    let (dw, dh) = det_size(w, h);
    let resized = image::imageops::resize(img, dw, dh, FilterType::Triangle);

    let out = super::session::run_auto(
        model_path,
        vec![1, 3, dh as i64, dw as i64],
        normalize_imagenet(&resized),
    )?;

    let (map_h, map_w) = match out.dims.len() {
        4 if out.dims[1] == 1 => (out.dims[2] as usize, out.dims[3] as usize),
        3 => (out.dims[1] as usize, out.dims[2] as usize),
        _ => return Err(format!("检测模型输出形状异常：{:?}", out.dims)),
    };
    if out.data.len() < map_w * map_h {
        return Err(format!(
            "检测模型输出数据不足：需要 {}，实际 {}",
            map_w * map_h,
            out.data.len()
        ));
    }

    Ok(boxes_from_prob_map(
        &out.data,
        map_w,
        map_h,
        w as f32 / map_w as f32,
        h as f32 / map_h as f32,
    ))
}

/* ============================================================
   识别
   ============================================================ */

const REC_HEIGHT: u32 = 48;
/// 识别输入宽度上限（超长条带拆不动，先截断并如实告知）
const REC_MAX_WIDTH: u32 = 1600;

fn dictionary(path: &Path) -> Result<&'static Vec<String>, String> {
    static CACHE: OnceLock<Mutex<HashMap<String, &'static Vec<String>>>> = OnceLock::new();
    let key = path.to_string_lossy().to_string();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));

    {
        let map = cache.lock().map_err(|_| "字典缓存锁已损坏".to_string())?;
        if let Some(found) = map.get(&key) {
            return Ok(found);
        }
    }

    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("读取识别字典失败（{}）：{e}", path.display()))?;
    let chars: Vec<String> = raw
        .lines()
        .map(|l| l.trim_end_matches('\r').to_string())
        .collect();
    if chars.len() < 2 {
        return Err("识别字典内容为空或损坏".to_string());
    }
    let leaked: &'static Vec<String> = Box::leak(Box::new(chars));

    let mut map = cache.lock().map_err(|_| "字典缓存锁已损坏".to_string())?;
    map.insert(key, leaked);
    Ok(leaked)
}

/// 双线性采样（越界夹到边缘）
fn sample_bilinear(img: &RgbImage, x: f32, y: f32) -> Rgb<u8> {
    let (w, h) = img.dimensions();
    let fx = x.clamp(0.0, (w as f32 - 1.0).max(0.0));
    let fy = y.clamp(0.0, (h as f32 - 1.0).max(0.0));
    let x0 = fx.floor() as u32;
    let y0 = fy.floor() as u32;
    let x1 = (x0 + 1).min(w.saturating_sub(1));
    let y1 = (y0 + 1).min(h.saturating_sub(1));
    let (ax, ay) = (fx - x0 as f32, fy - y0 as f32);

    let p00 = img.get_pixel(x0, y0);
    let p10 = img.get_pixel(x1, y0);
    let p01 = img.get_pixel(x0, y1);
    let p11 = img.get_pixel(x1, y1);

    let mut out = [0u8; 3];
    for c in 0..3 {
        let top = p00[c] as f32 * (1.0 - ax) + p10[c] as f32 * ax;
        let bottom = p01[c] as f32 * (1.0 - ax) + p11[c] as f32 * ax;
        out[c] = (top * (1.0 - ay) + bottom * ay).round().clamp(0.0, 255.0) as u8;
    }
    Rgb(out)
}

/// 把旋转矩形拉正成水平条带（仿射重采样）
pub fn crop_rotated(img: &RgbImage, points: &[[f32; 2]; 4]) -> RgbImage {
    let [tl, tr, br, bl] = *points;
    let width = ((tr[0] - tl[0]).powi(2) + (tr[1] - tl[1]).powi(2))
        .sqrt()
        .max(((br[0] - bl[0]).powi(2) + (br[1] - bl[1]).powi(2)).sqrt())
        .round()
        .max(1.0);
    let height = ((bl[0] - tl[0]).powi(2) + (bl[1] - tl[1]).powi(2))
        .sqrt()
        .max(((br[0] - tr[0]).powi(2) + (br[1] - tr[1]).powi(2)).sqrt())
        .round()
        .max(1.0);

    let ux = (tr[0] - tl[0]) / width;
    let uy = (tr[1] - tl[1]) / width;
    let vx = (bl[0] - tl[0]) / height;
    let vy = (bl[1] - tl[1]) / height;

    let mut out = RgbImage::new(width as u32, height as u32);
    for y in 0..height as u32 {
        for x in 0..width as u32 {
            let sx = tl[0] + ux * x as f32 + vx * y as f32;
            let sy = tl[1] + uy * x as f32 + vy * y as f32;
            out.put_pixel(x, y, sample_bilinear(img, sx, sy));
        }
    }
    out
}

/// CTC 贪心解码：blank = 0，其余下标直接查字典
pub fn ctc_decode(probs: &[f32], classes: usize, dict: &[String]) -> (String, f32) {
    let steps = probs.len() / classes.max(1);
    let mut text = String::new();
    let mut prev = usize::MAX;
    let mut conf_sum = 0f32;
    let mut conf_n = 0usize;

    for t in 0..steps {
        let row = &probs[t * classes..(t + 1) * classes];
        let mut best = 0usize;
        let mut best_v = f32::MIN;
        for (i, v) in row.iter().enumerate() {
            if *v > best_v {
                best_v = *v;
                best = i;
            }
        }
        if best != prev && best != 0 && best < dict.len() {
            text.push_str(&dict[best]);
            conf_sum += best_v;
            conf_n += 1;
        }
        prev = best;
    }

    let confidence = if conf_n > 0 { conf_sum / conf_n as f32 } else { 0.0 };
    (text, confidence)
}

fn recognize(
    model_path: &Path,
    dict: &[String],
    crop: &RgbImage,
) -> Result<(String, f32), String> {
    let (cw, ch) = crop.dimensions();
    if cw == 0 || ch == 0 {
        return Ok((String::new(), 0.0));
    }
    let target_w = ((REC_HEIGHT as f32 * cw as f32 / ch as f32).round() as u32)
        .clamp(16, REC_MAX_WIDTH);
    let resized = image::imageops::resize(crop, target_w, REC_HEIGHT, FilterType::Triangle);

    let plane = (target_w as usize) * (REC_HEIGHT as usize);
    let mut data = vec![0f32; 3 * plane];
    for y in 0..REC_HEIGHT as usize {
        for x in 0..target_w as usize {
            let p = resized.get_pixel(x as u32, y as u32);
            let idx = y * target_w as usize + x;
            for c in 0..3 {
                data[c * plane + idx] = (p[c] as f32 / 255.0 - 0.5) / 0.5;
            }
        }
    }

    let out = super::session::run_auto(
        model_path,
        vec![1, 3, REC_HEIGHT as i64, target_w as i64],
        data,
    )?;
    let classes = *out.dims.last().unwrap_or(&0) as usize;
    if classes == 0 {
        return Err(format!("识别模型输出形状异常：{:?}", out.dims));
    }
    Ok(ctc_decode(&out.data, classes, dict))
}

/* ============================================================
   组合入口
   ============================================================ */

/// 完整 OCR：检测 → 逐框识别。
///
/// `models_dir` 是 `models/local-ocr/` 目录。
pub fn ocr(models_dir: &Path, image_bytes: &[u8]) -> Result<OcrOutput, String> {
    let img = decode_rgb(image_bytes)?;
    let (w, h) = img.dimensions();

    let det_path = models_dir.join("ocr_det.onnx");
    let rec_path = models_dir.join("ocr_rec.onnx");
    let dict_path = models_dir.join("ocr_dict.txt");

    let boxes = detect(&det_path, &img)?;
    let dict = dictionary(&dict_path)?;

    let mut lines = Vec::with_capacity(boxes.len());
    for text_box in boxes {
        let crop = crop_rotated(&img, &text_box.points);
        let (text, confidence) = recognize(&rec_path, dict, &crop)?;
        if text.trim().is_empty() {
            continue;
        }
        lines.push(TextLine {
            text_box,
            text,
            confidence,
        });
    }

    Ok(OcrOutput {
        width: w,
        height: h,
        lines,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 凸包去掉内部点() {
        let pts = vec![
            (0.0, 0.0),
            (4.0, 0.0),
            (4.0, 4.0),
            (0.0, 4.0),
            (2.0, 2.0), // 内部点
            (1.0, 1.0), // 内部点
        ];
        let hull = convex_hull(&pts);
        assert_eq!(hull.len(), 4);
        assert!(!hull.contains(&(2.0, 2.0)));
    }

    #[test]
    fn 凸包对共线与重复点稳健() {
        let pts = vec![(0.0, 0.0), (1.0, 0.0), (2.0, 0.0), (0.0, 0.0)];
        let hull = convex_hull(&pts);
        assert!(hull.len() <= 3);
        assert_eq!(convex_hull(&[]), Vec::<(f32, f32)>::new());
        assert_eq!(convex_hull(&[(1.0, 1.0)]), vec![(1.0, 1.0)]);
    }

    #[test]
    fn 轴对齐矩形的最小外接矩形角度为0() {
        let hull = convex_hull(&[(0.0, 0.0), (10.0, 0.0), (10.0, 4.0), (0.0, 4.0)]);
        let (rect, area) = min_area_rect(&hull).unwrap();
        assert!((area - 40.0).abs() < 1e-3, "area={area}");
        assert!(rect[2].abs() < 1e-3 || (rect[2] - std::f32::consts::PI).abs() < 1e-3, "angle={}", rect[2]);
        assert!((rect[0] - 5.0).abs() < 1e-3 && (rect[1] - 2.0).abs() < 1e-3);
    }

    #[test]
    fn unclip_把矩形等距外扩() {
        // 中心 (5,2)，宽 10 高 4，水平
        let quad = unclip_rect(&[5.0, 2.0, 1.0, 0.0, 10.0, 4.0], 1.5);
        let bbox = axis_bbox(&quad);
        // area=40, perimeter=28 → distance = 40*1.5/28 ≈ 2.1428
        let d = 40.0 * 1.5 / 28.0;
        assert!((bbox[0] - (0.0 - d)).abs() < 1e-3, "{bbox:?}");
        assert!((bbox[2] - (10.0 + d)).abs() < 1e-3, "{bbox:?}");
        assert!((bbox[1] - (0.0 - d)).abs() < 1e-3, "{bbox:?}");
        assert!((bbox[3] - (4.0 + d)).abs() < 1e-3, "{bbox:?}");
        // 角点顺序：左上 → 右上 → 右下 → 左下
        assert!(quad[0][0] < quad[1][0]);
        assert!(quad[0][1] < quad[3][1]);
    }

    #[test]
    fn 角点始终构成平行四边形且宽边较长() {
        // 任意旋转角都应满足：p2 = p0 + (p1-p0) + (p3-p0)，且宽边不短于高边
        for deg in [0.0f32, 30.0, 90.0, 135.0, 200.0, 315.0] {
            let a = deg.to_radians();
            let (ux, uy) = (a.cos(), a.sin());
            // 故意让「宽」比「高」短，测试 normalize_quad 会把它转过来
            let quad = unclip_rect(&[50.0, 40.0, ux, uy, 6.0, 20.0], 1.0);
            let q = normalize_quad(&quad);
            let d = |a: [f32; 2], b: [f32; 2]| ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2)).sqrt();
            let (w, h) = (d(q[0], q[1]), d(q[0], q[3]));
            assert!(w >= h - 1e-3, "deg={deg} 宽 {w} 应不短于高 {h}");
            for i in 0..2 {
                let expect = q[0][i] + (q[1][i] - q[0][i]) + (q[3][i] - q[0][i]);
                assert!((q[2][i] - expect).abs() < 1e-2, "deg={deg} 不是平行四边形");
            }
        }
    }

    #[test]
    fn 规范化只重排不移动点且幂等() {
        let input = [[10.0, 10.0], [30.0, 12.0], [31.0, 20.0], [11.0, 18.0]];
        let q = normalize_quad(&input);

        // 点集合不变（只是换了顺序）
        for p in input {
            assert!(q.iter().any(|c| (c[0] - p[0]).abs() < 1e-6 && (c[1] - p[1]).abs() < 1e-6));
        }
        // 幂等：再规范化一次结果不变
        let again = normalize_quad(&q);
        for i in 0..4 {
            assert!((again[i][0] - q[i][0]).abs() < 1e-6 && (again[i][1] - q[i][1]).abs() < 1e-6);
        }
        // 仍是平行四边形
        for i in 0..2 {
            let expect = q[0][i] + (q[1][i] - q[0][i]) + (q[3][i] - q[0][i]);
            assert!((q[2][i] - expect).abs() < 1e-3);
        }
    }

    #[test]
    fn 规范化后拉正裁剪方向正确() {
        // 竖排框：把「宽」方向换成竖直那条边
        let mut img = RgbImage::new(20, 40);
        for (x, y, p) in img.enumerate_pixels_mut() {
            *p = Rgb([x as u8 * 10, y as u8 * 5, 7]);
        }
        let vertical = [[2.0, 2.0], [6.0, 2.0], [6.0, 32.0], [2.0, 32.0]];
        let q = normalize_quad(&vertical);
        let crop = crop_rotated(&img, &q);
        // 规范化后宽边是长的那条 → 裁剪结果应为横向条带
        assert!(crop.width() >= crop.height(), "{}x{}", crop.width(), crop.height());
        assert_eq!(crop.get_pixel(0, 0)[2], 7);
    }

    #[test]
    fn 检测尺寸是32的倍数且不超过上限() {
        for (w, h) in [(640, 220), (1920, 1080), (33, 4000), (1, 1), (4000, 4000)] {
            let (dw, dh) = det_size(w, h);
            assert_eq!(dw % 32, 0, "{w}x{h} -> {dw}");
            assert_eq!(dh % 32, 0, "{w}x{h} -> {dh}");
            assert!(dw.max(dh) <= DET_MAX_SIDE + 32, "{w}x{h} -> {dw}x{dh}");
            assert!(dw >= 32 && dh >= 32);
        }
    }

    #[test]
    fn 概率图连通域产出正确的框() {
        let (mw, mh) = (64usize, 32usize);
        let mut prob = vec![0f32; mw * mh];
        // 一条水平文字带
        for y in 10..16 {
            for x in 8..40 {
                prob[y * mw + x] = 0.9;
            }
        }
        let boxes = boxes_from_prob_map(&prob, mw, mh, 1.0, 1.0);
        assert_eq!(boxes.len(), 1);
        let b = &boxes[0];
        assert!(b.bbox[0] <= 8.0 && b.bbox[2] >= 40.0, "{:?}", b.bbox);
        assert!(b.bbox[1] <= 10.0 && b.bbox[3] >= 16.0, "{:?}", b.bbox);
        assert!(b.score > 0.8);
    }

    #[test]
    fn 低于阈值的连通域被丢弃() {
        let (mw, mh) = (32usize, 32usize);
        let mut prob = vec![0f32; mw * mh];
        for y in 5..10 {
            for x in 5..10 {
                prob[y * mw + x] = 0.35; // 高于二值化阈值但分数低于 0.5
            }
        }
        assert!(boxes_from_prob_map(&prob, mw, mh, 1.0, 1.0).is_empty());
    }

    #[test]
    fn 太小的东西不当文字() {
        let (mw, mh) = (32usize, 32usize);
        let mut prob = vec![0f32; mw * mh];
        prob[5 * mw + 5] = 0.99;
        prob[5 * mw + 6] = 0.99;
        prob[6 * mw + 5] = 0.99;
        prob[6 * mw + 6] = 0.99;
        assert!(boxes_from_prob_map(&prob, mw, mh, 1.0, 1.0).is_empty());
    }

    #[test]
    fn ctc_解码跳过重复与_blank() {
        // 4 个时间步，3 类：0=blank，1='A'，2='B'
        let probs = vec![
            0.9, 0.05, 0.05, // blank
            0.1, 0.8, 0.1, // A
            0.1, 0.85, 0.05, // A（重复，跳过）
            0.05, 0.05, 0.9, // B
        ];
        let dict = vec!["#".to_string(), "A".to_string(), "B".to_string()];
        let (text, conf) = ctc_decode(&probs, 3, &dict);
        assert_eq!(text, "AB");
        assert!((conf - (0.8 + 0.9) / 2.0).abs() < 1e-5, "conf={conf}");
    }

    #[test]
    fn ctc_全_blank_得到空串且置信度为0() {
        let probs = vec![0.9, 0.05, 0.05, 0.95, 0.03, 0.02];
        let dict = vec!["#".to_string(), "A".to_string(), "B".to_string()];
        let (text, conf) = ctc_decode(&probs, 3, &dict);
        assert_eq!(text, "");
        assert_eq!(conf, 0.0);
    }

    #[test]
    fn 拉正裁剪保持内容() {
        let mut img = RgbImage::new(10, 10);
        for (x, y, p) in img.enumerate_pixels_mut() {
            *p = Rgb([x as u8 * 20, y as u8 * 20, 0]);
        }
        // 水平框：从 (2,2) 到 (8,6)
        let quad = [[2.0, 2.0], [8.0, 2.0], [8.0, 6.0], [2.0, 6.0]];
        let crop = crop_rotated(&img, &quad);
        assert_eq!(crop.dimensions(), (6, 4));
        // 左上角对应原图 (2,2)
        assert_eq!(crop.get_pixel(0, 0)[0], img.get_pixel(2, 2)[0]);
        // 右下角对应原图 (7,5)
        assert_eq!(crop.get_pixel(5, 3)[1], img.get_pixel(7, 5)[1]);
    }

    #[test]
    fn 拉正裁剪支持旋转框() {
        let mut img = RgbImage::new(20, 20);
        for (x, y, p) in img.enumerate_pixels_mut() {
            *p = Rgb([x as u8 * 10, y as u8 * 10, 128]);
        }
        // 竖直框（文字竖排）：宽 4 高 10
        let quad = [[2.0, 2.0], [6.0, 2.0], [6.0, 12.0], [2.0, 12.0]];
        let crop = crop_rotated(&img, &quad);
        assert_eq!(crop.dimensions(), (4, 10));
        assert_eq!(crop.get_pixel(0, 0)[2], 128);
    }
}
