/**
 * 用户覆盖层（user layer）。
 *
 * 设计原则：**内置默认 + 用户差异**，不做整份覆盖。
 * - 供应商与模型列表由本软件内置 catalog 维护，**用户不能新增供应商或模型**；
 * - 用户层只记录一件事：**baseUrl 覆盖**（供应商级 / 模型级）。密钥在「设置 → 密钥」里单独存；
 * - 合并后得到「生效 catalog」，工具箱与能力门控只读生效结果。
 *
 * 历史版本曾支持「自定义供应商 / 自定义模型 / 用户单价」以及 modelCode、协议、启用状态覆盖，
 * 现已**全部移除**（2026-12-07 用户要求直接清掉）：解析时一律丢弃、不再回写，存量数据在启动时一次性清库。
 *
 * 持久化：Rust 侧 SQLite（`model_user_layer` 表），前端通过 `store/catalog.ts` 读写。
 * 本文件是纯函数模块，不依赖运行时环境，便于测试与复用。
 *
 * ⚠️ 只允许 `import type` 引用 catalog.ts，避免与 catalog.ts 的运行时互相引用形成环。
 */

import type {
  AuthStyle,
  CatalogFile,
  EffectiveCatalog,
  ImageModelSpec,
  LlmModelSpec,
  ProviderSpec,
} from "./catalog";

export const USER_LAYER_VERSION = 2;

/** 用户层允许覆盖的鉴权方式（与 catalog.AuthStyle 同值域） */
const AUTH_STYLES: readonly AuthStyle[] = ["bearer", "google-api-key", "none"];

function isAuthStyle(v: unknown): v is AuthStyle {
  return typeof v === "string" && (AUTH_STYLES as readonly string[]).includes(v);
}

/* ============================================================
   类型
   ============================================================ */

export interface ProviderOverride {
  /** 覆盖默认 baseUrl；null / 缺省表示不覆盖 */
  baseUrl?: string | null;
  /**
   * 覆盖鉴权方式；null / 缺省表示不覆盖。
   *
   * 接中转站时必须能改：内置 google 是 `google-api-key`（`x-goog-api-key`），
   * 而 new-api / one-api 这类中转只认 `Authorization: Bearer sk-...`。
   * Rust 侧会**先剥离所有鉴权头再按此方式注入**，所以前端改不了、只能在这里覆盖。
   */
  authStyle?: AuthStyle | null;
}

export interface ModelOverride {
  /** 模型级 baseUrl 覆盖（不填则用供应商的） */
  baseUrl?: string | null;
  /** 模型级鉴权方式覆盖（不填则用供应商的） */
  authStyle?: AuthStyle | null;
}

export interface UserLayer {
  version: number;
  /** key = 内置供应商 id；只有 baseUrl 覆盖 */
  providerOverrides: Record<string, ProviderOverride>;
  /** key = 内置模型 id；只有 baseUrl 覆盖 */
  modelOverrides: Record<string, ModelOverride>;
}

export const EMPTY_USER_LAYER: UserLayer = {
  version: USER_LAYER_VERSION,
  providerOverrides: {},
  modelOverrides: {},
};

/* ============================================================
   解析（容忍缺省；类型不对才报错）
   ============================================================ */

export interface LayerParseResult {
  ok: boolean;
  layer: UserLayer;
  errors: string[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 覆盖项里只认 baseUrl / authStyle；历史字段（modelCode / 协议 / 启用 / 显示名）一律丢弃 */
function parseOverrides<T extends ProviderOverride | ModelOverride>(
  raw: unknown,
  field: string,
  errors: string[],
): Record<string, T> {
  const out: Record<string, T> = {};
  if (raw === undefined || raw === null) return out;
  if (!isRecord(raw)) {
    errors.push(`${field} 必须是对象`);
    return out;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!isRecord(value)) {
      errors.push(`${field}["${key}"] 必须是对象`);
      continue;
    }

    const entry: { baseUrl?: string; authStyle?: AuthStyle } = {};

    const baseUrl = value.baseUrl;
    if (baseUrl !== undefined && baseUrl !== null) {
      if (typeof baseUrl !== "string") {
        errors.push(`${field}["${key}"].baseUrl 必须是字符串`);
        continue;
      }
      entry.baseUrl = baseUrl;
    }

    const authStyle = value.authStyle;
    if (authStyle !== undefined && authStyle !== null) {
      if (!isAuthStyle(authStyle)) {
        errors.push(`${field}["${key}"].authStyle 必须是 ${AUTH_STYLES.join(" / ")}`);
        continue;
      }
      entry.authStyle = authStyle;
    }

    // 两个字段都没有 → 整条丢弃（空覆盖没有意义）
    if (entry.baseUrl === undefined && entry.authStyle === undefined) continue;
    out[key] = entry as T;
  }
  return out;
}

export function parseUserLayer(json: string): LayerParseResult {
  const errors: string[] = [];
  if (!json.trim()) return { ok: true, layer: EMPTY_USER_LAYER, errors };

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (e) {
    return {
      ok: false,
      layer: EMPTY_USER_LAYER,
      errors: [`用户层不是合法 JSON：${e instanceof Error ? e.message : String(e)}`],
    };
  }
  if (!isRecord(parsed)) {
    return { ok: false, layer: EMPTY_USER_LAYER, errors: ["用户层顶层必须是对象"] };
  }

  const layer: UserLayer = {
    version: USER_LAYER_VERSION,
    providerOverrides: parseOverrides<ProviderOverride>(
      parsed.providerOverrides,
      "providerOverrides",
      errors,
    ),
    modelOverrides: parseOverrides<ModelOverride>(parsed.modelOverrides, "modelOverrides", errors),
  };

  return { ok: errors.length === 0, layer, errors };
}

/**
 * 落库的 JSON 里是否还留着已废弃的历史数据（自定义供应商 / 模型 / 单价 / 旧覆盖字段 / 旧版本号）。
 * 用于启动时的一次性清库：命中就整份重写为只含 baseUrl 覆盖的新格式。
 */
export function hasLegacyLayerData(json: string): boolean {
  if (!json.trim()) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return false;
  }
  if (!isRecord(parsed)) return false;

  if (Array.isArray(parsed.customProviders) && parsed.customProviders.length > 0) return true;
  if (Array.isArray(parsed.customModels) && parsed.customModels.length > 0) return true;
  if (isRecord(parsed.prices) && Object.keys(parsed.prices).length > 0) return true;
  if (typeof parsed.version === "number" && parsed.version < USER_LAYER_VERSION) return true;

  for (const field of ["providerOverrides", "modelOverrides"] as const) {
    const raw = parsed[field];
    if (!isRecord(raw)) continue;
    for (const value of Object.values(raw)) {
      if (!isRecord(value)) continue;
      // 当前格式只允许 baseUrl / authStyle 两个字段
      if (Object.keys(value).some((k) => k !== "baseUrl" && k !== "authStyle")) return true;
    }
  }
  return false;
}

/* ============================================================
   校验（保存前必须通过）
   ============================================================ */

export function isValidBaseUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const url = new URL(trimmed);
    return url.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * 校验用户层（保存前必须通过）。
 * 只有 baseUrl / authStyle 覆盖可配，所以校验：覆盖指向的内置条目还在、baseUrl 合法、authStyle 合法。
 */
export function validateUserLayer(layer: UserLayer, base: CatalogFile): string[] {
  const errors: string[] = [];

  const builtinProviderIds = new Set(base.providers.map((p) => p.id));
  const builtinModelIds = new Set(
    [...base.imageModels, ...base.llmModels, ...base.localModels].map((m) => m.id),
  );

  for (const [id, ov] of Object.entries(layer.providerOverrides)) {
    if (!builtinProviderIds.has(id)) {
      errors.push(`供应商覆盖指向不存在的供应商：${id}`);
      continue;
    }
    if (ov.baseUrl != null && ov.baseUrl.trim() !== "" && !isValidBaseUrl(ov.baseUrl)) {
      errors.push(`供应商「${id}」的 baseUrl 无效（需以 http:// 或 https:// 开头）`);
    }
    if (ov.authStyle != null && !isAuthStyle(ov.authStyle)) {
      errors.push(`供应商「${id}」的鉴权方式无效（只能是 ${AUTH_STYLES.join(" / ")}）`);
    }
  }

  for (const [id, ov] of Object.entries(layer.modelOverrides)) {
    if (!builtinModelIds.has(id)) {
      errors.push(`模型覆盖指向不存在的模型：${id}`);
      continue;
    }
    if (ov.baseUrl != null && ov.baseUrl.trim() !== "" && !isValidBaseUrl(ov.baseUrl)) {
      errors.push(`模型「${id}」的 baseUrl 无效（需以 http:// 或 https:// 开头）`);
    }
    if (ov.authStyle != null && !isAuthStyle(ov.authStyle)) {
      errors.push(`模型「${id}」的鉴权方式无效（只能是 ${AUTH_STYLES.join(" / ")}）`);
    }
  }

  return errors;
}

/* ============================================================
   清理：丢掉指向「已不存在」条目的残留覆盖
   ============================================================ */

export interface PruneResult {
  layer: UserLayer;
  /** 被清掉的条目说明（用于日志 / 提示） */
  dropped: string[];
}

/**
 * 内置 catalog 升级后可能删掉某些供应商 / 模型，用户层里指向它们的 baseUrl 覆盖就成了脏数据
 * （校验会一直报错，并挡住后面所有保存）。这里把这类残留覆盖清掉。
 */
export function pruneUserLayer(layer: UserLayer, base: CatalogFile): PruneResult {
  const providerIds = new Set(base.providers.map((p) => p.id));
  const modelIds = new Set([
    ...base.imageModels.map((m) => m.id),
    ...base.llmModels.map((m) => m.id),
    ...base.localModels.map((m) => m.id),
  ]);

  const dropped: string[] = [];

  const providerOverrides: Record<string, ProviderOverride> = {};
  for (const [id, ov] of Object.entries(layer.providerOverrides)) {
    if (providerIds.has(id)) providerOverrides[id] = ov;
    else dropped.push(`供应商覆盖：${id}`);
  }

  const modelOverrides: Record<string, ModelOverride> = {};
  for (const [id, ov] of Object.entries(layer.modelOverrides)) {
    if (modelIds.has(id)) modelOverrides[id] = ov;
    else dropped.push(`模型覆盖：${id}`);
  }

  if (dropped.length === 0) return { layer, dropped };
  return { layer: { ...layer, providerOverrides, modelOverrides }, dropped };
}

/* ============================================================
   合并：内置默认 + 用户层 → 生效 catalog
   ============================================================ */

function applyProviderOverride(spec: ProviderSpec, ov: ProviderOverride | undefined): ProviderSpec {
  if (!ov) return spec;
  const overridden = typeof ov.baseUrl === "string" && ov.baseUrl.trim() !== "";
  const authOverridden = ov.authStyle != null;
  return {
    ...spec,
    baseUrl: overridden ? ov.baseUrl!.trim() : spec.defaultBaseUrl,
    baseUrlOverridden: overridden,
    authStyle: authOverridden ? ov.authStyle! : spec.defaultAuthStyle,
    authStyleOverridden: authOverridden,
  };
}

function resolveModelUrl(
  own: string | null | undefined,
  provider: ProviderSpec | undefined,
): { baseUrl: string; overridden: boolean } {
  const ownTrimmed = typeof own === "string" ? own.trim() : "";
  if (ownTrimmed) return { baseUrl: ownTrimmed, overridden: true };
  return { baseUrl: provider?.baseUrl ?? "", overridden: false };
}

function resolveModelAuth(
  own: AuthStyle | null | undefined,
  provider: ProviderSpec | undefined,
): { authStyle: AuthStyle | undefined; overridden: boolean } {
  if (own != null) return { authStyle: own, overridden: true };
  return { authStyle: provider?.authStyle, overridden: false };
}

/**
 * 内置默认 + 用户层 → 生效 catalog。
 *
 * 只叠加 **baseUrl / authStyle 覆盖**（供应商级 / 模型级）。供应商与模型列表、modelCode、协议、
 * 启用状态、显示名、单价全部以内置 catalog 为准 —— 用户不能再新增供应商 / 模型，也改不了单价。
 */
export function mergeCatalog(base: CatalogFile, layer: UserLayer): EffectiveCatalog {
  const providers: ProviderSpec[] = base.providers.map((p) =>
    applyProviderOverride(p, layer.providerOverrides[p.id]),
  );
  const providerMap = new Map(providers.map((p) => [p.id, p]));

  const imageModels: ImageModelSpec[] = base.imageModels.map((m) => {
    const ov = layer.modelOverrides[m.id];
    const provider = providerMap.get(m.providerId);
    const url = resolveModelUrl(ov?.baseUrl ?? null, provider);
    const auth = resolveModelAuth(ov?.authStyle ?? null, provider);
    return {
      ...m,
      baseUrl: url.baseUrl,
      baseUrlOverridden: url.overridden,
      authStyle: auth.authStyle,
      authStyleOverridden: auth.overridden,
      imageApi: m.imageApi ?? provider?.imageApi,
      enabled: m.enabled && (provider?.enabled ?? true),
    };
  });

  const llmModels: LlmModelSpec[] = base.llmModels.map((m) => {
    const ov = layer.modelOverrides[m.id];
    const provider = providerMap.get(m.providerId);
    const url = resolveModelUrl(ov?.baseUrl ?? null, provider);
    const auth = resolveModelAuth(ov?.authStyle ?? null, provider);
    return {
      ...m,
      baseUrl: url.baseUrl,
      baseUrlOverridden: url.overridden,
      authStyle: auth.authStyle,
      authStyleOverridden: auth.overridden,
      api: m.api ?? provider?.llmApi ?? "openai-completions",
      enabled: m.enabled && (provider?.enabled ?? true),
    };
  });

  return { providers, imageModels, llmModels, localModels: base.localModels };
}

/* ============================================================
   便捷修改（纯函数，返回新对象）
   ============================================================ */

function pruneOverride<T extends object>(ov: T | undefined): T | undefined {
  if (!ov) return undefined;
  // undefined 与 null 都表示「不覆盖」（UI 传 null 表示清除覆盖），一律从落库 JSON 里去掉
  const entries = Object.entries(ov).filter(([, v]) => v !== undefined && v !== null);
  return entries.length > 0 ? (Object.fromEntries(entries) as T) : undefined;
}

export function withProviderOverride(
  layer: UserLayer,
  providerId: string,
  patch: ProviderOverride,
): UserLayer {
  const next = { ...layer.providerOverrides };
  const merged = pruneOverride({ ...next[providerId], ...patch });
  if (merged) next[providerId] = merged;
  else delete next[providerId];
  return { ...layer, providerOverrides: next };
}

/** 恢复供应商默认 baseUrl（移除覆盖） */
export function resetProviderBaseUrl(layer: UserLayer, providerId: string): UserLayer {
  const next = { ...layer.providerOverrides };
  const current = next[providerId];
  if (!current) return layer;
  const merged = pruneOverride({ ...current, baseUrl: undefined });
  if (merged) next[providerId] = merged;
  else delete next[providerId];
  return { ...layer, providerOverrides: next };
}

/** 恢复供应商默认鉴权方式（移除覆盖） */
export function resetProviderAuthStyle(layer: UserLayer, providerId: string): UserLayer {
  const next = { ...layer.providerOverrides };
  const current = next[providerId];
  if (!current) return layer;
  const merged = pruneOverride({ ...current, authStyle: undefined });
  if (merged) next[providerId] = merged;
  else delete next[providerId];
  return { ...layer, providerOverrides: next };
}

export function withModelOverride(
  layer: UserLayer,
  modelId: string,
  patch: ModelOverride,
): UserLayer {
  const next = { ...layer.modelOverrides };
  const merged = pruneOverride({ ...next[modelId], ...patch });
  if (merged) next[modelId] = merged;
  else delete next[modelId];
  return { ...layer, modelOverrides: next };
}

/** 恢复模型默认 baseUrl（移除对应覆盖字段） */
export function resetModelOverride(
  layer: UserLayer,
  modelId: string,
  fields: (keyof ModelOverride)[],
): UserLayer {
  const next = { ...layer.modelOverrides };
  const current = next[modelId];
  if (!current) return layer;
  const patched: ModelOverride = { ...current };
  for (const f of fields) delete patched[f];
  const merged = pruneOverride(patched);
  if (merged) next[modelId] = merged;
  else delete next[modelId];
  return { ...layer, modelOverrides: next };
}

export function isLayerEmpty(layer: UserLayer): boolean {
  return (
    Object.keys(layer.providerOverrides).length === 0 &&
    Object.keys(layer.modelOverrides).length === 0
  );
}

/** 序列化为落库 JSON（字段顺序固定，便于 diff 与排查） */
export function serializeUserLayer(layer: UserLayer): string {
  return JSON.stringify(
    {
      version: USER_LAYER_VERSION,
      providerOverrides: layer.providerOverrides,
      modelOverrides: layer.modelOverrides,
    },
    null,
    2,
  );
}
