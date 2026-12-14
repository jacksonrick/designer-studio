/**
 * Tauri IPC 封装。
 *
 * - 所有后端调用集中在这里，命令名与参数只在此处出现；
 * - 非桌面环境（`pnpm dev:web`）下调用会抛错，调用方需自行降级；
 * - 任何命令都不得返回密钥明文，密钥相关类型只有摘要。
 */

import { invoke } from "@tauri-apps/api/core";
import { usagePayload, type UsageRecordInput } from "./usage";
// 对话 / 消息的行类型由存储适配层统一定义，避免两处各写一份（字段改名时只改一处）
import type { ConversationRow, MessageRow } from "./chatDb";

export interface AppInfo {
  name: string;
  version: string;
  os: string;
  arch: string;
}

export interface VariantInfo {
  os: string;
  arch: string;
  backend: string;
}

export interface LocalModelInfo {
  id: string;
  display_name: string;
  purpose: string;
  /** 上游来源（设置页展示，用户有权知道模型从哪来） */
  source: string;
  license: string;
  approx_mb: number;
  variant: string;
  installed: boolean;
  installed_bytes: number;
  /** 未安装时缺哪些文件 */
  missing: string[];
}

/** 本地模型下载进度（Rust 侧通过事件推送） */
export interface LocalModelProgress {
  id: string;
  file: string;
  downloaded: number;
  total: number;
  percent: number;
  state: "downloading" | "done" | "error";
  message: string | null;
}

export const LOCAL_MODEL_PROGRESS_EVENT = "local-model://progress";

/* ---------- 本地 AI 推理（ONNX） ---------- */

export interface OcrTextBox {
  /** 四个角点（顺时针，左上 → 右上 → 右下 → 左下），原图坐标 */
  points: [number, number][];
  /** 轴对齐包围盒 [x1, y1, x2, y2] */
  bbox: [number, number, number, number];
  /** 旋转角（弧度） */
  angle: number;
  /** 检测置信度 */
  score: number;
}

export interface OcrLine {
  box: OcrTextBox;
  text: string;
  /** 识别置信度 */
  confidence: number;
}

export interface LocalInferPayload {
  /** 产物图（base64）；纯 OCR 时为空 */
  bytes_base64: string;
  mime: string;
  width: number;
  height: number;
  note: string | null;
  /** OCR 结果（`op = "ocr"` 时有值） */
  lines: OcrLine[];
}

export type CredentialScope = "provider" | "model";

export interface CredentialSummary {
  id: string;
  /** 作用域：供应商级（默认）或模型级（覆盖） */
  scope: CredentialScope;
  /** 供应商 id 或模型 id */
  scope_id: string;
  has_key: boolean;
  masked: string;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}

export interface TestResult {
  ok: boolean;
  message: string;
}

export interface CatalogPayload {
  source: "embedded" | "override";
  json: string;
  path: string | null;
}

export interface StorageInfo {
  data_dir: string;
  db_exists: boolean;
  catalog_override: boolean;
}

/* ---------- 资产（内容寻址，blake3） ---------- */

export interface AssetInfo {
  hash: string;
  mime: string;
  bytes: number;
  /** 导入时的原始文件名（模型产物 / 未提供时为空） */
  name: string | null;
  /** 相同内容已存在（去重命中） */
  existed: boolean;
}

/** 缓存占用（设置 → 通用 → 缓存清理） */
export interface CacheInfo {
  thumbs_bytes: number;
  thumbs_files: number;
  temp_bytes: number;
  temp_files: number;
  total_bytes: number;
}

export interface AssetPayload {
  hash: string;
  mime: string;
  bytes_base64: string;
}

/** 缩略图（`asset_thumb`）：`width` / `height` 只用于算宽高比，解码失败时为 0 */
export interface ThumbPayload {
  hash: string;
  mime: string;
  bytes_base64: string;
  width: number;
  height: number;
}

/** 导出（下载）结果 */
export interface ExportResult {
  /** 实际落盘的绝对路径 */
  path: string;
  bytes: number;
}

/* ---------- 纯本地图像处理（image crate，不依赖模型） ---------- */

export interface ImageOpPayload {
  bytes_base64: string;
  mime: string;
  width: number;
  height: number;
  /** 无损格式 / WebP 时质量参数不生效，Rust 侧如实说明 */
  note: string | null;
}

export interface ImageInfoPayload {
  width: number;
  height: number;
  mime: string;
}

/* ---------- 用量（真实调用后写入） ---------- */

export interface UsageRecord {
  id: number;
  ts: number;
  kind: string;
  provider_id: string;
  model_id: string;
  tool_id: string;
  images: number;
  input_tokens: number;
  output_tokens: number;
  /** 语言模型：命中提示缓存读取的 token 数 */
  cache_read_tokens: number;
  /** 语言模型：写入提示缓存的 token 数 */
  cache_write_tokens: number;
  cost_cny: number;
  note: string;
  /** 这次请求实际发出的提示词（老记录为空字符串） */
  prompt: string;
}

/** `usage_list` 的筛选条件（全部可选） */
export interface UsageQuery {
  limit?: number;
  /** 跳过前多少条（分页用） */
  offset?: number;
  /** 起始时间（含），毫秒时间戳 */
  startTs?: number;
  /** 结束时间（不含），毫秒时间戳 */
  endTs?: number;
  /** 模型名 / 供应商关键字（不区分大小写的子串匹配） */
  keyword?: string;
  /** 类型：image | llm；不传表示全部 */
  kind?: string;
}

export interface UsageSummary {
  model_id: string;
  provider_id: string;
  calls: number;
  images: number;
  input_tokens: number;
  output_tokens: number;
  cost_cny: number;
}

/* ---------- 项目（一个项目 = 一张画布） ---------- */

export interface ProjectMeta {
  id: string;
  name: string;
  cover_hash: string | null;
  node_count: number;
  created_at: number;
  updated_at: number;
}

export interface ProjectDetail {
  id: string;
  name: string;
  /** 画布 JSON：{ nodes, edges } */
  graph: string;
  /** 对话 JSON：{ messages, autonomy } */
  chat: string;
  /** 视口 JSON：{ x, y, zoom } */
  viewport: string;
  cover_hash: string | null;
  created_at: number;
  updated_at: number;
}

/* ---------- 技能包（skills/<id>/skill.yaml + SKILL.md） ---------- */

export interface SkillMeta {
  id: string;
  name: string;
  category: string;
  description: string;
  /** 解析后的完整声明（前端归一化成 SkillSpec） */
  spec: unknown;
  has_markdown: boolean;
  markdown_bytes: number;
  has_preview: boolean;
  preview_mime: string;
}

export interface SkillFile {
  id: string;
  yaml: string;
  markdown: string;
  /** 预览图（base64）；老包 / 没有预览时为 null */
  preview?: { mime: string; bytes_base64: string } | null;
}

export interface SkillPreviewFile {
  mime: string;
  bytes_base64: string;
}

/* ---------- 出网（Rust 侧统一发出，密钥只在 Rust 注入） ---------- */

export type NetAuthStyle = "bearer" | "google-api-key" | "none";

export interface NetRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  /** 文本 / JSON 请求体 */
  body?: string;
  /** 二进制请求体（base64） */
  body_base64?: string;
  /**
   * 本次请求的超时（毫秒）；不传用「设置 → 通用 → 网络设置」里的值。
   * 图像生成会给更长的值（4K / 多参考一张要几十秒到几分钟）。
   */
  timeout_ms?: number;
}

export interface NetResponse {
  status: number;
  headers: Record<string, string>;
  body_base64: string;
}

/* ---------- 流式出网（LLM 增量输出） ---------- */

export const NET_STREAM_CHUNK_EVENT = "net-stream://chunk";
export const NET_STREAM_END_EVENT = "net-stream://end";

export interface NetStreamChunk {
  id: string;
  seq: number;
  data_base64: string;
}

export interface NetStreamEnd {
  id: string;
  ok: boolean;
  error: string | null;
}

export interface NetStreamHead {
  id: string;
  status: number;
  headers: Record<string, string>;
}

/** Rust 侧返回的出网错误（结构化） */
export interface NetErrorPayload {
  kind: "invalid-request" | "timeout" | "network" | "key" | "internal" | string;
  message?: string;
}

export interface ProbeResult {
  ok: boolean;
  /** ok | auth | rate-limited | server | reachable | network | timeout | no-key | invalid-url */
  kind: string;
  status: number | null;
  message: string;
  latency_ms: number;
}

/** 本机字体族（Rust 侧解析 `name` / `OS/2` 表得到） */
export interface FontFamily {
  /** **渲染用族名**（英文 / 中性名，WebKit 与 Canvas 一定能解析） */
  family: string;
  /** **展示用名字**（本机字体的中文名，如「苹方-简」）；没有就为空 */
  display?: string;
  /** 该族实际安装的字重（`OS/2.usWeightClass`，升序去重） */
  weights: number[];
  /** 是否有常用汉字的字形（Rust 侧解析 `cmap`；面板默认只看中文字体） */
  cjk: boolean;
}

/** 是否运行在 Tauri 桌面环境中 */
/** 从文件管理器拖进来的本地图片（字节 base64） */
export interface LocalImageFile {
  name: string;
  mime: string;
  size: number;
  bytes_base64: string;
}

/** 一次拖放的读取结果：成功读出的图片 + 跳过数 + 失败原因 */
export interface LocalImagesResult {
  files: LocalImageFile[];
  skipped: number;
  errors: string[];
}

export function isDesktop(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(cmd, args);
}

export const ipc = {
  appInfo: () => call<AppInfo>("app_info"),
  storageInfo: () => call<StorageInfo>("storage_info"),
  /** 本机字体族 + 可用字重（只读；WKWebView 没有 queryLocalFonts，必须走 Rust） */
  fontsList: () => call<FontFamily[]>("fonts_list"),
  /**
   * 按族名取字体文件字节（原始二进制）。
   * macOS「按需下载」字体（楷体 / 华文仿宋 / 报隶…）文件在盘上但没注册进系统字体数据库，
   * WebView 画不出来；前端用 `FontFace` 把字节注册进去就能正常渲染。
   */
  fontsFaceBytes: (family: string) => call<ArrayBuffer | Uint8Array>("fonts_face_bytes", { family }),
  localModelVariant: () => call<VariantInfo>("local_model_variant"),
  localModels: () => call<LocalModelInfo[]>("local_models"),
  /** 按需下载本地模型（校验 SHA-256）；进度通过 `LOCAL_MODEL_PROGRESS_EVENT` 推送 */
  localModelInstall: (id: string) => call<void>("local_model_install", { id }),
  localModelCancel: (id: string) => call<void>("local_model_cancel", { id }),
  /** 删除本地模型，返回释放的字节数 */
  localModelRemove: (id: string) => call<number>("local_model_remove", { id }),

  /** 本地 AI 推理：`inpaint` / `upscale` / `matting` / `ocr` */
  localInfer: (args: {
    op: string;
    inputBase64: string;
    maskBase64?: string | null;
    params?: Record<string, string | number>;
  }) =>
    // `params` 必须始终带上：Rust 侧命令签名里它是必填键，缺了会报
    // 「command local_infer missing required key params」（只有高清化传了 params，所以只有它能跑）
    call<LocalInferPayload>("local_infer", { ...args, params: args.params ?? {} }),

  credentialList: () => call<CredentialSummary[]>("credential_list"),
  credentialSet: (scope: CredentialScope, scopeId: string, secret: string) =>
    call<CredentialSummary>("credential_set", { scope, scopeId, secret }),
  credentialDelete: (id: string) => call<void>("credential_delete", { id }),
  credentialTest: (id: string) => call<TestResult>("credential_test", { id }),

  /** 用户覆盖层（自定义供应商 / 模型、baseUrl / modelCode / 启用覆盖）；未设置时返回空串 */
  modelLayerGet: () => call<string>("model_layer_get"),
  modelLayerSet: (json: string) => call<void>("model_layer_set", { json }),

  /**
   * 通用出网代理：请求交给 Rust 发出，密钥由 Rust 注入（前端不接触密钥）。
   * `modelId` 传模型 id 时优先使用模型级密钥。
   */
  netFetch: (
    providerId: string,
    modelId: string | null,
    auth: NetAuthStyle,
    request: NetRequest,
  ) => call<NetResponse>("net_fetch", { providerId, modelId, auth, request }),

  /**
   * 发起流式请求：`id` 由前端生成（先注册监听再发起，不会丢块）。
   * 响应头立即返回，body 通过 `NET_STREAM_CHUNK_EVENT` / `NET_STREAM_END_EVENT` 推送。
   */
  netStreamStart: (args: {
    id: string;
    providerId: string;
    modelId: string | null;
    auth: NetAuthStyle;
    request: NetRequest;
  }) => call<NetStreamHead>("net_stream_start", args),
  netStreamCancel: (id: string) => call<void>("net_stream_cancel", { id }),

  /** 连通性 + 鉴权探测（默认探测 `{baseUrl}/models`） */
  netTest: (
    providerId: string,
    modelId: string | null,
    baseUrl: string,
    auth: NetAuthStyle,
    path?: string,
  ) => call<ProbeResult>("net_test", { providerId, modelId, baseUrl, auth, path }),

  settingAll: () => call<Record<string, string>>("setting_all"),
  settingSet: (key: string, value: string) => call<void>("setting_set", { key, value }),

  catalogLoad: () => call<CatalogPayload>("catalog_load"),
  catalogSave: (json: string) => call<void>("catalog_save", { json }),
  catalogReset: () => call<void>("catalog_reset"),

  /** 写入资产（base64），返回内容哈希；相同内容自动去重。`name` 为导入时的原始文件名 */
  /** `internal = true`：中间产物（手绘草图 / 涂抹蒙版 / 圈注标注层），照常可读但不进素材库 */
  assetPut: (bytesBase64: string, mime: string, name?: string, internal = false) =>
    call<AssetInfo>("asset_put", { bytesBase64, mime, name: name ?? null, internal }),
  /** 把一批已存在的资产标成中间产物（不进素材库）；返回被标记的条数 */
  assetMarkInternal: (hashes: string[]) => call<number>("asset_mark_internal", { hashes }),
  assetGet: (hash: string) => call<AssetPayload>("asset_get", { hash }),
  /** 缩略图（长边 ≤ size 像素，默认 512）；首次生成后落到 `cache/thumbs/`，之后直接读缓存 */
  assetThumb: (hash: string, size = 512) => call<ThumbPayload>("asset_thumb", { hash, size }),
  /** 导出（下载）素材到指定目录；重名自动加序号，不覆盖已有文件 */
  assetExport: (hash: string, dir: string) => call<ExportResult>("asset_export", { hash, dir }),
  /** 删除素材（记录 + 磁盘文件），返回释放的字节数 */
  assetDelete: (hash: string) => call<number>("asset_delete", { hash }),
  /** 弹出系统「选择文件夹」对话框；用户取消时返回 null */
  pickFolder: (prompt?: string) => call<string | null>("pick_folder", { prompt: prompt ?? null }),
  defaultDownloadDir: () => call<string | null>("default_download_dir"),

  /** 统计缩略图缓存与临时文件占用（只读） */
  cacheInfo: () => call<CacheInfo>("cache_info"),
  /** 清空缩略图缓存与临时文件，返回释放掉的占用 */
  cacheClear: () => call<CacheInfo>("cache_clear"),

  /** 一次本地图像处理（格式转换 / 压缩 / 缩放 / 裁剪 / 旋转 / 色彩 / 水印） */
  imageOp: (
    op: string,
    inputBase64: string,
    params: Record<string, string | number>,
  ) => call<ImageOpPayload>("image_op", { op, inputBase64, params }),

  /** 只读探测图片尺寸与格式（不解码像素） */
  imageInfo: (inputBase64: string) => call<ImageInfoPayload>("image_info", { inputBase64 }),

  /** 按路径读取拖进来的本地图片（桌面端拖放只有路径，没有 DOM File） */
  localImagesRead: (paths: string[]) => call<LocalImagesResult>("local_images_read", { paths }),

  /** 写入一条用量；参数统一由 `usagePayload` 补齐默认值（缺字段会被 Tauri 拒绝） */
  usageAdd: (record: UsageRecordInput) => call<number>("usage_add", usagePayload(record)),
  /** 用量明细（按时间倒序）；可按时间区间、类型与模型名 / 供应商关键字筛选，分页用 limit + offset */
  usageList: (query: UsageQuery = {}) =>
    call<UsageRecord[]>("usage_list", {
      limit: query.limit ?? 20,
      offset: query.offset ?? 0,
      startTs: query.startTs ?? null,
      endTs: query.endTs ?? null,
      keyword: query.keyword ?? null,
      kind: query.kind ?? null,
    }),
  /** 与 `usageList` 同筛选条件下的总条数（分页用） */
  usageCount: (query: UsageQuery = {}) =>
    call<number>("usage_count", {
      startTs: query.startTs ?? null,
      endTs: query.endTs ?? null,
      keyword: query.keyword ?? null,
      kind: query.kind ?? null,
    }),
  usageSummary: () => call<UsageSummary[]>("usage_summary"),

  /* ---------- 项目 ---------- */
  projectList: () => call<ProjectMeta[]>("project_list"),
  projectGet: (id: string) => call<ProjectDetail>("project_get", { id }),
  projectCreate: (name: string) => call<ProjectDetail>("project_create", { name }),
  projectSave: (args: {
    id: string;
    graph: string;
    chat: string;
    viewport: string;
    coverHash: string | null;
  }) => call<number>("project_save", args),
  projectRename: (id: string, name: string) => call<void>("project_rename", { id, name }),
  projectDuplicate: (id: string) => call<ProjectDetail>("project_duplicate", { id }),
  projectDelete: (id: string) => call<void>("project_delete", { id }),

  /* ---------- 对话与消息（标准 conversations + messages 两张表） ---------- */
  chatListConversations: (projectId: string) =>
    call<ConversationRow[]>("chat_list_conversations", { projectId }),
  chatCreateConversation: (projectId: string, title: string, settings: string) =>
    call<ConversationRow>("chat_create_conversation", { projectId, title, settings }),
  chatRenameConversation: (id: string, title: string) =>
    call<void>("chat_rename_conversation", { id, title }),
  chatSaveConversationSettings: (id: string, settings: string) =>
    call<void>("chat_save_conversation_settings", { id, settings }),
  chatDeleteConversation: (id: string) => call<void>("chat_delete_conversation", { id }),
  chatTouchConversation: (id: string) => call<void>("chat_touch_conversation", { id }),
  chatMessages: (conversationId: string, limit: number | null = null) =>
    call<MessageRow[]>("chat_messages", { conversationId, limit }),
  chatAppendMessage: (args: {
    id?: string;
    conversationId: string;
    role: string;
    kind: string;
    content: string;
    mentions?: string;
    meta?: string;
    ts?: number;
  }) =>
    call<MessageRow>("chat_append_message", {
      conversationId: args.conversationId,
      role: args.role,
      kind: args.kind,
      content: args.content,
      id: args.id ?? null,
      mentions: args.mentions ?? null,
      meta: args.meta ?? null,
      ts: args.ts ?? null,
    }),
  chatUpdateMessage: (id: string, patch: { content?: string; meta?: string; ts?: number }) =>
    call<void>("chat_update_message", {
      id,
      content: patch.content ?? null,
      meta: patch.meta ?? null,
      ts: patch.ts ?? null,
    }),
  chatDeleteMessage: (id: string) => call<void>("chat_delete_message", { id }),

  /* ---------- 技能包 ---------- */
  skillList: () => call<SkillMeta[]>("skill_list"),
  skillRead: (id: string) => call<SkillFile>("skill_read", { id }),
  /**
   * 写入技能包。`preview` 不传 = 保留现有预览图；`dropPreview = true` = 删除预览图。
   */
  skillWrite: (
    id: string,
    yaml: string,
    markdown: string,
    preview?: { bytesBase64: string; mime: string } | null,
    dropPreview = false,
  ) =>
    call<SkillMeta>("skill_write", {
      id,
      yaml,
      markdown,
      previewBase64: preview?.bytesBase64 ?? null,
      previewMime: preview?.mime ?? null,
      dropPreview,
    }),
  /** 只读预览图（按需加载，列表只给 has_preview） */
  skillPreview: (id: string) => call<SkillPreviewFile>("skill_preview", { id }),
  skillDelete: (id: string) => call<void>("skill_delete", { id }),
  /** 导出成单个 JSON 包 */
  skillExport: (id: string) => call<string>("skill_export", { id }),
  /** 从 JSON 包导入，返回导入后的 id */
  skillImport: (bundle: string) => call<SkillMeta>("skill_import", { bundle }),

  /* ---------- 素材库 ---------- */
  /** 素材元信息（按创建时间倒序）；分页用 limit + offset；`project` 只列被该项目引用的，`orphan` 只列没被引用的 */
  assetList: (limit = 20, offset = 0, project?: string, orphan = false) =>
    call<AssetInfo[]>("asset_list", {
      limit,
      offset,
      project: project ?? null,
      orphan,
    }),
  /** 与 `assetList` 同筛选条件下的素材总条数 */
  assetCount: (project?: string, orphan = false) =>
    call<number>("asset_count", { project: project ?? null, orphan }),
  assetProjects: () => call<Record<string, string[]>>("asset_projects"),
};

/** 设置键名集中管理，避免各处硬编码字符串 */
export const SETTING_KEYS = {
  theme: "general.theme",
  timeoutMs: "network.timeoutMs",
  retries: "network.retries",
  /** 「设置 → 默认模型」：图像默认模型（catalog id，空串 = 自动） */
  defaultImageModel: "models.defaultImageModelId",
  /** 「设置 → 默认模型」：LLM 默认模型（catalog id，空串 = 自动） */
  defaultLlmModel: "models.defaultLlmModelId",
  /** 素材库「默认下载目录」（绝对路径，空串 = 未设置） */
  downloadDir: "app.downloadDir",
} as const;

export type SettingKey = (typeof SETTING_KEYS)[keyof typeof SETTING_KEYS];

/** 写入设置；非桌面环境静默忽略（仅影响持久化，不影响当前会话） */
export async function saveSetting(key: SettingKey, value: string): Promise<void> {
  if (!isDesktop()) return;
  try {
    await ipc.settingSet(key, value);
  } catch {
    // 持久化失败不阻断操作
  }
}
