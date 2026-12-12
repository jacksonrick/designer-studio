//! 缓存与临时文件的统计 / 清理。
//!
//! 口径（设置 → 通用 → 缓存清理）：
//! - **缩略图缓存**：`cache/thumbs/` 下的全部文件；
//! - **临时文件**：`cache/tmp/` 下的全部文件，以及本地模型目录里未完成下载留下的 `*.part` 分片。
//!
//! 清理只删这两类，**不碰**素材库（`assets/`）、模型文件、技能包与数据库。

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::storage::Paths;

/// 缓存占用情况（对前端可见）
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct CacheInfo {
    /// 缩略图缓存字节数
    pub thumbs_bytes: u64,
    /// 缩略图缓存文件数
    pub thumbs_files: u64,
    /// 临时文件字节数（含未完成的模型下载分片）
    pub temp_bytes: u64,
    /// 临时文件数
    pub temp_files: u64,
    /// 合计字节数
    pub total_bytes: u64,
}

impl CacheInfo {
    fn finish(mut self) -> Self {
        self.total_bytes = self.thumbs_bytes + self.temp_bytes;
        self
    }
}

/// 缩略图缓存目录
pub fn thumbs_dir(paths: &Paths) -> PathBuf {
    paths.cache_dir.join("thumbs")
}

/// 临时文件目录
pub fn temp_dir(paths: &Paths) -> PathBuf {
    paths.cache_dir.join("tmp")
}

/// 递归统计目录里的普通文件（目录本身不计；不跟随符号链接）。
fn walk(dir: &Path, files: &mut u64, bytes: &mut u64) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            walk(&entry.path(), files, bytes);
        } else if meta.is_file() {
            *files += 1;
            *bytes += meta.len();
        }
    }
}

/// 统计 `models/` 下未完成下载的 `*.part` 分片（临时文件的一部分）。
fn walk_parts(dir: &Path, files: &mut u64, bytes: &mut u64) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            walk_parts(&path, files, bytes);
        } else if meta.is_file()
            && path.extension().and_then(|e| e.to_str()) == Some("part")
        {
            *files += 1;
            *bytes += meta.len();
        }
    }
}

/// 统计当前缓存占用（只读，不删除任何东西）。
pub fn measure(paths: &Paths) -> CacheInfo {
    let mut thumbs_files = 0;
    let mut thumbs_bytes = 0;
    walk(&thumbs_dir(paths), &mut thumbs_files, &mut thumbs_bytes);

    let mut temp_files = 0;
    let mut temp_bytes = 0;
    walk(&temp_dir(paths), &mut temp_files, &mut temp_bytes);
    walk_parts(&paths.models_dir, &mut temp_files, &mut temp_bytes);

    CacheInfo {
        thumbs_bytes,
        thumbs_files,
        temp_bytes,
        temp_files,
        total_bytes: 0,
    }
    .finish()
}

/// 清空缓存与临时文件，返回**释放掉**的占用（清理前的统计值）。
///
/// 目录本身保留（下次写入不需要重新创建）；删除失败时如实报错，不静默跳过。
pub fn clear(paths: &Paths) -> Result<CacheInfo, String> {
    let before = measure(paths);

    for dir in [thumbs_dir(paths), temp_dir(paths)] {
        if dir.exists() {
            fs::remove_dir_all(&dir)
                .map_err(|e| format!("清理缓存目录失败：{}（{e}）", dir.display()))?;
        }
        fs::create_dir_all(&dir)
            .map_err(|e| format!("重建缓存目录失败：{}（{e}）", dir.display()))?;
    }

    remove_parts(&paths.models_dir)?;

    Ok(before)
}

/// 删除 `models/` 下未完成下载的 `*.part` 分片（已下载完的模型文件不动）。
fn remove_parts(dir: &Path) -> Result<(), String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            remove_parts(&path)?;
        } else if meta.is_file()
            && path.extension().and_then(|e| e.to_str()) == Some("part")
        {
            fs::remove_file(&path)
                .map_err(|e| format!("删除临时分片失败：{}（{e}）", path.display()))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> Paths {
        let root = std::env::temp_dir().join(format!("studio-cache-{}", rand::random::<u32>()));
        let paths = Paths {
            db_file: root.join("studio.db"),
            assets_dir: root.join("assets"),
            models_dir: root.join("models"),
            skills_dir: root.join("skills"),
            catalog_dir: root.join("catalog"),
            cache_dir: root.join("cache"),
            master_key_file: root.join("master.key"),
            data_dir: root.clone(),
        };
        fs::create_dir_all(thumbs_dir(&paths)).expect("thumbs");
        fs::create_dir_all(temp_dir(&paths)).expect("tmp");
        fs::create_dir_all(paths.models_dir.join("lama")).expect("models");
        paths
    }

    #[test]
    fn empty_cache_measures_zero() {
        let paths = setup();
        assert_eq!(measure(&paths), CacheInfo::default());
        let _ = fs::remove_dir_all(&paths.data_dir);
    }

    #[test]
    fn measure_counts_thumbs_temp_and_parts() {
        let paths = setup();
        fs::write(thumbs_dir(&paths).join("a.png"), b"12345").expect("write");
        fs::create_dir_all(thumbs_dir(&paths).join("nested")).expect("mkdir");
        fs::write(thumbs_dir(&paths).join("nested").join("b.png"), b"12").expect("write");
        fs::write(temp_dir(&paths).join("t.bin"), b"123").expect("write");
        fs::write(paths.models_dir.join("lama").join("model.onnx.part"), b"1234")
            .expect("write");
        // 已下载完的模型文件不算临时文件
        fs::write(paths.models_dir.join("lama").join("model.onnx"), b"123456")
            .expect("write");

        let info = measure(&paths);
        assert_eq!(info.thumbs_files, 2);
        assert_eq!(info.thumbs_bytes, 7);
        assert_eq!(info.temp_files, 2);
        assert_eq!(info.temp_bytes, 7);
        assert_eq!(info.total_bytes, 14);

        let _ = fs::remove_dir_all(&paths.data_dir);
    }

    #[test]
    fn clear_frees_everything_but_keeps_models() {
        let paths = setup();
        fs::write(thumbs_dir(&paths).join("a.png"), b"12345").expect("write");
        fs::write(temp_dir(&paths).join("t.bin"), b"123").expect("write");
        fs::write(paths.models_dir.join("lama").join("model.onnx.part"), b"1234")
            .expect("write");
        let model = paths.models_dir.join("lama").join("model.onnx");
        fs::write(&model, b"123456").expect("write");

        let freed = clear(&paths).expect("clear");
        assert_eq!(freed.total_bytes, 12);

        assert_eq!(measure(&paths), CacheInfo::default(), "清理后应为空");
        assert!(thumbs_dir(&paths).is_dir(), "缓存目录保留");
        assert!(temp_dir(&paths).is_dir(), "临时目录保留");
        assert!(model.exists(), "已下载的模型文件不动");

        let _ = fs::remove_dir_all(&paths.data_dir);
    }
}
