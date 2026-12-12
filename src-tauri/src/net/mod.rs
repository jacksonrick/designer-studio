//! 出网请求：统一超时与重试；所有模型请求由 Rust 侧发出。
//!
//! 两条入口：
//! - [`proxy_fetch`]：前端桥接（pi-ai 与图像适配器把 `fetch` 交过来），Rust 侧注入密钥；
//! - [`probe`]：连通性 + 鉴权探测，用于设置页的「校验」。
//!
//! 安全红线：密钥只在 Rust 侧读取与注入；前端传来的鉴权头一律剥离后由 Rust 重写，
//! 因此前端即使被注入恶意脚本也拿不到密钥明文。
//!
//! 代理：**不在应用内配置**，直接沿用系统代理（reqwest 的 `system-proxy` 特性：
//! macOS 读 SystemConfiguration、Windows 读注册表，另含 `HTTP_PROXY` / `HTTPS_PROXY` /
//! `ALL_PROXY` 环境变量与 `NO_PROXY`）。用户只需在系统设置里开代理即可。
//!
//! 原则：所有模型请求由 Rust 侧发出（规避 CORS、统一超时重试），前端不直连。

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, Method};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

/// 默认超时（毫秒）
pub const DEFAULT_TIMEOUT_MS: u64 = 120_000;

/// 默认重试次数（仅对 429 / 5xx / 网络错误）
pub const DEFAULT_RETRIES: u32 = 2;

/// 退避上限（毫秒）
const MAX_BACKOFF_MS: u64 = 4_000;

/// 探测请求的超时上限（毫秒）
const PROBE_TIMEOUT_MS: u64 = 15_000;

/// 设置键名（与前端 `SETTING_KEYS` 保持一致）
pub const KEY_TIMEOUT_MS: &str = "network.timeoutMs";
pub const KEY_RETRIES: &str = "network.retries";

/// 会被剥离并由 Rust 重写的鉴权头（小写比较）
const AUTH_HEADERS: [&str; 4] = [
    "authorization",
    "x-goog-api-key",
    "api-key",
    "x-api-key",
];

/* ============================================================
   策略
   ============================================================ */

/// 网络策略：超时与重试。代理沿用系统设置，不在应用内配置。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NetworkPolicy {
    pub timeout_ms: u64,
    pub retries: u32,
}

impl Default for NetworkPolicy {
    fn default() -> Self {
        Self {
            timeout_ms: DEFAULT_TIMEOUT_MS,
            retries: DEFAULT_RETRIES,
        }
    }
}

impl NetworkPolicy {
    /// 从 `settings` 表读取策略；缺省项回落默认值，非法值忽略。
    pub fn from_settings(conn: &Connection) -> Self {
        let mut policy = Self::default();
        let get = |key: &str| -> Option<String> {
            conn.query_row(
                "SELECT value FROM settings WHERE key = ?1",
                params![key],
                |row| row.get::<_, String>(0),
            )
            .ok()
        };

        if let Some(v) = get(KEY_TIMEOUT_MS) {
            if let Ok(n) = v.trim().parse::<u64>() {
                if n >= 1_000 {
                    policy.timeout_ms = n;
                }
            }
        }
        if let Some(v) = get(KEY_RETRIES) {
            if let Ok(n) = v.trim().parse::<u32>() {
                policy.retries = n.min(5);
            }
        }
        policy
    }
}

/* ============================================================
   鉴权
   ============================================================ */

/// 密钥注入方式
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AuthStyle {
    /// 不注入（公开端点 / 探测）
    None,
    /// `Authorization: Bearer <key>`（OpenAI / DeepSeek / 方舟 / 智谱 / 多数中转）
    Bearer,
    /// `x-goog-api-key: <key>`（Google Gemini）
    GoogleApiKey,
}

/// 剥离前端传来的鉴权头（大小写不敏感）
pub fn strip_auth_headers(headers: &mut HeaderMap) {
    for name in AUTH_HEADERS {
        headers.remove(name);
    }
}

/// 注入真实密钥（先剥离再写入，避免前端伪造或覆盖）
pub fn apply_auth(headers: &mut HeaderMap, style: AuthStyle, key: Option<&str>) {
    strip_auth_headers(headers);
    let Some(key) = key.map(str::trim).filter(|k| !k.is_empty()) else {
        return;
    };
    let (name, value) = match style {
        AuthStyle::None => return,
        AuthStyle::Bearer => ("authorization", format!("Bearer {key}")),
        AuthStyle::GoogleApiKey => ("x-goog-api-key", key.to_string()),
    };
    if let (Ok(n), Ok(v)) = (
        HeaderName::from_bytes(name.as_bytes()),
        HeaderValue::from_str(&value),
    ) {
        headers.insert(n, v);
    }
}

/// 把前端传来的普通头转成 HeaderMap（非法项跳过，鉴权头一律剥离）
pub fn sanitize_headers(raw: &BTreeMap<String, String>) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (name, value) in raw {
        let lower = name.to_ascii_lowercase();
        if AUTH_HEADERS.contains(&lower.as_str()) {
            continue;
        }
        if let (Ok(n), Ok(v)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            out.insert(n, v);
        }
    }
    out
}

/* ============================================================
   错误
   ============================================================ */

/// 出网错误（对前端可读、可分类）
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum NetError {
    /// 请求本身不合法（URL / 方法 / 编码）
    InvalidRequest { message: String },
    /// 超时
    Timeout,
    /// 网络层错误（DNS / 连接 / TLS / 系统代理）
    Network { message: String },
    /// 密钥缺失或无法解密
    Key { message: String },
    /// 内部错误（数据库 / 主密钥 / 存储）
    Internal { message: String },
}

impl std::fmt::Display for NetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            NetError::InvalidRequest { message } => write!(f, "请求不合法：{message}"),
            NetError::Timeout => write!(f, "请求超时"),
            NetError::Network { message } => write!(f, "网络错误：{message}"),
            NetError::Key { message } => write!(f, "密钥不可用：{message}"),
            NetError::Internal { message } => write!(f, "内部错误：{message}"),
        }
    }
}

impl std::error::Error for NetError {}

fn invalid(message: impl Into<String>) -> NetError {
    NetError::InvalidRequest {
        message: message.into(),
    }
}

fn classify_reqwest_error(err: reqwest::Error) -> NetError {
    if err.is_timeout() {
        NetError::Timeout
    } else {
        NetError::Network {
            message: err.to_string(),
        }
    }
}

/// 429 与 5xx 才重试；4xx（鉴权失败等）不重试
pub fn is_retryable_status(status: u16) -> bool {
    status == 429 || (500..=599).contains(&status)
}

fn backoff_ms(attempt: u32) -> u64 {
    let base = 400u64.saturating_mul(2u64.saturating_pow(attempt.saturating_sub(1)));
    base.min(MAX_BACKOFF_MS)
}

async fn sleep_ms(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

/* ============================================================
   请求 / 响应
   ============================================================ */

fn default_method() -> String {
    "GET".to_string()
}

/// 前端桥接过来的请求
#[derive(Debug, Clone, Deserialize)]
pub struct ProxyRequest {
    pub url: String,
    #[serde(default = "default_method")]
    pub method: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    /// 文本 / JSON 请求体
    #[serde(default)]
    pub body: Option<String>,
    /// 二进制请求体（base64）
    #[serde(default)]
    pub body_base64: Option<String>,
    /// 本次请求的超时（毫秒）：`None` = 用网络策略里的默认值。
    /// 图像生成（4K / 多参考）会显式给更长的值，避免被 LLM 那套 120s 默认值卡死。
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

/// 返回给前端的响应（body 一律 base64，前端还原成 `Response`）
#[derive(Debug, Clone, Serialize)]
pub struct ProxyResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body_base64: String,
}

/// 只允许 http / https
pub fn validate_url(url: &str) -> Result<reqwest::Url, NetError> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|e| invalid(format!("URL 无效：{e}")))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        other => Err(invalid(format!("不支持的协议：{other}（仅 http / https）"))),
    }
}

/// 常规请求（整包返回）的客户端：总超时可覆盖。
///
/// reqwest 的 `timeout` 是**整个请求**的时限（含读完 body），所以只给「整包返回」用；
/// 流式请求走 [`build_stream_client`]，否则长回答会在同一个时限处被腰斩。
pub fn build_client(policy: &NetworkPolicy, timeout_ms: Option<u64>) -> Result<Client, NetError> {
    let timeout = timeout_ms
        .unwrap_or(policy.timeout_ms)
        // 下限 1s / 上限 10 分钟：前端传错也不至于把请求打死或永不超时
        .clamp(1_000, 600_000);
    // 不设置任何 Proxy：reqwest 的 system-proxy 特性会自动读取系统代理
    // （macOS SystemConfiguration / Windows 注册表 / 环境变量）。
    Client::builder()
        .timeout(Duration::from_millis(timeout))
        .build()
        .map_err(|e| NetError::Network {
            message: format!("创建 HTTP 客户端失败：{e}"),
        })
}

/// 流式请求的客户端：**不设总超时**，只限制建连时间（15s）。
///
/// 流式的超时改由读循环里的**空闲超时**负责（多久没有新数据才算断），见 `net_stream_start`。
pub fn build_stream_client() -> Result<Client, NetError> {
    Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| NetError::Network {
            message: format!("创建 HTTP 客户端失败：{e}"),
        })
}

fn collect_headers(headers: &HeaderMap) -> BTreeMap<String, String> {
    headers
        .iter()
        .filter_map(|(name, value)| {
            value
                .to_str()
                .ok()
                .map(|v| (name.as_str().to_string(), v.to_string()))
        })
        .collect()
}

/// 通用出网代理：剥离前端鉴权头 → 注入真实密钥 → 带重试地发出请求。
///
/// HTTP 错误状态（4xx / 5xx）按正常响应返回，由调用方读取 body 判断；
/// 只有传输层失败（离线 / 超时 / 网络）才返回 `Err`。
pub async fn proxy_fetch(
    policy: &NetworkPolicy,
    key: Option<&str>,
    auth: AuthStyle,
    req: &ProxyRequest,
) -> Result<ProxyResponse, NetError> {
    let url = validate_url(&req.url)?;
    let method = Method::from_bytes(req.method.trim().as_bytes())
        .map_err(|e| invalid(format!("HTTP 方法无效：{e}")))?;
    let client = build_client(policy, req.timeout_ms)?;

    let body: Option<Vec<u8>> = match (&req.body_base64, &req.body) {
        (Some(b64), _) => Some(
            B64.decode(b64.trim())
                .map_err(|e| invalid(format!("body_base64 解码失败：{e}")))?,
        ),
        (None, Some(text)) => Some(text.as_bytes().to_vec()),
        _ => None,
    };

    let mut headers = sanitize_headers(&req.headers);
    apply_auth(&mut headers, auth, key);

    let attempts = policy.retries.min(5).saturating_add(1);
    let mut last_error: Option<NetError> = None;

    /* 重试策略按方法区分（2026-12-10）：
     *
     * 生图 / LLM 都是 POST。超时或 5xx 时服务端往往**已经出图并计费**，
     * 无脑重发一次就是重复扣费、还可能写出两份不同的图。所以：
     * - 只有**幂等方法**（GET / HEAD / OPTIONS）才因超时 / 网络错误 / 5xx 重试；
     * - **建连失败**（DNS / 连接被拒）说明请求根本没到服务端，任何方法都安全重试；
     * - **429** 是限流、请求尚未开始处理，任何方法重试都安全。
     */
    let idempotent =
        method == Method::GET || method == Method::HEAD || method == Method::OPTIONS;

    for attempt in 0..attempts {
        if attempt > 0 {
            sleep_ms(backoff_ms(attempt)).await;
        }

        let mut builder = client
            .request(method.clone(), url.clone())
            .headers(headers.clone());
        if let Some(bytes) = &body {
            builder = builder.body(bytes.clone());
        }

        match builder.send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                let retryable = is_retryable_status(status) && (status == 429 || idempotent);
                if retryable && attempt + 1 < attempts {
                    last_error = Some(NetError::Network {
                        message: format!("HTTP {status}，准备重试"),
                    });
                    continue;
                }
                let out_headers = collect_headers(resp.headers());
                let bytes = resp.bytes().await.map_err(classify_reqwest_error)?;
                return Ok(ProxyResponse {
                    status,
                    headers: out_headers,
                    body_base64: B64.encode(&bytes),
                });
            }
            Err(e) => {
                // 先取「是否建连失败」（请求肯定没发出去），再消费错误对象
                let connect_failed = e.is_connect();
                let err = classify_reqwest_error(e);
                let retryable = connect_failed
                    || (idempotent && matches!(err, NetError::Timeout | NetError::Network { .. }));
                if retryable && attempt + 1 < attempts {
                    last_error = Some(err);
                    continue;
                }
                return Err(err);
            }
        }
    }

    Err(last_error.unwrap_or(NetError::Network {
        message: "重试次数已用尽".to_string(),
    }))
}

/* ============================================================
   流式出网（LLM 增量输出）
   ============================================================ */

/// 流式响应：先拿到状态与响应头，body 由调用方分块读取。
pub struct ProxyStream {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub response: reqwest::Response,
}

/// 发起流式请求。
///
/// 与 [`proxy_fetch`] 的区别：**不读完 body**，也不做「读完再重试」——
/// 一旦拿到响应头就把 body 交给调用方逐块消费（重试语义只覆盖建连阶段）。
pub async fn proxy_stream_open(
    policy: &NetworkPolicy,
    key: Option<&str>,
    auth: AuthStyle,
    req: &ProxyRequest,
) -> Result<ProxyStream, NetError> {
    let url = validate_url(&req.url)?;
    let method = Method::from_bytes(req.method.trim().as_bytes())
        .map_err(|e| invalid(format!("HTTP 方法无效：{e}")))?;
    let client = build_stream_client()?;

    let body: Option<Vec<u8>> = match (&req.body_base64, &req.body) {
        (Some(b64), _) => Some(
            B64.decode(b64.trim())
                .map_err(|e| invalid(format!("body_base64 解码失败：{e}")))?,
        ),
        (None, Some(text)) => Some(text.as_bytes().to_vec()),
        _ => None,
    };

    let mut headers = sanitize_headers(&req.headers);
    apply_auth(&mut headers, auth, key);

    let mut builder = client.request(method, url).headers(headers);
    if let Some(bytes) = &body {
        builder = builder.body(bytes.clone());
    }

    /* 只等「响应头」：流式没有总时限，但拿到响应头之前不能无限等
       （服务端接了连接却一直不出字 = 卡死，界面上会永远转圈）。 */
    let resp = match tokio::time::timeout(
        Duration::from_millis(policy.timeout_ms.max(10_000)),
        builder.send(),
    )
    .await
    {
        Err(_) => {
            return Err(NetError::Timeout);
        }
        Ok(Err(e)) => return Err(classify_reqwest_error(e)),
        Ok(Ok(resp)) => resp,
    };
    let status = resp.status().as_u16();
    let out_headers = collect_headers(resp.headers());

    Ok(ProxyStream {
        status,
        headers: out_headers,
        response: resp,
    })
}

/* ============================================================
   探测（设置页「校验」）
   ============================================================ */

/// 探测结果分类
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeKind {
    /// 2xx：可达且鉴权通过
    Ok,
    /// 401 / 403：鉴权失败
    Auth,
    /// 429：限流
    RateLimited,
    /// 5xx：服务端错误
    Server,
    /// 404 等：可达，但该端点不存在（不代表密钥无效）
    Reachable,
    /// 传输层失败
    Network,
    Timeout,
    NoKey,
}

impl ProbeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ProbeKind::Ok => "ok",
            ProbeKind::Auth => "auth",
            ProbeKind::RateLimited => "rate-limited",
            ProbeKind::Server => "server",
            ProbeKind::Reachable => "reachable",
            ProbeKind::Network => "network",
            ProbeKind::Timeout => "timeout",
            ProbeKind::NoKey => "no-key",
        }
    }
}

/// 纯函数：按状态码分类（便于测试）
pub fn classify_status(status: u16) -> ProbeKind {
    match status {
        200..=299 => ProbeKind::Ok,
        401 | 403 => ProbeKind::Auth,
        429 => ProbeKind::RateLimited,
        500..=599 => ProbeKind::Server,
        _ => ProbeKind::Reachable,
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ProbeResult {
    pub ok: bool,
    pub kind: String,
    pub status: Option<u16>,
    pub message: String,
    pub latency_ms: u64,
}

fn probe_message(kind: ProbeKind, status: Option<u16>) -> String {
    match kind {
        ProbeKind::Ok => "连通正常，鉴权通过".to_string(),
        ProbeKind::Auth => format!(
            "鉴权失败（HTTP {}）：密钥无效、过期或无该模型权限",
            status.unwrap_or(0)
        ),
        ProbeKind::RateLimited => "被限流（HTTP 429）：稍后重试，或检查账户额度".to_string(),
        ProbeKind::Server => format!("服务端错误（HTTP {}）：稍后重试", status.unwrap_or(0)),
        ProbeKind::Reachable => format!(
            "端点可达（HTTP {}），但未找到模型列表接口；这不代表密钥无效",
            status.unwrap_or(0)
        ),
        ProbeKind::Network => "网络不可达：检查网络、系统代理或 baseUrl".to_string(),
        ProbeKind::Timeout => "请求超时：检查网络或系统代理".to_string(),
        ProbeKind::NoKey => "尚未配置密钥".to_string(),
    }
}

fn probe_result(kind: ProbeKind, status: Option<u16>, latency_ms: u64) -> ProbeResult {
    ProbeResult {
        ok: matches!(kind, ProbeKind::Ok | ProbeKind::Reachable),
        kind: kind.as_str().to_string(),
        status,
        message: probe_message(kind, status),
        latency_ms,
    }
}

/// 拼接 baseUrl 与探测路径（baseUrl 尾部斜杠与 path 前导斜杠只保留一个）
pub fn join_probe_url(base_url: &str, path: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    let path = path.trim();
    if path.is_empty() {
        return base.to_string();
    }
    if path.starts_with('/') {
        format!("{base}{path}")
    } else {
        format!("{base}/{path}")
    }
}

/// 连通性 + 鉴权探测：GET `{base_url}{path}`，不重试（保持快速反馈）。
pub async fn probe(
    policy: &NetworkPolicy,
    key: Option<&str>,
    auth: AuthStyle,
    base_url: &str,
    path: &str,
) -> ProbeResult {
    let started = Instant::now();

    if auth != AuthStyle::None && key.map(str::trim).filter(|k| !k.is_empty()).is_none() {
        return probe_result(ProbeKind::NoKey, None, 0);
    }

    let url = match validate_url(&join_probe_url(base_url, path)) {
        Ok(u) => u,
        Err(e) => {
            return ProbeResult {
                ok: false,
                kind: "invalid-url".to_string(),
                status: None,
                message: e.to_string(),
                latency_ms: 0,
            };
        }
    };

    let timeout = policy.timeout_ms.min(PROBE_TIMEOUT_MS);
    let client = match build_client(policy, Some(timeout)) {
        Ok(c) => c,
        Err(e) => {
            return ProbeResult {
                ok: false,
                kind: "network".to_string(),
                status: None,
                message: e.to_string(),
                latency_ms: 0,
            };
        }
    };

    let mut headers = HeaderMap::new();
    apply_auth(&mut headers, auth, key);

    match client.get(url).headers(headers).send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let kind = classify_status(status);
            probe_result(kind, Some(status), started.elapsed().as_millis() as u64)
        }
        Err(e) => {
            let kind = if e.is_timeout() {
                ProbeKind::Timeout
            } else {
                ProbeKind::Network
            };
            let mut result = probe_result(kind, None, started.elapsed().as_millis() as u64);
            if kind == ProbeKind::Network {
                result.message = format!("网络不可达：{e}");
            }
            result
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage;

    fn setup() -> Connection {
        let conn = Connection::open_in_memory().expect("内存库");
        storage::apply_migrations(&conn).expect("迁移");
        conn
    }

    fn set(conn: &Connection, key: &str, value: &str) {
        conn.execute(
            "INSERT INTO settings(key, value, updated_at) VALUES (?1, ?2, 0)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )
        .expect("set");
    }

    #[test]
    fn policy_defaults_without_settings() {
        let conn = setup();
        let policy = NetworkPolicy::from_settings(&conn);
        assert_eq!(policy.timeout_ms, DEFAULT_TIMEOUT_MS);
        assert_eq!(policy.retries, DEFAULT_RETRIES);
    }

    #[test]
    fn policy_reads_settings_and_ignores_garbage() {
        let conn = setup();
        set(&conn, KEY_TIMEOUT_MS, "30000");
        set(&conn, KEY_RETRIES, "9");

        let policy = NetworkPolicy::from_settings(&conn);
        assert_eq!(policy.timeout_ms, 30_000);
        assert_eq!(policy.retries, 5, "重试次数应被限制在 5 以内");

        set(&conn, KEY_TIMEOUT_MS, "abc");
        set(&conn, KEY_RETRIES, "-1");
        let policy = NetworkPolicy::from_settings(&conn);
        assert_eq!(policy.timeout_ms, DEFAULT_TIMEOUT_MS, "非法超时回落默认");
        assert_eq!(policy.retries, DEFAULT_RETRIES, "非法重试回落默认");
    }

    /// 旧的离线 / 代理设置键已废弃：即使库里还留着，也不得再影响请求。
    #[test]
    fn legacy_offline_and_proxy_keys_are_ignored() {
        let conn = setup();
        set(&conn, "network.offline", "true");
        set(&conn, "network.proxyHttp", "http://127.0.0.1:7890");
        set(&conn, "network.proxySocks5", "socks5://127.0.0.1:7891");

        let policy = NetworkPolicy::from_settings(&conn);
        assert_eq!(policy.timeout_ms, DEFAULT_TIMEOUT_MS);
        assert_eq!(policy.retries, DEFAULT_RETRIES);
        assert!(
            build_client(&policy, Some(1_000)).is_ok(),
            "废弃的离线开关不应阻止出网"
        );
    }

    #[test]
    fn sanitize_strips_auth_headers_from_frontend() {
        let mut raw = BTreeMap::new();
        raw.insert("Authorization".to_string(), "Bearer leaked".to_string());
        raw.insert("x-goog-api-key".to_string(), "leaked".to_string());
        raw.insert("api-key".to_string(), "leaked".to_string());
        raw.insert("content-type".to_string(), "application/json".to_string());

        let headers = sanitize_headers(&raw);
        assert!(headers.get("authorization").is_none());
        assert!(headers.get("x-goog-api-key").is_none());
        assert!(headers.get("api-key").is_none());
        assert_eq!(
            headers.get("content-type").and_then(|v| v.to_str().ok()),
            Some("application/json")
        );
    }

    #[test]
    fn apply_auth_overrides_frontend_headers() {
        let mut raw = BTreeMap::new();
        raw.insert("authorization".to_string(), "Bearer forged".to_string());
        let mut headers = sanitize_headers(&raw);

        apply_auth(&mut headers, AuthStyle::Bearer, Some("sk-real"));
        assert_eq!(
            headers.get("authorization").and_then(|v| v.to_str().ok()),
            Some("Bearer sk-real")
        );

        apply_auth(&mut headers, AuthStyle::GoogleApiKey, Some("AIza-real"));
        assert!(headers.get("authorization").is_none(), "换风格时应先剥离旧头");
        assert_eq!(
            headers.get("x-goog-api-key").and_then(|v| v.to_str().ok()),
            Some("AIza-real")
        );

        apply_auth(&mut headers, AuthStyle::Bearer, None);
        assert!(headers.get("authorization").is_none(), "无密钥时不得写入空头");
    }

    #[test]
    fn only_http_urls_allowed() {
        assert!(validate_url("https://api.openai.com/v1").is_ok());
        assert!(validate_url("http://127.0.0.1:8080").is_ok());
        assert!(validate_url("file:///etc/passwd").is_err());
        assert!(validate_url("ftp://example.com").is_err());
        assert!(validate_url("not a url").is_err());
    }

    #[test]
    fn retry_only_on_429_and_5xx() {
        assert!(is_retryable_status(429));
        assert!(is_retryable_status(500));
        assert!(is_retryable_status(503));
        assert!(!is_retryable_status(400));
        assert!(!is_retryable_status(401));
        assert!(!is_retryable_status(404));
    }

    #[test]
    fn status_classification() {
        assert_eq!(classify_status(200), ProbeKind::Ok);
        assert_eq!(classify_status(401), ProbeKind::Auth);
        assert_eq!(classify_status(403), ProbeKind::Auth);
        assert_eq!(classify_status(429), ProbeKind::RateLimited);
        assert_eq!(classify_status(500), ProbeKind::Server);
        assert_eq!(classify_status(404), ProbeKind::Reachable);
    }

    #[test]
    fn probe_url_join() {
        assert_eq!(
            join_probe_url("https://api.openai.com/v1/", "/models"),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            join_probe_url("https://api.deepseek.com", "models"),
            "https://api.deepseek.com/models"
        );
        assert_eq!(
            join_probe_url("https://api.deepseek.com/", ""),
            "https://api.deepseek.com"
        );
    }

    #[test]
    fn backoff_grows_and_caps() {
        assert_eq!(backoff_ms(1), 400);
        assert_eq!(backoff_ms(2), 800);
        assert_eq!(backoff_ms(3), 1600);
        assert_eq!(backoff_ms(9), MAX_BACKOFF_MS);
    }

    /// 真实出网冒烟（需要网络，默认忽略）。
    /// 运行：`cd src-tauri && cargo test -- --ignored --nocapture`
    ///
    /// 只验证「客户端 + DNS + TLS + 超时」链路可用；鉴权分类由 `classify_status` 单测覆盖
    /// （本机直连 api.openai.com 不通，需在「设置 → 网络」配置代理后再做真实鉴权探测）。
    #[tokio::test]
    #[ignore]
    async fn real_probe_against_public_endpoint() {
        let policy = NetworkPolicy::default();
        let result = probe(&policy, None, AuthStyle::None, "https://example.com", "/").await;
        println!("探测结果：{result:?}");
        assert!(result.status.is_some(), "应拿到 HTTP 状态码：{}", result.message);
        assert!(
            matches!(result.kind.as_str(), "ok" | "reachable"),
            "意外结果：{}",
            result.message
        );
    }

    /// 真实鉴权分类冒烟（需要网络，默认忽略）：无有效密钥应得到 401 → `auth`。
    ///
    /// 用 DeepSeek 端点是因为本机可直连；OpenAI / Google 在本机需要代理。
    #[tokio::test]
    #[ignore]
    async fn real_probe_detects_auth_failure() {
        let policy = NetworkPolicy::default();
        let result = probe(
            &policy,
            Some("sk-invalid-key-for-test"),
            AuthStyle::Bearer,
            "https://api.deepseek.com",
            "/models",
        )
        .await;
        println!("探测结果：{result:?}");
        assert_eq!(
            result.kind, "auth",
            "无效密钥应被分类为鉴权失败：{}",
            result.message
        );
    }

    /// 真实出网冒烟：向图像生成端点发一次**无密钥** POST。
    ///
    /// 验证「JSON POST + 系统代理 + 超时重试」链路可用，且服务端返回 401
    /// （证明请求真的到达了供应商，而不是被本地拦下）。方舟在本机可直连。
    #[tokio::test]
    #[ignore]
    async fn real_post_to_image_endpoint_without_key() {
        let policy = NetworkPolicy::default();
        let req = ProxyRequest {
            url: "https://ark.cn-beijing.volces.com/api/v3/images/generations".to_string(),
            method: "POST".to_string(),
            headers: BTreeMap::from([(
                "content-type".to_string(),
                "application/json".to_string(),
            )]),
            body: Some(
                r#"{"model":"doubao-seedream-4-5-251128","prompt":"连通性测试","size":"2K","response_format":"b64_json"}"#
                    .to_string(),
            ),
            body_base64: None,
            timeout_ms: None,
        };

        let res = proxy_fetch(&policy, None, AuthStyle::Bearer, &req)
            .await
            .expect("请求应到达服务端");
        println!("图像端点状态码：{}", res.status);
        assert_eq!(res.status, 401, "无密钥应得到 401");
    }
}
