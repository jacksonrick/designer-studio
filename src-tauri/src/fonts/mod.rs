//! 本地字体枚举（只读）。
//!
//! 前端（WKWebView）没有 `window.queryLocalFonts()`（Chromium 独占），所以字体族名单必须从 Rust 侧给。
//! 这里**不引入新依赖**：自己解析 sfnt 的 `name` / `OS/2` 表，够用且零系统依赖（Windows / macOS / Linux 通用）。
//!
//! 安全：只读用户字体目录，不接受任何前端传入的路径，不返回路径本身（只给族名与可用字重）。

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;

/** 单个字体族 + 它实际装了哪些字重（`OS/2.usWeightClass`） */
#[derive(Serialize, Clone, Debug)]
pub struct FontFamily {
    /// **渲染用族名**：WebKit / Canvas 必须能解析，所以优先取英文 / 中性语言的记录
    /// （2026-12-09 用户反馈「选楷体但页面是黑体」—— 拿到本地化中文名时 CSS 匹配不到，会悄悄回退）
    pub family: String,
    /// **展示用名字**（本机字体的中文名，如「苹方-简」）；没有就为空，UI 用 `family`
    pub display: Option<String>,
    pub weights: Vec<u16>,
    /** 覆盖常用汉字（面板默认只看中文字体，否则几百个英文字体没法找） */
    pub cjk: bool,
}

/** 判断「有没有中文字形」用的样本码位：命中 2 个以上就算有 */
const CJK_SAMPLES: [u32; 4] = [0x4E00, 0x4E2D, 0x6587, 0x5B57];

/** 最多扫多少个字体文件（防止异常目录把命令拖死） */
const MAX_FILES: usize = 6000;
/** 目录递归深度上限 */
const MAX_DEPTH: usize = 4;

fn read_u16(data: &[u8], offset: usize) -> Option<u16> {
    let bytes = data.get(offset..offset + 2)?;
    Some(u16::from_be_bytes([bytes[0], bytes[1]]))
}

fn read_u32(data: &[u8], offset: usize) -> Option<u32> {
    let bytes = data.get(offset..offset + 4)?;
    Some(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn tag_at(data: &[u8], offset: usize, tag: &[u8; 4]) -> bool {
    data.get(offset..offset + 4).map(|b| b == tag).unwrap_or(false)
}

/** 表目录：tag → (offset, length) */
fn table_directory(data: &[u8], font_offset: usize) -> Option<Vec<([u8; 4], usize, usize)>> {
    let num_tables = read_u16(data, font_offset + 4)? as usize;
    let mut tables = Vec::with_capacity(num_tables);
    for i in 0..num_tables {
        let record = font_offset + 12 + i * 16;
        let tag = data.get(record..record + 4)?;
        let offset = read_u32(data, record + 8)? as usize;
        let length = read_u32(data, record + 12)? as usize;
        let mut fixed = [0u8; 4];
        fixed.copy_from_slice(tag);
        tables.push((fixed, offset, length));
    }
    Some(tables)
}

/** `name` 表里的一条族名记录（只取 nameID 1 / 16） */
struct FamilyNameRecord {
    platform: u16,
    encoding: u16,
    language: u16,
    name_id: u16,
    text: String,
}

/** 文本里有没有 CJK 字符 —— 用来判断「这条是本地化中文名」 */
fn has_cjk_char(text: &str) -> bool {
    text.chars().any(|c| {
        matches!(
            c as u32,
            0x3000..=0x303F | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0xFF00..=0xFFEF
        )
    })
}

/**
 * Mac（platform = 1）平台的 CJK 编码：这些字节流不是 latin1，按 latin1 解会变成乱码
 * （2026-12-12 实测：STKaiti 的中文名被解成 `»ªÎÄ¿¬Ìå`）。
 * 我们不引入编码表依赖，所以**直接跳过**这类记录 —— 字体基本都同时带 Windows 平台的 UTF-16BE 记录，
 * 跳过只是丢掉一份重复的中文名，不会丢族名。
 */
fn is_mac_cjk_encoding(encoding: u16) -> bool {
    matches!(encoding, 1 | 2 | 3 | 25)
}

fn family_name_records(data: &[u8], table: (usize, usize)) -> Vec<FamilyNameRecord> {
    let (offset, length) = table;
    let end = (offset + length).min(data.len());
    let Some(table_data) = data.get(offset..end) else {
        return Vec::new();
    };
    let Some(count) = read_u16(table_data, 2).map(|v| v as usize) else {
        return Vec::new();
    };
    let Some(string_offset) = read_u16(table_data, 4).map(|v| v as usize) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for i in 0..count {
        let record = 6 + i * 12;
        let Some(platform) = read_u16(table_data, record) else {
            continue;
        };
        let Some(encoding) = read_u16(table_data, record + 2) else {
            continue;
        };
        let Some(language) = read_u16(table_data, record + 4) else {
            continue;
        };
        let Some(name_id) = read_u16(table_data, record + 6) else {
            continue;
        };
        if name_id != 1 && name_id != 16 {
            continue;
        }
        let Some(str_len) = read_u16(table_data, record + 8).map(|v| v as usize) else {
            continue;
        };
        let Some(str_off) = read_u16(table_data, record + 10).map(|v| v as usize) else {
            continue;
        };
        let start = string_offset + str_off;
        let raw = match table_data.get(start..start + str_len) {
            Some(bytes) => bytes,
            None => continue,
        };
        // Windows / Unicode 平台是 UTF-16BE；Mac 平台只有 Roman（latin1）能安全解
        let decoded = if platform == 3 || platform == 0 {
            let units: Vec<u16> = raw
                .chunks_exact(2)
                .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
                .collect();
            String::from_utf16_lossy(&units)
        } else {
            // Mac CJK 编码（Shift-JIS / Big5 / GBK…）解不了 → 跳过，别把乱码当族名
            if is_mac_cjk_encoding(encoding) {
                continue;
            }
            // 其它非 Roman 编码里出现高位字节同样不可靠，一并跳过
            if encoding != 0 && raw.iter().any(|b| *b >= 0x80) {
                continue;
            }
            raw.iter().map(|b| *b as char).collect()
        };
        let trimmed = decoded.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        out.push(FamilyNameRecord {
            platform,
            encoding,
            language,
            name_id,
            text: trimmed,
        });
    }
    out
}

/// **渲染用族名**：优先英文 / 中性名字（nameID 16 > 1，Windows 平台优先）。
///
/// 关键点（2026-12-09 用户反馈「选楷体但页面是黑体」）：本地化中文名（如「苹方-简」「楷体」）
/// 在 WKWebView 的 CSS / Canvas 字体匹配里经常解析不到 → 悄悄回退成系统默认（黑体）。
/// 所以渲染一律用英文族名，中文名只作为 `display` 给 UI 展示与搜索。
fn render_family_name(records: &[FamilyNameRecord]) -> Option<String> {
    // 排序键（越小越优先）：中文名靠后 → nameID 16 > 1 → Windows 平台 > Unicode > 其它 → 英文（en-US / 中性）
    let rank = |r: &FamilyNameRecord| -> (u8, u8, u8, u8) {
        let cjk = if has_cjk_char(&r.text) { 1 } else { 0 };
        let name = if r.name_id == 16 { 0 } else { 1 };
        let platform = match r.platform {
            3 => 0,
            0 => 1,
            _ => 2,
        };
        let lang = if r.language == 0x0409 || r.language == 0 { 0 } else { 1 };
        (cjk, name, platform, lang)
    };
    records
        .iter()
        .min_by_key(|r| rank(*r))
        .map(|r| r.text.clone())
}

/// **展示用名字**：本机字体的中文名（没有就返回 `None`，UI 用渲染名）
///
/// 2026-12-12 用户反馈「字体列表全是繁体（宋體-簡）」：Apple 字体的 `name` 表里
/// **繁体（zh-TW 0x0404）记录排在简体（zh-CN 0x0804）前面**，以前只按 nameID / platform 排、
/// 完全不看 languageID，所以取到的总是繁体。这里**先看语言**（简体 > 繁体 > 其它），
/// 再看 nameID 16 > 1、Windows 平台优先。
fn display_family_name(records: &[FamilyNameRecord]) -> Option<String> {
    let rank = |r: &FamilyNameRecord| -> (u8, u8, u8) {
        let lang = match r.language {
            0x0804 | 0x1004 => 0, // 简体中文（zh-CN / zh-SG）
            0x0404 | 0x0C04 => 1, // 繁体（zh-TW / zh-HK）
            _ => 2,
        };
        let name = if r.name_id == 16 { 0 } else { 1 };
        let platform = match r.platform {
            3 => 0,
            0 => 1,
            _ => 2,
        };
        (lang, name, platform)
    };
    records
        .iter()
        .filter(|r| has_cjk_char(&r.text))
        .min_by_key(|r| rank(*r))
        .map(|r| r.text.clone())
}

/** `OS/2` 表里的 `usWeightClass`（缺表时按 Regular） */
fn weight_class(data: &[u8], table: Option<(usize, usize)>) -> u16 {
    table
        .and_then(|(offset, _)| read_u16(data, offset + 4))
        .unwrap_or(400)
}

/** format 4 子表：码位 → 是否有字形（glyphId != 0） */
fn cmap_format4_covers(data: &[u8], offset: usize, code: u32) -> bool {
    if code > 0xFFFF {
        return false;
    }
    let code = code as u16;
    let seg_count = match read_u16(data, offset + 6) {
        Some(v) => (v / 2) as usize,
        None => return false,
    };
    let end_codes = offset + 14;
    let start_codes = end_codes + seg_count * 2 + 2;
    let id_deltas = start_codes + seg_count * 2;
    let id_range_offsets = id_deltas + seg_count * 2;
    for i in 0..seg_count {
        let end = match read_u16(data, end_codes + i * 2) {
            Some(v) => v,
            None => return false,
        };
        if code > end {
            continue;
        }
        let start = match read_u16(data, start_codes + i * 2) {
            Some(v) => v,
            None => return false,
        };
        if code < start {
            return false;
        }
        let delta = read_u16(data, id_deltas + i * 2).unwrap_or(0);
        let range_offset_pos = id_range_offsets + i * 2;
        let range_offset = read_u16(data, range_offset_pos).unwrap_or(0) as usize;
        if range_offset == 0 {
            return code.wrapping_add(delta) != 0;
        }
        let glyph_pos = range_offset_pos + range_offset + 2 * (code - start) as usize;
        return match read_u16(data, glyph_pos) {
            Some(0) | None => false,
            Some(glyph) => glyph.wrapping_add(delta) != 0,
        };
    }
    false
}

/** format 12 子表：分组覆盖 */
fn cmap_format12_covers(data: &[u8], offset: usize, code: u32) -> bool {
    let groups = match read_u32(data, offset + 12) {
        Some(v) => v as usize,
        None => return false,
    };
    for i in 0..groups.min(200_000) {
        let record = offset + 16 + i * 12;
        let start = match read_u32(data, record) {
            Some(v) => v,
            None => return false,
        };
        let end = match read_u32(data, record + 4) {
            Some(v) => v,
            None => return false,
        };
        if code < start {
            return false;
        }
        if code <= end {
            return true;
        }
    }
    false
}

/** 这个字体文件里有没有常用汉字的字形（遍历 `cmap` 的 format 4 / 12 子表） */
fn has_cjk(data: &[u8], table: Option<(usize, usize)>) -> bool {
    let (offset, length) = match table {
        Some(t) => t,
        None => return false,
    };
    let end = (offset + length).min(data.len());
    let count = match read_u16(data, offset + 2) {
        Some(v) => v as usize,
        None => return false,
    };
    // 按**样本码位**计数（不是按子表数）：很多字体只有 1 个 cmap 子表，
    // 以前「命中一个子表就 +1、要 ≥2」会把它们全漏掉（2026-12-09：黑體-簡 / 华文仿宋 / 蘭亭黑-簡 都因此被判成非中文）
    let mut covered = [false; CJK_SAMPLES.len()];
    for i in 0..count.min(64) {
        let record = offset + 4 + i * 8;
        let sub = match read_u32(data, record + 4) {
            Some(v) => offset + v as usize,
            None => continue,
        };
        if sub >= end {
            continue;
        }
        let format = match read_u16(data, sub) {
            Some(v) => v,
            None => continue,
        };
        for (index, code) in CJK_SAMPLES.iter().enumerate() {
            if covered[index] {
                continue;
            }
            covered[index] = match format {
                4 => cmap_format4_covers(data, sub, *code),
                12 => cmap_format12_covers(data, sub, *code),
                _ => false,
            };
        }
        if covered.iter().filter(|hit| **hit).count() >= 2 {
            return true;
        }
    }
    false
}

/** 解析一个字体文件（可能是 TTC 集合）→ [(渲染族名, 展示名, 字重, 是否含中文字形)] */
fn parse_font_file(data: &[u8]) -> Vec<(String, Option<String>, u16, bool)> {
    let mut out = Vec::new();
    let offsets: Vec<usize> = if tag_at(data, 0, b"ttcf") {
        let count = read_u32(data, 8).unwrap_or(0) as usize;
        (0..count.min(64))
            .filter_map(|i| read_u32(data, 12 + i * 4).map(|v| v as usize))
            .collect()
    } else {
        vec![0]
    };

    for font_offset in offsets {
        let tables = match table_directory(data, font_offset) {
            Some(tables) => tables,
            None => continue,
        };
        let name_table = tables
            .iter()
            .find(|(tag, _, _)| tag == b"name")
            .map(|(_, offset, length)| (*offset, *length));
        let os2_table = tables
            .iter()
            .find(|(tag, _, _)| tag == b"OS/2")
            .map(|(_, offset, length)| (*offset, *length));
        let cmap_table = tables
            .iter()
            .find(|(tag, _, _)| tag == b"cmap")
            .map(|(_, offset, length)| (*offset, *length));
        if let Some(t) = name_table {
            let records = family_name_records(data, t);
            if let Some(name) = render_family_name(&records) {
                out.push((
                    name,
                    display_family_name(&records),
                    weight_class(data, os2_table),
                    has_cjk(data, cmap_table),
                ));
            }
        }
    }
    out
}

fn is_font_file(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref(),
        Some("ttf") | Some("otf") | Some("ttc") | Some("otc")
    )
}

fn walk(dir: &Path, depth: usize, files: &mut Vec<PathBuf>) {
    if depth > MAX_DEPTH || files.len() >= MAX_FILES {
        return;
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk(&path, depth + 1, files);
        } else if is_font_file(&path) {
            if files.len() >= MAX_FILES {
                return;
            }
            files.push(path);
        }
    }
}

/**
 * 用户自带字体目录：`<数据根目录>/fonts`（默认 `~/.design-studio/fonts`，可用 `DESIGN_STUDIO_DATA_DIR` 覆盖）。
 *
 * 界面**不做字体导入**（2026-12-08 用户要求）：把字体文件丢进这个目录，重启软件后自动出现在列表里。
 */
fn user_font_dir() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("DESIGN_STUDIO_DATA_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed).join("fonts"));
        }
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)?;
    Some(home.join(".design-studio").join("fonts"))
}

/** 各平台的系统字体目录（只读）+ 用户自带字体目录 */
fn font_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(user) = user_font_dir() {
        dirs.push(user);
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if cfg!(target_os = "macos") {
        dirs.push(PathBuf::from("/System/Library/Fonts"));
        dirs.push(PathBuf::from("/System/Library/Fonts/Supplemental"));
        dirs.push(PathBuf::from("/Library/Fonts"));
        if let Some(home) = &home {
            dirs.push(home.join("Library/Fonts"));
        }
        // macOS 15+ 的「按需下载」系统字体（楷体 / 华文仿宋 / 苹方 / 行楷…）装在这里：
        // `/System/Library/AssetsV2/com_apple_MobileAsset_Font*/<hash>.asset/AssetData/*.ttc|ttf|otf`
        // —— Font Book「在访达中显示」是灰的（不让用户直接翻文件），WPS 等 App 也能看到，
        // 但**不在上面那几个目录里**，不扫这里下拉就只剩十来个中文字体（2026-12-09 用户反馈）。
        if let Ok(entries) = fs::read_dir("/System/Library/AssetsV2") {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if name.starts_with("com_apple_MobileAsset_Font") {
                    dirs.push(entry.path());
                }
            }
        }
    } else if cfg!(target_os = "windows") {
        // 系统字体：`%SystemRoot%\Fonts`（拿不到就退 `C:\Windows\Fonts`；`WINDIR` 作为备选）
        let system_root = std::env::var_os("SystemRoot")
            .or_else(|| std::env::var_os("WINDIR"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("C:\\Windows"));
        dirs.push(system_root.join("Fonts"));
        // 当前用户自己装的字体（Win 10+）：`%LOCALAPPDATA%\Microsoft\Windows\Fonts`
        // （拿不到就按 `%USERPROFILE%\AppData\Local\...` 拼）
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("USERPROFILE")
                    .map(PathBuf::from)
                    .map(|p| p.join("AppData/Local"))
            });
        if let Some(local) = local {
            dirs.push(local.join("Microsoft/Windows/Fonts"));
        }
        // 注：Windows 没有 macOS 那种「按需下载资产目录」；Win 11 的可选字体装完就在上面两个目录里。
        // `.fon`（点阵字体）CSS / Canvas 画不出来，`is_font_file` 本来就不收。
    } else {
        dirs.push(PathBuf::from("/usr/share/fonts"));
        dirs.push(PathBuf::from("/usr/local/share/fonts"));
        if let Some(home) = &home {
            dirs.push(home.join(".fonts"));
            dirs.push(home.join(".local/share/fonts"));
        }
    }
    // 去重（不同环境变量可能指向同一个目录）+ 丢掉不存在的目录（`is_dir` 走一次 stat）
    let mut seen: Vec<String> = Vec::new();
    dirs.retain(|dir| {
        if !dir.is_dir() {
            return false;
        }
        let key = dir.to_string_lossy().to_lowercase();
        if seen.iter().any(|s| s == &key) {
            return false;
        }
        seen.push(key);
        true
    });
    dirs
}

/** 族名 → 字体文件路径（只给 Rust 自己用；前端只能按族名要字节，拿不到路径） */
fn family_index() -> &'static Mutex<HashMap<String, PathBuf>> {
    static INDEX: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();
    INDEX.get_or_init(|| Mutex::new(HashMap::new()))
}

/**
 * 按族名取字体文件字节（给前端 `FontFace` 用）。
 *
 * 2026-12-12：macOS 的「按需下载」字体（楷体 / 华文仿宋 / 报隶 / 兰亭黑…）文件就在
 * `/System/Library/AssetsV2/...`，但**没有注册进系统字体数据库**，WKWebView 的 Canvas / DOM
 * 都画不出来（实测像素级验证）。把文件字节交给 WebView 的 `FontFace` 就能正常渲染，
 * 预览与出图也因此必然一致。
 *
 * 安全：只按**我们自己枚举出来的族名**查表，不接受前端传路径。
 */
pub fn face_bytes(family: &str) -> Result<Vec<u8>, String> {
    let name = family.trim();
    if name.is_empty() {
        return Err("字体名为空".to_string());
    }
    let lookup = |index: &HashMap<String, PathBuf>| index.get(name).cloned();
    let mut path = family_index().lock().ok().and_then(|index| lookup(&index));
    if path.is_none() {
        // 索引里没有：可能用户刚往字体目录放了文件，重新扫一遍再查
        list_families();
        path = family_index().lock().ok().and_then(|index| lookup(&index));
    }
    let path = path.ok_or_else(|| format!("本机没有「{name}」这个字体的文件"))?;
    fs::read(&path).map_err(|e| format!("读字体文件失败：{e}"))
}

/** 枚举本机字体族（按族名排序，字重去重升序） */
pub fn list_families() -> Vec<FontFamily> {
    let mut files = Vec::new();
    for dir in font_dirs() {
        walk(&dir, 0, &mut files);
    }

    let mut map: BTreeMap<String, Vec<u16>> = BTreeMap::new();
    // 同一个族有多个文件（Regular / Bold / 变体）时，任一文件含汉字就算「中文字体」
    let mut cjk: BTreeMap<String, bool> = BTreeMap::new();
    // 展示名（中文名）：同一个族取第一个读到的
    let mut display: BTreeMap<String, String> = BTreeMap::new();
    // 族名 → 文件路径（`face_bytes` 用）；同一个族取第一个读到的文件
    let mut index: HashMap<String, PathBuf> = HashMap::new();
    for path in files {
        // 单个字体文件读失败（权限 / 损坏）就跳过，不影响整体
        let data = match fs::read(&path) {
            Ok(data) => data,
            Err(_) => continue,
        };
        for (family, display_name, weight, has_cjk) in parse_font_file(&data) {
            let weights = map.entry(family.clone()).or_default();
            if !weights.contains(&weight) {
                weights.push(weight);
            }
            if has_cjk {
                cjk.insert(family.clone(), true);
            }
            if let Some(name) = display_name {
                display.entry(family.clone()).or_insert(name);
            }
            index.entry(family).or_insert_with(|| path.clone());
        }
    }
    if let Ok(mut guard) = family_index().lock() {
        *guard = index;
    }

    map.into_iter()
        // macOS 内部字体（族名以 `.` 开头，如 `.Apple SD Gothic NeoI`）：Font Book 里也不显示，不给用户选
        .filter(|(family, _)| !family.starts_with('.'))
        .map(|(family, mut weights)| {
            weights.sort_unstable();
            let is_cjk = cjk.get(&family).copied().unwrap_or(false);
            FontFamily {
                display: display.get(&family).cloned(),
                family,
                weights,
                cjk: is_cjk,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 解析不到表时返回空() {
        assert!(parse_font_file(&[0u8; 8]).is_empty());
    }

    #[test]
    fn 能解析本机一个字体文件() {
        // 找任意一个系统字体文件：解析出族名与字重（拿不到就跳过，CI 上没有字体目录）
        let mut files = Vec::new();
        for dir in font_dirs() {
            walk(&dir, 0, &mut files);
            if !files.is_empty() {
                break;
            }
        }
        let Some(path) = files.first() else { return };
        let data = fs::read(path).expect("读字体文件");
        let parsed = parse_font_file(&data);
        assert!(!parsed.is_empty(), "应当至少解析出一个族名");
        assert!(parsed.iter().all(|(name, _, _, _)| !name.trim().is_empty()));
    }

    #[test]
    fn 字重去重且升序() {
        let families = list_families();
        for family in &families {
            let mut sorted = family.weights.clone();
            sorted.sort_unstable();
            sorted.dedup();
            assert_eq!(sorted, family.weights);
        }
    }

    #[test]
    fn 中文字体靠_cmap_识别() {
        // 没有字体目录的 CI 直接跳过
        let families = list_families();
        if families.is_empty() {
            return;
        }
        assert!(
            families.iter().any(|f| f.cjk),
            "本机应当至少有一个含常用汉字的字体（PingFang / Songti / Heiti…）"
        );
        assert!(
            families.iter().any(|f| !f.cjk),
            "也应当存在纯西文字体（否则「只看中文字体」的过滤就没有意义）"
        );
    }

    fn record(platform: u16, language: u16, name_id: u16, text: &str) -> FamilyNameRecord {
        FamilyNameRecord {
            platform,
            encoding: 1,
            language,
            name_id,
            text: text.to_string(),
        }
    }

    #[test]
    fn 展示名优先简体中文() {
        // 2026-12-12 用户反馈「字体列表全是繁体」：Apple 字体的 zh-TW 记录排在 zh-CN 前面
        let records = vec![
            record(3, 0x0404, 1, "宋體-簡"),
            record(3, 0x0804, 1, "宋体-简"),
            record(3, 0x0409, 1, "Songti SC"),
        ];
        assert_eq!(display_family_name(&records).as_deref(), Some("宋体-简"));
        // 渲染名仍然取英文 / 中性名
        assert_eq!(render_family_name(&records).as_deref(), Some("Songti SC"));
    }

    #[test]
    fn 只有繁体时退回繁体() {
        let records = vec![
            record(3, 0x0404, 1, "宋體-繁"),
            record(3, 0x0409, 1, "Songti TC"),
        ];
        assert_eq!(display_family_name(&records).as_deref(), Some("宋體-繁"));
    }

    #[test]
    fn 按族名取字体字节() {
        // 没有字体目录的 CI 直接跳过
        let families = list_families();
        let Some(first) = families.first() else { return };
        let bytes = face_bytes(&first.family).expect("枚举出来的族名应当读得到字体文件");
        assert!(!bytes.is_empty());
        assert!(face_bytes("__不存在的字体__").is_err());
    }
}


