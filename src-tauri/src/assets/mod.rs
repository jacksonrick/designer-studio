//! 内容寻址资产库。
//!
//! - 写入时按 **blake3** 计算内容哈希，路径为 `assets/ab/cd/<hash>`（前两位两级分片）；
//! - 相同内容只存一份（去重），数据库只记录 hash → mime / 字节数 / 创建时间；
//! - 读取时按 hash 还原字节与 mime，供前端显示或作为模型输入。
//!
//! 安全：只接受前端传来的字节，不接受任意路径；hash 必须是 64 位十六进制。

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, params};

use crate::storage;

/// hash 长度（blake3 十六进制）
pub const HASH_LEN: usize = 64;

/// 资产元信息（对前端可见）
#[derive(Debug, Clone, serde::Serialize)]
pub struct AssetInfo {
    pub hash: String,
    pub mime: String,
    pub bytes: u64,
    /// 导入时的原始文件名（模型产物 / 未提供时为空）
    pub name: Option<String>,
    /// 是否已存在（去重命中）
    pub existed: bool,
}

/// 资产内容（对前端可见，字节以 base64 传输）
#[derive(Debug, Clone, serde::Serialize)]
pub struct AssetPayload {
    pub hash: String,
    pub mime: String,
    pub bytes_base64: String,
}

/// 缩略图（对前端可见）：字节以 base64 传输。
///
/// `width` / `height` 只给前端算**宽高比**用（首次生成时取原图尺寸，命中缓存时取缩略图尺寸，
/// 两者比例一致）；无法解码时为 0，前端按 1:1 兜底。
#[derive(Debug, Clone, serde::Serialize)]
pub struct ThumbPayload {
    pub hash: String,
    pub mime: String,
    pub bytes_base64: String,
    /// 原图宽 / 高（像素）；解码失败时为 0
    pub width: u32,
    pub height: u32,
}

/// 导出结果（对前端可见）
#[derive(Debug, Clone, serde::Serialize)]
pub struct ExportResult {
    /// 实际落盘的绝对路径
    pub path: String,
    /// 写入的字节数
    pub bytes: u64,
}

pub fn is_valid_hash(hash: &str) -> bool {
    hash.len() == HASH_LEN && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

/// 计算内容哈希（纯函数，便于测试）
pub fn content_hash(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

/// 资产文件的绝对路径（基于数据根目录 + 分片相对路径）
pub fn asset_file(data_dir: &Path, hash: &str) -> Option<PathBuf> {
    if !is_valid_hash(hash) {
        return None;
    }
    let rel = storage::asset_rel_path(hash)?;
    Some(data_dir.join(rel))
}

/// 写入资产：已存在则不重复落盘。
///
/// `name` 是导入时的原始文件名（可为空）；同内容再次导入时，提供了新名字就更新。
pub fn put(
    conn: &Connection,
    data_dir: &Path,
    bytes: &[u8],
    mime: &str,
    name: Option<&str>,
) -> Result<AssetInfo, String> {
    put_with(conn, data_dir, bytes, mime, name, false)
}

/// 同 `put`，但可以标记为**中间产物**（`internal = true`）。
///
/// 中间产物 = 手绘草图、涂抹蒙版、圈注标注层这类「过程图」：节点照常能读、能继续编辑，
/// 但**不出现在素材库**（列表 / 计数 / 孤儿筛选都跳过）。2026-12-08 用户要求。
pub fn put_with(
    conn: &Connection,
    data_dir: &Path,
    bytes: &[u8],
    mime: &str,
    name: Option<&str>,
    internal: bool,
) -> Result<AssetInfo, String> {
    let mime = mime.trim();
    if mime.is_empty() {
        return Err("资产缺少 mime 类型".to_string());
    }
    let name = name.map(str::trim).filter(|n| !n.is_empty()).map(|n| {
        // 文件名只用于展示：去掉路径分隔符并限长，避免把奇怪字符带进界面
        let cleaned: String = n
            .chars()
            .filter(|c| !matches!(c, '/' | '\\' | '\u{0}'))
            .take(200)
            .collect();
        cleaned
    });

    let hash = content_hash(bytes);
    let file = asset_file(data_dir, &hash).ok_or_else(|| "资产哈希非法".to_string())?;
    let existed = file.exists();

    if !existed {
        if let Some(parent) = file.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建资产目录失败：{e}"))?;
        }
        fs::write(&file, bytes).map_err(|e| format!("写入资产失败：{e}"))?;
    }

    conn.execute(
        "INSERT INTO assets (hash, mime, bytes, name, created_at, internal)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(hash) DO UPDATE SET
            mime = excluded.mime,
            name = COALESCE(excluded.name, assets.name),
            internal = excluded.internal",
        params![
            hash,
            mime,
            bytes.len() as i64,
            name,
            storage::now_ms(),
            if internal { 1 } else { 0 }
        ],
    )
    .map_err(|e| format!("记录资产失败：{e}"))?;

    Ok(AssetInfo {
        hash,
        mime: mime.to_string(),
        bytes: bytes.len() as u64,
        name,
        existed,
    })
}

/// 读取资产：数据库取 mime，文件取字节。
pub fn get(conn: &Connection, data_dir: &Path, hash: &str) -> Result<AssetPayload, String> {
    if !is_valid_hash(hash) {
        return Err("资产哈希非法".to_string());
    }

    let mime: String = conn
        .query_row("SELECT mime FROM assets WHERE hash = ?1", params![hash], |row| {
            row.get(0)
        })
        .map_err(|_| "资产不存在".to_string())?;

    let file = asset_file(data_dir, hash).ok_or_else(|| "资产哈希非法".to_string())?;
    let bytes = fs::read(&file).map_err(|e| format!("读取资产失败：{e}"))?;

    use base64::Engine;
    Ok(AssetPayload {
        hash: hash.to_string(),
        mime,
        bytes_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
    })
}

/// 只取元信息（不读文件内容）
pub fn info(conn: &Connection, hash: &str) -> Result<AssetInfo, String> {
    if !is_valid_hash(hash) {
        return Err("资产哈希非法".to_string());
    }
    conn.query_row(
        "SELECT mime, bytes, name FROM assets WHERE hash = ?1",
        params![hash],
        |row| {
            Ok(AssetInfo {
                hash: hash.to_string(),
                mime: row.get(0)?,
                bytes: row.get::<_, i64>(1)? as u64,
                name: row.get(2)?,
                existed: true,
            })
        },
    )
    .map_err(|_| "资产不存在".to_string())
}

/// 一次性回填：把**已经存在**的中间产物标成 `internal`（不进素材库）。
///
/// - 手绘草图：写入时带名字「手绘参考图.png」；
/// - 涂抹蒙版 / 圈注标注层：各项目 graph 里 `nodes[].data.paint.assetHash`。
///
/// 只加标记、不删文件，节点照常能读；识别不到的（老版本没把蒙版挂在节点上的）保持原样。
pub fn backfill_internal(conn: &Connection) -> Result<usize, String> {
    let mut marked = conn
        .execute(
            "UPDATE assets SET internal = 1 WHERE internal = 0 AND name = '手绘参考图.png'",
            [],
        )
        .map_err(|e| format!("标记手绘资产失败：{e}"))?;

    let mut stmt = conn
        .prepare("SELECT graph FROM projects")
        .map_err(|e| format!("读取项目失败：{e}"))?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| format!("读取项目失败：{e}"))?;

    let mut hashes: HashSet<String> = HashSet::new();
    for r in rows {
        let graph = r.map_err(|e| format!("读取项目失败：{e}"))?;
        hashes.extend(collect_paint_hashes(&graph));
    }

    for hash in hashes {
        marked += conn
            .execute(
                "UPDATE assets SET internal = 1 WHERE internal = 0 AND hash = ?1",
                params![hash],
            )
            .map_err(|e| format!("标记蒙版资产失败：{e}"))?;
    }
    Ok(marked)
}

/// 把一批**已存在**的资产标成中间产物（`internal = 1`，不进素材库）。
///
/// 只加标记、不删文件：节点照常能读、能继续编辑；素材库列表 / 计数 / 孤儿筛选都跳过。
/// 图层文字分离的产物（底图 + 各图层 + 重绘前后版本）走这里（2026-12-08 用户要求：分离的图层不进素材库）。
pub fn mark_internal(conn: &Connection, hashes: &[String]) -> Result<usize, String> {
    let mut marked = 0usize;
    for hash in hashes {
        let hash = hash.trim();
        if hash.is_empty() || !is_valid_hash(hash) {
            continue;
        }
        marked += conn
            .execute(
                "UPDATE assets SET internal = 1 WHERE internal = 0 AND hash = ?1",
                params![hash],
            )
            .map_err(|e| format!("标记中间产物失败：{e}"))?;
    }
    Ok(marked)
}

/// 一次性回填：把**已经存在**的图层资产标成 `internal`（不进素材库）。
///
/// 图层组节点上的 `data.baseHash` 与 `data.layers[].assetHash / previousHash`（重绘前后两版）。
/// 只加标记、不删文件；识别不到的保持原样。
pub fn backfill_layer_internal(conn: &Connection) -> Result<usize, String> {
    let mut stmt = conn
        .prepare("SELECT graph FROM projects")
        .map_err(|e| format!("读取项目失败：{e}"))?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| format!("读取项目失败：{e}"))?;

    let mut hashes: HashSet<String> = HashSet::new();
    for r in rows {
        let graph = r.map_err(|e| format!("读取项目失败：{e}"))?;
        hashes.extend(collect_layer_hashes(&graph));
    }
    let list: Vec<String> = hashes.into_iter().collect();
    mark_internal(conn, &list)
}

/// graph JSON 里图层组的全部资产：`nodes[].data.baseHash` + `nodes[].data.layers[].assetHash / previousHash`
pub fn collect_layer_hashes(graph: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let Ok(value) = serde_json::from_str::<serde_json::Value>(graph) else {
        return out;
    };
    let Some(nodes) = value.get("nodes").and_then(|n| n.as_array()) else {
        return out;
    };
    let mut push = |raw: Option<&str>| {
        let Some(hash) = raw else { return };
        let hash = hash.trim();
        if hash.is_empty() || !is_valid_hash(hash) || out.iter().any(|h| h == hash) {
            return;
        }
        out.push(hash.to_string());
    };
    for node in nodes {
        let Some(data) = node.get("data") else { continue };
        push(data.get("baseHash").and_then(|h| h.as_str()));
        let Some(layers) = data.get("layers").and_then(|l| l.as_array()) else {
            continue;
        };
        for layer in layers {
            push(layer.get("assetHash").and_then(|h| h.as_str()));
            push(layer.get("previousHash").and_then(|h| h.as_str()));
        }
    }
    out
}

/// graph JSON 里所有 `nodes[].data.paint.assetHash`（涂抹蒙版 / 圈注标注层）
pub fn collect_paint_hashes(graph: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let Ok(value) = serde_json::from_str::<serde_json::Value>(graph) else {
        return out;
    };
    let Some(nodes) = value.get("nodes").and_then(|n| n.as_array()) else {
        return out;
    };
    for node in nodes {
        let Some(hash) = node
            .get("data")
            .and_then(|d| d.get("paint"))
            .and_then(|p| p.get("assetHash"))
            .and_then(|h| h.as_str())
        else {
            continue;
        };
        let hash = hash.trim();
        if hash.is_empty() || !is_valid_hash(hash) || out.iter().any(|h| h == hash) {
            continue;
        }
        out.push(hash.to_string());
    }
    out
}

/// 素材元信息列表（素材库用；按创建时间倒序，不读文件内容）
pub fn list(conn: &Connection, limit: i64, offset: i64) -> Result<Vec<AssetInfo>, String> {
    let limit = limit.clamp(1, 2000);
    let offset = offset.max(0);
    let mut stmt = conn
        .prepare(
            "SELECT hash, mime, bytes, name FROM assets WHERE internal = 0
             ORDER BY created_at DESC, rowid DESC LIMIT ?1 OFFSET ?2",
        )
        .map_err(|e| format!("读取素材列表失败：{e}"))?;

    let rows = stmt
        .query_map(params![limit, offset], |row| {
            Ok(AssetInfo {
                hash: row.get(0)?,
                mime: row.get(1)?,
                bytes: row.get::<_, i64>(2)? as u64,
                name: row.get(3)?,
                existed: true,
            })
        })
        .map_err(|e| format!("读取素材列表失败：{e}"))?;

    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| format!("读取素材列表失败：{e}"))?);
    }
    Ok(out)
}

/// 全部素材元信息（按创建时间倒序；只读元信息，不碰文件）
fn list_all(conn: &Connection) -> Result<Vec<AssetInfo>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT hash, mime, bytes, name FROM assets WHERE internal = 0
             ORDER BY created_at DESC, rowid DESC",
        )
        .map_err(|e| format!("读取素材列表失败：{e}"))?;

    let rows = stmt
        .query_map([], |row| {
            Ok(AssetInfo {
                hash: row.get(0)?,
                mime: row.get(1)?,
                bytes: row.get::<_, i64>(2)? as u64,
                name: row.get(3)?,
                existed: true,
            })
        })
        .map_err(|e| format!("读取素材列表失败：{e}"))?;

    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| format!("读取素材列表失败：{e}"))?);
    }
    Ok(out)
}

/// 素材总条数（分页用）
pub fn count(conn: &Connection) -> Result<i64, String> {
    conn.query_row("SELECT COUNT(*) FROM assets WHERE internal = 0", [], |row| row.get(0))
        .map_err(|e| format!("读取素材数量失败：{e}"))
}

/// 素材库筛选口径（按项目）
#[derive(Debug, Clone, Copy, Default)]
pub enum AssetFilter<'a> {
    /// 全部素材
    #[default]
    All,
    /// 被某个项目引用
    Project(&'a str),
    /// 没有被任何项目引用
    Orphan,
}

/// 筛选命中的 hash 集合；`None` 表示「不筛选」
fn matching_hashes(
    conn: &Connection,
    filter: AssetFilter<'_>,
) -> Result<Option<HashSet<String>>, String> {
    match filter {
        AssetFilter::All => Ok(None),
        AssetFilter::Project(id) => {
            let map = crate::projects::asset_projects(conn)?;
            Ok(Some(
                map.into_iter()
                    .filter(|(_, ps)| ps.iter().any(|p| p == id))
                    .map(|(h, _)| h)
                    .collect(),
            ))
        }
        AssetFilter::Orphan => {
            let referenced: HashSet<String> =
                crate::projects::asset_projects(conn)?.into_keys().collect();
            let mut stmt = conn
                .prepare("SELECT hash FROM assets WHERE internal = 0")
                .map_err(|e| format!("读取素材列表失败：{e}"))?;
            let rows = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(|e| format!("读取素材列表失败：{e}"))?;
            let mut out = HashSet::new();
            for r in rows {
                let hash = r.map_err(|e| format!("读取素材列表失败：{e}"))?;
                if !referenced.contains(&hash) {
                    out.insert(hash);
                }
            }
            Ok(Some(out))
        }
    }
}

/// 带筛选的素材列表（分页）；不筛选时走 SQL 分页，筛选时按命中集合过滤后切片。
pub fn list_filtered(
    conn: &Connection,
    limit: i64,
    offset: i64,
    filter: AssetFilter<'_>,
) -> Result<Vec<AssetInfo>, String> {
    let limit = limit.clamp(1, 2000);
    let offset = offset.max(0);
    let Some(allow) = matching_hashes(conn, filter)? else {
        return list(conn, limit, offset);
    };
    if allow.is_empty() {
        return Ok(Vec::new());
    }
    Ok(list_all(conn)?
        .into_iter()
        .filter(|a| allow.contains(&a.hash))
        .skip(offset as usize)
        .take(limit as usize)
        .collect())
}

/// 带筛选的素材总条数
pub fn count_filtered(conn: &Connection, filter: AssetFilter<'_>) -> Result<i64, String> {
    let Some(allow) = matching_hashes(conn, filter)? else {
        return count(conn);
    };
    if allow.is_empty() {
        return Ok(0);
    }
    let mut stmt = conn
        .prepare("SELECT hash FROM assets")
        .map_err(|e| format!("读取素材数量失败：{e}"))?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| format!("读取素材数量失败：{e}"))?;
    let mut n = 0i64;
    for r in rows {
        if allow.contains(&r.map_err(|e| format!("读取素材数量失败：{e}"))?) {
            n += 1;
        }
    }
    Ok(n)
}

/// 缩略图缓存文件名：`<hash>-<size>.png`
fn thumb_file(thumbs_dir: &Path, hash: &str, size: u32) -> PathBuf {
    thumbs_dir.join(format!("{hash}-{size}.png"))
}

/// 读取（或首次生成）缩略图。
///
/// - 命中 `cache/thumbs/<hash>-<size>.png` 时直接读缓存，**不再解码原图**；
/// - 未命中时解码原图（GIF 取首帧）、等比缩到 `size` 以内、写缓存（先写临时文件再改名，避免并发写坏）；
/// - SVG / 解码失败时**原样返回原图字节**（`width` / `height` 为 0），保证仍能显示。
pub fn thumb(
    conn: &Connection,
    data_dir: &Path,
    thumbs_dir: &Path,
    hash: &str,
    size: u32,
) -> Result<ThumbPayload, String> {
    use base64::Engine;
    use std::io::Cursor;

    let hash = hash.trim();
    if !is_valid_hash(hash) {
        return Err("资产哈希非法".to_string());
    }
    let size = size.clamp(32, 1024);

    let mime: String = conn
        .query_row("SELECT mime FROM assets WHERE hash = ?1", params![hash], |row| {
            row.get(0)
        })
        .map_err(|_| "资产不存在".to_string())?;

    let file = asset_file(data_dir, hash).ok_or_else(|| "资产哈希非法".to_string())?;
    let cache = thumb_file(thumbs_dir, hash, size);

    // 1) 缓存命中：只读头部拿尺寸，不解码像素
    if let Ok(bytes) = fs::read(&cache) {
        let (width, height) = image::ImageReader::new(Cursor::new(&bytes))
            .with_guessed_format()
            .ok()
            .and_then(|r| r.into_dimensions().ok())
            .unwrap_or((0, 0));
        return Ok(ThumbPayload {
            hash: hash.to_string(),
            mime: "image/png".to_string(),
            bytes_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
            width,
            height,
        });
    }

    let original = fs::read(&file).map_err(|e| format!("读取资产失败：{e}"))?;

    // 2) 生成：SVG 不走位图解码，直接原样返回
    if mime == "image/svg+xml" {
        return Ok(ThumbPayload {
            hash: hash.to_string(),
            mime: mime.to_string(),
            bytes_base64: base64::engine::general_purpose::STANDARD.encode(&original),
            width: 0,
            height: 0,
        });
    }

    let decoded = image::ImageReader::new(Cursor::new(&original))
        .with_guessed_format()
        .map_err(|e| format!("识别图片格式失败：{e}"))
        .and_then(|r| r.decode().map_err(|e| format!("解码图片失败：{e}")));

    let img = match decoded {
        Ok(img) => img,
        // 解码不了就原样返回原图（尺寸未知），前端仍能显示
        Err(_) => {
            return Ok(ThumbPayload {
                hash: hash.to_string(),
                mime: mime.to_string(),
                bytes_base64: base64::engine::general_purpose::STANDARD.encode(&original),
                width: 0,
                height: 0,
            });
        }
    };

    let (width, height) = (img.width(), img.height());
    let small = if width > size || height > size {
        img.resize(size, size, image::imageops::FilterType::Lanczos3)
    } else {
        img
    };

    let mut buf: Vec<u8> = Vec::new();
    small
        .write_to(&mut Cursor::new(&mut buf), image::ImageFormat::Png)
        .map_err(|e| format!("编码缩略图失败：{e}"))?;

    // 缓存写入失败不影响本次返回（下次再生成）
    if fs::create_dir_all(thumbs_dir).is_ok() {
        let tmp = thumbs_dir.join(format!("{hash}-{size}.{}.tmp", rand::random::<u32>()));
        if fs::write(&tmp, &buf).is_ok() {
            let _ = fs::rename(&tmp, &cache);
            let _ = fs::remove_file(&tmp);
        }
    }

    Ok(ThumbPayload {
        hash: hash.to_string(),
        mime: "image/png".to_string(),
        bytes_base64: base64::engine::general_purpose::STANDARD.encode(&buf),
        width,
        height,
    })
}

/// mime → 文件扩展名
fn ext_of(mime: &str) -> &'static str {
    match mime.trim().to_ascii_lowercase().as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/svg+xml" => "svg",
        _ => "bin",
    }
}

/// Windows 保留设备名（不区分大小写；带扩展名也一样非法）
fn is_reserved_windows_name(stem: &str) -> bool {
    let upper = stem.trim().to_ascii_uppercase();
    if matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return true;
    }
    let bytes = upper.as_bytes();
    bytes.len() == 4
        && (bytes[..3] == *b"COM" || bytes[..3] == *b"LPT")
        && bytes[3].is_ascii_digit()
        && bytes[3] != b'0'
}

/// 导出文件名的「主干」：去掉结尾的点 / 空格，空了就退回哈希前 8 位，保留设备名加下划线前缀。
fn safe_export_stem(stem: &str, fallback: &str) -> String {
    let trimmed = stem.trim().trim_end_matches(['.', ' ']).trim();
    if trimmed.is_empty() {
        return fallback.to_string();
    }
    if is_reserved_windows_name(trimmed) {
        return format!("_{trimmed}");
    }
    trimmed.to_string()
}

/// 导出（下载）素材到指定目录，返回实际落盘路径。
///
/// - `dir` 必须是**已存在的目录**（绝对路径），素材不会写到别处；
/// - 文件名优先用导入时的原始名，否则 `<hash 前 8 位>.<ext>`；重名时自动加 ` (1)`、` (2)`… 不覆盖已有文件。
pub fn export(
    conn: &Connection,
    data_dir: &Path,
    hash: &str,
    dir: &Path,
) -> Result<ExportResult, String> {
    let hash = hash.trim();
    if !is_valid_hash(hash) {
        return Err("资产哈希非法".to_string());
    }
    if !dir.is_absolute() {
        return Err("下载目录必须是绝对路径".to_string());
    }
    if !dir.is_dir() {
        return Err(format!("下载目录不存在：{}", dir.display()));
    }

    let (mime, name): (String, Option<String>) = conn
        .query_row(
            "SELECT mime, name FROM assets WHERE hash = ?1",
            params![hash],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|_| "资产不存在".to_string())?;

    let src = asset_file(data_dir, hash).ok_or_else(|| "资产哈希非法".to_string())?;

    // 文件名：去掉路径分隔符 / 控制字符，限长；没有扩展名就按 mime 补
    let ext = ext_of(&mime);
    let base = name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(|n| {
            n.chars()
                .filter(|c| !matches!(c, '/' | '\\' | '\u{0}' | ':'))
                .take(120)
                .collect::<String>()
        })
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| hash[..8].to_string());
    let (stem, orig_ext) = match base.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() && e.len() <= 8 => {
            (s.to_string(), Some(e.to_string()))
        }
        _ => (base.clone(), None),
    };
    // 有原始扩展名就沿用，否则按 mime 补
    let ext = orig_ext.clone().unwrap_or_else(|| ext.to_string());

    // Windows 兼容（2026-12-09）：结尾的点 / 空格会被系统悄悄吃掉；`CON` / `NUL` / `COM1` 这类
    // 保留设备名即使带扩展名也写不进去（报「文件名无效」）。统一在这里兜住。
    let stem = safe_export_stem(&stem, &hash[..8]);

    let mut target = dir.join(format!("{stem}.{ext}"));
    if target.exists() {
        let mut n = 1u32;
        loop {
            let candidate = dir.join(format!("{stem} ({n}).{ext}"));
            if !candidate.exists() {
                target = candidate;
                break;
            }
            n += 1;
            if n > 9999 {
                return Err("目标目录同名文件过多".to_string());
            }
        }
    }

    let bytes = fs::copy(&src, &target).map_err(|e| format!("写入下载目录失败：{e}"))?;

    Ok(ExportResult {
        path: target.to_string_lossy().to_string(),
        bytes,
    })
}

/// 删除资产：先删数据库记录，再删磁盘文件；返回释放的字节数。
///
/// 素材是全局内容寻址的，删除后引用它的画布节点会读不到图（由前端在确认弹窗里说明）。
pub fn delete(conn: &Connection, data_dir: &Path, hash: &str) -> Result<u64, String> {
    let hash = hash.trim();
    if !is_valid_hash(hash) {
        return Err("资产哈希非法".to_string());
    }

    let bytes: i64 = conn
        .query_row("SELECT bytes FROM assets WHERE hash = ?1", params![hash], |row| {
            row.get(0)
        })
        .map_err(|_| "资产不存在".to_string())?;

    conn.execute("DELETE FROM assets WHERE hash = ?1", params![hash])
        .map_err(|e| format!("删除素材记录失败：{e}"))?;

    if let Some(file) = asset_file(data_dir, hash) {
        match fs::remove_file(&file) {
            Ok(()) => {}
            // 记录已删、文件本来就不在：视为成功，不报错
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("删除素材文件失败：{e}")),
        }
    }

    Ok(bytes as u64)
}

#[cfg(test)]
mod tests {
    #[test]
    fn 导出文件名兼容_windows_保留名与结尾点空格() {
        assert_eq!(safe_export_stem("海报", "abcdef12"), "海报");
        // 结尾的点 / 空格会被 Windows 悄悄吃掉
        assert_eq!(safe_export_stem("海报. ", "abcdef12"), "海报");
        // 全是点 / 空格 → 退回哈希前 8 位
        assert_eq!(safe_export_stem(" . ", "abcdef12"), "abcdef12");
        // 保留设备名（不区分大小写）加前缀
        assert_eq!(safe_export_stem("con", "abcdef12"), "_con");
        assert_eq!(safe_export_stem("NUL", "abcdef12"), "_NUL");
        assert_eq!(safe_export_stem("com1", "abcdef12"), "_com1");
        assert_eq!(safe_export_stem("LPT9", "abcdef12"), "_LPT9");
        // 不是保留名
        assert_eq!(safe_export_stem("com0", "abcdef12"), "com0");
        assert_eq!(safe_export_stem("console", "abcdef12"), "console");
        assert!(is_reserved_windows_name("PRN"));
        assert!(!is_reserved_windows_name("prn1"));
    }
    use super::*;
    use base64::Engine;

    fn setup() -> (Connection, PathBuf) {
        let conn = Connection::open_in_memory().expect("内存库");
        storage::apply_migrations(&conn).expect("迁移");
        let dir = std::env::temp_dir().join(format!("studio-assets-{}", rand::random::<u32>()));
        fs::create_dir_all(&dir).expect("mkdir");
        (conn, dir)
    }

    #[test]
    fn hash_is_stable_and_hex() {
        let a = content_hash(b"hello");
        let b = content_hash(b"hello");
        assert_eq!(a, b);
        assert_eq!(a.len(), HASH_LEN);
        assert!(is_valid_hash(&a));
        assert_ne!(a, content_hash(b"hello!"));
    }

    #[test]
    fn rejects_bad_hash() {
        assert!(!is_valid_hash("abc"));
        assert!(!is_valid_hash(&"z".repeat(HASH_LEN)));
        assert!(asset_file(Path::new("/tmp"), "../../etc/passwd").is_none());
    }

    #[test]
    fn put_is_deduplicated_and_get_roundtrips() {
        let (conn, dir) = setup();
        let first = put(&conn, &dir, b"png-bytes", "image/png", Some("主视觉.png")).expect("put");
        assert!(!first.existed);
        assert_eq!(first.bytes, 9);

        let again = put(&conn, &dir, b"png-bytes", "image/png", None).expect("put again");
        assert!(again.existed, "相同内容应命中去重");
        assert_eq!(again.hash, first.hash);

        let payload = get(&conn, &dir, &first.hash).expect("get");
        assert_eq!(payload.mime, "image/png");
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&payload.bytes_base64)
            .expect("b64");
        assert_eq!(bytes, b"png-bytes");

        // 文件落在分片路径下
        let file = asset_file(&dir, &first.hash).expect("path");
        assert!(file.exists());
        assert!(file.to_string_lossy().contains(&first.hash[0..2]));

        let meta = info(&conn, &first.hash).expect("info");
        assert_eq!(meta.bytes, 9);
        assert_eq!(meta.name.as_deref(), Some("主视觉.png"), "再次导入不带名字时保留原名");
        assert_eq!(list(&conn, 10, 0).expect("list")[0].hash, first.hash);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn get_missing_asset_errors() {
        let (conn, dir) = setup();
        let missing = content_hash(b"nope");
        assert!(get(&conn, &dir, &missing).is_err());
        assert!(info(&conn, &missing).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn put_requires_mime() {
        let (conn, dir) = setup();
        assert!(put(&conn, &dir, b"x", "   ", None).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn delete_removes_record_and_file() {
        let (conn, dir) = setup();
        let a = put(&conn, &dir, b"aaa", "image/png", Some("a.png")).expect("put");
        let b = put(&conn, &dir, b"bbb", "image/jpeg", None).expect("put");
        let file = asset_file(&dir, &a.hash).expect("path");

        let freed = delete(&conn, &dir, &a.hash).expect("delete");
        assert_eq!(freed, 3);
        assert!(!file.exists(), "磁盘文件应被删除");
        assert!(info(&conn, &a.hash).is_err(), "记录应被删除");
        assert_eq!(list(&conn, 10, 0).expect("list").len(), 1, "其它素材不受影响");
        assert_eq!(list(&conn, 10, 0).expect("list")[0].hash, b.hash);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn delete_rejects_bad_hash_and_missing_asset() {
        let (conn, dir) = setup();
        assert!(delete(&conn, &dir, "../../etc/passwd").is_err());
        assert!(delete(&conn, &dir, &content_hash(b"nope")).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn name_is_cleaned_and_capped() {
        let (conn, dir) = setup();
        let info = put(&conn, &dir, b"x", "image/png", Some("  a/b\\c.png  ")).expect("put");
        assert_eq!(info.name.as_deref(), Some("abc.png"));
        let long = "n".repeat(500);
        let info = put(&conn, &dir, b"y", "image/png", Some(&long)).expect("put");
        assert_eq!(info.name.as_deref().map(|n| n.chars().count()), Some(200));
        let _ = fs::remove_dir_all(&dir);
    }

    /// 生成一张 w×h 的纯色 PNG（测试缩略图用）
    fn png_bytes(w: u32, h: u32) -> Vec<u8> {
        use std::io::Cursor;
        let img = image::RgbImage::from_pixel(w, h, image::Rgb([10, 120, 200]));
        let mut buf = Vec::new();
        img.write_to(&mut Cursor::new(&mut buf), image::ImageFormat::Png)
            .expect("encode png");
        buf
    }

    #[test]
    fn thumb_downsizes_and_caches() {
        use base64::Engine;
        let (conn, dir) = setup();
        let thumbs = dir.join("thumbs");
        let info = put(&conn, &dir, &png_bytes(800, 400), "image/png", None).expect("put");

        let t1 = thumb(&conn, &dir, &thumbs, &info.hash, 256).expect("thumb");
        assert_eq!((t1.width, t1.height), (800, 400), "返回原图尺寸");
        assert_eq!(t1.mime, "image/png");
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&t1.bytes_base64)
            .expect("b64");
        let img = image::load_from_memory(&bytes).expect("decode thumb");
        assert_eq!((img.width(), img.height()), (256, 128), "等比缩到 256 以内");
        assert!(thumb_file(&thumbs, &info.hash, 256).exists(), "应写缓存");

        // 第二次读缓存：内容一致，且原图被删掉也还能出图
        let t2 = thumb(&conn, &dir, &thumbs, &info.hash, 256).expect("thumb again");
        assert_eq!(t1.bytes_base64, t2.bytes_base64);
        assert_eq!((t2.width, t2.height), (256, 128), "缓存命中时尺寸取自缩略图");

        // 非法哈希 / 不存在的资产
        assert!(thumb(&conn, &dir, &thumbs, "nope", 256).is_err());
        assert!(thumb(&conn, &dir, &thumbs, &content_hash(b"missing"), 256).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn thumb_falls_back_to_original_for_undecodable() {
        let (conn, dir) = setup();
        let thumbs = dir.join("thumbs");
        let info = put(&conn, &dir, b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>", "image/svg+xml", None)
            .expect("put");
        let t = thumb(&conn, &dir, &thumbs, &info.hash, 256).expect("thumb");
        assert_eq!(t.mime, "image/svg+xml", "SVG 原样返回");
        assert_eq!((t.width, t.height), (0, 0));

        // 声明是 png 但内容不是：原样返回，尺寸未知
        let bad = put(&conn, &dir, b"not-a-png", "image/png", None).expect("put");
        let t = thumb(&conn, &dir, &thumbs, &bad.hash, 256).expect("thumb");
        assert_eq!((t.width, t.height), (0, 0));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_writes_into_dir_without_overwriting() {
        let (conn, dir) = setup();
        let out = dir.join("downloads");
        fs::create_dir_all(&out).expect("mkdir");
        let info = put(&conn, &dir, &png_bytes(4, 4), "image/png", Some("主视觉.png")).expect("put");

        let r1 = export(&conn, &dir, &info.hash, &out).expect("export");
        assert!(r1.path.ends_with("主视觉.png"), "实际路径：{}", r1.path);
        assert!(r1.bytes > 0);

        // 同名再导一次：不覆盖，自动加序号
        let r2 = export(&conn, &dir, &info.hash, &out).expect("export again");
        assert!(r2.path.ends_with("主视觉 (1).png"), "实际路径：{}", r2.path);
        assert_ne!(r1.path, r2.path);

        // 目录必须已存在且是绝对路径
        assert!(export(&conn, &dir, &info.hash, &dir.join("nope")).is_err());
        assert!(export(&conn, &dir, &info.hash, Path::new("relative/dir")).is_err());
        assert!(export(&conn, &dir, "../../etc/passwd", &out).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_pages_and_count_matches() {
        let (conn, dir) = setup();
        for i in 0..5 {
            put(&conn, &dir, format!("bytes-{i}").as_bytes(), "image/png", None).expect("put");
        }
        assert_eq!(count(&conn).expect("count"), 5);

        let page1 = list(&conn, 2, 0).expect("page1");
        let page2 = list(&conn, 2, 2).expect("page2");
        let page3 = list(&conn, 2, 4).expect("page3");
        assert_eq!(page1.len(), 2);
        assert_eq!(page2.len(), 2);
        assert_eq!(page3.len(), 1);

        let mut ids: Vec<String> = page1
            .iter()
            .chain(page2.iter())
            .chain(page3.iter())
            .map(|a| a.hash.clone())
            .collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), 5, "分页不重复、不漏");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn filtered_list_by_project_and_orphan() {
        let (conn, dir) = setup();
        let a = put(&conn, &dir, b"asset-a", "image/png", None).expect("put a");
        let b = put(&conn, &dir, b"asset-b", "image/png", None).expect("put b");
        let c = put(&conn, &dir, b"asset-c", "image/png", None).expect("put c");

        // 项目 P1 引用 a、b；P2 引用 b；c 没人引用
        crate::projects::create(&conn, "P1").and_then(|p| {
            crate::projects::save(
                &conn,
                &p.id,
                &format!(
                    r#"{{"nodes":[{{"data":{{"assetHash":"{}"}}}},{{"data":{{"assetHash":"{}"}}}}]}}"#,
                    a.hash, b.hash
                ),
                "{}",
                "{}",
                None,
            )
        })
        .expect("save P1");
        let p2 = crate::projects::create(&conn, "P2").expect("create P2");
        crate::projects::save(
            &conn,
            &p2.id,
            &format!(r#"{{"nodes":[{{"data":{{"assetHash":"{}"}}}}]}}"#, b.hash),
            "{}",
            "{}",
            None,
        )
        .expect("save P2");

        let p1 = crate::projects::list(&conn).expect("projects");
        let p1_id = p1
            .iter()
            .find(|p| p.name == "P1")
            .map(|p| p.id.clone())
            .expect("P1 id");

        // 按项目
        let in_p1 = list_filtered(&conn, 20, 0, AssetFilter::Project(&p1_id)).expect("p1");
        assert_eq!(in_p1.len(), 2);
        assert!(in_p1.iter().all(|x| x.hash == a.hash || x.hash == b.hash));
        assert_eq!(
            count_filtered(&conn, AssetFilter::Project(&p1_id)).expect("count p1"),
            2
        );
        // 分页在筛选结果里也成立
        let in_p1_page = list_filtered(&conn, 1, 1, AssetFilter::Project(&p1_id)).expect("p1 page");
        assert_eq!(in_p1_page.len(), 1);

        // 没人引用
        let orphans = list_filtered(&conn, 20, 0, AssetFilter::Orphan).expect("orphan");
        assert_eq!(orphans.len(), 1);
        assert_eq!(orphans[0].hash, c.hash);
        assert_eq!(count_filtered(&conn, AssetFilter::Orphan).expect("count orphan"), 1);

        // 不筛选
        assert_eq!(list_filtered(&conn, 20, 0, AssetFilter::All).expect("all").len(), 3);
        assert_eq!(count_filtered(&conn, AssetFilter::All).expect("count all"), 3);

        // 不存在的项目：空
        assert!(
            list_filtered(&conn, 20, 0, AssetFilter::Project("nope"))
                .expect("nope")
                .is_empty()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn internal_assets_stay_out_of_library() {
        let (conn, dir) = setup();
        let pic = put(&conn, &dir, b"real-picture", "image/png", None).expect("put");
        let mask = put_with(&conn, &dir, b"mask-bytes", "image/png", None, true).expect("put mask");
        let sketch =
            put_with(&conn, &dir, b"sketch-bytes", "image/png", Some("手绘参考图.png"), true)
                .expect("put sketch");

        // 节点照常能读
        assert!(get(&conn, &dir, &mask.hash).is_ok());
        assert!(info(&conn, &mask.hash).is_ok());

        // 素材库（列表 / 计数 / 孤儿）都看不到中间产物
        let all = list_filtered(&conn, 20, 0, AssetFilter::All).expect("all");
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].hash, pic.hash);
        assert_eq!(count_filtered(&conn, AssetFilter::All).expect("count"), 1);
        assert_eq!(count(&conn).expect("count"), 1);
        assert!(list_filtered(&conn, 20, 0, AssetFilter::Orphan)
            .expect("orphan")
            .iter()
            .all(|a| a.hash != mask.hash && a.hash != sketch.hash));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backfill_marks_existing_sketch_and_paint_assets() {
        let (conn, dir) = setup();
        let pic = put(&conn, &dir, b"keep-me", "image/png", None).expect("put");
        let sketch =
            put(&conn, &dir, b"old-sketch", "image/png", Some("手绘参考图.png")).expect("put");
        let mask = put(&conn, &dir, b"old-mask", "image/png", None).expect("put");

        // 蒙版挂在某个项目的节点上
        let graph = format!(
            r#"{{"nodes":[{{"id":"n1","data":{{"assetHash":"{}","paint":{{"kind":"mask","assetHash":"{}"}}}}}}],"edges":[]}}"#,
            pic.hash, mask.hash
        );
        let project = crate::projects::create(&conn, "P").expect("create");
        crate::projects::save(&conn, &project.id, &graph, "{}", "{}", None).expect("save");

        let marked = backfill_internal(&conn).expect("backfill");
        assert_eq!(marked, 2, "手绘 + 蒙版各标一条");

        let all = list_filtered(&conn, 20, 0, AssetFilter::All).expect("all");
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].hash, pic.hash);
        // 回填只加标记：节点仍然读得到
        assert!(get(&conn, &dir, &mask.hash).is_ok());
        assert!(get(&conn, &dir, &sketch.hash).is_ok());

        // 再跑一次是幂等的
        assert_eq!(backfill_internal(&conn).expect("again"), 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn layer_assets_are_marked_internal_and_stay_readable() {
        let (conn, dir) = setup();
        let pic = put(&conn, &dir, b"keep-me", "image/png", None).expect("put");
        let base = put(&conn, &dir, b"layer-base", "image/png", None).expect("put base");
        let layer = put(&conn, &dir, b"layer-1", "image/png", None).expect("put layer");
        let prev = put(&conn, &dir, b"layer-1-old", "image/png", None).expect("put prev");
        let other = put(&conn, &dir, b"layer-2", "image/png", None).expect("put other");

        // 新写入的图层产物：显式打标
        let marked = mark_internal(&conn, &[layer.hash.clone(), "not-a-hash".to_string()])
            .expect("mark");
        assert_eq!(marked, 1, "非法 hash 直接跳过");

        // 已有图层资产：按项目 graph 回填（底图 + 图层 + 重绘前一版）
        let graph = format!(
            r#"{{"nodes":[{{"id":"g1","type":"layerGroup","data":{{"baseHash":"{}","layers":[{{"id":"l1","assetHash":"{}","previousHash":"{}"}},{{"id":"l2","assetHash":"{}"}}]}}}}],"edges":[]}}"#,
            base.hash, layer.hash, prev.hash, other.hash
        );
        let project = crate::projects::create(&conn, "P").expect("create");
        crate::projects::save(&conn, &project.id, &graph, "{}", "{}", None).expect("save");

        let marked = backfill_layer_internal(&conn).expect("backfill");
        assert_eq!(marked, 3, "底图 + 重绘前一版 + 第二个图层（已标过的图层不再重复计）");

        let all = list_filtered(&conn, 20, 0, AssetFilter::All).expect("all");
        assert_eq!(all.len(), 1, "素材库只剩非图层资产");
        assert_eq!(all[0].hash, pic.hash);
        // 只加标记：节点仍然读得到
        assert!(get(&conn, &dir, &base.hash).is_ok());
        assert!(get(&conn, &dir, &layer.hash).is_ok());
        assert!(get(&conn, &dir, &prev.hash).is_ok());
        assert!(get(&conn, &dir, &other.hash).is_ok());

        // 幂等
        assert_eq!(backfill_layer_internal(&conn).expect("again"), 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn collect_paint_hashes_reads_node_paint() {
        let a = "a".repeat(HASH_LEN);
        let b = "b".repeat(HASH_LEN);
        // 非法 hash（不是 64 位十六进制）一律丢掉
        let graph = format!(
            r#"{{"nodes":[
                {{"id":"a","data":{{"paint":{{"kind":"mask","assetHash":"{a}"}}}}}},
                {{"id":"b","data":{{"paint":{{"kind":"markup","assetHash":"{b}"}}}}}},
                {{"id":"c","data":{{"assetHash":"{a}"}}}},
                {{"id":"d","data":{{"paint":{{"kind":"mask","assetHash":"{a}"}}}}}},
                {{"id":"e","data":{{"paint":{{"kind":"mask","assetHash":"abc"}}}}}}
            ]}}"#
        );
        assert_eq!(collect_paint_hashes(&graph), vec![a, b], "去重 + 丢掉非法 hash");
        assert!(collect_paint_hashes("not json").is_empty());
        assert!(collect_paint_hashes(r#"{"nodes":[]}"#).is_empty());
    }
}
