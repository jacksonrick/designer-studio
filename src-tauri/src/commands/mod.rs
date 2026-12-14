//! Tauri 命令：前端唯一的后端入口。
//!
//! 约定（AGENTS.md §5.7）：
//! - 返回 `Result<T, String>`，错误信息对用户可读；
//! - 禁止把内部路径、密钥、堆栈直接抛给前端；
//! - 长任务用事件上报进度，不阻塞命令返回。
//!
//! 安全红线：任何命令都不得把密钥明文返回前端，只返回 `has_key` 与掩码。

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use rusqlite::params;
use serde::Serialize;
use tauri::AppHandle;

use crate::assets;
use crate::cache;
use crate::chat;
use crate::catalog;
use crate::credentials;
use crate::crypto::{self, CredentialSummary};
use crate::imageops;
use crate::inference;
use crate::localfiles;
use crate::modelcfg;
use crate::net;
use crate::projects;
use crate::skills;
use crate::storage;
use crate::usage;

/* ============================================================
   应用信息
   ============================================================ */

#[derive(Serialize)]
pub struct AppInfo {
    pub name: &'static str,
    pub version: &'static str,
    pub os: &'static str,
    pub arch: &'static str,
}

#[tauri::command]
pub fn app_info() -> AppInfo {
    AppInfo {
        name: "Studio",
        version: env!("CARGO_PKG_VERSION"),
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
    }
}

#[derive(Serialize)]
pub struct PingResult {
    pub ok: bool,
    pub message: String,
}

/// 占位：真实 Provider 调用必须走 Rust 侧出网
/// （规避 CORS、统一超时重试、沿用系统代理）。本命令不发起任何网络请求。
#[tauri::command]
pub fn provider_ping(provider_id: String) -> PingResult {
    PingResult {
        ok: false,
        message: format!("Provider「{provider_id}」尚未接入：本迭代不发起任何网络请求"),
    }
}

/* ============================================================
   本地模型
   ============================================================ */

#[derive(Serialize)]
pub struct VariantInfo {
    pub os: &'static str,
    pub arch: &'static str,
    pub backend: &'static str,
}

/// 本地模型平台变体探测：按 OS / 架构自动选择（PRD §10.2）。
#[tauri::command]
pub fn local_model_variant() -> VariantInfo {
    let v = inference::detect_variant();
    VariantInfo {
        os: v.os,
        arch: v.arch,
        backend: v.backend,
    }
}

#[derive(Serialize)]
pub struct LocalModelInfo {
    pub id: &'static str,
    pub display_name: &'static str,
    pub purpose: &'static str,
    pub source: &'static str,
    pub license: &'static str,
    pub approx_mb: u32,
    /// 当前平台应使用的变体名
    pub variant: &'static str,
    pub installed: bool,
    pub installed_bytes: u64,
    pub missing: Vec<&'static str>,
}

fn models_root(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(storage::ensure_layout(app)?.models_dir)
}

/// 列出本地模型清单与安装状态。
#[tauri::command]
pub fn local_models(app: AppHandle) -> Result<Vec<LocalModelInfo>, String> {
    let root = models_root(&app)?;
    Ok(inference::status_all(&root)
        .into_iter()
        .map(|s| LocalModelInfo {
            id: s.id,
            display_name: s.display_name,
            purpose: s.purpose,
            source: s.source,
            license: s.license,
            approx_mb: s.approx_mb,
            variant: s.variant,
            installed: s.installed,
            installed_bytes: s.installed_bytes,
            missing: s.missing,
        })
        .collect())
}

/// 下载进度事件名（前端 `listen` 用）
pub const LOCAL_MODEL_PROGRESS_EVENT: &str = "local-model://progress";

#[derive(Serialize, Clone)]
pub struct LocalModelProgress {
    pub id: String,
    pub file: String,
    pub downloaded: u64,
    pub total: u64,
    /// 0..100
    pub percent: u8,
    /// `downloading` / `done` / `error`
    pub state: &'static str,
    pub message: Option<String>,
}

/// 按需下载一个本地模型（校验 SHA-256）。进度通过事件上报，命令本身在下载完成后返回。
#[tauri::command]
pub async fn local_model_install(app: AppHandle, id: String) -> Result<(), String> {
    use tauri::Emitter;

    let spec = inference::find_model(id.trim())
        .ok_or_else(|| format!("未知本地模型：{id}"))?;
    let root = models_root(&app)?;
    if inference::is_installed(&root, spec) {
        return Ok(());
    }

    let conn = storage::open_db(&app)?;
    let policy = net::NetworkPolicy::from_settings(&conn);
    drop(conn);
    // 下载是大文件，超时放宽到 30 分钟
    let client = net::build_client(&policy, Some(30 * 60 * 1000))
        .map_err(|e| format!("创建下载客户端失败：{e}"))?;

    let cancel = inference::begin_download(spec.id);
    let emitter = app.clone();
    let model_id = spec.id.to_string();
    let on_progress = move |file: &str, downloaded: u64, total: u64| {
        let percent = if total == 0 {
            0
        } else {
            ((downloaded as f64 / total as f64) * 100.0).clamp(0.0, 100.0) as u8
        };
        let _ = emitter.emit(
            LOCAL_MODEL_PROGRESS_EVENT,
            LocalModelProgress {
                id: model_id.clone(),
                file: file.to_string(),
                downloaded,
                total,
                percent,
                state: "downloading",
                message: None,
            },
        );
    };

    let result =
        inference::install_model(&client, &root, spec, &cancel, &on_progress).await;

    let (state, message) = match &result {
        Ok(()) => ("done", None),
        Err(e) => ("error", Some(e.clone())),
    };
    let _ = app.emit(
        LOCAL_MODEL_PROGRESS_EVENT,
        LocalModelProgress {
            id: spec.id.to_string(),
            file: String::new(),
            downloaded: 0,
            total: spec.total_bytes(),
            percent: if result.is_ok() { 100 } else { 0 },
            state,
            message,
        },
    );
    result
}

/// 取消正在进行的下载
#[tauri::command]
pub fn local_model_cancel(id: String) {
    inference::cancel_download(id.trim());
}

/// 删除本地模型，返回释放的字节数
#[tauri::command]
pub fn local_model_remove(app: AppHandle, id: String) -> Result<u64, String> {
    let spec = inference::find_model(id.trim())
        .ok_or_else(|| format!("未知本地模型：{id}"))?;
    let root = models_root(&app)?;
    inference::cancel_download(spec.id);
    inference::remove_model(&root, spec)
}

/* ============================================================
   本地 AI 推理
   ============================================================ */

#[derive(Serialize)]
pub struct LocalInferPayload {
    /// 产物图（base64）；纯 OCR 时为空
    pub bytes_base64: String,
    pub mime: String,
    pub width: u32,
    pub height: u32,
    pub note: Option<String>,
    /// OCR 结果（`op = "ocr"` 时有值）
    pub lines: Vec<inference::ocr::TextLine>,
}

/// 本地 AI 推理入口。
///
/// `op`：`inpaint`（需 `mask_base64`）/ `upscale`（`params.scale` = 2 或 4）/
/// `matting` / `ocr`。
///
/// **必须跑在阻塞线程池**：推理是 CPU 密集 + 同步的（LaMa / Real-ESRGAN / BiRefNet / PP-OCR 都要几秒）。
/// Tauri 的**同步命令会占住主线程** → 界面转圈、点不动（2026-12-09 用户反馈「用本地模型的工具都卡住」，
/// 云模型走的是 async 命令所以有「执行中」效果）。
#[tauri::command]
pub async fn local_infer(
    app: AppHandle,
    op: String,
    input_base64: String,
    mask_base64: Option<String>,
    // 缺省即可：前端只有「高清化」传了 params，以前这里是必填键，
    // 导致消除 / 抠图 / OCR 全部报「missing required key params」
    params: Option<serde_json::Map<String, serde_json::Value>>,
) -> Result<LocalInferPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        local_infer_blocking(app, op, input_base64, mask_base64, params)
    })
    .await
    .map_err(|e| format!("本地推理线程异常：{e}"))?
}

fn local_infer_blocking(
    app: AppHandle,
    op: String,
    input_base64: String,
    mask_base64: Option<String>,
    params: Option<serde_json::Map<String, serde_json::Value>>,
) -> Result<LocalInferPayload, String> {
    use base64::Engine;

    let params = params.unwrap_or_default();

    let decode = |raw: &str, what: &str| -> Result<Vec<u8>, String> {
        base64::engine::general_purpose::STANDARD
            .decode(raw.trim())
            .map_err(|e| format!("{what} base64 解码失败：{e}"))
    };
    let input = decode(&input_base64, "输入图片")?;
    if input.len() > 100 * 1024 * 1024 {
        return Err("输入图片不得超过 100MB".to_string());
    }

    let root = models_root(&app)?;
    let number = |key: &str| -> Option<f64> {
        params.get(key).and_then(|v| match v {
            serde_json::Value::Number(n) => n.as_f64(),
            serde_json::Value::String(s) => s.trim().parse::<f64>().ok(),
            _ => None,
        })
    };

    match op.trim() {
        "inpaint" => {
            let spec = inference::require_installed(&root, "local-lama")?;
            let mask_raw = mask_base64.ok_or("消除需要提供蒙版")?;
            let mask = decode(&mask_raw, "蒙版")?;
            let out = inference::lama::inpaint(
                &inference::file_path(&root, spec.id, "lama_fp32.onnx"),
                &input,
                &mask,
            )?;
            Ok(LocalInferPayload {
                bytes_base64: base64::engine::general_purpose::STANDARD.encode(&out.png),
                mime: "image/png".to_string(),
                width: out.width,
                height: out.height,
                note: out.note,
                lines: Vec::new(),
            })
        }
        "upscale" => {
            let spec = inference::require_installed(&root, "local-realesrgan")?;
            let scale = number("scale").unwrap_or(2.0).round() as u32;
            let out = inference::upscale::upscale(
                &inference::file_path(&root, spec.id, "realesrgan.onnx"),
                &input,
                scale,
            )?;
            Ok(LocalInferPayload {
                bytes_base64: base64::engine::general_purpose::STANDARD.encode(&out.png),
                mime: "image/png".to_string(),
                width: out.width,
                height: out.height,
                note: out.note,
                lines: Vec::new(),
            })
        }
        "matting" => {
            let spec = inference::require_installed(&root, "local-birefnet")?;
            let out = inference::matting::matting(
                &inference::file_path(&root, spec.id, "birefnet.onnx"),
                &input,
            )?;
            let mut note = None;
            if out.foreground < 0.005 {
                note = Some("几乎没有抠出前景：主体与背景可能太接近，或模型不适用这张图".to_string());
            } else if out.foreground > 0.98 {
                note = Some("几乎整张都被当成前景：主体可能铺满画面".to_string());
            }
            Ok(LocalInferPayload {
                bytes_base64: base64::engine::general_purpose::STANDARD.encode(&out.png),
                mime: "image/png".to_string(),
                width: out.width,
                height: out.height,
                note,
                lines: Vec::new(),
            })
        }
        "ocr" => {
            let spec = inference::require_installed(&root, "local-ocr")?;
            let out = inference::ocr::ocr(&inference::model_dir(&root, spec.id), &input)?;
            let note = if out.lines.is_empty() {
                Some("没有检测到文字".to_string())
            } else {
                None
            };
            Ok(LocalInferPayload {
                bytes_base64: String::new(),
                mime: String::new(),
                width: out.width,
                height: out.height,
                note,
                lines: out.lines,
            })
        }
        other => Err(format!("未知本地推理操作：{other}")),
    }
}

/* ============================================================
   密钥（本地 SQLite + AES-256-GCM，作用域化）
   ============================================================ */

fn master_key(app: &AppHandle) -> Result<[u8; crypto::MASTER_KEY_BYTES], String> {
    let paths = storage::ensure_layout(app)?;
    crypto::load_or_create_master_key(&paths.master_key_file)
}

/// 列出密钥摘要：只暴露存在性与掩码，绝不暴露明文。
#[tauri::command]
pub fn credential_list(app: AppHandle) -> Result<Vec<CredentialSummary>, String> {
    let key = master_key(&app)?;
    let conn = storage::open_db(&app)?;
    // 首次启动时把旧 credentials 表迁移为供应商级密钥（幂等）
    credentials::import_legacy(&conn)?;
    credentials::list(&conn, &key)
}

/// 新增或替换某个作用域的密钥（scope = "provider" | "model"）。
#[tauri::command]
pub fn credential_set(
    app: AppHandle,
    scope: String,
    scope_id: String,
    secret: String,
) -> Result<CredentialSummary, String> {
    let key = master_key(&app)?;
    let conn = storage::open_db(&app)?;
    credentials::import_legacy(&conn)?;
    credentials::set(&conn, &key, &scope, &scope_id, &secret)
}

/// 删除凭据：立即擦除密文（硬删除）。
#[tauri::command]
pub fn credential_delete(app: AppHandle, id: String) -> Result<(), String> {
    let conn = storage::open_db(&app)?;
    credentials::delete(&conn, &id)
}

/// 校验凭据：确认可解密且非空（不发网络请求）。
#[tauri::command]
pub fn credential_test(app: AppHandle, id: String) -> Result<credentials::TestResult, String> {
    let key = master_key(&app)?;
    let conn = storage::open_db(&app)?;
    credentials::test(&conn, &key, &id)
}

/* ============================================================
   设置（键值）
   ============================================================ */

#[tauri::command]
pub fn setting_all(app: AppHandle) -> Result<BTreeMap<String, String>, String> {
    let conn = storage::open_db(&app)?;
    let mut stmt = conn
        .prepare("SELECT key, value FROM settings")
        .map_err(|e| format!("读取设置失败：{e}"))?;

    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| format!("读取设置失败：{e}"))?;

    let mut out = BTreeMap::new();
    for r in rows {
        let (k, v) = r.map_err(|e| format!("读取设置失败：{e}"))?;
        out.insert(k, v);
    }
    Ok(out)
}

#[tauri::command]
pub fn setting_set(app: AppHandle, key: String, value: String) -> Result<(), String> {
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err("设置键不能为空".to_string());
    }
    let conn = storage::open_db(&app)?;
    conn.execute(
        "INSERT INTO settings(key, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![key, value, storage::now_ms()],
    )
    .map_err(|e| format!("写入设置失败：{e}"))?;
    Ok(())
}

/* ============================================================
   模型 catalog（内嵌默认 + 本地覆盖，支持热更新）
   ============================================================ */

#[tauri::command]
pub fn catalog_load(app: AppHandle) -> Result<catalog::CatalogPayload, String> {
    catalog::load(&app)
}

#[tauri::command]
pub fn catalog_save(app: AppHandle, json: String) -> Result<(), String> {
    catalog::save(&app, &json)
}

#[tauri::command]
pub fn catalog_reset(app: AppHandle) -> Result<(), String> {
    catalog::reset(&app)
}

/* ============================================================
   用户覆盖层（自定义供应商 / 模型、baseUrl / modelCode / 启用覆盖）
   ============================================================ */

/// 读取用户层 JSON；未设置时返回空串（前端按空层处理）。
#[tauri::command]
pub fn model_layer_get(app: AppHandle) -> Result<String, String> {
    let conn = storage::open_db(&app)?;
    Ok(modelcfg::get(&conn)?.unwrap_or_default())
}

/// 写入（覆盖）用户层 JSON；结构非法时拒绝，不落库。
#[tauri::command]
pub fn model_layer_set(app: AppHandle, json: String) -> Result<(), String> {
    let conn = storage::open_db(&app)?;
    modelcfg::set(&conn, &json)
}

/* ============================================================
   存储信息
   ============================================================ */

#[derive(Serialize)]
pub struct StorageInfo {
    /// 应用数据目录（展示用，便于用户定位）
    pub data_dir: String,
    pub db_exists: bool,
    pub catalog_override: bool,
}

#[tauri::command]
pub fn storage_info(app: AppHandle) -> Result<StorageInfo, String> {
    let paths = storage::ensure_layout(&app)?;
    Ok(StorageInfo {
        data_dir: paths.data_dir.display().to_string(),
        db_exists: paths.db_file.exists(),
        catalog_override: catalog::override_path(&app)?.exists(),
    })
}

/* ============================================================
   缓存统计与清理（缩略图缓存 / 临时文件）
   ============================================================ */

/// 统计缩略图缓存与临时文件占用（只读，不删任何东西）。
#[tauri::command]
pub fn cache_info(app: AppHandle) -> Result<cache::CacheInfo, String> {
    let paths = storage::ensure_layout(&app)?;
    Ok(cache::measure(&paths))
}

/// 清空缩略图缓存与临时文件，返回释放掉的占用。
///
/// 不碰素材库、已下载的模型、技能包与数据库。
#[tauri::command]
pub fn cache_clear(app: AppHandle) -> Result<cache::CacheInfo, String> {
    let paths = storage::ensure_layout(&app)?;
    cache::clear(&paths)
}

/* ============================================================
   出网（Rust 侧统一发出；密钥只在这里读取与注入）
   ============================================================ */

/// 通用出网桥接：前端把 `fetch` 请求交过来，Rust 侧剥离鉴权头并注入真实密钥。
///
/// 密钥明文只在 Rust 侧流转；前端即使被注入恶意脚本也拿不到密钥。
/// 代理沿用系统设置（不在应用内配置）。
#[tauri::command]
pub async fn net_fetch(
    app: AppHandle,
    provider_id: String,
    model_id: Option<String>,
    auth: net::AuthStyle,
    request: net::ProxyRequest,
) -> Result<net::ProxyResponse, net::NetError> {
    let (policy, secret) = {
        let key = master_key(&app).map_err(|message| net::NetError::Internal { message })?;
        let conn = storage::open_db(&app).map_err(|message| net::NetError::Internal { message })?;
        let policy = net::NetworkPolicy::from_settings(&conn);
        let secret = credentials::resolve_secret(&conn, &key, &provider_id, model_id.as_deref())
            .map_err(|message| net::NetError::Key { message })?;
        (policy, secret)
    };

    net::proxy_fetch(&policy, secret.as_deref(), auth, &request).await
}

/* ============================================================
   流式出网（LLM 增量输出）
   ============================================================ */

/// 分块事件名（前端 `listen` 用）
pub const NET_STREAM_CHUNK_EVENT: &str = "net-stream://chunk";
/// 结束事件名
pub const NET_STREAM_END_EVENT: &str = "net-stream://end";

#[derive(Serialize, Clone)]
pub struct NetStreamChunk {
    pub id: String,
    pub seq: u64,
    pub data_base64: String,
}

#[derive(Serialize, Clone)]
pub struct NetStreamEnd {
    pub id: String,
    pub ok: bool,
    pub error: Option<String>,
}

#[derive(Serialize)]
pub struct NetStreamHead {
    pub id: String,
    pub status: u16,
    pub headers: BTreeMap<String, String>,
}

/// 流式请求的取消标记表
fn stream_cancels() -> &'static std::sync::Mutex<std::collections::HashMap<String, Arc<AtomicBool>>> {
    static FLAGS: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, Arc<AtomicBool>>>,
    > = std::sync::OnceLock::new();
    FLAGS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// 发起流式请求：拿到响应头后立即返回，body 通过事件分块推给前端。
///
/// `id` 由**前端**生成并传入 —— 这样前端可以先注册监听再发起请求，不会丢块。
#[tauri::command]
pub async fn net_stream_start(
    app: AppHandle,
    id: String,
    provider_id: String,
    model_id: Option<String>,
    auth: net::AuthStyle,
    request: net::ProxyRequest,
) -> Result<NetStreamHead, String> {
    use base64::Engine;
    use tauri::Emitter;

    let stream_id = id.trim().to_string();
    if stream_id.is_empty() {
        return Err("流 id 不能为空".to_string());
    }

    let (policy, secret) = {
        let key = master_key(&app)?;
        let conn = storage::open_db(&app)?;
        let policy = net::NetworkPolicy::from_settings(&conn);
        let secret = credentials::resolve_secret(&conn, &key, &provider_id, model_id.as_deref())?;
        (policy, secret)
    };
    // 空闲超时：多久没有新分片算断线（总超时会把「想得久 / 写得多」的回答腰斩）
    let idle_ms = policy.timeout_ms.max(30_000);

    let stream = net::proxy_stream_open(&policy, secret.as_deref(), auth, &request)
        .await
        .map_err(|e| e.to_string())?;

    let head = NetStreamHead {
        id: stream_id.clone(),
        status: stream.status,
        headers: stream.headers.clone(),
    };

    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = stream_cancels().lock() {
        map.insert(stream_id.clone(), cancel.clone());
    }

    let emitter = app.clone();
    tauri::async_runtime::spawn(async move {
        let net::ProxyStream { mut response, .. } = stream;
        let mut seq: u64 = 0;
        let mut error: Option<String> = None;

        loop {
            if cancel.load(Ordering::SeqCst) {
                error = Some("已取消".to_string());
                break;
            }
            // 每个分片单独计时：连着在出字就一直等，彻底没数据超过空闲时长才算超时
            let wait = tokio::time::Duration::from_millis(idle_ms);
            match tokio::time::timeout(wait, response.chunk()).await {
                Err(_) => {
                    error = Some(format!("响应超时：{} 秒没有收到新数据", idle_ms / 1000));
                    break;
                }
                Ok(Ok(Some(chunk))) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    let _ = emitter.emit(
                        NET_STREAM_CHUNK_EVENT,
                        NetStreamChunk {
                            id: stream_id.clone(),
                            seq,
                            data_base64: base64::engine::general_purpose::STANDARD.encode(&chunk),
                        },
                    );
                    seq += 1;
                }
                Ok(Ok(None)) => break,
                Ok(Err(e)) => {
                    error = Some(format!("读取响应失败：{e}"));
                    break;
                }
            }
        }

        let _ = emitter.emit(
            NET_STREAM_END_EVENT,
            NetStreamEnd {
                id: stream_id.clone(),
                ok: error.is_none(),
                error,
            },
        );
        if let Ok(mut map) = stream_cancels().lock() {
            map.remove(&stream_id);
        }
    });

    Ok(head)
}

/// 取消一个进行中的流
#[tauri::command]
pub fn net_stream_cancel(id: String) {
    if let Ok(map) = stream_cancels().lock()
        && let Some(flag) = map.get(id.trim())
    {
        flag.store(true, Ordering::SeqCst);
    }
}

/// 连通性 + 鉴权探测（设置页「校验」）。默认探测 `{baseUrl}/models`。
#[tauri::command]
pub async fn net_test(
    app: AppHandle,
    provider_id: String,
    model_id: Option<String>,
    base_url: String,
    auth: net::AuthStyle,
    path: Option<String>,
) -> Result<net::ProbeResult, String> {
    let (policy, secret) = {
        let key = master_key(&app)?;
        let conn = storage::open_db(&app)?;
        let policy = net::NetworkPolicy::from_settings(&conn);
        let secret = credentials::resolve_secret(&conn, &key, &provider_id, model_id.as_deref())?;
        (policy, secret)
    };

    let path = path.as_deref().unwrap_or("/models");
    Ok(net::probe(&policy, secret.as_deref(), auth, &base_url, path).await)
}

/* ============================================================
   资产（内容寻址，blake3）
   ============================================================ */

/// 写入资产：前端传 base64 字节与 mime，返回内容哈希（相同内容自动去重）。
///
/// `name` 是导入时的原始文件名（可选，仅用于展示）。
/// `internal` 为 true 表示**中间产物**（手绘草图 / 涂抹蒙版 / 圈注标注层）：照常可读，但不进素材库。
///
/// **跑在阻塞线程池**：要解码几十 MB base64、算 blake3、写盘。
#[tauri::command]
pub async fn asset_put(
    app: AppHandle,
    bytes_base64: String,
    mime: String,
    name: Option<String>,
    internal: Option<bool>,
) -> Result<assets::AssetInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        asset_put_blocking(app, bytes_base64, mime, name, internal)
    })
    .await
    .map_err(|e| format!("资产写入线程异常：{e}"))?
}

fn asset_put_blocking(
    app: AppHandle,
    bytes_base64: String,
    mime: String,
    name: Option<String>,
    internal: Option<bool>,
) -> Result<assets::AssetInfo, String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(bytes_base64.trim())
        .map_err(|e| format!("资产 base64 解码失败：{e}"))?;
    if bytes.is_empty() {
        return Err("资产内容为空".to_string());
    }
    if bytes.len() > 100 * 1024 * 1024 {
        return Err("单个资产不得超过 100MB".to_string());
    }

    let paths = storage::ensure_layout(&app)?;
    let conn = storage::open_db(&app)?;
    assets::put_with(
        &conn,
        &paths.data_dir,
        &bytes,
        &mime,
        name.as_deref(),
        internal.unwrap_or(false),
    )
}

/// 把一批已存在的资产标成**中间产物**（不进素材库），返回被标记的条数。
///
/// 用于图层文字分离的产物（底图 + 各图层 + 重绘前后版本）：节点照常能读，只是不占素材库
/// （2026-12-08 用户要求：分离的图层不进素材库，否则图片太多）。
#[tauri::command]
pub fn asset_mark_internal(app: AppHandle, hashes: Vec<String>) -> Result<usize, String> {
    let _paths = storage::ensure_layout(&app)?;
    let conn = storage::open_db(&app)?;
    assets::mark_internal(&conn, &hashes)
}

/// 读取资产：按 hash 返回字节（base64）与 mime。
///
/// **跑在阻塞线程池**：4K 原图读盘 + base64 编码（几 MB → 几 MB 字符串）不该占住主线程。
#[tauri::command]
pub async fn asset_get(app: AppHandle, hash: String) -> Result<assets::AssetPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let paths = storage::ensure_layout(&app)?;
        let conn = storage::open_db(&app)?;
        assets::get(&conn, &paths.data_dir, hash.trim())
    })
    .await
    .map_err(|e| format!("资产读取线程异常：{e}"))?
}

/// 删除素材：删记录 + 删磁盘文件，返回释放的字节数。
///
/// 素材是全局内容寻址的，引用它的画布节点会读不到图（前端确认弹窗负责说明）。
#[tauri::command]
pub fn asset_delete(app: AppHandle, hash: String) -> Result<u64, String> {
    let paths = storage::ensure_layout(&app)?;
    let conn = storage::open_db(&app)?;
    assets::delete(&conn, &paths.data_dir, hash.trim())
}

/// 读取（或首次生成）缩略图：素材库 / 项目封面 / 参考图 chip 共用，避免把原图整张读进前端。
///
/// `size` 是长边上限（像素），默认 512（后端 clamp 到 32~1024）。
///
/// **跑在阻塞线程池**：首次要解码整张原图 + 缩放 + PNG 编码（4K 图几十毫秒到几百毫秒），
/// 以前 `#[tauri::command(async)]` 只是丢到线程里跑，仍然是同步阻塞（素材库会一卡一卡）。
#[tauri::command]
pub async fn asset_thumb(
    app: AppHandle,
    hash: String,
    size: Option<u32>,
) -> Result<assets::ThumbPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let paths = storage::ensure_layout(&app)?;
        let conn = storage::open_db(&app)?;
        assets::thumb(
            &conn,
            &paths.data_dir,
            &crate::cache::thumbs_dir(&paths),
            hash.trim(),
            size.unwrap_or(512),
        )
    })
    .await
    .map_err(|e| format!("缩略图线程异常：{e}"))?
}

/// 导出（下载）素材到指定目录；重名自动加序号，不覆盖已有文件。
#[tauri::command(async)]
pub fn asset_export(
    app: AppHandle,
    hash: String,
    dir: String,
) -> Result<assets::ExportResult, String> {
    let dir = dir.trim();
    if dir.is_empty() {
        return Err("请先设置默认下载目录".to_string());
    }
    let paths = storage::ensure_layout(&app)?;
    let conn = storage::open_db(&app)?;
    assets::export(&conn, &paths.data_dir, hash.trim(), std::path::Path::new(dir))
}

/* ============================================================
   纯本地图像处理（image crate，不依赖任何模型）
   ============================================================ */

#[derive(Serialize)]
pub struct ImageOpPayload {
    pub bytes_base64: String,
    pub mime: String,
    pub width: u32,
    pub height: u32,
    pub note: Option<String>,
}

/// 一次本地图像处理：输入 base64 字节 + 参数 → 输出 base64 字节。
///
/// 前端按「每个资产 / 每个步骤」逐次调用；批量处理由前端串起来。
///
/// **同样跑在阻塞线程池**：大图 / 批量会占住主线程（工具箱「卡住」也是这个原因）。
#[tauri::command]
pub async fn image_op(
    op: String,
    input_base64: String,
    params: serde_json::Map<String, serde_json::Value>,
) -> Result<ImageOpPayload, String> {
    tauri::async_runtime::spawn_blocking(move || image_op_blocking(op, input_base64, params))
        .await
        .map_err(|e| format!("图像处理线程异常：{e}"))?
}

fn image_op_blocking(
    op: String,
    input_base64: String,
    params: serde_json::Map<String, serde_json::Value>,
) -> Result<ImageOpPayload, String> {
    use base64::Engine;

    let input = base64::engine::general_purpose::STANDARD
        .decode(input_base64.trim())
        .map_err(|e| format!("输入图片 base64 解码失败：{e}"))?;
    if input.len() > 100 * 1024 * 1024 {
        return Err("输入图片不得超过 100MB".to_string());
    }

    let out = imageops::run(op.trim(), &input, &params)?;
    Ok(ImageOpPayload {
        bytes_base64: base64::engine::general_purpose::STANDARD.encode(&out.bytes),
        mime: out.mime.to_string(),
        width: out.width,
        height: out.height,
        note: out.note,
    })
}

#[derive(Serialize)]
pub struct ImageInfoPayload {
    pub width: u32,
    pub height: u32,
    pub mime: String,
}

/// 只读探测图片尺寸与格式（不解码像素）。
#[tauri::command]
pub fn image_info(input_base64: String) -> Result<ImageInfoPayload, String> {
    use base64::Engine;

    let input = base64::engine::general_purpose::STANDARD
        .decode(input_base64.trim())
        .map_err(|e| format!("输入图片 base64 解码失败：{e}"))?;
    let (width, height, mime) = imageops::info(&input)?;
    Ok(ImageInfoPayload {
        width,
        height,
        mime: mime.to_string(),
    })
}

/* ============================================================
   技能包（skills/<id>/skill.yaml + SKILL.md）
   ============================================================ */

fn skills_root(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(storage::ensure_layout(app)?.skills_dir)
}

/// 列出用户技能包（含解析后的完整声明）
#[tauri::command]
pub fn skill_list(app: AppHandle) -> Result<Vec<skills::SkillMeta>, String> {
    Ok(skills::list(&skills_root(&app)?))
}

#[tauri::command]
pub fn skill_read(app: AppHandle, id: String) -> Result<skills::SkillFile, String> {
    skills::read(&skills_root(&app)?, id.trim())
}

#[tauri::command]
pub fn skill_write(
    app: AppHandle,
    id: String,
    yaml: String,
    markdown: String,
    preview_base64: Option<String>,
    preview_mime: Option<String>,
    drop_preview: Option<bool>,
) -> Result<skills::SkillMeta, String> {
    let preview = match (preview_base64, preview_mime) {
        (Some(bytes_base64), Some(mime)) => Some(skills::SkillPreview {
            mime,
            bytes_base64,
        }),
        _ => None,
    };
    skills::write(
        &skills_root(&app)?,
        id.trim(),
        &yaml,
        &markdown,
        preview.as_ref(),
        drop_preview.unwrap_or(false),
    )
}

/// 只读预览图（技能页 / 选择器按需拉取，列表里只给 has_preview）
#[tauri::command]
pub fn skill_preview(app: AppHandle, id: String) -> Result<skills::SkillPreview, String> {
    skills::preview(&skills_root(&app)?, id.trim())
}

#[tauri::command]
pub fn skill_delete(app: AppHandle, id: String) -> Result<(), String> {
    skills::remove(&skills_root(&app)?, id.trim())
}

/// 导出成单个 JSON 包
#[tauri::command]
pub fn skill_export(app: AppHandle, id: String) -> Result<String, String> {
    skills::export(&skills_root(&app)?, id.trim())
}

/// 从 JSON 包导入
#[tauri::command]
pub fn skill_import(app: AppHandle, bundle: String) -> Result<skills::SkillMeta, String> {
    skills::import(&skills_root(&app)?, &bundle)
}

/* ============================================================
   用量（真实调用后写入）
   ============================================================ */

/// 记录一次调用用量。`cost_cny` 是按内置参考单价算出的预估值。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn usage_add(
    app: AppHandle,
    kind: String,
    provider_id: String,
    model_id: String,
    tool_id: String,
    images: Option<i64>,
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
    cache_read_tokens: Option<i64>,
    cache_write_tokens: Option<i64>,
    cost_cny: Option<f64>,
    note: Option<String>,
    prompt: Option<String>,
) -> Result<i64, String> {
    let conn = storage::open_db(&app)?;
    usage::add_with_prompt(
        &conn,
        kind.trim(),
        provider_id.trim(),
        model_id.trim(),
        tool_id.trim(),
        images.unwrap_or(0),
        input_tokens.unwrap_or(0),
        output_tokens.unwrap_or(0),
        cache_read_tokens.unwrap_or(0),
        cache_write_tokens.unwrap_or(0),
        cost_cny.unwrap_or(0.0),
        note.as_deref().unwrap_or("").trim(),
        prompt.as_deref().unwrap_or(""),
    )
}

/// 用量明细（按时间倒序）。支持时间区间（`start_ts` 含、`end_ts` 不含）、类型与模型名 / 供应商关键字筛选，
/// 分页用 `limit` + `offset`。
#[tauri::command]
pub fn usage_list(
    app: AppHandle,
    limit: Option<i64>,
    offset: Option<i64>,
    start_ts: Option<i64>,
    end_ts: Option<i64>,
    keyword: Option<String>,
    kind: Option<String>,
) -> Result<Vec<usage::UsageRecord>, String> {
    let conn = storage::open_db(&app)?;
    let keyword = keyword.map(|k| k.trim().to_string()).filter(|k| !k.is_empty());
    let kind = kind.map(|k| k.trim().to_string()).filter(|k| !k.is_empty());
    usage::query(
        &conn,
        usage::UsageQuery {
            limit: limit.unwrap_or(20),
            offset: offset.unwrap_or(0),
            start_ts,
            end_ts,
            keyword: keyword.as_deref(),
            kind: kind.as_deref(),
        },
    )
}

/// 与 `usage_list` 同筛选条件下的总条数（分页用）
#[tauri::command]
pub fn usage_count(
    app: AppHandle,
    start_ts: Option<i64>,
    end_ts: Option<i64>,
    keyword: Option<String>,
    kind: Option<String>,
) -> Result<i64, String> {
    let conn = storage::open_db(&app)?;
    let keyword = keyword.map(|k| k.trim().to_string()).filter(|k| !k.is_empty());
    let kind = kind.map(|k| k.trim().to_string()).filter(|k| !k.is_empty());
    usage::count(
        &conn,
        usage::UsageQuery {
            limit: 1,
            offset: 0,
            start_ts,
            end_ts,
            keyword: keyword.as_deref(),
            kind: kind.as_deref(),
        },
    )
}

/// 按模型聚合的用量汇总
#[tauri::command]
pub fn usage_summary(app: AppHandle) -> Result<Vec<usage::UsageSummary>, String> {
    let conn = storage::open_db(&app)?;
    usage::summary(&conn)
}

/// 读取从文件管理器拖进来的本地图片（桌面端拖放走原生事件，只有路径）
#[tauri::command]
pub fn local_images_read(paths: Vec<String>) -> Result<localfiles::LocalImagesResult, String> {
    if paths.is_empty() {
        return Ok(localfiles::LocalImagesResult::default());
    }
    if paths.len() > 200 {
        return Err("一次最多拖入 200 个文件".to_string());
    }
    Ok(localfiles::read_images(&paths))
}

/* ============================================================
   项目（一个项目 = 一张画布）
   ============================================================ */

#[tauri::command]
pub fn project_list(app: AppHandle) -> Result<Vec<projects::ProjectMeta>, String> {
    let conn = storage::open_db(&app)?;
    projects::list(&conn)
}

#[tauri::command]
pub fn project_get(app: AppHandle, id: String) -> Result<projects::ProjectDetail, String> {
    let conn = storage::open_db(&app)?;
    projects::get(&conn, &id)
}

#[tauri::command]
pub fn project_create(app: AppHandle, name: String) -> Result<projects::ProjectDetail, String> {
    let conn = storage::open_db(&app)?;
    projects::create(&conn, &name)
}

#[tauri::command]
pub fn project_save(
    app: AppHandle,
    id: String,
    graph: String,
    chat: String,
    viewport: String,
    cover_hash: Option<String>,
) -> Result<i64, String> {
    let conn = storage::open_db(&app)?;
    projects::save(&conn, &id, &graph, &chat, &viewport, cover_hash.as_deref())
}

#[tauri::command]
pub fn project_rename(app: AppHandle, id: String, name: String) -> Result<(), String> {
    let conn = storage::open_db(&app)?;
    projects::rename(&conn, &id, &name)
}

#[tauri::command]
pub fn project_duplicate(app: AppHandle, id: String) -> Result<projects::ProjectDetail, String> {
    let conn = storage::open_db(&app)?;
    projects::duplicate(&conn, &id)
}

#[tauri::command]
pub fn project_delete(app: AppHandle, id: String) -> Result<(), String> {
    let conn = storage::open_db(&app)?;
    projects::delete(&conn, &id)
}

/* ============================================================
   对话与消息（标准 conversations + messages 两张表）
   ============================================================ */

#[tauri::command]
pub fn chat_list_conversations(
    app: AppHandle,
    project_id: String,
) -> Result<Vec<chat::ConversationMeta>, String> {
    let conn = storage::open_db(&app)?;
    chat::list_conversations(&conn, &project_id)
}

#[tauri::command]
pub fn chat_create_conversation(
    app: AppHandle,
    project_id: String,
    title: String,
    settings: Option<String>,
) -> Result<chat::ConversationMeta, String> {
    let conn = storage::open_db(&app)?;
    let settings = chat::normalize_json_field(settings, "{}");
    chat::create_conversation(&conn, &project_id, &title, &settings)
}

#[tauri::command]
pub fn chat_rename_conversation(
    app: AppHandle,
    id: String,
    title: String,
) -> Result<(), String> {
    let conn = storage::open_db(&app)?;
    chat::rename_conversation(&conn, &id, &title)
}

#[tauri::command]
pub fn chat_save_conversation_settings(
    app: AppHandle,
    id: String,
    settings: String,
) -> Result<(), String> {
    let conn = storage::open_db(&app)?;
    chat::save_settings(&conn, &id, &settings)
}

/// 把会话标成「最近使用」（切换对话时调，历史列表按最近用过的排序）
#[tauri::command]
pub fn chat_touch_conversation(app: AppHandle, id: String) -> Result<(), String> {
    let conn = storage::open_db(&app)?;
    chat::touch_conversation(&conn, &id)
}

#[tauri::command]
pub fn chat_delete_conversation(app: AppHandle, id: String) -> Result<(), String> {
    let conn = storage::open_db(&app)?;
    chat::delete_conversation(&conn, &id)
}

/// 读一条对话的消息（`limit` 给了就取最新 N 条，返回时仍是正序）
#[tauri::command]
pub fn chat_messages(
    app: AppHandle,
    conversation_id: String,
    limit: Option<i64>,
) -> Result<Vec<chat::ChatMessageRow>, String> {
    let conn = storage::open_db(&app)?;
    chat::list_messages(&conn, &conversation_id, limit)
}

/// 追加一条消息（`seq` 由库内自增，返回带 seq / ts 的整行）
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn chat_append_message(
    app: AppHandle,
    conversation_id: String,
    role: String,
    kind: String,
    content: String,
    id: Option<String>,
    mentions: Option<String>,
    meta: Option<String>,
    ts: Option<i64>,
) -> Result<chat::ChatMessageRow, String> {
    let conn = storage::open_db(&app)?;
    chat::append_message(
        &conn,
        id.as_deref(),
        &conversation_id,
        &role,
        &kind,
        &content,
        &chat::normalize_json_field(mentions, "[]"),
        &chat::normalize_json_field(meta, "{}"),
        ts,
    )
}

#[tauri::command]
pub fn chat_update_message(
    app: AppHandle,
    id: String,
    content: Option<String>,
    meta: Option<String>,
    ts: Option<i64>,
) -> Result<(), String> {
    let conn = storage::open_db(&app)?;
    chat::update_message(&conn, &id, content.as_deref(), meta.as_deref(), ts)
}

#[tauri::command]
pub fn chat_delete_message(app: AppHandle, id: String) -> Result<(), String> {
    let conn = storage::open_db(&app)?;
    chat::delete_message(&conn, &id)
}

/* ============================================================
   素材库（全局；按项目筛选由前端结合 project_asset_map 呈现）
   ============================================================ */

/// 素材元信息列表（按创建时间倒序）；`project` 传项目 id 只列被它引用的素材，
/// `orphan = true` 只列没有被任何项目引用的素材；分页用 `limit` + `offset`。
#[tauri::command]
pub fn asset_list(
    app: AppHandle,
    limit: Option<i64>,
    offset: Option<i64>,
    project: Option<String>,
    orphan: Option<bool>,
) -> Result<Vec<assets::AssetInfo>, String> {
    let conn = storage::open_db(&app)?;
    let project = project.map(|p| p.trim().to_string()).filter(|p| !p.is_empty());
    let filter = match (project.as_deref(), orphan.unwrap_or(false)) {
        (Some(id), _) => assets::AssetFilter::Project(id),
        (None, true) => assets::AssetFilter::Orphan,
        _ => assets::AssetFilter::All,
    };
    assets::list_filtered(&conn, limit.unwrap_or(20), offset.unwrap_or(0), filter)
}

/// 与 `asset_list` 同筛选条件下的素材总条数（瀑布流判断「还有没有更多」用）
#[tauri::command]
pub fn asset_count(
    app: AppHandle,
    project: Option<String>,
    orphan: Option<bool>,
) -> Result<i64, String> {
    let conn = storage::open_db(&app)?;
    let project = project.map(|p| p.trim().to_string()).filter(|p| !p.is_empty());
    let filter = match (project.as_deref(), orphan.unwrap_or(false)) {
        (Some(id), _) => assets::AssetFilter::Project(id),
        (None, true) => assets::AssetFilter::Orphan,
        _ => assets::AssetFilter::All,
    };
    assets::count_filtered(&conn, filter)
}

/// 资产 → 引用它的项目 id 列表
#[tauri::command]
pub fn asset_projects(app: AppHandle) -> Result<BTreeMap<String, Vec<String>>, String> {
    let conn = storage::open_db(&app)?;
    projects::asset_projects(&conn)
}

/// 弹出系统「选择文件夹」对话框，返回选中的绝对路径；用户取消时返回 `null`。
///
/// 不引入对话框插件：macOS 走 `osascript`，Windows 走 PowerShell 的 FolderBrowserDialog；
/// 其它系统直接报错，前端退回「手动填写路径」。
#[tauri::command(async)]
pub fn pick_folder(prompt: Option<String>) -> Result<Option<String>, String> {
    let prompt = prompt
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .unwrap_or("选择默认下载目录")
        // 去掉会破坏脚本字符串的字符
        .replace(['"', '\\', '\n', '\r'], " ");

    #[cfg(target_os = "macos")]
    {
        let script = format!("POSIX path of (choose folder with prompt \"{prompt}\")");
        let out = std::process::Command::new("osascript")
            .arg("-e")
            .arg(&script)
            .output()
            .map_err(|e| format!("无法打开文件夹选择器：{e}"))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            // 用户取消时 osascript 以错误退出，视为「没选」
            if stderr.contains("User canceled") || stderr.contains("-128") {
                return Ok(None);
            }
            return Err(format!("选择文件夹失败：{}", stderr.trim()));
        }
        let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Ok(if path.is_empty() { None } else { Some(path) });
    }

    #[cfg(target_os = "windows")]
    {
        let script = format!(
            "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; \
             $f.Description = '{prompt}'; if ($f.ShowDialog() -eq 'OK') {{ $f.SelectedPath }}"
        );
        // `-STA`：FolderBrowserDialog 是 WinForms 控件，单线程单元下才稳（否则可能直接抛异常）
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-STA", "-Command", &script])
            .output()
            .map_err(|e| format!("无法打开文件夹选择器：{e}"))?;
        if !out.status.success() {
            return Err(format!(
                "选择文件夹失败：{}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Ok(if path.is_empty() { None } else { Some(path) });
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = prompt;
        Err("当前系统不支持系统文件夹选择器，请手动填写路径".to_string())
    }
}

/// 获取当前操作系统的默认下载路径
#[tauri::command]
pub fn default_download_dir(app: AppHandle) -> Option<String> {
    use tauri::Manager;
    app.path().download_dir().ok().map(|p| p.to_string_lossy().into_owned())
}

/* ============================================================
   本地字体（只读枚举；前端 WKWebView 没有 queryLocalFonts）
   ============================================================ */

/// 本机字体族 + 可用字重（供图层文字 / 本地改文字换字体用）
#[tauri::command]
pub fn fonts_list() -> Result<Vec<crate::fonts::FontFamily>, String> {
    Ok(crate::fonts::list_families())
}

/// 按族名取字体文件字节（原始二进制，不走 base64 JSON）。
///
/// macOS「按需下载」字体（楷体 / 华文仿宋 / 报隶…）文件在盘上但没注册进系统字体数据库，
/// WKWebView 画不出来；前端拿到字节后用 `FontFace` 注册即可正常渲染。
/// 只按 Rust 自己枚举出的族名查表，前端拿不到路径。
#[tauri::command]
pub fn fonts_face_bytes(family: String) -> Result<tauri::ipc::Response, String> {
    let bytes = crate::fonts::face_bytes(&family)?;
    Ok(tauri::ipc::Response::new(bytes))
}
