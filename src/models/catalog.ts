/**
 * 模型 catalog（v2）。
 *
 * 分层：**云模型 / 本地模型** → 云模型下定义**供应商** → 每个供应商下再分**图像模型 / 语言模型**。
 * 每个云模型都带 `providerId` + `modelCode` + 生效 `baseUrl`，三者共同决定「请求发到哪、发给谁」。
 *
 * 事实来源：`catalog.json`（前端 import、Rust include_str!，前后端共用同一份）。
 * 运行时叠加两层：
 *   1. `~/.design-studio/catalog/catalog.json` 覆盖文件（热更新内置默认）
 *   2. 用户覆盖层（SQLite，见 `userLayer.ts`）：**只有 baseUrl 覆盖**
 * 合并结果即「生效 catalog」，由 `store/catalog.ts` 负责加载与写入。
 *
 * ⚠️ 供应商与模型列表由本软件内置维护，用户不能新增；单价是 catalog 里的**内置参考价**
 * （人民币：图像「元 / 张」，语言「元 / 百万输入 / 输出 token」），用户不可修改，接入时必须按官方价目复核。
 * ⚠️ features 为开放枚举：未知值保留在数据里，但门控按「不支持」处理。
 */

import rawCatalog from "./catalog.json";
import type { FeatureId } from "./features";
import { EMPTY_USER_LAYER, mergeCatalog } from "./userLayer";

export type ModelKind = "cloud" | "local";

/** 语言模型协议（对齐 pi-ai 的 KnownApi；开放枚举） */
export type LlmApi =
  | "openai-responses"
  | "openai-completions"
  | "google-generative-ai"
  | "anthropic-messages"
  | (string & {});

/** 图像模型协议（本项目自建适配器标识；开放枚举） */
export type ImageApi =
  | "openai-images"
  | "gemini-image"
  | "ark-images"
  | "openai-compatible-images"
  | (string & {});

export const LLM_API_OPTIONS: { label: string; value: LlmApi }[] = [
  { label: "OpenAI Responses API", value: "openai-responses" },
  { label: "OpenAI Chat Completions（兼容通道）", value: "openai-completions" },
  { label: "Google Gemini（generateContent）", value: "google-generative-ai" },
  { label: "Anthropic Messages", value: "anthropic-messages" },
];

/** 密钥注入方式（Rust 侧按此注入，前端不接触密钥） */
export type AuthStyle = "bearer" | "google-api-key" | "none";

export const AUTH_STYLE_OPTIONS: { label: string; value: AuthStyle }[] = [
  { label: "Authorization: Bearer（OpenAI / DeepSeek / 多数中转）", value: "bearer" },
  { label: "x-goog-api-key（Google Gemini）", value: "google-api-key" },
  { label: "不注入密钥（自建免鉴权端点）", value: "none" },
];

export const IMAGE_API_OPTIONS: { label: string; value: ImageApi }[] = [
  { label: "OpenAI Images（生成 / 编辑）", value: "openai-images" },
  { label: "Gemini 图像（generateContent）", value: "gemini-image" },
  { label: "火山方舟 Images", value: "ark-images" },
  { label: "OpenAI 兼容图像端点（中转常用）", value: "openai-compatible-images" },
];

export interface ModelParamOption {
  label: string;
  value: string;
}

export interface ModelParamSpec {
  key: string;
  label: string;
  type: "enum" | "number" | "string";
  options?: ModelParamOption[];
  min?: number;
  max?: number;
  step?: number;
  default?: string | number;
  /** 仅在模型具备某能力时该参数才有意义 */
  requiresFeature?: FeatureId;
}

export type PricingUnit = "free" | "per_image" | "per_token" | "unknown";

/* ============================================================
   供应商
   ============================================================ */

export interface ProviderSpec {
  id: string;
  displayName: string;
  description: string;
  /** 内置供应商：可改 baseUrl / 停用，不可删除 */
  builtin: boolean;
  /** 内置或创建时的默认 baseUrl */
  defaultBaseUrl: string;
  /** 生效 baseUrl（= 用户覆盖 ?? 默认） */
  baseUrl: string;
  /** 用户是否覆盖了 baseUrl */
  baseUrlOverridden: boolean;
  enabled: boolean;
  /** 获取密钥的控制台地址 */
  consoleUrl?: string;
  /** 密钥格式提示（仅 UI 文案） */
  keyHint?: string;
  /** 国内通常需要代理 */
  requiresProxy?: boolean;
  /** 该供应商下模型的默认协议 */
  llmApi?: LlmApi;
  imageApi?: ImageApi;
  /** 内置鉴权方式（用户层覆盖前的默认值） */
  defaultAuthStyle: AuthStyle;
  /** 密钥注入方式；缺省为 bearer。接中转时用户可覆盖（见 userLayer） */
  authStyle: AuthStyle;
  /** 用户是否覆盖了鉴权方式 */
  authStyleOverridden: boolean;
}

/* ============================================================
   图像模型（云 + 本地共用同一结构，供 features 门控使用）
   ============================================================ */

export interface ImageModelSpec {
  id: string;
  kind: ModelKind;
  /** 云模型：供应商 id；本地模型固定为 "local" */
  providerId: string;
  /** 发给 API 的模型名；用户可覆盖（接中转 / 新版本） */
  modelCode: string;
  /** 生效 baseUrl（模型覆盖 ?? 供应商生效 baseUrl）；本地模型为空串 */
  baseUrl: string;
  baseUrlOverridden: boolean;
  /**
   * 生效鉴权方式（模型级覆盖 ?? 供应商生效值）；本地模型为 undefined。
   * 接中转时模型级覆盖很有用：同一个供应商下只把某一个模型指向中转。
   */
  authStyle?: AuthStyle;
  authStyleOverridden?: boolean;
  imageApi?: ImageApi;
  displayName: string;
  description: string;
  builtin: boolean;
  enabled: boolean;
  features: FeatureId[];
  limits: {
    maxReferences?: number;
    maxResolution?: [number, number];
    gifFrames?: [number, number];
    aspectRatios?: string[];
    /**
     * 输出尺寸的控制方式：
     * - `pixels`：可以（且优先）传 `宽x高` 像素值——Seedream 方式 2、gpt-image-2.6 自定义尺寸；
     * - `standard`：只支持固定几档标准尺寸（gpt-image-2.5 的 1024x1024 / 1536x1024 / 1024x1536）；
     * - `tier`：只能传分辨率档位（Gemini 的 imageSize 1K / 2K / 4K）。
     */
    sizeMode?: "pixels" | "standard" | "tier";
    /** `pixels` 模式下的总像素范围（宽 × 高），来自各厂商官方文档 */
    pixelRange?: [number, number];
    /** `pixels` 模式下的宽高比范围（宽 / 高），默认 [1/16, 16] */
    aspectRange?: [number, number];
    /** `pixels` 模式下的单边上限（px）；OpenAI 明确「最大分辨率 3840x2160」 */
    maxEdge?: number;
    /**
     * 图层拆分（Seedream `layer_decomposition`）：[底图张数, 最大图层数]。
     * 5.5 = [1, 99]；5.0-pro / 5.0-flash = [1, 16]。
     */
    layerLimits?: [number, number];
    /** 图层拆分时 `layer_decomposition_options.max_images` 的取值范围（含底图） */
    layerMaxImages?: [number, number];
    /** 图层拆分场景可用的分辨率档位（只能传档位，不能传像素；auto 按原图尺寸自适应） */
    layerSizeTiers?: string[];
    /** 是否支持图层拆分时返回富文本 OCR（Seedream 5.5） */
    layerTextRecognition?: boolean;
    /**
     * 图层数量由**模型自己决定**（Gemini Nano Banana 3：一次返回 1 张补全底图 + 3~5 个透明前景层），
     * 没有 `max_images` 这类参数可传 —— 调度层会丢掉 `layer_max_images`，只按 `layerMaxImages` 做提示。
     */
    layerCountByModel?: boolean;
    /** 分层 SVG（`task = SVG_LAYERING`）可用的分辨率档位；内嵌位图层上限 2K，不能 4K / 8K */
    svgSizeTiers?: string[];
    /** 分层 SVG 是否接受输入图（I2SVG）；OpenAI 系只走生成端点，所以是 false / 不声明 */
    svgAcceptsInput?: boolean;
    /** 二值蒙版编辑的单边上限（px）；Gemini Nano Banana 3 的蒙版编辑最高 2K */
    maskMaxEdge?: number;
    /** 透明背景 / 图层拆分 / 分层 SVG / 蒙版等新能力只在 v1beta 可用（baseUrl 必须带 v1beta） */
    requiresBeta?: boolean;
    /** 是否支持交互编辑（prompt 里写 `<bbox>l t r b</bbox>` / 框选 / 箭头） */
    interactiveEdit?: boolean;
    /** 需要代理才能访问（如 Google 系） */
    requiresProxy?: boolean;
  };
  pricing: {
    unit: PricingUnit;
    /** 内置参考单价（元 / 张），仅用于生成前的费用预估；未内置时为 undefined（预估按 0 计） */
    estimateUsd?: number;
  };
  params: ModelParamSpec[];
  defaults: Record<string, string | number>;
  deprecated?: { since: string; replacedBy?: string };
  /** 本地模型：可用平台变体，由本地模型管理模块解析与下载 */
  localVariants?: string[];
}

/* ============================================================
   语言模型
   ============================================================ */

export interface LlmModelSpec {
  id: string;
  kind: "cloud";
  providerId: string;
  modelCode: string;
  baseUrl: string;
  baseUrlOverridden: boolean;
  /** 生效鉴权方式（模型级覆盖 ?? 供应商生效值） */
  authStyle?: AuthStyle;
  authStyleOverridden?: boolean;
  api: LlmApi;
  displayName: string;
  description: string;
  builtin: boolean;
  enabled: boolean;
  /** Agent 必需：模型必须支持工具调用 */
  supportsToolCalling: boolean;
  supportsVision?: boolean;
  contextWindow?: number;
  pricing?: {
    unit: PricingUnit;
    /** 内置参考单价（元 / 百万输入 token）；未内置时为 undefined（预估按 0 计） */
    input?: number;
    /** 内置参考单价（元 / 百万输出 token）；未内置时为 undefined（预估按 0 计） */
    output?: number;
  };
}

/* ============================================================
   文件结构与生效视图
   ============================================================ */

export interface CatalogFile {
  version: number;
  updatedAt?: string;
  note?: string;
  providers: ProviderSpec[];
  imageModels: ImageModelSpec[];
  llmModels: LlmModelSpec[];
  localModels: ImageModelSpec[];
}

export interface EffectiveCatalog {
  providers: ProviderSpec[];
  /** 云图像模型（含被停用者，由 listImageModels 过滤） */
  imageModels: ImageModelSpec[];
  llmModels: LlmModelSpec[];
  localModels: ImageModelSpec[];
}

export interface ParseResult {
  ok: boolean;
  catalog: CatalogFile | null;
  errors: string[];
}

/** 内置默认 catalog（与 Rust 侧 include_str! 的是同一个文件） */
const RAW_BUNDLED = rawCatalog as unknown as CatalogFile;

export const LOCAL_PROVIDER_ID = "local";

/* ============================================================
   解析与校验
   ============================================================ */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** pricing.unit 是开放枚举，未知值按 "unknown" 处理 */
function parsePricingUnit(v: unknown): PricingUnit {
  return v === "free" || v === "per_image" || v === "per_token" || v === "unknown" ? v : "unknown";
}

function parseProvider(raw: unknown, index: number, errors: string[]): ProviderSpec | null {
  if (!isRecord(raw)) {
    errors.push(`providers[${index}] 不是对象`);
    return null;
  }
  const id = str(raw.id);
  if (!id) {
    errors.push(`providers[${index}] 缺少 id`);
    return null;
  }
  const defaultBaseUrl = str(raw.defaultBaseUrl);
  if (!defaultBaseUrl) {
    errors.push(`供应商「${id}」缺少 defaultBaseUrl`);
    return null;
  }

  const authStyle: AuthStyle =
    raw.authStyle === "google-api-key" || raw.authStyle === "none" ? raw.authStyle : "bearer";

  return {
    id,
    displayName: str(raw.displayName, id),
    description: str(raw.description),
    builtin: bool(raw.builtin, true),
    defaultBaseUrl,
    baseUrl: defaultBaseUrl,
    baseUrlOverridden: false,
    enabled: bool(raw.enabled, true),
    consoleUrl: typeof raw.consoleUrl === "string" ? raw.consoleUrl : undefined,
    keyHint: typeof raw.keyHint === "string" ? raw.keyHint : undefined,
    requiresProxy: typeof raw.requiresProxy === "boolean" ? raw.requiresProxy : undefined,
    llmApi: typeof raw.llmApi === "string" ? (raw.llmApi as LlmApi) : undefined,
    imageApi: typeof raw.imageApi === "string" ? (raw.imageApi as ImageApi) : undefined,
    defaultAuthStyle: authStyle,
    authStyle,
    authStyleOverridden: false,
  };
}

function parseImageModel(
  raw: unknown,
  index: number,
  errors: string[],
  field: string,
): ImageModelSpec | null {
  if (!isRecord(raw)) {
    errors.push(`${field}[${index}] 不是对象`);
    return null;
  }
  const id = str(raw.id);
  if (!id) {
    errors.push(`${field}[${index}] 缺少 id`);
    return null;
  }
  if (!Array.isArray(raw.features) || raw.features.some((f) => typeof f !== "string")) {
    errors.push(`模型「${id}」的 features 必须是字符串数组`);
    return null;
  }

  const kind: ModelKind = raw.kind === "local" ? "local" : "cloud";
  const providerId = str(raw.providerId, kind === "local" ? LOCAL_PROVIDER_ID : "");
  if (kind === "cloud" && !providerId) {
    errors.push(`模型「${id}」缺少 providerId`);
    return null;
  }
  const modelCode = str(raw.modelCode, id);
  if (!modelCode) {
    errors.push(`模型「${id}」缺少 modelCode`);
    return null;
  }

  const pricingRaw = isRecord(raw.pricing) ? raw.pricing : {};
  const validUnit = parsePricingUnit(pricingRaw.unit);

  // 允许未知字段（前向兼容），只补齐缺省值
  return {
    id,
    kind,
    providerId,
    modelCode,
    baseUrl: str(raw.baseUrl),
    baseUrlOverridden: false,
    imageApi: typeof raw.imageApi === "string" ? (raw.imageApi as ImageApi) : undefined,
    displayName: str(raw.displayName, id),
    description: str(raw.description),
    builtin: bool(raw.builtin, true),
    enabled: bool(raw.enabled, true),
    features: raw.features as FeatureId[],
    limits: isRecord(raw.limits) ? (raw.limits as ImageModelSpec["limits"]) : {},
    pricing: {
      unit: validUnit,
      estimateUsd:
        typeof pricingRaw.estimateUsd === "number" ? pricingRaw.estimateUsd : undefined,
    },
    params: Array.isArray(raw.params) ? (raw.params as ModelParamSpec[]) : [],
    defaults: isRecord(raw.defaults)
      ? (raw.defaults as Record<string, string | number>)
      : {},
    deprecated: isRecord(raw.deprecated)
      ? (raw.deprecated as ImageModelSpec["deprecated"])
      : undefined,
    localVariants: Array.isArray(raw.localVariants)
      ? strArray(raw.localVariants)
      : undefined,
  };
}

function parseLlmModel(raw: unknown, index: number, errors: string[]): LlmModelSpec | null {
  if (!isRecord(raw)) {
    errors.push(`llmModels[${index}] 不是对象`);
    return null;
  }
  const id = str(raw.id);
  if (!id) {
    errors.push(`llmModels[${index}] 缺少 id`);
    return null;
  }
  const providerId = str(raw.providerId);
  if (!providerId) {
    errors.push(`语言模型「${id}」缺少 providerId`);
    return null;
  }
  const modelCode = str(raw.modelCode);
  if (!modelCode) {
    errors.push(`语言模型「${id}」缺少 modelCode`);
    return null;
  }

  const pricingRaw = isRecord(raw.pricing) ? raw.pricing : undefined;

  return {
    id,
    kind: "cloud",
    providerId,
    modelCode,
    baseUrl: str(raw.baseUrl),
    baseUrlOverridden: false,
    api: str(raw.api, "openai-completions") as LlmApi,
    displayName: str(raw.displayName, id),
    description: str(raw.description),
    builtin: bool(raw.builtin, true),
    enabled: bool(raw.enabled, true),
    supportsToolCalling: bool(raw.supportsToolCalling, false),
    supportsVision: typeof raw.supportsVision === "boolean" ? raw.supportsVision : undefined,
    contextWindow: typeof raw.contextWindow === "number" ? raw.contextWindow : undefined,
    pricing: pricingRaw
      ? {
          unit: parsePricingUnit(pricingRaw.unit),
          input: typeof pricingRaw.input === "number" ? pricingRaw.input : undefined,
          output: typeof pricingRaw.output === "number" ? pricingRaw.output : undefined,
        }
      : undefined,
  };
}

/** 解析并校验 catalog JSON。解析失败时返回错误，不抛异常。 */
export function parseCatalog(json: string): ParseResult {
  const errors: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (e) {
    return {
      ok: false,
      catalog: null,
      errors: [`catalog 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`],
    };
  }

  if (!isRecord(parsed)) {
    return { ok: false, catalog: null, errors: ["catalog 顶层必须是对象"] };
  }
  if (typeof parsed.version !== "number") {
    errors.push("catalog 缺少 version（应为数字）");
  }

  const providers: ProviderSpec[] = [];
  const imageModels: ImageModelSpec[] = [];
  const llmModels: LlmModelSpec[] = [];
  const localModels: ImageModelSpec[] = [];

  const rawProviders = Array.isArray(parsed.providers) ? parsed.providers : [];
  rawProviders.forEach((raw, i) => {
    const p = parseProvider(raw, i, errors);
    if (p) providers.push(p);
  });

  const rawImage = Array.isArray(parsed.imageModels) ? parsed.imageModels : [];
  rawImage.forEach((raw, i) => {
    const m = parseImageModel(raw, i, errors, "imageModels");
    if (m) imageModels.push(m);
  });

  const rawLlm = Array.isArray(parsed.llmModels) ? parsed.llmModels : [];
  rawLlm.forEach((raw, i) => {
    const m = parseLlmModel(raw, i, errors);
    if (m) llmModels.push(m);
  });

  const rawLocal = Array.isArray(parsed.localModels) ? parsed.localModels : [];
  rawLocal.forEach((raw, i) => {
    const m = parseImageModel(raw, i, errors, "localModels");
    if (m) {
      localModels.push({ ...m, kind: "local", providerId: LOCAL_PROVIDER_ID });
    }
  });

  if (rawProviders.length === 0 && rawImage.length === 0 && rawLlm.length === 0) {
    errors.push("catalog 至少需要 providers / imageModels / llmModels 之一");
  }

  const providerIds = new Set(providers.map((p) => p.id));
  for (const m of imageModels) {
    if (!providerIds.has(m.providerId)) {
      errors.push(`图像模型「${m.id}」引用了不存在的供应商：${m.providerId}`);
    }
  }
  for (const m of llmModels) {
    if (!providerIds.has(m.providerId)) {
      errors.push(`语言模型「${m.id}」引用了不存在的供应商：${m.providerId}`);
    }
  }

  // 图像模型与本地模型共用同一个门控命名空间，id 必须全局唯一
  const imageIds = new Set<string>();
  for (const m of [...imageModels, ...localModels]) {
    if (imageIds.has(m.id)) errors.push(`图像模型 id 重复：${m.id}`);
    imageIds.add(m.id);
  }
  const llmIds = new Set<string>();
  for (const m of llmModels) {
    if (llmIds.has(m.id)) errors.push(`语言模型 id 重复：${m.id}`);
    llmIds.add(m.id);
  }

  return {
    ok: errors.length === 0,
    catalog: {
      version: typeof parsed.version === "number" ? parsed.version : 0,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : undefined,
      note: typeof parsed.note === "string" ? parsed.note : undefined,
      providers,
      imageModels,
      llmModels,
      localModels,
    },
    errors,
  };
}

/* ============================================================
   当前生效的 catalog（由 store/catalog.ts 更新）
   ============================================================ */

/**
 * 内置默认 catalog：**必须经过 parseCatalog 归一化**（补齐 enabled / builtin / baseUrl 等缺省字段）。
 * 直接把原始 JSON 当作 CatalogFile 使用会让「未声明 enabled」的模型被误判为停用。
 */
const parsedBundled = parseCatalog(JSON.stringify(RAW_BUNDLED));
if (!parsedBundled.ok || !parsedBundled.catalog) {
  console.error("[catalog] 内置 catalog 校验失败：", parsedBundled.errors);
}
export const BUNDLED_CATALOG: CatalogFile = parsedBundled.catalog ?? RAW_BUNDLED;

let current: EffectiveCatalog | null = null;

export function setCurrentCatalog(catalog: EffectiveCatalog): void {
  current = catalog;
}

export function getCurrentCatalog(): EffectiveCatalog {
  if (!current) current = mergeCatalog(BUNDLED_CATALOG, EMPTY_USER_LAYER);
  return current;
}

export function listProviders(): ProviderSpec[] {
  return getCurrentCatalog().providers;
}

export function getProvider(id: string): ProviderSpec | undefined {
  return getCurrentCatalog().providers.find((p) => p.id === id);
}

export function providerLabel(id: string): string {
  if (id === LOCAL_PROVIDER_ID) return "本地";
  return getProvider(id)?.displayName ?? id;
}

/** 云图像模型（默认只返回启用者） */
export function listCloudImageModels(includeDisabled = false): ImageModelSpec[] {
  const { imageModels } = getCurrentCatalog();
  return includeDisabled ? imageModels : imageModels.filter((m) => m.enabled);
}

export function listLocalModels(): ImageModelSpec[] {
  return getCurrentCatalog().localModels;
}

/** 参与 features 门控的全部图像模型：云图像模型 + 本地模型 */
export function listImageModels(): ImageModelSpec[] {
  return [...listCloudImageModels(), ...listLocalModels()];
}

export function getImageModel(id: string): ImageModelSpec | undefined {
  const { imageModels, localModels } = getCurrentCatalog();
  return imageModels.find((m) => m.id === id) ?? localModels.find((m) => m.id === id);
}

/**
 * 是否本地模型。
 * 本地模型是**图像处理算法**（消除 / 抠图 / 超分 / OCR），不是生成模型，
 * 所以不能当「图像默认模型」—— 默认模型只从云模型里选。
 */
export function isLocalModel(id: string): boolean {
  return getCurrentCatalog().localModels.some((m) => m.id === id);
}

export function listLlmModels(includeDisabled = false): LlmModelSpec[] {
  const { llmModels } = getCurrentCatalog();
  return includeDisabled ? llmModels : llmModels.filter((m) => m.enabled);
}

export function getLlmModel(id: string): LlmModelSpec | undefined {
  return getCurrentCatalog().llmModels.find((m) => m.id === id);
}
