//! 模型 catalog（v2）：内嵌默认 + 本地覆盖（热更新）。
//!
//! 默认 catalog 与前端共用同一个文件 `src/models/catalog.json`，
//! 通过 `include_str!` 内嵌，保证前后端只有一份事实来源。
//!
//! 结构：`providers`（供应商）/ `imageModels` / `llmModels` / `localModels`。
//! 覆盖文件：`~/.design-studio/catalog/catalog.json`，存在即生效；
//! `reset` 删除后回落到内嵌默认。
//!
//! ⚠️ 用户自定义层（自定义供应商、modelCode / baseUrl / 启用覆盖）不在这里，
//! 由 `modelcfg` 模块单独持久化，避免发版更新内置默认时冲掉用户配置。

use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;

use crate::storage;

const EMBEDDED: &str = include_str!("../../../src/models/catalog.json");

const OVERRIDE_FILE: &str = "catalog.json";

#[derive(Serialize)]
pub struct CatalogPayload {
    /// "embedded" | "override"
    pub source: &'static str,
    pub json: String,
    /// 覆盖文件路径（仅 override 时有值）
    pub path: Option<String>,
}

pub fn override_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(storage::resolve_paths(app)?.catalog_dir.join(OVERRIDE_FILE))
}

fn str_field<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

fn validate_json(json: &str) -> Result<(), String> {
    let value: Value = serde_json::from_str(json)
        .map_err(|e| format!("catalog 不是合法 JSON：{e}"))?;
    let obj = value
        .as_object()
        .ok_or_else(|| "catalog 顶层必须是对象".to_string())?;

    if obj.get("version").and_then(|v| v.as_i64()).is_none() {
        return Err("catalog 缺少 version（应为数字）".to_string());
    }

    let mut provider_ids: HashSet<String> = HashSet::new();
    if let Some(v) = obj.get("providers") {
        let arr = v
            .as_array()
            .ok_or_else(|| "providers 必须是数组".to_string())?;
        for (i, p) in arr.iter().enumerate() {
            let id = str_field(p, "id").ok_or_else(|| format!("providers[{i}] 缺少 id"))?;
            if str_field(p, "defaultBaseUrl").is_none() {
                return Err(format!("供应商「{id}」缺少 defaultBaseUrl"));
            }
            provider_ids.insert(id.to_string());
        }
    }

    for field in ["imageModels", "localModels"] {
        let Some(v) = obj.get(field) else { continue };
        let arr = v
            .as_array()
            .ok_or_else(|| format!("{field} 必须是数组"))?;
        for (i, m) in arr.iter().enumerate() {
            let id = str_field(m, "id").ok_or_else(|| format!("{field}[{i}] 缺少 id"))?;
            if !m.get("features").map(|f| f.is_array()).unwrap_or(false) {
                return Err(format!("模型「{id}」缺少 features 数组"));
            }
            if field == "imageModels" {
                let pid = str_field(m, "providerId")
                    .ok_or_else(|| format!("图像模型「{id}」缺少 providerId"))?;
                if !provider_ids.contains(pid) {
                    return Err(format!("图像模型「{id}」引用了不存在的供应商：{pid}"));
                }
            }
        }
    }

    if let Some(v) = obj.get("llmModels") {
        let arr = v
            .as_array()
            .ok_or_else(|| "llmModels 必须是数组".to_string())?;
        for (i, m) in arr.iter().enumerate() {
            let id = str_field(m, "id").ok_or_else(|| format!("llmModels[{i}] 缺少 id"))?;
            let pid = str_field(m, "providerId")
                .ok_or_else(|| format!("语言模型「{id}」缺少 providerId"))?;
            if str_field(m, "modelCode").is_none() {
                return Err(format!("语言模型「{id}」缺少 modelCode"));
            }
            if !provider_ids.contains(pid) {
                return Err(format!("语言模型「{id}」引用了不存在的供应商：{pid}"));
            }
        }
    }

    if !obj.contains_key("providers")
        && !obj.contains_key("imageModels")
        && !obj.contains_key("llmModels")
    {
        return Err("catalog 至少需要 providers / imageModels / llmModels 之一".to_string());
    }

    Ok(())
}

pub fn load(app: &AppHandle) -> Result<CatalogPayload, String> {
    let path = override_path(app)?;
    if path.exists() {
        let json = fs::read_to_string(&path).map_err(|e| format!("读取 catalog 覆盖文件失败：{e}"))?;
        validate_json(&json)?;
        return Ok(CatalogPayload {
            source: "override",
            json,
            path: Some(path.display().to_string()),
        });
    }
    Ok(CatalogPayload {
        source: "embedded",
        json: EMBEDDED.to_string(),
        path: None,
    })
}

pub fn save(app: &AppHandle, json: &str) -> Result<(), String> {
    validate_json(json)?;
    let paths = storage::ensure_layout(app)?;
    let path = paths.catalog_dir.join(OVERRIDE_FILE);
    fs::write(&path, json).map_err(|e| format!("写入 catalog 覆盖文件失败：{e}"))?;
    Ok(())
}

pub fn reset(app: &AppHandle) -> Result<(), String> {
    let path = override_path(app)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|e| format!("删除 catalog 覆盖文件失败：{e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_catalog_is_valid() {
        validate_json(EMBEDDED).expect("内嵌 catalog 必须通过校验");
    }

    #[test]
    fn embedded_catalog_has_builtin_providers() {
        let value: Value = serde_json::from_str(EMBEDDED).expect("解析");
        let ids: Vec<&str> = value["providers"]
            .as_array()
            .expect("providers")
            .iter()
            .filter_map(|p| p["id"].as_str())
            .collect();
        for expected in ["openai", "google", "bytedance", "deepseek", "glm"] {
            assert!(ids.contains(&expected), "内置供应商应包含 {expected}");
        }
    }

    #[test]
    fn rejects_v1_shape() {
        let v1 = r#"{"version":1,"models":[{"id":"x","features":[]}]}"#;
        assert!(validate_json(v1).is_err(), "v1 结构应被拒绝");
    }

    #[test]
    fn rejects_missing_version() {
        assert!(validate_json(r#"{"providers":[]}"#).is_err());
    }

    #[test]
    fn rejects_model_without_features() {
        let bad = r#"{"version":2,"providers":[{"id":"p","defaultBaseUrl":"https://x"}],"imageModels":[{"id":"x","providerId":"p"}]}"#;
        assert!(validate_json(bad).is_err());
    }

    #[test]
    fn rejects_unknown_provider_reference() {
        let bad = r#"{"version":2,"providers":[{"id":"p","defaultBaseUrl":"https://x"}],"imageModels":[{"id":"x","providerId":"q","features":[]}]}"#;
        assert!(validate_json(bad).is_err());
    }

    #[test]
    fn rejects_llm_without_model_code() {
        let bad = r#"{"version":2,"providers":[{"id":"p","defaultBaseUrl":"https://x"}],"llmModels":[{"id":"m","providerId":"p"}]}"#;
        assert!(validate_json(bad).is_err());
    }

    #[test]
    fn rejects_invalid_json() {
        assert!(validate_json("{ not json").is_err());
    }
}
