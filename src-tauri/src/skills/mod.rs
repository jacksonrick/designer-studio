//! 技能包文件化：`skills/<id>/skill.yaml` + `SKILL.md`。
//!
//! - `skill.yaml`：声明式元数据（与前端 `SkillSpec` 一一对应）；
//! - `SKILL.md`：给 Agent 看的补充说明（流程、范例、注意事项），会拼进系统提示；
//! - 目录名必须等于 `skill.yaml` 里的 `id`，且只允许 `[a-z0-9-_]`（防路径穿越）；
//! - 导入 / 导出用单个 JSON 包（`{ id, yaml, markdown }`），方便备份与分享。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// 合法 id：小写字母、数字、连字符、下划线，1–64 位
pub fn is_valid_id(id: &str) -> bool {
    let trimmed = id.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 64
        && trimmed
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

pub fn skill_dir(skills_root: &Path, id: &str) -> PathBuf {
    skills_root.join(id)
}

/// 磁盘上的一个技能包
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SkillFile {
    pub id: String,
    pub yaml: String,
    pub markdown: String,
}

/// 列表里展示用的摘要
#[derive(Serialize, Clone, Debug)]
pub struct SkillMeta {
    pub id: String,
    pub name: String,
    pub version: String,
    pub category: String,
    pub description: String,
    /// 解析后的完整声明（前端直接当 `SkillSpec` 用）
    pub spec: serde_json::Value,
    /// `SKILL.md` 是否存在
    pub has_markdown: bool,
    /// `SKILL.md` 字节数
    pub markdown_bytes: u64,
}

/// `skill.yaml` 的最小结构：只强制 `id` 与 `name`，其余字段原样透传给前端，
/// 这样新增字段不需要同步改 Rust。
#[derive(Debug, Deserialize)]
struct SkillYamlHead {
    id: String,
    name: String,
}

/// serde_yaml::Value → serde_json::Value
fn yaml_to_json(value: serde_yaml::Value) -> serde_json::Value {
    use serde_json::Value as J;
    match value {
        serde_yaml::Value::Null => J::Null,
        serde_yaml::Value::Bool(b) => J::Bool(b),
        serde_yaml::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                J::Number(i.into())
            } else if let Some(u) = n.as_u64() {
                J::Number(u.into())
            } else if let Some(f) = n.as_f64() {
                serde_json::Number::from_f64(f).map(J::Number).unwrap_or(J::Null)
            } else {
                J::Null
            }
        }
        serde_yaml::Value::String(s) => J::String(s),
        serde_yaml::Value::Sequence(items) => J::Array(items.into_iter().map(yaml_to_json).collect()),
        serde_yaml::Value::Mapping(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                let key = match k {
                    serde_yaml::Value::String(s) => s,
                    serde_yaml::Value::Number(n) => n.to_string(),
                    serde_yaml::Value::Bool(b) => b.to_string(),
                    other => serde_yaml::to_string(&other)
                        .unwrap_or_default()
                        .trim()
                        .to_string(),
                };
                out.insert(key, yaml_to_json(v));
            }
            J::Object(out)
        }
        serde_yaml::Value::Tagged(tagged) => yaml_to_json(tagged.value),
    }
}

/// 解析 `skill.yaml` → JSON 声明
pub fn parse_yaml(yaml: &str) -> Result<serde_json::Value, String> {
    let value: serde_yaml::Value =
        serde_yaml::from_str(yaml).map_err(|e| format!("skill.yaml 解析失败：{e}"))?;
    if !matches!(value, serde_yaml::Value::Mapping(_)) {
        return Err("skill.yaml 顶层必须是键值对".to_string());
    }
    // 至少要有 id / name
    let head: SkillYamlHead =
        serde_yaml::from_str(yaml).map_err(|e| format!("skill.yaml 缺少 id 或 name：{e}"))?;
    if !is_valid_id(&head.id) {
        return Err(format!(
            "skill.yaml 的 id「{}」不合法（只允许小写字母、数字、- 和 _）",
            head.id
        ));
    }
    if head.name.trim().is_empty() {
        return Err("skill.yaml 的 name 不能为空".to_string());
    }
    Ok(yaml_to_json(value))
}

fn meta_of(id: &str, yaml: &str, markdown: &str) -> Result<SkillMeta, String> {
    let spec = parse_yaml(yaml)?;
    let pick = |key: &str| -> String {
        spec.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()
    };
    Ok(SkillMeta {
        id: id.to_string(),
        name: pick("name"),
        version: pick("version"),
        category: pick("category"),
        description: pick("description"),
        spec,
        has_markdown: !markdown.trim().is_empty(),
        markdown_bytes: markdown.len() as u64,
    })
}

/// 列出全部用户技能包（目录里没有 `skill.yaml` 的忽略）
pub fn list(skills_root: &Path) -> Vec<SkillMeta> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(skills_root) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(id) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_valid_id(id) {
            continue;
        }
        let yaml_path = path.join("skill.yaml");
        let Ok(yaml) = fs::read_to_string(&yaml_path) else {
            continue;
        };
        let markdown = fs::read_to_string(path.join("SKILL.md")).unwrap_or_default();
        // 单个包坏了不影响其它包
        if let Ok(meta) = meta_of(id, &yaml, &markdown) {
            out.push(meta);
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

pub fn read(skills_root: &Path, id: &str) -> Result<SkillFile, String> {
    if !is_valid_id(id) {
        return Err(format!("技能包 id「{id}」不合法"));
    }
    let dir = skill_dir(skills_root, id);
    let yaml = fs::read_to_string(dir.join("skill.yaml"))
        .map_err(|e| format!("读取 skill.yaml 失败：{e}"))?;
    let markdown = fs::read_to_string(dir.join("SKILL.md")).unwrap_or_default();
    Ok(SkillFile {
        id: id.to_string(),
        yaml,
        markdown,
    })
}

/// 写入（新建或覆盖）。`id` 必须与 `skill.yaml` 里的 `id` 一致。
pub fn write(skills_root: &Path, id: &str, yaml: &str, markdown: &str) -> Result<SkillMeta, String> {
    if !is_valid_id(id) {
        return Err(format!(
            "技能包 id「{id}」不合法（只允许小写字母、数字、- 和 _）"
        ));
    }
    let spec = parse_yaml(yaml)?;
    let declared = spec.get("id").and_then(|v| v.as_str()).unwrap_or_default();
    if declared != id {
        return Err(format!(
            "skill.yaml 里的 id「{declared}」与目录名「{id}」不一致"
        ));
    }

    let dir = skill_dir(skills_root, id);
    fs::create_dir_all(&dir).map_err(|e| format!("创建技能包目录失败：{e}"))?;
    fs::write(dir.join("skill.yaml"), yaml).map_err(|e| format!("写入 skill.yaml 失败：{e}"))?;
    fs::write(dir.join("SKILL.md"), markdown).map_err(|e| format!("写入 SKILL.md 失败：{e}"))?;
    meta_of(id, yaml, markdown)
}

pub fn remove(skills_root: &Path, id: &str) -> Result<(), String> {
    if !is_valid_id(id) {
        return Err(format!("技能包 id「{id}」不合法"));
    }
    let dir = skill_dir(skills_root, id);
    if !dir.exists() {
        return Ok(());
    }
    fs::remove_dir_all(&dir).map_err(|e| format!("删除技能包失败：{e}"))
}

/// 导出成单个 JSON 包（方便备份与分享）
pub fn export(skills_root: &Path, id: &str) -> Result<String, String> {
    let file = read(skills_root, id)?;
    serde_json::to_string_pretty(&file).map_err(|e| format!("序列化失败：{e}"))
}

/// 从 JSON 包导入；返回导入后的摘要
pub fn import(skills_root: &Path, bundle: &str) -> Result<SkillMeta, String> {
    let file: SkillFile =
        serde_json::from_str(bundle).map_err(|e| format!("导入包不是合法的技能包 JSON：{e}"))?;
    write(skills_root, &file.id, &file.yaml, &file.markdown)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINIMAL: &str = "id: my-skill\nname: 我的技能包\nversion: 1.0.0\ncategory: 测试\ndescription: 描述\nslots: []\naskWhen: []\nselfCheck: []\nnever: []\npipeline: []\n";

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("studio-skills-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn id_合法性() {
        assert!(is_valid_id("my-skill"));
        assert!(is_valid_id("a_b_1"));
        assert!(!is_valid_id(""));
        assert!(!is_valid_id("My-Skill"));
        assert!(!is_valid_id("../etc"));
        assert!(!is_valid_id("a/b"));
        assert!(!is_valid_id("a b"));
        assert!(!is_valid_id(&"x".repeat(65)));
    }

    #[test]
    fn 解析_yaml_并转成_json() {
        let spec = parse_yaml(MINIMAL).unwrap();
        assert_eq!(spec["id"], "my-skill");
        assert_eq!(spec["name"], "我的技能包");
        assert_eq!(spec["version"], "1.0.0");
        assert!(spec["slots"].is_array());
    }

    #[test]
    fn 解析嵌套结构与数字布尔() {
        let yaml = "id: s1\nname: n\ncount: 3\nratio: 0.5\nflag: true\nnothing: null\nslots:\n  - id: brief\n    label: 需求\n    required: true\n    options:\n      - label: A\n        value: a\n";
        let spec = parse_yaml(yaml).unwrap();
        assert_eq!(spec["count"], 3);
        assert!((spec["ratio"].as_f64().unwrap() - 0.5).abs() < 1e-9);
        assert_eq!(spec["flag"], true);
        assert!(spec["nothing"].is_null());
        assert_eq!(spec["slots"][0]["id"], "brief");
        assert_eq!(spec["slots"][0]["required"], true);
        assert_eq!(spec["slots"][0]["options"][0]["value"], "a");
    }

    #[test]
    fn 比例值不会被当成六十进制数字() {
        // YAML 1.1 会把裸写的 1:1 / 9:16 解析成 61 / 556，前端生成器已加引号；
        // 这里确认带引号时 Rust 侧拿到的仍是字符串。
        let yaml = "id: s1\nname: n\nslots:\n  - id: sizes\n    label: 尺寸\n    type: multiselect\n    required: true\n    options:\n      - label: \"1:1\"\n        value: \"1:1\"\n      - label: \"9:16\"\n        value: \"9:16\"\n    default: [\"1:1\"]\n";
        let spec = parse_yaml(yaml).unwrap();
        assert_eq!(spec["slots"][0]["options"][0]["value"], "1:1");
        assert_eq!(spec["slots"][0]["options"][1]["value"], "9:16");
        assert_eq!(spec["slots"][0]["default"][0], "1:1");
        assert!(spec["slots"][0]["options"][0]["value"].is_string());
    }

    #[test]
    fn 缺_id_或_name_报错() {
        assert!(parse_yaml("name: 只有名字\n").is_err());
        assert!(parse_yaml("id: only-id\n").is_err());
        assert!(parse_yaml("- 不是映射\n").is_err());
        assert!(parse_yaml("id: BAD\nname: n\n").is_err());
        assert!(parse_yaml("id: ok\nname: \"  \"\n").is_err());
    }

    #[test]
    fn 写入读取删除往返() {
        let root = temp_root("roundtrip");
        let meta = write(&root, "my-skill", MINIMAL, "# 说明\n\n步骤…").unwrap();
        assert_eq!(meta.id, "my-skill");
        assert_eq!(meta.name, "我的技能包");
        assert!(meta.has_markdown);

        let file = read(&root, "my-skill").unwrap();
        assert_eq!(file.yaml, MINIMAL);
        assert!(file.markdown.contains("步骤"));

        let all = list(&root);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].id, "my-skill");

        remove(&root, "my-skill").unwrap();
        assert!(list(&root).is_empty());
        // 删不存在的包不算错
        remove(&root, "my-skill").unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn 目录名与_yaml_id_不一致时报错() {
        let root = temp_root("mismatch");
        let err = write(&root, "other-id", MINIMAL, "").unwrap_err();
        assert!(err.contains("不一致"), "{err}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn 导入导出往返() {
        let root = temp_root("bundle");
        write(&root, "my-skill", MINIMAL, "# md").unwrap();
        let bundle = export(&root, "my-skill").unwrap();
        assert!(bundle.contains("\"id\": \"my-skill\""));

        let other = temp_root("bundle2");
        let meta = import(&other, &bundle).unwrap();
        assert_eq!(meta.id, "my-skill");
        assert!(read(&other, "my-skill").unwrap().markdown.contains("# md"));
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&other);
    }

    #[test]
    fn 坏掉的包不影响列表() {
        let root = temp_root("broken");
        fs::create_dir_all(root.join("good")).unwrap();
        fs::write(root.join("good/skill.yaml"), MINIMAL).unwrap();
        fs::create_dir_all(root.join("bad")).unwrap();
        fs::write(root.join("bad/skill.yaml"), "这不是 yaml：[").unwrap();
        fs::create_dir_all(root.join("no-yaml")).unwrap();
        // 非法目录名直接被忽略
        fs::create_dir_all(root.join("Bad Name")).unwrap();
        fs::write(root.join("Bad Name/skill.yaml"), MINIMAL).unwrap();

        let all = list(&root);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].id, "good");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn 导入非法_json_报错() {
        let root = temp_root("badjson");
        assert!(import(&root, "{\"id\":1}").is_err());
        let _ = fs::remove_dir_all(&root);
    }
}
