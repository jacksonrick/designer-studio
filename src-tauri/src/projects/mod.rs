//! 项目（= 一张画布）的本地持久化。
//!
//! 一个项目就是一张无限画布：节点、连线、视口一起存。
//! 图与视口以 JSON 文本保存（前端负责结构，Rust 只做存取与体积保护），
//! 这样画布结构演进时不需要改表。
//!
//! **对话已经不在这个表里**（2026-12-11 迭代 48）：消息走 `conversations` / `messages` 两张表
//! （见 `crate::chat`）。`projects.chat` 字段只为老库兼容保留，新写入只放轻量设置。
//!
//! 资产不复制：节点里存的是内容寻址 hash，资产全局去重；
//! 「素材属于哪些项目」由 `asset_projects` 扫描各项目 graph 得出。

use std::collections::BTreeMap;

use rusqlite::{Connection, params};
use serde::Serialize;

use crate::storage;

/// 项目元信息（列表用，不含 graph / chat 正文）
#[derive(Debug, Clone, Serialize)]
pub struct ProjectMeta {
    pub id: String,
    pub name: String,
    /// 封面资产 hash（取画布上第一个有图的节点）
    pub cover_hash: Option<String>,
    pub node_count: i64,
    pub updated_at: i64,
    pub created_at: i64,
}

/// 项目详情（含画布与对话正文）
#[derive(Debug, Clone, Serialize)]
pub struct ProjectDetail {
    pub id: String,
    pub name: String,
    pub graph: String,
    pub chat: String,
    pub viewport: String,
    pub cover_hash: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 单个 JSON 字段的上限（防止异常写入把库撑爆）
const MAX_JSON_BYTES: usize = 8 * 1024 * 1024;

fn new_id() -> String {
    let ts = storage::now_ms();
    let rand: u64 = rand::random();
    format!("prj_{ts:x}{rand:x}")
}

fn check_json(field: &str, json: &str) -> Result<(), String> {
    if json.len() > MAX_JSON_BYTES {
        return Err(format!("{field} 超过 {}MB 上限", MAX_JSON_BYTES / 1024 / 1024));
    }
    if !json.trim().is_empty() && serde_json::from_str::<serde_json::Value>(json).is_err() {
        return Err(format!("{field} 不是合法 JSON"));
    }
    Ok(())
}

pub fn create(conn: &Connection, name: &str) -> Result<ProjectDetail, String> {
    let name = name.trim();
    let name = if name.is_empty() { "未命名项目" } else { name };
    let id = new_id();
    let now = storage::now_ms();

    conn.execute(
        "INSERT INTO projects (id, name, graph, chat, viewport, cover_hash, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, ?6)",
        params![id, name, "{}", "{}", "{}", now],
    )
    .map_err(|e| format!("创建项目失败：{e}"))?;

    Ok(ProjectDetail {
        id,
        name: name.to_string(),
        graph: "{}".to_string(),
        chat: "{}".to_string(),
        viewport: "{}".to_string(),
        cover_hash: None,
        created_at: now,
        updated_at: now,
    })
}

pub fn list(conn: &Connection) -> Result<Vec<ProjectMeta>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, name, cover_hash, graph, created_at, updated_at
             FROM projects ORDER BY updated_at DESC",
        )
        .map_err(|e| format!("读取项目列表失败：{e}"))?;

    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, i64>(5)?,
            ))
        })
        .map_err(|e| format!("读取项目列表失败：{e}"))?;

    let mut out = Vec::new();
    for r in rows {
        let (id, name, cover_hash, graph, created_at, updated_at) =
            r.map_err(|e| format!("读取项目列表失败：{e}"))?;
        out.push(ProjectMeta {
            id,
            name,
            cover_hash,
            node_count: count_nodes(&graph),
            created_at,
            updated_at,
        });
    }
    Ok(out)
}

pub fn get(conn: &Connection, id: &str) -> Result<ProjectDetail, String> {
    conn.query_row(
        "SELECT id, name, graph, chat, viewport, cover_hash, created_at, updated_at
         FROM projects WHERE id = ?1",
        params![id.trim()],
        |row| {
            Ok(ProjectDetail {
                id: row.get(0)?,
                name: row.get(1)?,
                graph: row.get(2)?,
                chat: row.get(3)?,
                viewport: row.get(4)?,
                cover_hash: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            })
        },
    )
    .map_err(|_| format!("项目不存在：{id}"))
}

pub fn save(
    conn: &Connection,
    id: &str,
    graph: &str,
    chat: &str,
    viewport: &str,
    cover_hash: Option<&str>,
) -> Result<i64, String> {
    check_json("画布数据", graph)?;
    check_json("对话记录", chat)?;
    check_json("视口", viewport)?;

    let now = storage::now_ms();
    let changed = conn
        .execute(
            "UPDATE projects
             SET graph = ?2, chat = ?3, viewport = ?4, cover_hash = ?5, updated_at = ?6
             WHERE id = ?1",
            params![id.trim(), graph, chat, viewport, cover_hash, now],
        )
        .map_err(|e| format!("保存项目失败：{e}"))?;

    if changed == 0 {
        return Err(format!("项目不存在：{id}"));
    }
    Ok(now)
}

pub fn rename(conn: &Connection, id: &str, name: &str) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("项目名不能为空".to_string());
    }
    let changed = conn
        .execute(
            "UPDATE projects SET name = ?2, updated_at = ?3 WHERE id = ?1",
            params![id.trim(), name, storage::now_ms()],
        )
        .map_err(|e| format!("重命名失败：{e}"))?;
    if changed == 0 {
        return Err(format!("项目不存在：{id}"));
    }
    Ok(())
}

pub fn duplicate(conn: &Connection, id: &str) -> Result<ProjectDetail, String> {
    let src = get(conn, id)?;
    let new = new_id();
    let now = storage::now_ms();
    let name = format!("{} 副本", src.name);

    conn.execute(
        "INSERT INTO projects (id, name, graph, chat, viewport, cover_hash, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
        params![new, name, src.graph, src.chat, src.viewport, src.cover_hash, now],
    )
    .map_err(|e| format!("复制项目失败：{e}"))?;

    // 对话在独立表里，复制项目要一起带过去（否则副本是个空对话）
    crate::chat::duplicate_project_conversations(conn, &src.id, &new)?;

    Ok(ProjectDetail {
        id: new,
        name,
        graph: src.graph,
        chat: src.chat,
        viewport: src.viewport,
        cover_hash: src.cover_hash,
        created_at: now,
        updated_at: now,
    })
}

pub fn delete(conn: &Connection, id: &str) -> Result<(), String> {
    // 会话 / 消息是独立表：先清掉（外键级联之外再显式删一次，老连接没开 foreign_keys 也不漏）
    crate::chat::delete_project_conversations(conn, id)?;
    let changed = conn
        .execute("DELETE FROM projects WHERE id = ?1", params![id.trim()])
        .map_err(|e| format!("删除项目失败：{e}"))?;
    if changed == 0 {
        return Err(format!("项目不存在：{id}"));
    }
    Ok(())
}

/// 资产 → 引用它的项目（扫描各项目 graph 里的 `assetHash`）。
///
/// 素材库是全局的；「按项目筛选」只是这个映射的一个视图。
pub fn asset_projects(conn: &Connection) -> Result<BTreeMap<String, Vec<String>>, String> {
    let mut stmt = conn
        .prepare("SELECT id, graph FROM projects")
        .map_err(|e| format!("读取项目失败：{e}"))?;

    let rows = stmt
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .map_err(|e| format!("读取项目失败：{e}"))?;

    let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for r in rows {
        let (id, graph) = r.map_err(|e| format!("读取项目失败：{e}"))?;
        for hash in collect_asset_hashes(&graph) {
            map.entry(hash).or_default().push(id.clone());
        }
    }
    Ok(map)
}

/* ============================================================
   纯函数（便于测试）
   ============================================================ */

/// 从 graph JSON 里取出全部 `assetHash`（去重、保持出现顺序）
pub fn collect_asset_hashes(graph: &str) -> Vec<String> {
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
            .and_then(|d| d.get("assetHash"))
            .and_then(|h| h.as_str())
        else {
            continue;
        };
        let hash = hash.trim();
        if hash.is_empty() || out.iter().any(|h| h == hash) {
            continue;
        }
        out.push(hash.to_string());
    }
    out
}

/// graph 里的节点数量（列表页展示用）
pub fn count_nodes(graph: &str) -> i64 {
    serde_json::from_str::<serde_json::Value>(graph)
        .ok()
        .and_then(|v| v.get("nodes").and_then(|n| n.as_array()).map(|a| a.len() as i64))
        .unwrap_or(0)
}

/// 画布封面：第一个有图的节点
pub fn cover_of(graph: &str) -> Option<String> {
    collect_asset_hashes(graph).into_iter().next()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn() -> Connection {
        let conn = Connection::open_in_memory().expect("open");
        storage::apply_migrations(&conn).expect("migrate");
        conn
    }

    #[test]
    fn create_and_get_roundtrip() {
        let conn = conn();
        let p = create(&conn, "春季新品").expect("create");
        assert_eq!(p.name, "春季新品");
        let got = get(&conn, &p.id).expect("get");
        assert_eq!(got.id, p.id);
        assert_eq!(got.graph, "{}");
    }

    #[test]
    fn empty_name_falls_back() {
        let conn = conn();
        let p = create(&conn, "   ").expect("create");
        assert_eq!(p.name, "未命名项目");
    }

    #[test]
    fn save_updates_graph_and_time() {
        let conn = conn();
        let p = create(&conn, "A").expect("create");
        let graph = r#"{"nodes":[{"id":"n1","data":{"assetHash":"abc"}}],"edges":[]}"#;
        save(&conn, &p.id, graph, "{}", "{}", Some("abc")).expect("save");

        let got = get(&conn, &p.id).expect("get");
        assert_eq!(got.graph, graph);
        assert_eq!(got.cover_hash.as_deref(), Some("abc"));
        assert_eq!(count_nodes(&got.graph), 1);
    }

    #[test]
    fn save_rejects_invalid_json() {
        let conn = conn();
        let p = create(&conn, "A").expect("create");
        let err = save(&conn, &p.id, "not json", "{}", "{}", None).unwrap_err();
        assert!(err.contains("不是合法 JSON"));
    }

    #[test]
    fn save_missing_project_errors() {
        let conn = conn();
        assert!(save(&conn, "nope", "{}", "{}", "{}", None).is_err());
        assert!(rename(&conn, "nope", "x").is_err());
        assert!(delete(&conn, "nope").is_err());
    }

    #[test]
    fn rename_and_duplicate_and_delete() {
        let conn = conn();
        let p = create(&conn, "A").expect("create");
        rename(&conn, &p.id, "B").expect("rename");
        assert_eq!(get(&conn, &p.id).expect("get").name, "B");

        let copy = duplicate(&conn, &p.id).expect("duplicate");
        assert_ne!(copy.id, p.id);
        assert_eq!(copy.name, "B 副本");

        assert_eq!(list(&conn).expect("list").len(), 2);
        delete(&conn, &p.id).expect("delete");
        assert_eq!(list(&conn).expect("list").len(), 1);
    }

    #[test]
    fn collect_hashes_dedupes_and_ignores_empty() {
        let graph = r#"{"nodes":[
            {"data":{"assetHash":"h1"}},
            {"data":{"assetHash":"h1"}},
            {"data":{"assetHash":""}},
            {"data":{}},
            {"data":{"assetHash":"h2"}}
        ]}"#;
        assert_eq!(collect_asset_hashes(graph), vec!["h1", "h2"]);
        assert_eq!(cover_of(graph).as_deref(), Some("h1"));
        assert!(collect_asset_hashes("not json").is_empty());
    }

    #[test]
    fn asset_projects_maps_hash_to_projects() {
        let conn = conn();
        let a = create(&conn, "A").expect("create");
        let b = create(&conn, "B").expect("create");
        save(
            &conn,
            &a.id,
            r#"{"nodes":[{"data":{"assetHash":"h1"}}]}"#,
            "{}",
            "{}",
            None,
        )
        .expect("save");
        save(
            &conn,
            &b.id,
            r#"{"nodes":[{"data":{"assetHash":"h1"}},{"data":{"assetHash":"h2"}}]}"#,
            "{}",
            "{}",
            None,
        )
        .expect("save");

        let map = asset_projects(&conn).expect("map");
        assert_eq!(map.get("h1").map(|v| v.len()), Some(2));
        assert_eq!(map.get("h2").map(|v| v.len()), Some(1));
    }
}
