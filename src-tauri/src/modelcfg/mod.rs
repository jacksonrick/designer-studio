//! 用户覆盖层（user layer）持久化：单行 JSON 文档。
//!
//! 只记录「用户改了什么」：自定义供应商 / 自定义模型、对内置项的覆盖
//! （baseUrl / modelCode / 协议 / 启用状态）。内置默认仍由 `catalog.json` 提供，
//! 因此应用发版更新内置默认时不会冲掉用户配置。
//!
//! 语义校验（id 冲突、baseUrl 合法性、供应商引用等）在前端
//! `src/models/userLayer.ts` 完成；这里只保证结构合法，避免坏数据落库。

use rusqlite::{Connection, params};
use serde_json::{Map, Value};

use crate::storage;

/// 读取用户层 JSON；未设置时返回 `None`。
pub fn get(conn: &Connection) -> Result<Option<String>, String> {
    let mut stmt = conn
        .prepare("SELECT json FROM model_user_layer WHERE id = 1")
        .map_err(|e| format!("读取用户层失败：{e}"))?;
    let mut rows = stmt
        .query([])
        .map_err(|e| format!("读取用户层失败：{e}"))?;

    match rows.next().map_err(|e| format!("读取用户层失败：{e}"))? {
        Some(row) => Ok(Some(
            row.get::<_, String>(0)
                .map_err(|e| format!("读取用户层失败：{e}"))?,
        )),
        None => Ok(None),
    }
}

/// 写入（覆盖）用户层 JSON。
pub fn set(conn: &Connection, json: &str) -> Result<(), String> {
    validate(json)?;
    conn.execute(
        "INSERT INTO model_user_layer (id, json, updated_at) VALUES (1, ?1, ?2)
         ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
        params![json, storage::now_ms()],
    )
    .map_err(|e| format!("写入用户层失败：{e}"))?;
    Ok(())
}

/// 清空用户层（恢复全部内置默认）。
pub fn clear(conn: &Connection) -> Result<(), String> {
    conn.execute("DELETE FROM model_user_layer WHERE id = 1", [])
        .map_err(|e| format!("清空用户层失败：{e}"))?;
    Ok(())
}

fn require_non_empty_str(
    obj: &Map<String, Value>,
    key: &str,
    ctx: &str,
) -> Result<(), String> {
    let ok = obj
        .get(key)
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if ok {
        Ok(())
    } else {
        Err(format!("{ctx} 缺少非空字符串字段 {key}"))
    }
}

fn validate(json: &str) -> Result<(), String> {
    let value: Value =
        serde_json::from_str(json).map_err(|e| format!("用户层不是合法 JSON：{e}"))?;
    let obj = value
        .as_object()
        .ok_or_else(|| "用户层顶层必须是对象".to_string())?;

    match obj.get("version") {
        Some(v) if v.is_number() => {}
        _ => return Err("用户层缺少 version（应为数字）".to_string()),
    }

    for field in ["customProviders", "customModels"] {
        let Some(v) = obj.get(field) else { continue };
        let arr = v
            .as_array()
            .ok_or_else(|| format!("{field} 必须是数组"))?;
        for (i, item) in arr.iter().enumerate() {
            let ctx = format!("{field}[{i}]");
            let item_obj = item
                .as_object()
                .ok_or_else(|| format!("{ctx} 必须是对象"))?;

            if field == "customProviders" {
                require_non_empty_str(item_obj, "id", &ctx)?;
                require_non_empty_str(item_obj, "defaultBaseUrl", &ctx)?;
            } else {
                require_non_empty_str(item_obj, "id", &ctx)?;
                require_non_empty_str(item_obj, "providerId", &ctx)?;
                require_non_empty_str(item_obj, "modelCode", &ctx)?;
                let modality = item_obj
                    .get("modality")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if modality != "image" && modality != "llm" {
                    return Err(format!("{ctx} 的 modality 必须是 image 或 llm"));
                }
            }
        }
    }

    for field in ["providerOverrides", "modelOverrides"] {
        let Some(v) = obj.get(field) else { continue };
        let map = v
            .as_object()
            .ok_or_else(|| format!("{field} 必须是对象"))?;
        for (key, item) in map {
            if !item.is_object() {
                return Err(format!("{field}[\"{key}\"] 必须是对象"));
            }
        }
    }

    // 单价表：key = 模型 id；value 可以是
    //   - 对象：{ perImage?, inputPerMTok?, outputPerMTok? }（元；当前格式）
    //   - 非负数字：旧格式（只有「元 / 张」一个口径），仍然接受
    if let Some(v) = obj.get("prices") {
        let map = v.as_object().ok_or_else(|| "prices 必须是对象".to_string())?;
        for (key, item) in map {
            let is_non_negative = |value: &Value| {
                value
                    .as_f64()
                    .map(|n| n.is_finite() && n >= 0.0)
                    .unwrap_or(false)
            };
            match item {
                Value::Number(_) => {
                    if !is_non_negative(item) {
                        return Err(format!("prices[\"{key}\"] 必须是非负数字"));
                    }
                }
                Value::Object(fields) => {
                    for (field, value) in fields {
                        if !is_non_negative(value) {
                            return Err(format!("prices[\"{key}\"].{field} 必须是非负数字"));
                        }
                    }
                }
                _ => return Err(format!("prices[\"{key}\"] 必须是对象或非负数字")),
            }
        }
    }

    Ok(())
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
    fn accepts_empty_layer() {
        let json = r#"{"version":1,"customProviders":[],"providerOverrides":{},"customModels":[],"modelOverrides":{}}"#;
        validate(json).expect("空用户层应通过");
    }

    #[test]
    fn accepts_custom_provider_and_model() {
        let json = r#"{
            "version": 1,
            "customProviders": [
                {"id":"relay","displayName":"中转","defaultBaseUrl":"https://relay.example.com/v1"}
            ],
            "providerOverrides": {"openai": {"baseUrl": "https://relay.example.com/v1"}},
            "customModels": [
                {"id":"custom-relay-deepseek","providerId":"relay","modality":"llm","modelCode":"deepseek-v4.1-flash","displayName":"DeepSeek"}
            ],
            "modelOverrides": {"gpt-image-2.5": {"modelCode": "gpt-image-2.5-2026-01-01"}}
        }"#;
        validate(json).expect("合法用户层应通过");
    }

    #[test]
    fn rejects_invalid_json() {
        assert!(validate("{ not json").is_err());
    }

    #[test]
    fn rejects_missing_version() {
        assert!(validate(r#"{"customProviders":[]}"#).is_err());
    }

    #[test]
    fn rejects_wrong_types() {
        assert!(validate(r#"{"version":1,"customProviders":{}}"#).is_err());
        assert!(validate(r#"{"version":1,"providerOverrides":[]}"#).is_err());
        assert!(validate(r#"{"version":1,"modelOverrides":{"x":1}}"#).is_err());
        assert!(validate(r#"{"version":1,"prices":[]}"#).is_err());
        assert!(validate(r#"{"version":1,"prices":{"m":"1"}}"#).is_err());
        assert!(validate(r#"{"version":1,"prices":{"m":-1}}"#).is_err());
    }

    #[test]
    fn accepts_prices() {
        // 旧格式：单个数字（元 / 张）
        let legacy = r#"{"version":1,"prices":{"gpt-image-2.5":0.35,"llm-deepseek-flash":2}}"#;
        validate(legacy).expect("旧格式单价表应通过");

        // 当前格式：按模态分字段
        let current = r#"{"version":1,"prices":{
            "gpt-image-2.5":{"perImage":0.35},
            "llm-deepseek-flash":{"inputPerMTok":2,"outputPerMTok":8}
        }}"#;
        validate(current).expect("分字段单价表应通过");
    }

    #[test]
    fn rejects_bad_price_fields() {
        assert!(validate(r#"{"version":1,"prices":{"m":{"perImage":"1"}}}"#).is_err());
        assert!(validate(r#"{"version":1,"prices":{"m":{"inputPerMTok":-1}}}"#).is_err());
        assert!(validate(r#"{"version":1,"prices":{"m":true}}"#).is_err());
    }

    #[test]
    fn rejects_incomplete_entries() {
        assert!(validate(r#"{"version":1,"customProviders":[{"id":"relay"}]}"#).is_err());
        assert!(validate(
            r#"{"version":1,"customModels":[{"id":"m","providerId":"openai","modality":"image"}]}"#
        )
        .is_err());
        assert!(validate(
            r#"{"version":1,"customModels":[{"id":"m","providerId":"openai","modelCode":"c","modality":"video"}]}"#
        )
        .is_err());
    }

    #[test]
    fn roundtrip_set_get_clear() {
        let conn = setup();
        assert_eq!(get(&conn).expect("get"), None, "初始应为空");

        let json = r#"{"version":1,"customProviders":[],"providerOverrides":{},"customModels":[],"modelOverrides":{}}"#;
        set(&conn, json).expect("set");
        assert_eq!(get(&conn).expect("get").as_deref(), Some(json));

        let json2 = r#"{"version":1,"customProviders":[],"providerOverrides":{"openai":{"enabled":false}},"customModels":[],"modelOverrides":{}}"#;
        set(&conn, json2).expect("覆盖写入");
        assert_eq!(get(&conn).expect("get").as_deref(), Some(json2));

        clear(&conn).expect("clear");
        assert_eq!(get(&conn).expect("get"), None);
    }

    #[test]
    fn set_rejects_bad_json_without_writing() {
        let conn = setup();
        assert!(set(&conn, "{ not json").is_err());
        assert_eq!(get(&conn).expect("get"), None, "校验失败不得落库");
    }
}
