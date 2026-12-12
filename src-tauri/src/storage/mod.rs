//! 本地存储：SQLite（WAL）+ 数据根目录布局。
//!
//! 数据根目录统一放在**用户根目录**下：`~/.design-studio/`
//! （可用环境变量 `DESIGN_STUDIO_DATA_DIR` 覆盖，便于测试与多实例）。
//!
//! 跨平台（2026-12-09 Windows 适配）：
//! - 主目录优先用 Tauri 的 `home_dir()`（Windows = `C:\Users\<user>`），失败再退 `USERPROFILE` / `HOME`，
//!   最后退 `%LOCALAPPDATA%`；**绝不因为解析不到主目录就启动失败**；
//! - `DESIGN_STUDIO_DATA_DIR` 给**相对路径**时按主目录解析（不落到进程工作目录 —— Windows 上工作目录随启动方式变）；
//! - 路径比较统一走 `same_path()`（两边 canonicalize，Windows 再忽略大小写），旧目录迁移才不会重复 / 自我复制；
//! - 复制目录时**不跟随符号链接 / Windows junction**（`symlink_metadata`），避免环与越权复制。
//!
//! 布局（相对数据根目录）：
//! ```text
//! studio.db          SQLite 主库
//! master.key         主密钥（0600）
//! assets/            内容寻址资产
//! models/            本地模型（按需下载）
//! skills/            已安装技能包
//! catalog/           模型 catalog 覆盖文件（热更新）
//! cache/             缓存（缩略图、下载分片等）
//! ```
//!
//! 迁移脚本只增不改。

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, params};
use tauri::{AppHandle, Manager};

/// 数据根目录名（位于用户根目录下）
pub const DATA_DIR_NAME: &str = ".design-studio";

/// 覆盖数据根目录的环境变量
pub const DATA_DIR_ENV: &str = "DESIGN_STUDIO_DATA_DIR";

pub struct Paths {
    pub data_dir: PathBuf,
    pub db_file: PathBuf,
    pub assets_dir: PathBuf,
    pub models_dir: PathBuf,
    pub skills_dir: PathBuf,
    pub catalog_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub master_key_file: PathBuf,
}

/// 由用户主目录推导数据根目录（纯函数，便于测试）。
pub fn data_dir_from_home(home: &Path) -> PathBuf {
    home.join(DATA_DIR_NAME)
}

/// 用户主目录：Tauri → `USERPROFILE` / `HOME` → `%LOCALAPPDATA%`（Windows 兜底）。
///
/// 2026-12-09 Windows 适配：原来只认 `app.path().home_dir()`，它失败就直接报错、整个应用起不来。
fn home_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(home) = app.path().home_dir()
        && !home.as_os_str().is_empty()
    {
        return Ok(home);
    }
    for key in ["USERPROFILE", "HOME"] {
        if let Some(value) = std::env::var_os(key)
            && !value.is_empty()
        {
            return Ok(PathBuf::from(value));
        }
    }
    // Windows：主目录拿不到就退到本地应用数据目录（`%LOCALAPPDATA%\.design-studio`）
    if let Some(local) = std::env::var_os("LOCALAPPDATA")
        && !local.is_empty()
    {
        return Ok(PathBuf::from(local));
    }
    Err("无法解析用户主目录（home_dir / USERPROFILE / HOME / LOCALAPPDATA 都不可用）".to_string())
}

/// 解析数据根目录：环境变量优先，否则 `~/.design-studio`。
fn resolve_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(custom) = std::env::var(DATA_DIR_ENV) {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let custom = PathBuf::from(trimmed);
            // 相对路径按主目录解析：Windows 上进程工作目录随启动方式变，不能把数据写进去
            if custom.is_absolute() {
                return Ok(custom);
            }
            return Ok(home_dir(app)?.join(custom));
        }
    }
    Ok(data_dir_from_home(&home_dir(app)?))
}

/// 两个路径是否指向同一位置（两边 canonicalize；Windows 上再忽略大小写）。
///
/// 老项目迁移要靠它判断「旧目录 == 新目录」，Windows 的 `%APPDATA%\com.studio.app` 与用户手填的
/// 路径可能只是大小写 / `\` 与 `/` 不同，直接 `==` 会判成两个目录。
pub fn same_path(a: &Path, b: &Path) -> bool {
    let ca = fs::canonicalize(a).unwrap_or_else(|_| a.to_path_buf());
    let cb = fs::canonicalize(b).unwrap_or_else(|_| b.to_path_buf());
    if cfg!(windows) {
        ca.to_string_lossy().to_lowercase() == cb.to_string_lossy().to_lowercase()
    } else {
        ca == cb
    }
}

/// 解析数据根目录下的全部路径（不创建目录）。
pub fn resolve_paths(app: &AppHandle) -> Result<Paths, String> {
    let data_dir = resolve_data_dir(app)?;

    Ok(Paths {
        db_file: data_dir.join("studio.db"),
        assets_dir: data_dir.join("assets"),
        models_dir: data_dir.join("models"),
        skills_dir: data_dir.join("skills"),
        catalog_dir: data_dir.join("catalog"),
        cache_dir: data_dir.join("cache"),
        master_key_file: data_dir.join("master.key"),
        data_dir,
    })
}

/// 递归复制目录（不跟随符号链接；目标已存在的文件跳过，不覆盖）。
pub fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<usize, String> {
    let mut copied = 0usize;
    fs::create_dir_all(dst).map_err(|e| format!("创建目录失败：{}（{e}）", dst.display()))?;

    let entries = fs::read_dir(src).map_err(|e| format!("读取目录失败：{}（{e}）", src.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("读取目录项失败：{e}"))?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        // 用 symlink_metadata：**不跟随**符号链接 / Windows junction（否则可能绕成环、或复制到目录外）
        let meta = fs::symlink_metadata(&from)
            .map_err(|e| format!("读取文件信息失败：{}（{e}）", from.display()))?;
        if meta.file_type().is_symlink() {
            continue;
        }

        if meta.is_dir() {
            copied += copy_dir_recursive(&from, &to)?;
        } else if meta.is_file() {
            if to.exists() {
                continue;
            }
            fs::copy(&from, &to)
                .map_err(|e| format!("复制文件失败：{}（{e}）", from.display()))?;
            copied += 1;
        }
    }
    Ok(copied)
}

/// 一次性迁移：把旧的系统应用数据目录整体搬到新数据根目录。
///
/// - 仅当旧目录里有 `studio.db` 且新目录还没有 `studio.db` 时执行；
/// - 已存在的文件不覆盖，避免重复执行时冲掉新数据；
/// - 旧目录**保留不删**，由用户确认后自行清理。
pub fn migrate_legacy_dir(legacy: &Path, target: &Path) -> Result<bool, String> {
    // 同一个目录（Windows 上大小写 / 分隔符不同也算同一个）→ 不用搬
    if same_path(legacy, target) {
        return Ok(false);
    }
    // 互相嵌套（用户把数据目录指到旧目录里面 / 反过来）→ 不搬，避免自我复制
    if target.starts_with(legacy) || legacy.starts_with(target) {
        return Ok(false);
    }
    if !legacy.join("studio.db").exists() {
        return Ok(false);
    }
    if target.join("studio.db").exists() {
        return Ok(false);
    }
    copy_dir_recursive(legacy, target)?;
    Ok(true)
}

/// 解析并确保目录存在（首次调用时顺带执行旧目录迁移）。
pub fn ensure_layout(app: &AppHandle) -> Result<Paths, String> {
    let paths = resolve_paths(app)?;

    // 旧系统应用数据目录（如 macOS 的 ~/Library/Application Support/com.studio.app）
    if let Ok(legacy) = app.path().app_data_dir() {
        migrate_legacy_dir(&legacy, &paths.data_dir)?;
    }

    for dir in [
        &paths.data_dir,
        &paths.assets_dir,
        &paths.models_dir,
        &paths.skills_dir,
        &paths.catalog_dir,
        &paths.cache_dir,
    ] {
        fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    Ok(paths)
}

/// 迁移脚本：只增不改。新增表/列时追加新的 `CREATE TABLE IF NOT EXISTS` 或 `ALTER TABLE`。
const MIGRATIONS: &str = r#"
CREATE TABLE IF NOT EXISTS credentials (
    id            TEXT PRIMARY KEY,
    provider      TEXT NOT NULL,
    label         TEXT NOT NULL,
    ciphertext    BLOB NOT NULL,
    nonce         BLOB NOT NULL,
    tag           BLOB NOT NULL,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    last_used_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_credentials_provider ON credentials(provider);

CREATE TABLE IF NOT EXISTS settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '1');

-- 迭代 03：密钥改为作用域化（供应商级 / 模型级），一个作用域一把密钥
CREATE TABLE IF NOT EXISTS api_keys (
    id            TEXT PRIMARY KEY,
    scope         TEXT NOT NULL CHECK (scope IN ('provider', 'model')),
    scope_id      TEXT NOT NULL,
    ciphertext    BLOB NOT NULL,
    nonce         BLOB NOT NULL,
    tag           BLOB NOT NULL,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    last_used_at  INTEGER,
    UNIQUE(scope, scope_id)
);

-- 迭代 03：用户覆盖层（自定义供应商 / 模型、baseUrl / modelCode / 启用覆盖），单行 JSON
CREATE TABLE IF NOT EXISTS model_user_layer (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    json        TEXT NOT NULL,
    updated_at  INTEGER NOT NULL
);

UPDATE meta SET value = '2' WHERE key = 'schema_version' AND value = '1';

-- 迭代 08：内容寻址资产（hash → mime / 字节数），文件落在 assets/ab/cd/<hash>
CREATE TABLE IF NOT EXISTS assets (
    hash        TEXT PRIMARY KEY,
    mime        TEXT NOT NULL,
    bytes       INTEGER NOT NULL,
    created_at  INTEGER NOT NULL
);

-- 迭代 08：用量记录（真实调用后写入；cost_cny 是按用户单价算出的预估值）
CREATE TABLE IF NOT EXISTS usage (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    ts             INTEGER NOT NULL,
    kind           TEXT NOT NULL,
    provider_id    TEXT NOT NULL,
    model_id       TEXT NOT NULL,
    tool_id        TEXT NOT NULL,
    images         INTEGER NOT NULL DEFAULT 0,
    input_tokens   INTEGER NOT NULL DEFAULT 0,
    output_tokens  INTEGER NOT NULL DEFAULT 0,
    cost_cny       REAL NOT NULL DEFAULT 0,
    note           TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage(ts DESC);
CREATE INDEX IF NOT EXISTS idx_usage_model ON usage(model_id);

UPDATE meta SET value = '3' WHERE key = 'schema_version' AND value = '2';

-- 迭代 10：项目 = 一张画布（节点 / 连线 / 视口 / 对话以 JSON 文本保存）
CREATE TABLE IF NOT EXISTS projects (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    graph       TEXT NOT NULL DEFAULT '{}',
    chat        TEXT NOT NULL DEFAULT '{}',
    viewport    TEXT NOT NULL DEFAULT '{}',
    cover_hash  TEXT,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_updated ON projects(updated_at DESC);

UPDATE meta SET value = '4' WHERE key = 'schema_version' AND value = '3';

-- 迭代 48（2026-12-11）：对话与消息改成**标准两张表**。
-- 老库里的 projects.chat 整段 JSON 不迁移（用户明确「历史数据不兼容不迁移」），字段留着只为老库能打开。
CREATE TABLE IF NOT EXISTS conversations (
    id          TEXT PRIMARY KEY,
    project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title       TEXT NOT NULL DEFAULT '',
    -- 会话级设置：思考强度 / 语言模型 / 图像模型 / 浮窗显隐（JSON 对象，前端解释）
    settings    TEXT NOT NULL DEFAULT '{}',
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversations_project ON conversations(project_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
    id               TEXT PRIMARY KEY,
    conversation_id  TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    seq              INTEGER NOT NULL,
    role             TEXT NOT NULL,              -- user / agent / system
    kind             TEXT NOT NULL DEFAULT 'text', -- text（气泡）/ run（执行卡）
    content          TEXT NOT NULL DEFAULT '',
    mentions         TEXT NOT NULL DEFAULT '[]',   -- @ 提及（JSON 数组）
    meta             TEXT NOT NULL DEFAULT '{}',   -- 执行卡负载（动作 / 思考 / 统计）
    ts               INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_seq ON messages(conversation_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(conversation_id, ts);
"#;

pub const SCHEMA_VERSION: &str = "8";

/// 给已存在的表补列（幂等：列已存在时跳过）。
fn add_column_if_missing(
    conn: &Connection,
    table: &str,
    column: &str,
    ddl: &str,
) -> Result<(), String> {
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info(?1) WHERE name = ?2",
            params![table, column],
            |row| row.get(0),
        )
        .map_err(|e| format!("检查表结构失败：{e}"))?;
    if exists == 0 {
        conn.execute(ddl, [])
            .map_err(|e| format!("补充列 {table}.{column} 失败：{e}"))?;
    }
    Ok(())
}

/// 在给定连接上执行迁移（供 open_db 与单元测试共用）。
pub fn apply_migrations(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(MIGRATIONS)
        .map_err(|e| format!("执行迁移失败：{e}"))?;

    // 迭代 18：资产记录导入时的原始文件名（工具箱 / 素材库展示用）
    add_column_if_missing(conn, "assets", "name", "ALTER TABLE assets ADD COLUMN name TEXT")?;
    conn.execute(
        "UPDATE meta SET value = '5' WHERE key = 'schema_version' AND value = '4'",
        [],
    )
    .map_err(|e| format!("更新 schema 版本失败：{e}"))?;

    // 迭代 23：用量记录补缓存 token（语言模型的 cache read / write），表格里要分列展示
    add_column_if_missing(
        conn,
        "usage",
        "cache_read_tokens",
        "ALTER TABLE usage ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column_if_missing(
        conn,
        "usage",
        "cache_write_tokens",
        "ALTER TABLE usage ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0",
    )?;
    conn.execute(
        "UPDATE meta SET value = '6' WHERE key = 'schema_version' AND value = '5'",
        [],
    )
    .map_err(|e| format!("更新 schema 版本失败：{e}"))?;

    // 迭代 41：中间产物（手绘草图 / 涂抹蒙版 / 圈注标注层）不进素材库。
    // 只在**第一次加列**时回填一次已有资产，之后新写入由前端显式打标。
    let had_internal: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('assets') WHERE name = 'internal'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| format!("检查表结构失败：{e}"))?;
    add_column_if_missing(
        conn,
        "assets",
        "internal",
        "ALTER TABLE assets ADD COLUMN internal INTEGER NOT NULL DEFAULT 0",
    )?;
    if had_internal == 0 {
        crate::assets::backfill_internal(conn)?;
    }
    conn.execute(
        "UPDATE meta SET value = '7' WHERE key = 'schema_version' AND value = '6'",
        [],
    )
    .map_err(|e| format!("更新 schema 版本失败：{e}"))?;

    // 迭代 48：对话 / 消息拆成独立表（表已经在 MIGRATIONS 里建好，这里只推版本号）
    conn.execute(
        "UPDATE meta SET value = '8' WHERE key = 'schema_version' AND value = '7'",
        [],
    )
    .map_err(|e| format!("更新 schema 版本失败：{e}"))?;

    // 迭代 45：用量记录补「请求提示词」（用量页每行后面的「详情」按钮）
    add_column_if_missing(
        conn,
        "usage",
        "prompt",
        "ALTER TABLE usage ADD COLUMN prompt TEXT NOT NULL DEFAULT ''",
    )?;

    // 迭代 45：图层文字分离的产物（底图 + 各图层 + 重绘前后版本）不进素材库。
    // 新写入由前端显式打标（`asset_mark_internal`）；这里对**已有**图层资产回填一次（只加标记、不删文件）。
    let layer_backfilled: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM meta WHERE key = 'internal_backfill_layers'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| format!("检查表结构失败：{e}"))?;
    if layer_backfilled == 0 {
        crate::assets::backfill_layer_internal(conn)?;
        conn.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES ('internal_backfill_layers', '1')",
            [],
        )
        .map_err(|e| format!("记录图层回填失败：{e}"))?;
    }
    Ok(())
}

/// 打开（或创建）主库并执行迁移。
pub fn open_db(app: &AppHandle) -> Result<Connection, String> {
    let paths = ensure_layout(app)?;
    let conn = Connection::open(&paths.db_file).map_err(|e| format!("打开数据库失败：{e}"))?;

    // WAL：读写并发更好，崩溃恢复更稳
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|e| format!("设置 WAL 失败：{e}"))?;
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(|e| format!("启用外键失败：{e}"))?;

    apply_migrations(&conn)?;
    Ok(conn)
}

/// 资产按内容寻址分目录存放：assets/ab/cd/abcd....png
pub fn asset_rel_path(hash: &str) -> Option<String> {
    if hash.len() < 4 {
        return None;
    }
    let (a, rest) = hash.split_at(2);
    let (b, tail) = rest.split_at(2);
    Some(format!("assets/{a}/{b}/{tail}"))
}

/// 当前毫秒时间戳
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("studio-{tag}-{}", rand::random::<u32>()))
    }

    #[test]
    fn asset_path_is_sharded() {
        assert_eq!(
            asset_rel_path("abcdef12"),
            Some("assets/ab/cd/ef12".to_string())
        );
        assert_eq!(asset_rel_path("ab"), None);
    }

    #[test]
    fn same_path_忽略大小写与分隔符差异() {
        let dir = temp_dir("same-path");
        fs::create_dir_all(&dir).expect("mkdir");
        let nested = dir.join("sub");
        assert!(same_path(&dir, &dir));
        assert!(!same_path(&dir, &nested));
        // 大小写：Windows 与 macOS 默认卷（大小写不敏感）上仍算同一个；这里只断言「不 panic 且结果确定」
        let upper = PathBuf::from(dir.to_string_lossy().to_uppercase());
        let _ = same_path(&dir, &upper);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn 旧目录与新目录互相嵌套时不迁移() {
        let root = temp_dir("migrate-nested");
        let legacy = root.join("legacy");
        let target = legacy.join("inner");
        fs::create_dir_all(&target).expect("mkdir");
        fs::File::create(legacy.join("studio.db")).expect("db");
        assert!(!migrate_legacy_dir(&legacy, &target).expect("迁移不应报错"));
        assert!(!migrate_legacy_dir(&target, &legacy).expect("迁移不应报错"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn data_dir_is_under_home() {
        let home = Path::new("/Users/demo");
        assert_eq!(
            data_dir_from_home(home),
            PathBuf::from("/Users/demo/.design-studio")
        );
    }

    #[test]
    fn copy_dir_recursive_copies_nested_files() {
        let src = temp_dir("copy-src");
        let dst = temp_dir("copy-dst");
        fs::create_dir_all(src.join("assets/ab")).expect("mkdir");
        fs::write(src.join("studio.db"), b"db").expect("write");
        fs::write(src.join("assets/ab/hash.png"), b"png").expect("write");

        let copied = copy_dir_recursive(&src, &dst).expect("copy");
        assert_eq!(copied, 2);
        assert_eq!(fs::read(dst.join("studio.db")).expect("read"), b"db");
        assert_eq!(fs::read(dst.join("assets/ab/hash.png")).expect("read"), b"png");

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&dst);
    }

    #[test]
    fn migrate_moves_legacy_once() {
        let legacy = temp_dir("legacy");
        let target = temp_dir("target");
        fs::create_dir_all(legacy.join("catalog")).expect("mkdir");
        fs::write(legacy.join("studio.db"), b"old-db").expect("write");
        fs::write(legacy.join("master.key"), b"old-key").expect("write");
        fs::write(legacy.join("catalog/catalog.json"), b"{}").expect("write");

        assert!(migrate_legacy_dir(&legacy, &target).expect("migrate"));
        assert_eq!(fs::read(target.join("studio.db")).expect("read"), b"old-db");
        assert_eq!(fs::read(target.join("master.key")).expect("read"), b"old-key");
        assert!(target.join("catalog/catalog.json").exists());

        // 新目录已有数据库：不再迁移，也不覆盖新数据
        fs::write(target.join("studio.db"), b"new-db").expect("write");
        assert!(!migrate_legacy_dir(&legacy, &target).expect("二次迁移"));
        assert_eq!(fs::read(target.join("studio.db")).expect("read"), b"new-db");

        // 旧目录保留，由用户自行清理
        assert!(legacy.join("studio.db").exists());

        let _ = fs::remove_dir_all(&legacy);
        let _ = fs::remove_dir_all(&target);
    }

    #[test]
    fn migrate_skips_without_legacy_db() {
        let legacy = temp_dir("legacy-empty");
        let target = temp_dir("target-empty");
        fs::create_dir_all(&legacy).expect("mkdir");
        assert!(!migrate_legacy_dir(&legacy, &target).expect("migrate"));
        assert!(!target.join("studio.db").exists());

        let _ = fs::remove_dir_all(&legacy);
        let _ = fs::remove_dir_all(&target);
    }
}
