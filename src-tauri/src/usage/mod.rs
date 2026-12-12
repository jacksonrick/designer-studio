//! 用量记录（真实调用后写入，供「设置 → 用量 → 用量统计」出数）。
//!
//! 只记录**预估**费用（按用户在「单价设置」里填的单价计算），不是供应商账单。

use rusqlite::{Connection, params};
use serde::Serialize;

use crate::storage;

/// 一条用量记录
#[derive(Debug, Clone, Serialize)]
pub struct UsageRecord {
    pub id: i64,
    pub ts: i64,
    /// image | llm
    pub kind: String,
    pub provider_id: String,
    pub model_id: String,
    pub tool_id: String,
    /// 图像：生成张数
    pub images: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    /// 语言模型：命中提示缓存读取的 token 数
    pub cache_read_tokens: i64,
    /// 语言模型：写入提示缓存的 token 数
    pub cache_write_tokens: i64,
    /// 预估费用（元）
    pub cost_cny: f64,
    pub note: String,
    /// 这次请求实际发出的提示词（用量页「详情」里看；老记录为空）
    pub prompt: String,
}

/// 提示词最多存多少个字符（防止超长系统提示把库撑爆；超出部分截断）
const PROMPT_MAX_CHARS: usize = 20_000;

/// 新增一条用量记录（不带提示词）
#[allow(clippy::too_many_arguments)]
pub fn add(
    conn: &Connection,
    kind: &str,
    provider_id: &str,
    model_id: &str,
    tool_id: &str,
    images: i64,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    cost_cny: f64,
    note: &str,
) -> Result<i64, String> {
    add_with_prompt(
        conn,
        kind,
        provider_id,
        model_id,
        tool_id,
        images,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        cost_cny,
        note,
        "",
    )
}

/// 同 `add`，但额外记录**这次请求实际发出的提示词**（2026-12-08 用户要求：用量行后面加「详情」看提示词）
#[allow(clippy::too_many_arguments)]
pub fn add_with_prompt(
    conn: &Connection,
    kind: &str,
    provider_id: &str,
    model_id: &str,
    tool_id: &str,
    images: i64,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    cost_cny: f64,
    note: &str,
    prompt: &str,
) -> Result<i64, String> {
    let cost = if cost_cny.is_finite() && cost_cny > 0.0 {
        cost_cny
    } else {
        0.0
    };
    let prompt: String = prompt.trim().chars().take(PROMPT_MAX_CHARS).collect();
    conn.execute(
        "INSERT INTO usage (ts, kind, provider_id, model_id, tool_id, images, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_cny, note, prompt)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            storage::now_ms(),
            kind,
            provider_id,
            model_id,
            tool_id,
            images.max(0),
            input_tokens.max(0),
            output_tokens.max(0),
            cache_read_tokens.max(0),
            cache_write_tokens.max(0),
            cost,
            note,
            prompt,
        ],
    )
    .map_err(|e| format!("写入用量失败：{e}"))?;
    Ok(conn.last_insert_rowid())
}

/// 查询条件（全部可选；都是 `None` 时等价于「最近 N 条」）
#[derive(Debug, Clone, Copy, Default)]
pub struct UsageQuery<'a> {
    pub limit: i64,
    /// 跳过前多少条（分页用）
    pub offset: i64,
    /// 起始时间（含），毫秒时间戳
    pub start_ts: Option<i64>,
    /// 结束时间（不含），毫秒时间戳
    pub end_ts: Option<i64>,
    /// 模型名 / 供应商关键字（不区分大小写的子串匹配）
    pub keyword: Option<&'a str>,
    /// 类型（image | llm），`None` 表示全部
    pub kind: Option<&'a str>,
}

const SELECT_COLUMNS: &str = "id, ts, kind, provider_id, model_id, tool_id, images, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_cny, note, prompt";

/// 与查询条件一致的 WHERE 子句（`query` 与 `count` 共用，保证分页与总数口径一致）
const WHERE_CLAUSE: &str = "WHERE (?1 IS NULL OR ts >= ?1)
           AND (?2 IS NULL OR ts < ?2)
           AND (?3 IS NULL OR model_id LIKE ?3 ESCAPE '\\' OR provider_id LIKE ?3 ESCAPE '\\')
           AND (?4 IS NULL OR kind = ?4)";

/// LIKE 的通配符要转义，否则用户搜 `%` 会匹配到全部
fn like_pattern(keyword: Option<&str>) -> Option<String> {
    keyword.map(|k| {
        let escaped = k
            .trim()
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        format!("%{escaped}%")
    })
}

fn row_to_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<UsageRecord> {
    Ok(UsageRecord {
        id: row.get(0)?,
        ts: row.get(1)?,
        kind: row.get(2)?,
        provider_id: row.get(3)?,
        model_id: row.get(4)?,
        tool_id: row.get(5)?,
        images: row.get(6)?,
        input_tokens: row.get(7)?,
        output_tokens: row.get(8)?,
        cache_read_tokens: row.get(9)?,
        cache_write_tokens: row.get(10)?,
        cost_cny: row.get(11)?,
        note: row.get(12)?,
        prompt: row.get(13)?,
    })
}

/// 按时间倒序查询用量明细；支持时间区间、类型与模型名 / 供应商关键字筛选，分页用 `limit` + `offset`
pub fn query(conn: &Connection, q: UsageQuery<'_>) -> Result<Vec<UsageRecord>, String> {
    let limit = q.limit.clamp(1, 5000);
    let offset = q.offset.max(0);
    let keyword = like_pattern(q.keyword);

    let sql = format!(
        "SELECT {SELECT_COLUMNS} FROM usage
         {WHERE_CLAUSE}
         ORDER BY ts DESC, id DESC LIMIT ?5 OFFSET ?6"
    );

    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("读取用量失败：{e}"))?;

    let rows = stmt
        .query_map(
            params![q.start_ts, q.end_ts, keyword, q.kind, limit, offset],
            row_to_record,
        )
        .map_err(|e| format!("读取用量失败：{e}"))?;

    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| format!("读取用量失败：{e}"))?);
    }
    Ok(out)
}

/// 与 `query` 同筛选条件下的总条数（分页用）
pub fn count(conn: &Connection, q: UsageQuery<'_>) -> Result<i64, String> {
    let keyword = like_pattern(q.keyword);
    let sql = format!("SELECT COUNT(*) FROM usage {WHERE_CLAUSE}");

    conn.query_row(
        &sql,
        params![q.start_ts, q.end_ts, keyword, q.kind],
        |row| row.get(0),
    )
    .map_err(|e| format!("读取用量失败：{e}"))
}

/// 最近 N 条用量（按时间倒序）；仅测试使用，命令层统一走 `query`
#[cfg(test)]
pub fn list(conn: &Connection, limit: i64) -> Result<Vec<UsageRecord>, String> {
    query(
        conn,
        UsageQuery {
            limit,
            ..UsageQuery::default()
        },
    )
}

/// 汇总（按模型聚合），用于统计页
#[derive(Debug, Clone, Serialize)]
pub struct UsageSummary {
    pub model_id: String,
    pub provider_id: String,
    pub calls: i64,
    pub images: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cost_cny: f64,
}

pub fn summary(conn: &Connection) -> Result<Vec<UsageSummary>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT model_id, provider_id, COUNT(*), SUM(images), SUM(input_tokens), SUM(output_tokens), SUM(cost_cny)
             FROM usage GROUP BY model_id, provider_id ORDER BY SUM(cost_cny) DESC, COUNT(*) DESC",
        )
        .map_err(|e| format!("汇总用量失败：{e}"))?;

    let rows = stmt
        .query_map([], |row| {
            Ok(UsageSummary {
                model_id: row.get(0)?,
                provider_id: row.get(1)?,
                calls: row.get(2)?,
                images: row.get(3)?,
                input_tokens: row.get(4)?,
                output_tokens: row.get(5)?,
                cost_cny: row.get(6)?,
            })
        })
        .map_err(|e| format!("汇总用量失败：{e}"))?;

    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| format!("汇总用量失败：{e}"))?);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> Connection {
        let conn = Connection::open_in_memory().expect("内存库");
        storage::apply_migrations(&conn).expect("迁移");
        conn
    }

    #[test]
    fn add_and_list_roundtrip() {
        let conn = setup();
        add(&conn, "image", "openai", "gpt-image-2.5", "generate", 2, 0, 0, 0, 0, 0.7, "测试")
            .expect("add");
        add(
            &conn,
            "llm",
            "deepseek",
            "llm-deepseek-flash",
            "plan",
            0,
            1200,
            300,
            800,
            128,
            0.01,
            "",
        )
        .expect("add");

        let rows = list(&conn, 10).expect("list");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].kind, "llm", "按时间倒序，后写入在前");
        assert_eq!(rows[0].cache_read_tokens, 800);
        assert_eq!(rows[0].cache_write_tokens, 128);
        assert_eq!(rows[1].images, 2);
        assert!((rows[1].cost_cny - 0.7).abs() < 1e-9);
    }

    #[test]
    fn prompt_is_stored_and_capped() {
        let conn = setup();
        add_with_prompt(
            &conn,
            "image",
            "ark",
            "seedream-5.5",
            "generate",
            1,
            0,
            0,
            0,
            0,
            0.2,
            "",
            "  一只戴帽子的猫  ",
        )
        .expect("add");
        let long = "x".repeat(PROMPT_MAX_CHARS + 500);
        add_with_prompt(
            &conn, "llm", "p", "m", "agent", 0, 1, 1, 0, 0, 0.0, "", &long,
        )
        .expect("add");

        let rows = list(&conn, 10).expect("list");
        assert_eq!(rows[0].prompt.len(), PROMPT_MAX_CHARS, "超长提示词按字符截断");
        assert_eq!(rows[1].prompt, "一只戴帽子的猫", "首尾空白去掉");
    }

    #[test]
    fn negative_values_are_clamped() {
        let conn = setup();
        add(&conn, "image", "p", "m", "t", -3, -1, -1, -9, -9, -5.0, "").expect("add");
        let rows = list(&conn, 1).expect("list");
        assert_eq!(rows[0].images, 0);
        assert_eq!(rows[0].input_tokens, 0);
        assert_eq!(rows[0].cache_read_tokens, 0);
        assert_eq!(rows[0].cache_write_tokens, 0);
        assert_eq!(rows[0].cost_cny, 0.0);
    }

    #[test]
    fn summary_groups_by_model() {
        let conn = setup();
        add(&conn, "image", "openai", "m1", "generate", 1, 0, 0, 0, 0, 0.3, "").expect("add");
        add(&conn, "image", "openai", "m1", "generate", 2, 0, 0, 0, 0, 0.6, "").expect("add");
        add(&conn, "image", "ark", "m2", "generate", 1, 0, 0, 0, 0, 0.2, "").expect("add");

        let rows = summary(&conn).expect("summary");
        assert_eq!(rows.len(), 2);
        let m1 = rows.iter().find(|r| r.model_id == "m1").expect("m1");
        assert_eq!(m1.calls, 2);
        assert_eq!(m1.images, 3);
        assert!((m1.cost_cny - 0.9).abs() < 1e-9);
    }

    #[test]
    fn limit_is_clamped() {
        let conn = setup();
        assert!(list(&conn, 0).is_ok());
        assert!(list(&conn, 100_000).is_ok());
    }

    #[test]
    fn query_filters_by_time_and_keyword() {
        let conn = setup();
        add(&conn, "image", "openai", "gpt-image-2.6", "generate", 1, 0, 0, 0, 0, 0.3, "")
            .expect("add");
        add(&conn, "llm", "deepseek", "llm-deepseek-flash", "plan", 0, 10, 5, 0, 0, 0.01, "")
            .expect("add");

        let now = storage::now_ms();
        let all = query(
            &conn,
            UsageQuery {
                limit: 100,
                ..UsageQuery::default()
            },
        )
        .expect("query");
        assert_eq!(all.len(), 2);

        // 关键字：模型名（不区分大小写）与供应商都能命中
        let by_model = query(
            &conn,
            UsageQuery {
                limit: 100,
                keyword: Some("GPT-Image"),
                ..UsageQuery::default()
            },
        )
        .expect("query");
        assert_eq!(by_model.len(), 1);
        assert_eq!(by_model[0].model_id, "gpt-image-2.6");

        let by_provider = query(
            &conn,
            UsageQuery {
                limit: 100,
                keyword: Some("deepseek"),
                ..UsageQuery::default()
            },
        )
        .expect("query");
        assert_eq!(by_provider.len(), 1);
        assert_eq!(by_provider[0].kind, "llm");

        // 关键字里的 LIKE 通配符按字面量处理
        let wildcard = query(
            &conn,
            UsageQuery {
                limit: 100,
                keyword: Some("%"),
                ..UsageQuery::default()
            },
        )
        .expect("query");
        assert!(wildcard.is_empty());

        // 时间区间：左闭右开
        let future = query(
            &conn,
            UsageQuery {
                limit: 100,
                start_ts: Some(now + 60_000),
                ..UsageQuery::default()
            },
        )
        .expect("query");
        assert!(future.is_empty());

        let past = query(
            &conn,
            UsageQuery {
                limit: 100,
                start_ts: Some(now - 60_000),
                end_ts: Some(now + 60_000),
                ..UsageQuery::default()
            },
        )
        .expect("query");
        assert_eq!(past.len(), 2);
    }

    #[test]
    fn query_filters_by_kind_and_paginates() {
        let conn = setup();
        for i in 0..5 {
            add(
                &conn,
                "image",
                "openai",
                format!("m{i}").as_str(),
                "generate",
                1,
                0,
                0,
                0,
                0,
                0.1,
                "",
            )
            .expect("add");
        }
        add(&conn, "llm", "deepseek", "llm-flash", "plan", 0, 10, 5, 0, 0, 0.01, "")
            .expect("add");

        // 类型筛选
        let images = query(
            &conn,
            UsageQuery {
                limit: 100,
                kind: Some("image"),
                ..UsageQuery::default()
            },
        )
        .expect("query");
        assert_eq!(images.len(), 5);
        assert!(images.iter().all(|r| r.kind == "image"));

        let llm = query(
            &conn,
            UsageQuery {
                limit: 100,
                kind: Some("llm"),
                ..UsageQuery::default()
            },
        )
        .expect("query");
        assert_eq!(llm.len(), 1);

        // 总数与筛选条件一致
        let total = count(
            &conn,
            UsageQuery {
                limit: 20,
                kind: Some("image"),
                ..UsageQuery::default()
            },
        )
        .expect("count");
        assert_eq!(total, 5);
        assert_eq!(
            count(&conn, UsageQuery::default()).expect("count"),
            6,
            "不筛选时统计全部"
        );

        // 分页：每页 2 条，第二页与第一页不重复
        let page1 = query(
            &conn,
            UsageQuery {
                limit: 2,
                kind: Some("image"),
                ..UsageQuery::default()
            },
        )
        .expect("page1");
        let page2 = query(
            &conn,
            UsageQuery {
                limit: 2,
                offset: 2,
                kind: Some("image"),
                ..UsageQuery::default()
            },
        )
        .expect("page2");
        assert_eq!(page1.len(), 2);
        assert_eq!(page2.len(), 2);
        let ids: Vec<i64> = page1.iter().chain(page2.iter()).map(|r| r.id).collect();
        let mut uniq = ids.clone();
        uniq.sort_unstable();
        uniq.dedup();
        assert_eq!(uniq.len(), 4, "分页不重复");
    }
}
