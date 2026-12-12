//! 本地模型：清单、按需下载（SHA-256 校验）、状态查询。
//!
//! 原则（PRD §10）：
//! - 全部**按需下载**，首次使用某能力时才拉；首启不阻塞；
//! - 每个文件都**校验 SHA-256**，校验不过就删掉重下，绝不半成品入库；
//! - 变体当前统一走 CPU EP（不引 CUDA / CoreML / DirectML），保证「纯本地、无系统依赖」；
//! - 可删除，删除后能力回到「未安装」。
//!
//! 模型文件放在数据目录 `models/<模型 id>/<文件名>`，不进仓库。

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use sha2::{Digest, Sha256};

pub mod common;
pub mod lama;
pub mod matting;
pub mod ocr;
pub mod session;
pub mod upscale;

/* ============================================================
   平台变体
   ============================================================ */

pub struct PlatformVariant {
    pub os: &'static str,
    pub arch: &'static str,
    pub backend: &'static str,
}

/// 变体命名与前端 `models/catalog.ts` 的 `localVariants` 保持一致
pub const PLATFORM_VARIANTS: &[PlatformVariant] = &[
    PlatformVariant { os: "macos", arch: "arm64", backend: "cpu" },
    PlatformVariant { os: "macos", arch: "x64", backend: "cpu" },
    PlatformVariant { os: "windows", arch: "x64", backend: "cpu" },
    PlatformVariant { os: "linux", arch: "x64", backend: "cpu" },
];

/// 按当前编译目标探测应使用的变体。
pub fn detect_variant() -> &'static PlatformVariant {
    let os = match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        _ => "linux",
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        _ => "x64",
    };

    PLATFORM_VARIANTS
        .iter()
        .find(|v| v.os == os && v.arch == arch)
        .unwrap_or(&PLATFORM_VARIANTS[PLATFORM_VARIANTS.len() - 1])
}

/* ============================================================
   清单
   ============================================================ */

/// 一个模型由若干文件组成（OCR 需要 检测 + 识别 + 字典 三个文件）
#[derive(Debug)]
pub struct ModelFile {
    /// 落盘文件名（`models/<id>/` 下的实际名字）
    pub name: &'static str,
    /// 下载地址，按顺序尝试（第一个失败自动换下一个）
    pub urls: &'static [&'static str],
    /// 期望字节数（用于进度条与快速失败）
    pub bytes: u64,
    /// 期望 SHA-256（十六进制小写）
    pub sha256: &'static str,
}

#[derive(Debug)]
pub struct LocalModelSpec {
    pub id: &'static str,
    pub display_name: &'static str,
    pub purpose: &'static str,
    /// 上游与许可（设置页展示，用户有权知道模型从哪来）
    pub source: &'static str,
    pub license: &'static str,
    pub files: &'static [ModelFile],
}

impl LocalModelSpec {
    pub fn total_bytes(&self) -> u64 {
        self.files.iter().map(|f| f.bytes).sum()
    }

    pub fn approx_mb(&self) -> u32 {
        (self.total_bytes() / 1_000_000).max(1) as u32
    }
}

/// V1 本地模型清单。
///
/// 地址与 SHA-256 于 2026-12-06 实测（hf-mirror / GitHub Release 均可达）。
pub const LOCAL_MODELS: &[LocalModelSpec] = &[
    LocalModelSpec {
        id: "local-lama",
        display_name: "LaMa 消除",
        purpose: "智能消除 / 改文字擦除",
        source: "Carve/LaMa-ONNX",
        license: "Apache-2.0",
        files: &[ModelFile {
            name: "lama_fp32.onnx",
            urls: &[
                "https://hf-mirror.com/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx",
                "https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx",
            ],
            bytes: 208_044_816,
            sha256: "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6",
        }],
    },
    LocalModelSpec {
        id: "local-realesrgan",
        display_name: "Real-ESRGAN 高清化",
        purpose: "高清化 2× / 4×",
        source: "Samo629/real-esrgan-onnx（realesr-general-x4v3 动态尺寸修正版）",
        license: "BSD-3-Clause",
        files: &[ModelFile {
            name: "realesrgan.onnx",
            urls: &[
                "https://hf-mirror.com/Samo629/real-esrgan-onnx/resolve/main/realesr-general-x4v3-dynfix.onnx",
                "https://huggingface.co/Samo629/real-esrgan-onnx/resolve/main/realesr-general-x4v3-dynfix.onnx",
            ],
            bytes: 4_866_429,
            sha256: "a526e5038461585b29231de194a0cc9883181a491360082f3df4c114f4d4c6ec",
        }],
    },
    LocalModelSpec {
        id: "local-birefnet",
        display_name: "BiRefNet 抠图",
        purpose: "抠图 / 主体提取",
        source: "onnx-community/BiRefNet_lite-ONNX（BiRefNet lite）",
        license: "MIT",
        files: &[ModelFile {
            name: "birefnet.onnx",
            urls: &[
                "https://hf-mirror.com/onnx-community/BiRefNet_lite-ONNX/resolve/main/onnx/model.onnx",
                "https://huggingface.co/onnx-community/BiRefNet_lite-ONNX/resolve/main/onnx/model.onnx",
            ],
            bytes: 224_005_088,
            sha256: "5600024376f572a557870a5eb0afb1e5961636bef4e1e22132025467d0f03333",
        }],
    },
    LocalModelSpec {
        id: "local-ocr",
        display_name: "PP-OCRv5 文字检测 + 识别",
        purpose: "文字检测与识别（改文字轨道 B）",
        source: "xberg-io/paddleocr-onnx-models（PP-OCRv5 server）",
        license: "Apache-2.0",
        files: &[
            ModelFile {
                name: "ocr_det.onnx",
                urls: &[
                    "https://hf-mirror.com/xberg-io/paddleocr-onnx-models/resolve/main/PP-OCRv5_server_det_infer.onnx",
                    "https://huggingface.co/xberg-io/paddleocr-onnx-models/resolve/main/PP-OCRv5_server_det_infer.onnx",
                ],
                bytes: 88_118_768,
                sha256: "127edf0182bb3d218ad59476377b02ca90296cfb4cc85df55042d671a3e53aeb",
            },
            ModelFile {
                name: "ocr_rec.onnx",
                urls: &[
                    "https://hf-mirror.com/xberg-io/paddleocr-onnx-models/resolve/main/rec/chinese/model.onnx",
                    "https://huggingface.co/xberg-io/paddleocr-onnx-models/resolve/main/rec/chinese/model.onnx",
                ],
                bytes: 84_468_836,
                sha256: "26fa4f47060f58e25962b9af6beaee05c8182b90e026c4ecc6db165d9dfdc38a",
            },
            ModelFile {
                name: "ocr_dict.txt",
                urls: &[
                    "https://hf-mirror.com/xberg-io/paddleocr-onnx-models/resolve/main/rec/chinese/dict.txt",
                    "https://huggingface.co/xberg-io/paddleocr-onnx-models/resolve/main/rec/chinese/dict.txt",
                ],
                bytes: 74_016,
                sha256: "d4f1e80e20cf72770b2fff3e825cd7fb5909bac4784677e307307b2fbdde4304",
            },
        ],
    },
];

pub fn find_model(id: &str) -> Option<&'static LocalModelSpec> {
    LOCAL_MODELS.iter().find(|m| m.id == id)
}

pub fn model_dir(models_root: &Path, id: &str) -> PathBuf {
    models_root.join(id)
}

pub fn file_path(models_root: &Path, id: &str, name: &str) -> PathBuf {
    model_dir(models_root, id).join(name)
}

fn file_ok(models_root: &Path, id: &str, file: &ModelFile) -> bool {
    fs::metadata(file_path(models_root, id, file.name))
        .map(|m| m.len() == file.bytes)
        .unwrap_or(false)
}

/// 模型是否完整可用（每个文件都在且大小匹配）
pub fn is_installed(models_root: &Path, spec: &LocalModelSpec) -> bool {
    spec.files.iter().all(|f| file_ok(models_root, spec.id, f))
}

/// 已占用字节（用于设置页展示）
pub fn installed_bytes(models_root: &Path, spec: &LocalModelSpec) -> u64 {
    spec.files
        .iter()
        .filter(|f| file_ok(models_root, spec.id, f))
        .map(|f| f.bytes)
        .sum()
}

/* ============================================================
   状态（给前端）
   ============================================================ */

#[derive(Serialize)]
pub struct LocalModelStatus {
    pub id: &'static str,
    pub display_name: &'static str,
    pub purpose: &'static str,
    pub source: &'static str,
    pub license: &'static str,
    pub approx_mb: u32,
    pub variant: &'static str,
    pub installed: bool,
    pub installed_bytes: u64,
    /// 缺哪些文件（未安装时给用户看）
    pub missing: Vec<&'static str>,
}

pub fn status_of(models_root: &Path, spec: &LocalModelSpec) -> LocalModelStatus {
    let variant = detect_variant();
    let missing: Vec<&'static str> = spec
        .files
        .iter()
        .filter(|f| !file_ok(models_root, spec.id, f))
        .map(|f| f.name)
        .collect();

    LocalModelStatus {
        id: spec.id,
        display_name: spec.display_name,
        purpose: spec.purpose,
        source: spec.source,
        license: spec.license,
        approx_mb: spec.approx_mb(),
        variant: variant.backend,
        installed: missing.is_empty(),
        installed_bytes: installed_bytes(models_root, spec),
        missing,
    }
}

pub fn status_all(models_root: &Path) -> Vec<LocalModelStatus> {
    LOCAL_MODELS.iter().map(|m| status_of(models_root, m)).collect()
}

/* ============================================================
   下载
   ============================================================ */

/// 下载进度回调：`(文件名, 已下载, 总字节)`
pub type ProgressFn<'a> = &'a (dyn Fn(&str, u64, u64) + Send + Sync);

/// 取消标记表：模型 id → 是否已请求取消
fn cancel_flags() -> &'static std::sync::Mutex<HashMap<String, Arc<AtomicBool>>> {
    static FLAGS: std::sync::OnceLock<std::sync::Mutex<HashMap<String, Arc<AtomicBool>>>> =
        std::sync::OnceLock::new();
    FLAGS.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

pub fn begin_download(id: &str) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = cancel_flags().lock() {
        map.insert(id.to_string(), flag.clone());
    }
    flag
}

pub fn cancel_download(id: &str) {
    if let Ok(map) = cancel_flags().lock()
        && let Some(flag) = map.get(id)
    {
        flag.store(true, Ordering::SeqCst);
    }
}

fn clear_download(id: &str) {
    if let Ok(mut map) = cancel_flags().lock() {
        map.remove(id);
    }
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

/// 原子替换：`part` → 正式文件。
///
/// 2026-12-09 Windows 适配：Unix 的 `rename` 会**覆盖**已存在的目标，Windows 的**直接报错**
/// （旧文件大小不对时不会先被删掉），而且刚写完的大文件常被杀毒软件 / 索引器短暂占用。
/// 所以：先删旧文件 → 失败按 80ms 递增重试 5 次。
async fn replace_file(from: &Path, to: &Path) -> Result<(), String> {
    if to.exists() {
        let _ = fs::remove_file(to);
    }
    let mut last = String::from("未知错误");
    for attempt in 0..5u64 {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = e.to_string();
                if to.exists() {
                    let _ = fs::remove_file(to);
                }
                tokio::time::sleep(std::time::Duration::from_millis(80 * (attempt + 1))).await;
            }
        }
    }
    Err(format!("移动模型文件失败：{last}"))
}

/// 下载单个文件：流式写入 `.part` → 校验 SHA-256 与大小 → 原子改名。
///
/// 任何一个地址失败都会换下一个；全部失败才报错。
pub async fn download_file(
    client: &reqwest::Client,
    models_root: &Path,
    spec: &LocalModelSpec,
    file: &ModelFile,
    cancel: &AtomicBool,
    on_progress: ProgressFn<'_>,
) -> Result<(), String> {
    let dir = model_dir(models_root, spec.id);
    fs::create_dir_all(&dir).map_err(|e| format!("创建模型目录失败：{e}"))?;

    let final_path = dir.join(file.name);
    // 已存在且大小正确 → 直接认为完成（不重复下载）
    if file_ok(models_root, spec.id, file) {
        on_progress(file.name, file.bytes, file.bytes);
        return Ok(());
    }

    let part_path = dir.join(format!("{}.part", file.name));
    let mut last_err = String::from("没有可用的下载地址");

    for url in file.urls {
        if cancel.load(Ordering::SeqCst) {
            let _ = fs::remove_file(&part_path);
            return Err("已取消下载".to_string());
        }

        let resp = match client.get(*url).send().await {
            Ok(r) => r,
            Err(e) => {
                last_err = format!("{url} → {e}");
                continue;
            }
        };
        if !resp.status().is_success() {
            last_err = format!("{url} → HTTP {}", resp.status().as_u16());
            continue;
        }

        let total = resp.content_length().unwrap_or(file.bytes);
        let mut out = match fs::File::create(&part_path) {
            Ok(f) => f,
            Err(e) => return Err(format!("创建临时文件失败：{e}")),
        };
        let mut hasher = Sha256::new();
        let mut done: u64 = 0;
        let mut resp = resp;
        let mut failed: Option<String> = None;

        loop {
            if cancel.load(Ordering::SeqCst) {
                drop(out);
                let _ = fs::remove_file(&part_path);
                return Err("已取消下载".to_string());
            }
            let chunk = match resp.chunk().await {
                Ok(Some(c)) => c,
                Ok(None) => break,
                Err(e) => {
                    failed = Some(format!("{url} → {e}"));
                    break;
                }
            };
            hasher.update(&chunk);
            if let Err(e) = out.write_all(&chunk) {
                return Err(format!("写入失败：{e}"));
            }
            done += chunk.len() as u64;
            on_progress(file.name, done, total.max(done));
        }

        if let Some(err) = failed {
            drop(out);
            let _ = fs::remove_file(&part_path);
            last_err = err;
            continue;
        }
        if let Err(e) = out.flush() {
            return Err(format!("写入失败：{e}"));
        }
        drop(out);

        if done != file.bytes {
            let _ = fs::remove_file(&part_path);
            last_err = format!("{url} → 大小不符（期望 {}，实际 {done}）", file.bytes);
            continue;
        }

        let digest = hex_lower(&hasher.finalize());
        if !file.sha256.eq_ignore_ascii_case("PENDING") && digest != file.sha256 {
            let _ = fs::remove_file(&part_path);
            last_err = format!(
                "{url} → SHA-256 校验失败（期望 {}，实际 {digest}）",
                file.sha256
            );
            continue;
        }

        replace_file(&part_path, &final_path).await?;
        on_progress(file.name, file.bytes, file.bytes);
        return Ok(());
    }

    let _ = fs::remove_file(&part_path);
    Err(format!("下载 {} 失败：{last_err}", file.name))
}

/// 下载整个模型（按文件顺序）。已完整的文件会跳过。
pub async fn install_model(
    client: &reqwest::Client,
    models_root: &Path,
    spec: &'static LocalModelSpec,
    cancel: &AtomicBool,
    on_progress: ProgressFn<'_>,
) -> Result<(), String> {
    for file in spec.files {
        download_file(client, models_root, spec, file, cancel, on_progress).await?;
    }
    clear_download(spec.id);
    Ok(())
}

/// 删除模型目录（含未完成的 `.part`）
pub fn remove_model(models_root: &Path, spec: &LocalModelSpec) -> Result<u64, String> {
    let dir = model_dir(models_root, spec.id);
    if !dir.exists() {
        return Ok(0);
    }
    let freed = dir_size(&dir);
    session::drop_sessions_for(spec.id);
    // Windows 上模型文件可能被杀毒软件 / 索引器占用：重试几次再放弃，错误要说人话
    let mut last = String::new();
    for attempt in 0..5u64 {
        match fs::remove_dir_all(&dir) {
            Ok(()) => return Ok(freed),
            Err(e) => {
                last = e.to_string();
                std::thread::sleep(std::time::Duration::from_millis(120 * (attempt + 1)));
            }
        }
    }
    Err(format!(
        "删除模型目录失败（文件可能被杀毒软件或索引器占用，请稍后重试）：{last}"
    ))
}

fn dir_size(dir: &Path) -> u64 {
    let mut total = 0;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            match entry.metadata() {
                Ok(m) if m.is_dir() => total += dir_size(&entry.path()),
                Ok(m) => total += m.len(),
                Err(_) => {}
            }
        }
    }
    total
}

/// 推理前确保模型已安装；未安装给出可读提示（**不自动下载**，避免意外拉几百 MB）
pub fn require_installed(models_root: &Path, id: &str) -> Result<&'static LocalModelSpec, String> {
    let spec = find_model(id).ok_or_else(|| format!("未知本地模型：{id}"))?;
    if !is_installed(models_root, spec) {
        let missing: Vec<&str> = spec
            .files
            .iter()
            .filter(|f| !file_ok(models_root, spec.id, f))
            .map(|f| f.name)
            .collect();
        return Err(format!(
            "本地模型「{}」未安装（缺 {}）。到「设置 → 模型 → 本地模型」下载后重试。",
            spec.display_name,
            missing.join("、")
        ));
    }
    Ok(spec)
}

/* ============================================================
   测试
   ============================================================ */

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "studio-inference-{tag}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn 清单完整且每个模型至少一个文件() {
        assert!(!LOCAL_MODELS.is_empty());
        for m in LOCAL_MODELS {
            assert!(!m.files.is_empty(), "{} 没有文件", m.id);
            assert!(!m.display_name.is_empty());
            assert!(!m.license.is_empty());
            assert!(!m.source.is_empty());
            for f in m.files {
                assert!(f.bytes > 0, "{}/{} 字节数未填", m.id, f.name);
                assert!(!f.urls.is_empty(), "{}/{} 没有下载地址", m.id, f.name);
                for u in f.urls {
                    assert!(
                        u.starts_with("https://"),
                        "{}/{} 地址必须是 https",
                        m.id,
                        f.name
                    );
                }
            }
        }
    }

    #[test]
    fn 变体探测命中当前平台() {
        let v = detect_variant();
        let expected = match std::env::consts::OS {
            "macos" => "macos",
            "windows" => "windows",
            _ => "linux",
        };
        assert_eq!(v.os, expected);
    }

    #[test]
    fn 未安装时状态列出缺失文件() {
        let root = temp_root("missing");
        let spec = find_model("local-ocr").unwrap();
        let status = status_of(&root, spec);
        assert!(!status.installed);
        assert_eq!(status.missing.len(), spec.files.len());
        assert_eq!(status.installed_bytes, 0);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn 文件齐全且大小正确才算已安装() {
        let root = temp_root("installed");
        let spec = find_model("local-lama").unwrap();
        let dir = model_dir(&root, spec.id);
        fs::create_dir_all(&dir).unwrap();

        // 大小不对 → 未安装
        fs::write(dir.join("lama_fp32.onnx"), b"short").unwrap();
        assert!(!is_installed(&root, spec));

        // 补到正确大小 → 已安装
        let f = fs::File::create(dir.join("lama_fp32.onnx")).unwrap();
        f.set_len(spec.files[0].bytes).unwrap();
        assert!(is_installed(&root, spec));
        assert!(status_of(&root, spec).installed);

        let freed = remove_model(&root, spec).unwrap();
        assert_eq!(freed, spec.files[0].bytes);
        assert!(!is_installed(&root, spec));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn 未安装时推理前置检查给出可读错误() {
        let root = temp_root("require");
        let err = require_installed(&root, "local-lama").unwrap_err();
        assert!(err.contains("未安装"), "{err}");
        assert!(err.contains("本地模型"), "{err}");
        assert!(require_installed(&root, "local-nope").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn 十六进制摘要为小写定长() {
        let mut h = Sha256::new();
        h.update(b"abc");
        let hex = hex_lower(&h.finalize());
        assert_eq!(hex.len(), 64);
        assert!(hex.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert_eq!(
            hex,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}

/* ============================================================
   真实模型端到端（默认忽略）
   ============================================================ */

/// 用真实模型文件跑一遍四个能力。
///
/// ```bash
/// STUDIO_TEST_MODELS=/path/to/models \
/// STUDIO_TEST_IMAGE=/path/to/input.png \
/// STUDIO_TEST_MASK=/path/to/mask.png \
///   cargo test --lib inference::live -- --ignored --nocapture
/// ```
///
/// `STUDIO_TEST_MODELS` 目录结构与运行时一致：`<模型 id>/<文件名>`。
#[cfg(test)]
mod live {
    use super::*;
    use std::path::PathBuf;

    fn root() -> Option<PathBuf> {
        std::env::var("STUDIO_TEST_MODELS").ok().map(PathBuf::from)
    }

    fn bytes(var: &str) -> Option<Vec<u8>> {
        std::env::var(var).ok().and_then(|p| std::fs::read(p).ok())
    }

    #[test]
    #[ignore = "需要真实模型文件（STUDIO_TEST_MODELS）"]
    fn 四个本地能力端到端可用() {
        let Some(root) = root() else {
            eprintln!("跳过：未设置 STUDIO_TEST_MODELS");
            return;
        };
        let Some(image) = bytes("STUDIO_TEST_IMAGE") else {
            eprintln!("跳过：未设置 STUDIO_TEST_IMAGE");
            return;
        };
        let Some(mask) = bytes("STUDIO_TEST_MASK") else {
            eprintln!("跳过：未设置 STUDIO_TEST_MASK");
            return;
        };

        for spec in LOCAL_MODELS {
            assert!(
                is_installed(&root, spec),
                "{} 未就绪（缺 {:?}）",
                spec.id,
                spec.files.iter().map(|f| f.name).collect::<Vec<_>>()
            );
        }

        /* 1) 消除 */
        let out = lama::inpaint(
            &file_path(&root, "local-lama", "lama_fp32.onnx"),
            &image,
            &mask,
        )
        .expect("消除失败");
        println!("[inpaint] {}x{} covered={:.4} note={:?}", out.width, out.height, out.covered, out.note);
        assert!(out.covered > 0.0, "蒙版覆盖应为正");
        let before = image::load_from_memory(&image).unwrap().to_rgb8();
        let after = image::load_from_memory(&out.png).unwrap().to_rgb8();
        assert_eq!(before.dimensions(), after.dimensions());
        // 蒙版内必须发生变化
        let mut changed = 0u32;
        let m = image::load_from_memory(&mask).unwrap().to_luma8();
        for (x, y, p) in m.enumerate_pixels() {
            if p[0] > 200 && before.get_pixel(x, y) != after.get_pixel(x, y) {
                changed += 1;
            }
        }
        assert!(changed > 100, "蒙版内像素应被改写，实际只改了 {changed} 个");

        /* 2) 高清化 */
        for scale in [2u32, 4] {
            let up = upscale::upscale(
                &file_path(&root, "local-realesrgan", "realesrgan.onnx"),
                &image,
                scale,
            )
            .expect("高清化失败");
            println!("[upscale x{scale}] {}x{} tiles={} note={:?}", up.width, up.height, up.tiles, up.note);
            assert_eq!(up.width, out.width * scale);
            assert_eq!(up.height, out.height * scale);
        }

        /* 3) 抠图 */
        let cut = matting::matting(
            &file_path(&root, "local-birefnet", "birefnet.onnx"),
            &image,
        )
        .expect("抠图失败");
        println!("[matting] {}x{} foreground={:.4}", cut.width, cut.height, cut.foreground);
        let rgba = image::load_from_memory(&cut.png).unwrap().to_rgba8();
        let (mut opaque, mut clear) = (0u32, 0u32);
        for p in rgba.pixels() {
            if p[3] > 200 {
                opaque += 1;
            } else if p[3] < 50 {
                clear += 1;
            }
        }
        assert!(opaque > 0 && clear > 0, "抠图应同时产出前景与透明区域");
        assert!(cut.foreground > 0.0 && cut.foreground < 1.0);

        /* 4) OCR */
        let text = ocr::ocr(&model_dir(&root, "local-ocr"), &image).expect("OCR 失败");
        println!("[ocr] {} 行", text.lines.len());
        for line in &text.lines {
            println!(
                "   {:?} conf={:.3} bbox={:?} angle={:.3}",
                line.text, line.confidence, line.text_box.bbox, line.text_box.angle
            );
            println!("      quad={:?}", line.text_box.points);
        }
        if let Ok(dir) = std::env::var("STUDIO_TEST_DUMP") {
            let img = crate::inference::common::decode_rgb(&image).unwrap();
            for (i, line) in text.lines.iter().enumerate() {
                let crop = crate::inference::ocr::crop_rotated(&img, &line.text_box.points);
                let _ = crop.save(format!("{dir}/crop_{i}.png"));
            }
            let _ = std::fs::write(format!("{dir}/inpaint.png"), &out.png);
            let _ = std::fs::write(format!("{dir}/matting.png"), &cut.png);
        }
        assert!(!text.lines.is_empty(), "应检测到文字");
        let joined: String = text.lines.iter().map(|l| l.text.as_str()).collect();
        assert!(
            joined.to_lowercase().contains("hello") || joined.to_lowercase().contains("studio"),
            "识别结果里应包含 Hello Studio，实际：{joined}"
        );
    }
}
