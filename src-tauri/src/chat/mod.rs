//! 对话与消息：**标准的两张表**（`conversations` + `messages`）。
//!
//! 2026-12-11 用户要求：「按 conversations 和 messages 表设计，历史数据不兼容不迁移，
//! 记忆层先不做，只需 messages 短期记忆即可」。
//!
//! 因此这里只有两层：
//! - `conversations`：一条对话 = 一个会话（属于某项目），带标题与**会话级设置**（`settings` JSON：
//!   思考强度 / 语言模型 / 图像模型 / 浮窗显隐），`message_count` 由查询聚合，不冗余存；
//! - `messages`：**按条追加**的消息流（`seq` 单调递增），`role` = user / agent / system，
//!   `kind` = `text`（普通气泡）/ `run`（执行卡，`meta` 存动作 / 思考 / 统计）。
//!
//! 为什么执行卡也放 `messages`：它和气泡是同一条时间线，分两张表就得在应用层再拼一次，
//! 排序错位就是这么来的。`kind` 一分流，前端一条查询就能还原 `messages` + `runs`。
//!
//! 老的 `projects.chat` 整段 JSON **不再读写**（用户明确「历史数据不兼容不迁移」），
//! 字段保留只为老库能正常打开。

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::storage;

/// 单个字段上限（与项目 graph 同级保护，防止异常写入把库撑爆）
const MAX_TEXT_BYTES: usize = 1_000_000;
const MAX_META_BYTES: usize = 4 * 1024 * 1024;
/// 一次最多返回多少条（前端按需分页时用）
const MAX_PAGE: i64 = 500;

/// 会话元信息（列表 / 切换用，不含消息正文）
#[derive(Debug, Clone, Serialize)]
pub struct ConversationMeta {
    pub id: String,
    pub project_id: String,
    pub title: String,
    /// 会话级设置（JSON 字符串，前端自己解释：effort / llmModelId / imageModelId / open）
    pub settings: String,
    pub created_at: i64,
    pub updated_at: i64,
    /// 消息条数（含执行卡）
    pub message_count: i64,
}

/// 一条消息（气泡或执行卡）
#[derive(Debug, Clone, Serialize)]
pub struct ChatMessageRow {
    pub id: String,
    pub conversation_id: String,
    pub seq: i64,
    pub role: String,
    pub kind: String,
    pub content: String,
    /// `@` 提及（JSON 数组）
    pub mentions: String,
    /// 执行卡的负载（JSON 对象）；`text` 类消息为 `{}`
    pub meta: String,
    pub ts: i64,
}

fn new_id(prefix: &str) -> String {
    let ts = storage::now_ms();
    let rand: u64 = rand::random();
    format!("{prefix}_{ts:x}{rand:x}")
}

fn check_len(field: &str, value: &str, max: usize) -> Result<(), String> {
    if value.len() > max {
        return Err(format!("{field} 超过 {}KB 上限", max / 1024));
    }
    Ok(())
}

fn check_json(field: &str, value: &str, max: usize) -> Result<(), String> {
    check_len(field, value, max)?;
    if value.trim().is_empty() {
        return Ok(());
    }
    if serde_json::from_str::<serde_json::Value>(value).is_err() {
        return Err(format!("{field} 不是合法 JSON"));
    }
    Ok(())
}

/// 新建会话（标题空则「新对话」）
pub fn create_conversation(
    conn: &Connection,
    project_id: &str,
    title: &str,
    settings: &str,
) -> Result<ConversationMeta, String> {
    let project_id = project_id.trim();
    if project_id.is_empty() {
        return Err("缺少项目 id".to_string());
    }
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM projects WHERE id = ?1",
            params![project_id],
            |row| row.get(0),
        )
        .map_err(|e| format!("检查项目失败：{e}"))?;
    if exists == 0 {
        return Err(format!("项目不存在：{project_id}"));
    }
    let title = {
        let t = title.trim();
        if t.is_empty() { "新对话" } else { t }
    };
    check_json("会话设置", settings, MAX_META_BYTES)?;

    let id = new_id("conv");
    let now = storage::now_ms();
    conn.execute(
        "INSERT INTO conversations (id, project_id, title, settings, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
        params![id, project_id, title, settings, now],
    )
    .map_err(|e| format!("创建会话失败：{e}"))?;

    Ok(ConversationMeta {
        id,
        project_id: project_id.to_string(),
        title: title.to_string(),
        settings: settings.to_string(),
        created_at: now,
        updated_at: now,
        message_count: 0,
    })
}

/// 把还是「新对话」的会话按第一条用户消息补上标题（幂等）。
///
/// 2026-12-12：`ensureConversationTitle` 曾经在 push 之后判断「有没有用户消息」，
/// 恒为真 → 标题永远不写，历史列表里全叫「新对话」，切换后看起来像「那一条不见了」。
/// 前端已改成写入前判断；这里对**已经写坏的库**做一次自愈。
pub fn backfill_titles(conn: &Connection, project_id: &str) -> Result<usize, String> {
    let changed = conn
        .execute(
            "UPDATE conversations
                SET title = (
                    SELECT substr(replace(replace(trim(m.content), char(10), ' '), char(13), ' '), 1, 24)
                      FROM messages m
                     WHERE m.conversation_id = conversations.id
                       AND m.role = 'user'
                       AND trim(m.content) <> ''
                     ORDER BY m.seq
                     LIMIT 1
                )
              WHERE project_id = ?1
                AND (trim(title) = '' OR title = '新对话')
                AND EXISTS (
                    SELECT 1 FROM messages m
                     WHERE m.conversation_id = conversations.id
                       AND m.role = 'user'
                       AND trim(m.content) <> ''
                )",
            params![project_id.trim()],
        )
        .map_err(|e| format!("补写对话标题失败：{e}"))?;
    Ok(changed)
}

/// 把会话标成「最近使用」（切换对话时调，历史列表才会按最近用过的排序）
pub fn touch_conversation(conn: &Connection, id: &str) -> Result<(), String> {
    let changed = conn
        .execute(
            // 严格大于表里现有的最大值：同一毫秒内切换也能稳定排到最前
            "UPDATE conversations
                SET updated_at = MAX(?2, (SELECT COALESCE(MAX(updated_at), 0) + 1 FROM conversations))
              WHERE id = ?1",
            params![id.trim(), storage::now_ms()],
        )
        .map_err(|e| format!("更新对话时间失败：{e}"))?;
    if changed == 0 {
        return Err(format!("对话不存在：{id}"));
    }
    Ok(())
}

/// 项目下的全部会话（最近更新在前），带消息条数
pub fn list_conversations(
    conn: &Connection,
    project_id: &str,
) -> Result<Vec<ConversationMeta>, String> {
    // 读之前先自愈标题：老数据里全叫「新对话」，列表看起来像同一条
    backfill_titles(conn, project_id)?;
    let mut stmt = conn
        .prepare(
            "SELECT c.id, c.project_id, c.title, c.settings, c.created_at, c.updated_at,
                    (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id)
             FROM conversations c
             WHERE c.project_id = ?1
             -- 同一毫秒创建的会话靠 rowid 兜底，保证「最近插入的在前」稳定
             ORDER BY c.updated_at DESC, c.rowid DESC",
        )
        .map_err(|e| format!("读取会话列表失败：{e}"))?;

    let rows = stmt
        .query_map(params![project_id.trim()], |row| {
            Ok(ConversationMeta {
                id: row.get(0)?,
                project_id: row.get(1)?,
                title: row.get(2)?,
                settings: row.get(3)?,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
                message_count: row.get(6)?,
            })
        })
        .map_err(|e| format!("读取会话列表失败：{e}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取会话列表失败：{e}"))
}

pub fn get_conversation(
    conn: &Connection,
    id: &str,
) -> Result<Option<ConversationMeta>, String> {
    conn.query_row(
        "SELECT c.id, c.project_id, c.title, c.settings, c.created_at, c.updated_at,
                (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id)
         FROM conversations c WHERE c.id = ?1",
        params![id.trim()],
        |row| {
            Ok(ConversationMeta {
                id: row.get(0)?,
                project_id: row.get(1)?,
                title: row.get(2)?,
                settings: row.get(3)?,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
                message_count: row.get(6)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("读取会话失败：{e}"))
}

pub fn rename_conversation(conn: &Connection, id: &str, title: &str) -> Result<(), String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("对话标题不能为空".to_string());
    }
    check_len("对话标题", title, 400)?;
    let changed = conn
        .execute(
            "UPDATE conversations SET title = ?2, updated_at = ?3 WHERE id = ?1",
            params![id.trim(), title, storage::now_ms()],
        )
        .map_err(|e| format!("重命名对话失败：{e}"))?;
    if changed == 0 {
        return Err(format!("对话不存在：{id}"));
    }
    Ok(())
}

/// 会话级设置（思考强度 / 模型选择 / 浮窗显隐）：整段覆盖
pub fn save_settings(conn: &Connection, id: &str, settings: &str) -> Result<(), String> {
    check_json("会话设置", settings, MAX_META_BYTES)?;
    let changed = conn
        .execute(
            "UPDATE conversations SET settings = ?2, updated_at = ?3 WHERE id = ?1",
            params![id.trim(), settings, storage::now_ms()],
        )
        .map_err(|e| format!("保存会话设置失败：{e}"))?;
    if changed == 0 {
        return Err(format!("对话不存在：{id}"));
    }
    Ok(())
}

/// 删除会话（消息随外键级联删除）
pub fn delete_conversation(conn: &Connection, id: &str) -> Result<(), String> {
    let changed = conn
        .execute("DELETE FROM conversations WHERE id = ?1", params![id.trim()])
        .map_err(|e| format!("删除对话失败：{e}"))?;
    if changed == 0 {
        return Err(format!("对话不存在：{id}"));
    }
    Ok(())
}

/// 项目删掉时一起清掉它的会话（外键再清消息）
pub fn delete_project_conversations(conn: &Connection, project_id: &str) -> Result<(), String> {
    conn.execute(
        "DELETE FROM conversations WHERE project_id = ?1",
        params![project_id.trim()],
    )
    .map_err(|e| format!("清理项目对话失败：{e}"))?;
    Ok(())
}

/// 读消息：`limit` 给了就取**最新** N 条再按 `seq` 正序返回
pub fn list_messages(
    conn: &Connection,
    conversation_id: &str,
    limit: Option<i64>,
) -> Result<Vec<ChatMessageRow>, String> {
    let cap = limit.unwrap_or(MAX_PAGE).clamp(1, MAX_PAGE);
    let mut stmt = conn
        .prepare(
            "SELECT id, conversation_id, seq, role, kind, content, mentions, meta, ts
             FROM messages WHERE conversation_id = ?1
             ORDER BY seq DESC LIMIT ?2",
        )
        .map_err(|e| format!("读取消息失败：{e}"))?;

    let rows = stmt
        .query_map(params![conversation_id.trim(), cap], |row| {
            Ok(ChatMessageRow {
                id: row.get(0)?,
                conversation_id: row.get(1)?,
                seq: row.get(2)?,
                role: row.get(3)?,
                kind: row.get(4)?,
                content: row.get(5)?,
                mentions: row.get(6)?,
                meta: row.get(7)?,
                ts: row.get(8)?,
            })
        })
        .map_err(|e| format!("读取消息失败：{e}"))?;

    let mut out = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取消息失败：{e}"))?;
    out.reverse();
    Ok(out)
}

/// 追加一条消息：`seq` 在**同一条 SQL 里**算出来（单语句原子，天然有序）。
/// 同时把会话的 `updated_at` 推一下，历史列表才能按最近使用排序。
#[allow(clippy::too_many_arguments)]
pub fn append_message(
    conn: &Connection,
    id: Option<&str>,
    conversation_id: &str,
    role: &str,
    kind: &str,
    content: &str,
    mentions: &str,
    meta: &str,
    ts: Option<i64>,
) -> Result<ChatMessageRow, String> {
    let conversation_id = conversation_id.trim();
    if conversation_id.is_empty() {
        return Err("缺少对话 id".to_string());
    }
    let role = role.trim();
    if !matches!(role, "user" | "agent" | "system") {
        return Err(format!("未知的消息角色：{role}"));
    }
    let kind = kind.trim();
    if !matches!(kind, "text" | "run") {
        return Err(format!("未知的消息类型：{kind}"));
    }
    check_len("消息正文", content, MAX_TEXT_BYTES)?;
    check_json("提及", mentions, MAX_TEXT_BYTES)?;
    check_json("消息负载", meta, MAX_META_BYTES)?;

    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM conversations WHERE id = ?1",
            params![conversation_id],
            |row| row.get(0),
        )
        .map_err(|e| format!("检查对话失败：{e}"))?;
    if exists == 0 {
        return Err(format!("对话不存在：{conversation_id}"));
    }

    // 前端自带 id 时沿用它（执行卡的 runId 就是消息 id，后续 update 才能对得上）
    let id = match id.map(str::trim) {
        Some(given) if !given.is_empty() => given.to_string(),
        _ => new_id("msg"),
    };
    let ts = ts.unwrap_or_else(storage::now_ms);
    let mentions = if mentions.trim().is_empty() { "[]" } else { mentions };
    let meta = if meta.trim().is_empty() { "{}" } else { meta };

    conn.execute(
        "INSERT INTO messages (id, conversation_id, seq, role, kind, content, mentions, meta, ts)
         VALUES (?1, ?2,
                 (SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE conversation_id = ?2),
                 ?3, ?4, ?5, ?6, ?7, ?8)",
        params![id, conversation_id, role, kind, content, mentions, meta, ts],
    )
    .map_err(|e| format!("写入消息失败：{e}"))?;
    conn.execute(
        "UPDATE conversations SET updated_at = ?2 WHERE id = ?1",
        params![conversation_id, ts],
    )
    .map_err(|e| format!("更新对话时间失败：{e}"))?;

    let seq: i64 = conn
        .query_row("SELECT seq FROM messages WHERE id = ?1", params![id], |row| {
            row.get(0)
        })
        .map_err(|e| format!("读取消息序号失败：{e}"))?;

    Ok(ChatMessageRow {
        id,
        conversation_id: conversation_id.to_string(),
        seq,
        role: role.to_string(),
        kind: kind.to_string(),
        content: content.to_string(),
        mentions: mentions.to_string(),
        meta: meta.to_string(),
        ts,
    })
}

/// 改写一条消息（执行卡流式更新 / 最终态写盘都走这里）。只传要改的字段。
pub fn update_message(
    conn: &Connection,
    id: &str,
    content: Option<&str>,
    meta: Option<&str>,
    ts: Option<i64>,
) -> Result<(), String> {
    if let Some(text) = content {
        check_len("消息正文", text, MAX_TEXT_BYTES)?;
    }
    if let Some(json) = meta {
        check_json("消息负载", json, MAX_META_BYTES)?;
    }
    let changed = conn
        .execute(
            "UPDATE messages
             SET content = COALESCE(?2, content),
                 meta = COALESCE(?3, meta),
                 ts = COALESCE(?4, ts)
             WHERE id = ?1",
            params![id.trim(), content, meta, ts],
        )
        .map_err(|e| format!("更新消息失败：{e}"))?;
    if changed == 0 {
        return Err(format!("消息不存在：{id}"));
    }
    Ok(())
}

pub fn delete_message(conn: &Connection, id: &str) -> Result<(), String> {
    conn.execute("DELETE FROM messages WHERE id = ?1", params![id.trim()])
        .map_err(|e| format!("删除消息失败：{e}"))?;
    Ok(())
}

/// 清空一条对话的消息（保留会话本身与设置）
pub fn clear_messages(conn: &Connection, conversation_id: &str) -> Result<(), String> {
    conn.execute(
        "DELETE FROM messages WHERE conversation_id = ?1",
        params![conversation_id.trim()],
    )
    .map_err(|e| format!("清空消息失败：{e}"))?;
    Ok(())
}

/// 为「复制项目」准备：把源项目的会话与消息整份复制给新项目（id 全部重建）。
pub fn duplicate_project_conversations(
    conn: &Connection,
    from_project: &str,
    to_project: &str,
) -> Result<usize, String> {
    let convs = list_conversations(conn, from_project)?;
    let mut copied = 0usize;
    for conv in convs {
        let new = create_conversation(conn, to_project, &conv.title, &conv.settings)?;
        let msgs = list_messages(conn, &conv.id, None)?;
        for msg in msgs {
            conn.execute(
                "INSERT INTO messages (id, conversation_id, seq, role, kind, content, mentions, meta, ts)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    new_id("msg"),
                    new.id,
                    msg.seq,
                    msg.role,
                    msg.kind,
                    msg.content,
                    msg.mentions,
                    msg.meta,
                    msg.ts
                ],
            )
            .map_err(|e| format!("复制消息失败：{e}"))?;
        }
        copied += 1;
    }
    Ok(copied)
}

/// 前端传过来的设置 / 提及字段可能是空串或 `null`，统一归一化成合法 JSON
pub fn normalize_json_field(value: Option<String>, fallback: &str) -> String {
    match value {
        Some(v) if !v.trim().is_empty() => v,
        _ => fallback.to_string(),
    }
}

/// 会话设置的强类型视图（只用于测试与文档，前端自己解析）
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ConversationSettings {
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default, rename = "llmModelId")]
    pub llm_model_id: Option<String>,
    #[serde(default, rename = "imageModelId")]
    pub image_model_id: Option<String>,
    #[serde(default)]
    pub open: Option<bool>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn() -> Connection {
        let conn = Connection::open_in_memory().expect("open");
        conn.pragma_update(None, "foreign_keys", "ON").expect("fk");
        storage::apply_migrations(&conn).expect("migrate");
        conn
    }

    fn project(conn: &Connection, name: &str) -> String {
        crate::projects::create(conn, name).expect("project").id
    }

    #[test]
    fn create_list_and_rename() {
        let conn = conn();
        let pid = project(&conn, "P");
        let a = create_conversation(&conn, &pid, "第一轮", "{}").expect("a");
        let b = create_conversation(&conn, &pid, "", "{}").expect("b");
        assert_eq!(b.title, "新对话");

        let list = list_conversations(&conn, &pid).expect("list");
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, b.id); // 最近创建 / 更新在前
        assert_eq!(list[1].id, a.id);

        rename_conversation(&conn, &a.id, "改名").expect("rename");
        assert_eq!(
            get_conversation(&conn, &a.id).expect("get").expect("some").title,
            "改名"
        );
        assert!(rename_conversation(&conn, "nope", "x").is_err());
    }

    #[test]
    fn append_assigns_increasing_seq_and_touches_conversation() {
        let conn = conn();
        let pid = project(&conn, "P");
        let conv = create_conversation(&conn, &pid, "c", "{}").expect("conv");

        let m1 = append_message(&conn, None, &conv.id, "user", "text", "你好", "[]", "{}", Some(1000))
            .expect("m1");
        let m2 = append_message(&conn, None, &conv.id, "agent", "run", "好的", "[]", r#"{"a":1}"#, Some(2000))
            .expect("m2");
        assert_eq!(m1.seq, 1);
        assert_eq!(m2.seq, 2);
        assert_eq!(m1.ts, 1000);

        let msgs = list_messages(&conn, &conv.id, None).expect("msgs");
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].content, "你好");
        assert_eq!(msgs[1].kind, "run");

        // 会话 updated_at 被推到最新一条的 ts，列表才能按最近使用排序
        let meta = get_conversation(&conn, &conv.id).expect("get").expect("some");
        assert_eq!(meta.updated_at, 2000);
        assert_eq!(meta.message_count, 2);
    }

    #[test]
    fn list_messages_limit_returns_latest_in_order() {
        let conn = conn();
        let pid = project(&conn, "P");
        let conv = create_conversation(&conn, &pid, "c", "{}").expect("conv");
        for i in 1..=5 {
            append_message(&conn, None, &conv.id, "user", "text", &format!("m{i}"), "[]", "{}", Some(i))
                .expect("append");
        }
        let last2 = list_messages(&conn, &conv.id, Some(2)).expect("list");
        assert_eq!(last2.len(), 2);
        assert_eq!(last2[0].content, "m4");
        assert_eq!(last2[1].content, "m5");
    }

    #[test]
    fn update_message_only_touches_given_fields() {
        let conn = conn();
        let pid = project(&conn, "P");
        let conv = create_conversation(&conn, &pid, "c", "{}").expect("conv");
        let m = append_message(&conn, None, &conv.id, "agent", "run", "半截", "[]", "{}", Some(10))
            .expect("m");

        update_message(&conn, &m.id, Some("完成"), Some(r#"{"ok":true}"#), None).expect("update");
        let msgs = list_messages(&conn, &conv.id, None).expect("list");
        assert_eq!(msgs[0].content, "完成");
        assert_eq!(msgs[0].meta, r#"{"ok":true}"#);
        assert_eq!(msgs[0].ts, 10);
    }

    #[test]
    fn delete_conversation_cascades_messages() {
        let conn = conn();
        let pid = project(&conn, "P");
        let conv = create_conversation(&conn, &pid, "c", "{}").expect("conv");
        append_message(&conn, None, &conv.id, "user", "text", "hi", "[]", "{}", None).expect("m");
        delete_conversation(&conn, &conv.id).expect("delete");
        assert_eq!(list_conversations(&conn, &pid).expect("list").len(), 0);
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0))
            .expect("count");
        assert_eq!(count, 0);
    }

    #[test]
    fn delete_project_clears_conversations() {
        let conn = conn();
        let pid = project(&conn, "P");
        let conv = create_conversation(&conn, &pid, "c", "{}").expect("conv");
        append_message(&conn, None, &conv.id, "user", "text", "hi", "[]", "{}", None).expect("m");
        delete_project_conversations(&conn, &pid).expect("clear");
        assert_eq!(list_conversations(&conn, &pid).expect("list").len(), 0);
    }

    #[test]
    fn backfill_titles_uses_first_user_message() {
        let conn = conn();
        let pid = project(&conn, "P");
        let conv = create_conversation(&conn, &pid, "新对话", "{}").expect("conv");
        append_message(&conn, None, &conv.id, "user", "text", "做一张火锅主图\n第二行不要", "[]", "{}", Some(1))
            .expect("m");
        append_message(&conn, None, &conv.id, "user", "text", "第二句不该当标题", "[]", "{}", Some(2))
            .expect("m2");

        let changed = backfill_titles(&conn, &pid).expect("backfill");
        assert_eq!(changed, 1);
        let got = get_conversation(&conn, &conv.id).expect("get").expect("some");
        assert_eq!(got.title, "做一张火锅主图 第二行不要");
        // 幂等：已经补过的标题不再动
        assert_eq!(backfill_titles(&conn, &pid).expect("again"), 0);
    }

    #[test]
    fn backfill_keeps_manual_title_and_skips_empty_conversations() {
        let conn = conn();
        let pid = project(&conn, "P");
        let named = create_conversation(&conn, &pid, "我自己起的名字", "{}").expect("named");
        append_message(&conn, None, &named.id, "user", "text", "随便说点", "[]", "{}", None).expect("m");
        let empty = create_conversation(&conn, &pid, "新对话", "{}").expect("empty");

        assert_eq!(backfill_titles(&conn, &pid).expect("backfill"), 0);
        assert_eq!(
            get_conversation(&conn, &named.id).expect("get").expect("some").title,
            "我自己起的名字"
        );
        assert_eq!(
            get_conversation(&conn, &empty.id).expect("get").expect("some").title,
            "新对话"
        );
    }

    #[test]
    fn touch_moves_conversation_to_top() {
        let conn = conn();
        let pid = project(&conn, "P");
        let a = create_conversation(&conn, &pid, "A", "{}").expect("a");
        let b = create_conversation(&conn, &pid, "B", "{}").expect("b");
        assert_eq!(list_conversations(&conn, &pid).expect("list")[0].id, b.id);

        touch_conversation(&conn, &a.id).expect("touch");
        assert_eq!(list_conversations(&conn, &pid).expect("list")[0].id, a.id);
        assert!(touch_conversation(&conn, "nope").is_err());
    }

    #[test]
    fn rejects_bad_role_and_kind() {
        let conn = conn();
        let pid = project(&conn, "P");
        let conv = create_conversation(&conn, &pid, "c", "{}").expect("conv");
        assert!(append_message(&conn, None, &conv.id, "robot", "text", "x", "[]", "{}", None).is_err());
        assert!(append_message(&conn, None, &conv.id, "user", "image", "x", "[]", "{}", None).is_err());
        assert!(append_message(&conn, None, "conv_missing", "user", "text", "x", "[]", "{}", None).is_err());
    }

    #[test]
    fn duplicate_project_copies_conversations_and_messages() {
        let conn = conn();
        let src = project(&conn, "源");
        let conv = create_conversation(&conn, &src, "第一轮", r#"{"open":true}"#).expect("conv");
        append_message(&conn, None, &conv.id, "user", "text", "做张海报", "[]", "{}", Some(5))
            .expect("m");
        append_message(&conn, None, &conv.id, "agent", "run", "好的", "[]", r#"{"status":"done"}"#, Some(6))
            .expect("m2");

        let copy = crate::projects::duplicate(&conn, &src).expect("dup");
        let copied = list_conversations(&conn, &copy.id).expect("list");
        assert_eq!(copied.len(), 1);
        assert_eq!(copied[0].title, "第一轮");
        assert_ne!(copied[0].id, conv.id);
        let msgs = list_messages(&conn, &copied[0].id, None).expect("msgs");
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].content, "做张海报");
        assert_eq!(msgs[1].kind, "run");
        assert_ne!(msgs[0].id, msgs[1].id);
    }
}
