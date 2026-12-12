//! 密钥核心逻辑（与 Tauri 解耦，便于单元测试）。
//!
//! 作用域（scope）：
//! - `provider`：供应商级密钥，该供应商下所有模型默认共用；
//! - `model`   ：模型级密钥，覆盖供应商密钥（例如某个模型走另一家中转）。
//!
//! 一个作用域只保留一把密钥：重复写入即覆盖。
//!
//! 安全红线：任何对外返回的结构都不含明文，只有 `has_key` 与 `masked`。

use rusqlite::{Connection, params};
use serde::Serialize;

use crate::crypto::{self, CredentialSummary, Sealed};
use crate::storage;

pub const SCOPE_PROVIDER: &str = "provider";
pub const SCOPE_MODEL: &str = "model";

/// 旧 `credentials` 表（provider + label）迁移完成标记
const LEGACY_FLAG: &str = "legacy_credentials_imported";

fn random_id(prefix: &str) -> String {
    let mut bytes = [0u8; 16];
    rand::fill(&mut bytes);
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{prefix}_{hex}")
}

#[derive(Serialize)]
pub struct TestResult {
    pub ok: bool,
    pub message: String,
}

fn valid_scope(scope: &str) -> bool {
    scope == SCOPE_PROVIDER || scope == SCOPE_MODEL
}

/// 列出密钥摘要：只暴露存在性与掩码，绝不暴露明文。
pub fn list(
    conn: &Connection,
    master: &[u8; crypto::MASTER_KEY_BYTES],
) -> Result<Vec<CredentialSummary>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, scope, scope_id, ciphertext, nonce, tag, created_at, updated_at, last_used_at
             FROM api_keys ORDER BY scope ASC, scope_id ASC",
        )
        .map_err(|e| format!("查询密钥失败：{e}"))?;

    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Vec<u8>>(3)?,
                row.get::<_, Vec<u8>>(4)?,
                row.get::<_, Vec<u8>>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, i64>(7)?,
                row.get::<_, Option<i64>>(8)?,
            ))
        })
        .map_err(|e| format!("读取密钥失败：{e}"))?;

    let mut out = Vec::new();
    for r in rows {
        let (id, scope, scope_id, ciphertext, nonce, tag, created_at, updated_at, last_used_at) =
            r.map_err(|e| format!("读取密钥失败：{e}"))?;

        let sealed = Sealed { ciphertext, nonce, tag };
        let masked = match crypto::open(master, &sealed) {
            Ok(plain) => crypto::mask(&String::from_utf8_lossy(&plain)),
            // 主密钥不匹配或数据损坏：只提示不可用，不暴露任何内容
            Err(_) => "（无法解密）".to_string(),
        };

        out.push(CredentialSummary {
            id,
            scope,
            scope_id,
            has_key: true,
            masked,
            created_at,
            updated_at,
            last_used_at,
        });
    }

    Ok(out)
}

/// 新增或替换某个作用域的密钥。
pub fn set(
    conn: &Connection,
    master: &[u8; crypto::MASTER_KEY_BYTES],
    scope: &str,
    scope_id: &str,
    secret: &str,
) -> Result<CredentialSummary, String> {
    let scope = scope.trim();
    let scope_id = scope_id.trim();
    if !valid_scope(scope) {
        return Err(format!("无效作用域：{scope}（仅支持 provider 或 model）"));
    }
    if scope_id.is_empty() {
        return Err("作用域目标不能为空".to_string());
    }
    if secret.trim().is_empty() {
        return Err("密钥不能为空".to_string());
    }

    let sealed = crypto::seal(master, secret.as_bytes())?;
    let now = storage::now_ms();

    let existing: Option<(String, i64)> = conn
        .query_row(
            "SELECT id, created_at FROM api_keys WHERE scope = ?1 AND scope_id = ?2",
            params![scope, scope_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .ok();

    let (id, created_at) = match existing {
        Some((id, created_at)) => {
            conn.execute(
                "UPDATE api_keys
                 SET ciphertext = ?1, nonce = ?2, tag = ?3, updated_at = ?4
                 WHERE id = ?5",
                params![sealed.ciphertext, sealed.nonce, sealed.tag, now, id],
            )
            .map_err(|e| format!("更新密钥失败：{e}"))?;
            (id, created_at)
        }
        None => {
            let id = random_id("key");
            conn.execute(
                "INSERT INTO api_keys
                 (id, scope, scope_id, ciphertext, nonce, tag, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    id,
                    scope,
                    scope_id,
                    sealed.ciphertext,
                    sealed.nonce,
                    sealed.tag,
                    now,
                    now
                ],
            )
            .map_err(|e| format!("写入密钥失败：{e}"))?;
            (id, now)
        }
    };

    Ok(CredentialSummary {
        id,
        scope: scope.to_string(),
        scope_id: scope_id.to_string(),
        has_key: true,
        masked: crypto::mask(secret),
        created_at,
        updated_at: now,
        last_used_at: None,
    })
}

/// 删除密钥：立即擦除密文（硬删除，不留软删记录）。
pub fn delete(conn: &Connection, id: &str) -> Result<(), String> {
    let affected = conn
        .execute("DELETE FROM api_keys WHERE id = ?1", params![id])
        .map_err(|e| format!("删除密钥失败：{e}"))?;
    if affected == 0 {
        return Err("密钥不存在".to_string());
    }
    Ok(())
}

/// 校验密钥：确认可解密且非空。
/// ⚠️ 真实连通性测试需要出网（reqwest），当前不发起任何网络请求。
pub fn test(
    conn: &Connection,
    master: &[u8; crypto::MASTER_KEY_BYTES],
    id: &str,
) -> Result<TestResult, String> {
    let row: Option<(Vec<u8>, Vec<u8>, Vec<u8>)> = conn
        .query_row(
            "SELECT ciphertext, nonce, tag FROM api_keys WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .ok();

    let Some((ciphertext, nonce, tag)) = row else {
        return Err("密钥不存在".to_string());
    };

    let sealed = Sealed { ciphertext, nonce, tag };
    match crypto::open(master, &sealed) {
        Ok(plain) if !plain.is_empty() => {
            let now = storage::now_ms();
            let _ = conn.execute(
                "UPDATE api_keys SET last_used_at = ?1 WHERE id = ?2",
                params![now, id],
            );
            Ok(TestResult {
                ok: true,
                message: "本地校验通过（密文可解密、内容非空）。未发起网络请求，连通性测试待出网模块落地。"
                    .to_string(),
            })
        }
        Ok(_) => Ok(TestResult {
            ok: false,
            message: "密钥内容为空".to_string(),
        }),
        Err(e) => Ok(TestResult { ok: false, message: e }),
    }
}

/// 读取某个作用域的密钥明文。
///
/// ⚠️ 仅供 Rust 侧出网时注入请求头使用，**绝不返回前端**。
pub fn get_secret(
    conn: &Connection,
    master: &[u8; crypto::MASTER_KEY_BYTES],
    scope: &str,
    scope_id: &str,
) -> Result<Option<String>, String> {
    let row: Option<(Vec<u8>, Vec<u8>, Vec<u8>)> = conn
        .query_row(
            "SELECT ciphertext, nonce, tag FROM api_keys WHERE scope = ?1 AND scope_id = ?2",
            params![scope, scope_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .ok();

    let Some((ciphertext, nonce, tag)) = row else {
        return Ok(None);
    };

    let plain = crypto::open(master, &Sealed { ciphertext, nonce, tag })?;
    Ok(Some(String::from_utf8_lossy(&plain).to_string()))
}

/// 解析模型应使用的密钥：模型级覆盖优先，其次供应商级。
///
/// ⚠️ 明文只在 Rust 侧流转（注入请求头），不返回前端。
pub fn resolve_secret(
    conn: &Connection,
    master: &[u8; crypto::MASTER_KEY_BYTES],
    provider_id: &str,
    model_id: Option<&str>,
) -> Result<Option<String>, String> {
    if let Some(model_id) = model_id.map(str::trim).filter(|m| !m.is_empty()) {
        if let Some(secret) = get_secret(conn, master, SCOPE_MODEL, model_id)? {
            return Ok(Some(secret));
        }
    }
    get_secret(conn, master, SCOPE_PROVIDER, provider_id)
}

/// 一次性迁移：把旧 `credentials`（provider + label）导入为供应商级密钥。
///
/// - 直接搬运密文 / nonce / tag，不解密，不依赖主密钥；
/// - 同一供应商有多条时保留最近更新的一条；
/// - 用 meta 标记保证只执行一次；**但如果新表为空而旧表仍有数据，会补迁一次**
///   （例如数据库是从旧目录复制来的、标记已置位但数据缺失），避免密钥丢失。
pub fn import_legacy(conn: &Connection) -> Result<usize, String> {
    let flag_set: bool = conn
        .query_row(
            "SELECT value FROM meta WHERE key = ?1",
            params![LEGACY_FLAG],
            |row| row.get::<_, String>(0),
        )
        .is_ok();

    let has_legacy: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'credentials'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map(|n| n > 0)
        .unwrap_or(false);

    let legacy_count: i64 = if has_legacy {
        conn.query_row("SELECT COUNT(*) FROM credentials", [], |row| row.get(0))
            .unwrap_or(0)
    } else {
        0
    };
    let current_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM api_keys", [], |row| row.get(0))
        .unwrap_or(0);

    // 已迁移过，且没有「旧表有数据 / 新表为空」的缺口 → 无需再跑
    if flag_set && !(current_count == 0 && legacy_count > 0) {
        return Ok(0);
    }

    let mut imported = 0usize;
    if has_legacy {
        let mut stmt = conn
            .prepare(
                "SELECT provider, ciphertext, nonce, tag, created_at, updated_at
                 FROM credentials ORDER BY updated_at DESC",
            )
            .map_err(|e| format!("读取旧密钥失败：{e}"))?;

        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Vec<u8>>(1)?,
                    row.get::<_, Vec<u8>>(2)?,
                    row.get::<_, Vec<u8>>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, i64>(5)?,
                ))
            })
            .map_err(|e| format!("读取旧密钥失败：{e}"))?;

        for r in rows {
            let (provider, ciphertext, nonce, tag, created_at, updated_at) =
                r.map_err(|e| format!("读取旧密钥失败：{e}"))?;
            let provider = provider.trim();
            if provider.is_empty() {
                continue;
            }
            let affected = conn
                .execute(
                    "INSERT OR IGNORE INTO api_keys
                     (id, scope, scope_id, ciphertext, nonce, tag, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        random_id("key"),
                        SCOPE_PROVIDER,
                        provider,
                        ciphertext,
                        nonce,
                        tag,
                        created_at,
                        updated_at
                    ],
                )
                .map_err(|e| format!("迁移旧密钥失败：{e}"))?;
            imported += affected;
        }
    }

    conn.execute(
        "INSERT INTO meta(key, value) VALUES (?1, '1')
         ON CONFLICT(key) DO UPDATE SET value = '1'",
        params![LEGACY_FLAG],
    )
    .map_err(|e| format!("写入迁移标记失败：{e}"))?;

    Ok(imported)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (Connection, [u8; crypto::MASTER_KEY_BYTES]) {
        let conn = Connection::open_in_memory().expect("内存库");
        storage::apply_migrations(&conn).expect("迁移");
        let mut master = [0u8; crypto::MASTER_KEY_BYTES];
        rand::fill(&mut master);
        (conn, master)
    }

    #[test]
    fn set_then_list_returns_masked_only() {
        let (conn, master) = setup();
        let summary = set(&conn, &master, SCOPE_PROVIDER, "openai", "sk-proj-abcdefghijkl")
            .expect("set");
        assert!(summary.has_key);
        assert_eq!(summary.masked, "********ijkl");
        assert!(!summary.masked.contains("sk-proj"));

        let items = list(&conn, &master).expect("list");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].scope, SCOPE_PROVIDER);
        assert_eq!(items[0].scope_id, "openai");
        assert_eq!(items[0].masked, "********ijkl");
    }

    #[test]
    fn secret_is_not_stored_in_plaintext() {
        let (conn, master) = setup();
        set(&conn, &master, SCOPE_PROVIDER, "openai", "sk-super-secret-value").expect("set");

        let raw: Vec<u8> = conn
            .query_row("SELECT ciphertext FROM api_keys LIMIT 1", [], |r| r.get(0))
            .expect("query");
        let as_text = String::from_utf8_lossy(&raw);
        assert!(
            !as_text.contains("sk-super-secret-value"),
            "密文列不得包含明文"
        );
    }

    #[test]
    fn same_scope_updates_in_place() {
        let (conn, master) = setup();
        let first = set(&conn, &master, SCOPE_PROVIDER, "openai", "sk-first-key-1111").expect("set 1");
        let second = set(&conn, &master, SCOPE_PROVIDER, "openai", "sk-second-key-2222").expect("set 2");

        assert_eq!(first.id, second.id, "同作用域应覆盖而非新增");
        let items = list(&conn, &master).expect("list");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].masked, "********2222");
    }

    #[test]
    fn provider_and_model_scopes_are_independent() {
        let (conn, master) = setup();
        set(&conn, &master, SCOPE_PROVIDER, "openai", "sk-provider-1111").expect("provider");
        set(&conn, &master, SCOPE_MODEL, "gpt-image-2.6-flare", "sk-model-2222").expect("model");

        let items = list(&conn, &master).expect("list");
        assert_eq!(items.len(), 2);
        assert!(items.iter().any(|c| c.scope == SCOPE_PROVIDER && c.scope_id == "openai"));
        assert!(items
            .iter()
            .any(|c| c.scope == SCOPE_MODEL && c.scope_id == "gpt-image-2.6-flare"));
    }

    #[test]
    fn test_command_verifies_decryptability() {
        let (conn, master) = setup();
        let s = set(&conn, &master, SCOPE_PROVIDER, "google", "AIza-test-key-9999").expect("set");
        let r = test(&conn, &master, &s.id).expect("test");
        assert!(r.ok, "刚写入的密钥应可解密");

        let after = list(&conn, &master).expect("list");
        assert!(after[0].last_used_at.is_some(), "校验后应记录 last_used_at");
    }

    #[test]
    fn wrong_master_key_reports_undecryptable() {
        let (conn, master) = setup();
        set(&conn, &master, SCOPE_PROVIDER, "openai", "sk-abcdefghijkl").expect("set");

        let mut other = [0u8; crypto::MASTER_KEY_BYTES];
        rand::fill(&mut other);

        let items = list(&conn, &other).expect("list 不应抛错");
        assert_eq!(items[0].masked, "（无法解密）");
    }

    #[test]
    fn delete_removes_row() {
        let (conn, master) = setup();
        let s = set(&conn, &master, SCOPE_PROVIDER, "openai", "sk-abcdefghijkl").expect("set");
        delete(&conn, &s.id).expect("delete");
        assert!(list(&conn, &master).expect("list").is_empty());
        assert!(delete(&conn, &s.id).is_err(), "重复删除应报错");
    }

    #[test]
    fn rejects_empty_input_and_bad_scope() {
        let (conn, master) = setup();
        assert!(set(&conn, &master, SCOPE_PROVIDER, "", "sk-x").is_err());
        assert!(set(&conn, &master, SCOPE_PROVIDER, "openai", "   ").is_err());
        assert!(set(&conn, &master, "vendor", "openai", "sk-x").is_err());
    }

    #[test]
    fn import_legacy_moves_rows_once() {
        let (conn, master) = setup();

        // 造两条旧数据：同一供应商，保留最近更新的一条
        let old = crypto::seal(&master, b"sk-legacy-old-1111").expect("seal");
        let new = crypto::seal(&master, b"sk-legacy-new-2222").expect("seal");
        conn.execute(
            "INSERT INTO credentials
             (id, provider, label, ciphertext, nonce, tag, created_at, updated_at)
             VALUES ('cred_old', 'openai', '旧', ?1, ?2, ?3, 1, 100)",
            params![old.ciphertext, old.nonce, old.tag],
        )
        .expect("insert old");
        conn.execute(
            "INSERT INTO credentials
             (id, provider, label, ciphertext, nonce, tag, created_at, updated_at)
             VALUES ('cred_new', 'openai', '默认', ?1, ?2, ?3, 2, 200)",
            params![new.ciphertext, new.nonce, new.tag],
        )
        .expect("insert new");

        let imported = import_legacy(&conn).expect("import");
        assert_eq!(imported, 1, "同一供应商只应导入一条");

        let items = list(&conn, &master).expect("list");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].scope, SCOPE_PROVIDER);
        assert_eq!(items[0].scope_id, "openai");
        assert_eq!(items[0].masked, "********2222", "应保留最近更新的一条");

        assert_eq!(import_legacy(&conn).expect("二次导入"), 0, "只迁移一次");
    }

    #[test]
    fn import_legacy_heals_missing_rows() {
        let (conn, master) = setup();

        // 模拟「标记已置位但新表为空、旧表仍有数据」（例如数据库从旧目录复制而来）
        conn.execute(
            "INSERT INTO meta(key, value) VALUES (?1, '1')",
            params![LEGACY_FLAG],
        )
        .expect("flag");

        let sealed = crypto::seal(&master, b"sk-heal-3333").expect("seal");
        conn.execute(
            "INSERT INTO credentials
             (id, provider, label, ciphertext, nonce, tag, created_at, updated_at)
             VALUES ('cred_heal', 'deepseek', '默认', ?1, ?2, ?3, 1, 2)",
            params![sealed.ciphertext, sealed.nonce, sealed.tag],
        )
        .expect("insert legacy");

        let imported = import_legacy(&conn).expect("heal");
        assert_eq!(imported, 1, "应补迁缺失的密钥");

        let items = list(&conn, &master).expect("list");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].scope_id, "deepseek");
        assert_eq!(items[0].masked, "********3333");
    }

    #[test]
    fn get_secret_returns_plaintext_for_rust_only() {
        let (conn, master) = setup();
        set(&conn, &master, SCOPE_PROVIDER, "openai", "sk-plain-1234").expect("set");

        let secret = get_secret(&conn, &master, SCOPE_PROVIDER, "openai")
            .expect("get")
            .expect("应存在");
        assert_eq!(secret, "sk-plain-1234");

        assert!(
            get_secret(&conn, &master, SCOPE_PROVIDER, "google")
                .expect("get")
                .is_none()
        );
    }

    #[test]
    fn resolve_secret_prefers_model_scope() {
        let (conn, master) = setup();
        set(&conn, &master, SCOPE_PROVIDER, "openai", "sk-provider").expect("provider");
        set(&conn, &master, SCOPE_MODEL, "gpt-image-2.5", "sk-model").expect("model");

        assert_eq!(
            resolve_secret(&conn, &master, "openai", Some("gpt-image-2.5"))
                .expect("resolve")
                .as_deref(),
            Some("sk-model")
        );
        assert_eq!(
            resolve_secret(&conn, &master, "openai", Some("gpt-image-2.6-flare"))
                .expect("resolve")
                .as_deref(),
            Some("sk-provider"),
            "模型级未配置时回落供应商级"
        );
        assert_eq!(
            resolve_secret(&conn, &master, "openai", None)
                .expect("resolve")
                .as_deref(),
            Some("sk-provider")
        );
        assert!(
            resolve_secret(&conn, &master, "google", None)
                .expect("resolve")
                .is_none()
        );
    }

    #[test]
    fn resolve_secret_fails_with_wrong_master_key() {
        let (conn, master) = setup();
        set(&conn, &master, SCOPE_PROVIDER, "openai", "sk-x").expect("set");

        let mut other = [0u8; crypto::MASTER_KEY_BYTES];
        rand::fill(&mut other);
        assert!(resolve_secret(&conn, &other, "openai", None).is_err());
    }
}
