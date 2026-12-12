//! 读取用户从文件管理器拖进来的本地图片文件。
//!
//! 背景：Tauri 默认在原生层接管文件拖放（wry 在 macOS 上覆写 `draggingEntered` /
//! `performDragOperation`，装了 handler 就不调用 super），WebView 收不到 DOM 的 drag / drop 事件，
//! 只会发出 `tauri://drag-drop` 事件并给出**文件路径**。所以桌面端的「拖入图片」必须走
//! 「原生事件 → 按路径读字节」这条路（web 模式没有这层拦截，走 DOM 事件即可）。
//!
//! 安全：只读、只认图片扩展名、单文件大小有上限、路径必须是普通文件（目录 / 不存在 / 超限都跳过并计数）。

use std::fs;
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde::Serialize;

/// 单个文件大小上限（256 MB）：拖进来一个巨大的视频 / 磁盘镜像不能把内存吃掉
pub const MAX_FILE_BYTES: u64 = 256 * 1024 * 1024;

/// 读出来的图片文件（字节以 base64 传给前端）
#[derive(Debug, Clone, Serialize)]
pub struct LocalImageFile {
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub bytes_base64: String,
}

/// 一次拖放的读取结果
#[derive(Debug, Clone, Default, Serialize)]
pub struct LocalImagesResult {
    /// 成功读出的图片
    pub files: Vec<LocalImageFile>,
    /// 被跳过的条目数（非图片 / 目录 / 不存在 / 超限 / 读失败）
    pub skipped: usize,
    /// 可读的失败原因（给用户看）
    pub errors: Vec<String>,
}

/// 按扩展名判断图片 mime（不引入额外依赖；不认识的扩展名一律不算图片）
pub fn mime_of(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        "heic" => "image/heic",
        "heif" => "image/heif",
        "tif" | "tiff" => "image/tiff",
        _ => return None,
    };
    Some(mime)
}

/// 读取一批路径里的图片；非图片与失败项跳过并计数，不让整批失败
pub fn read_images(paths: &[String]) -> LocalImagesResult {
    let mut out = LocalImagesResult::default();

    for raw in paths {
        let path = Path::new(raw);

        let Some(mime) = mime_of(path) else {
            out.skipped += 1;
            continue;
        };

        let meta = match fs::metadata(path) {
            Ok(meta) => meta,
            Err(e) => {
                out.skipped += 1;
                out.errors.push(format!("{}：{e}", display_name(path)));
                continue;
            }
        };
        if !meta.is_file() {
            out.skipped += 1;
            continue;
        }
        if meta.len() > MAX_FILE_BYTES {
            out.skipped += 1;
            out.errors.push(format!("{}：文件超过 256 MB，已跳过", display_name(path)));
            continue;
        }

        match fs::read(path) {
            Ok(bytes) => out.files.push(LocalImageFile {
                name: display_name(path),
                mime: mime.to_string(),
                size: bytes.len() as u64,
                bytes_base64: B64.encode(&bytes),
            }),
            Err(e) => {
                out.skipped += 1;
                out.errors.push(format!("{}：{e}", display_name(path)));
            }
        }
    }

    out
}

fn display_name(path: &Path) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("未命名文件")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("studio-localfiles-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    #[test]
    fn 扩展名映射到图片类型() {
        assert_eq!(mime_of(Path::new("/a/b/c.PNG")), Some("image/png"));
        assert_eq!(mime_of(Path::new("x.jpeg")), Some("image/jpeg"));
        assert_eq!(mime_of(Path::new("x.svg")), Some("image/svg+xml"));
        assert_eq!(mime_of(Path::new("x.tiff")), Some("image/tiff"));
        assert_eq!(mime_of(Path::new("x.txt")), None);
        assert_eq!(mime_of(Path::new("noext")), None);
    }

    #[test]
    fn 只读图片并跳过其它条目() {
        let dir = temp_dir("mix");
        let png = dir.join("a.png");
        let txt = dir.join("b.txt");
        fs::File::create(&png).unwrap().write_all(b"\x89PNG\r\n").unwrap();
        fs::File::create(&txt).unwrap().write_all(b"hello").unwrap();

        let result = read_images(&[
            png.to_string_lossy().to_string(),
            txt.to_string_lossy().to_string(),
            dir.join("missing.png").to_string_lossy().to_string(),
            dir.to_string_lossy().to_string(), // 目录
        ]);

        assert_eq!(result.files.len(), 1, "只应读出 1 张图片");
        assert_eq!(result.files[0].name, "a.png");
        assert_eq!(result.files[0].mime, "image/png");
        assert_eq!(result.files[0].size, 6);
        assert_eq!(B64.decode(&result.files[0].bytes_base64).unwrap(), b"\x89PNG\r\n");
        assert_eq!(result.skipped, 3, "txt + 不存在 + 目录 都应被跳过");
        assert_eq!(result.errors.len(), 1, "只有「不存在」需要给出原因");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn 空路径列表不报错() {
        let result = read_images(&[]);
        assert!(result.files.is_empty());
        assert_eq!(result.skipped, 0);
        assert!(result.errors.is_empty());
    }
}
