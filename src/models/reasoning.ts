/**
 * 思考强度：五档（极高 / 高 / 中 / 低 / 关），默认「中」。
 *
 * 为什么要映射：同一个「高」在不同供应商那里是不同的字段与取值，
 * 而且**同一个供应商的不同模型支持的取值也不一样**（官方文档核对，2026-12）：
 *
 * - **OpenAI**（Responses / Chat Completions）：`reasoning.effort` / `reasoning_effort`，
 *   取值 `none` / `low` / `medium` / `high`（GPT-5.1 起支持 `none`；**没有 max**）。
 * - **Google Gemini 3.x**：`generationConfig.thinkingConfig.thinkingLevel` = `MINIMAL` / `LOW` / `MEDIUM` / `HIGH`；
 *   `gemini-3.7-flash` / `3.8-flash` **不支持 MINIMAL**（传了会 400）；`XHIGH` 只有 Gemini 4 Neon / Hydrogen 支持。
 *   Gemini 2.5 及更早用 `thinkingBudget`（token 预算）。
 * - **火山方舟（豆包）**：`thinking.type` = `enabled`（默认）/ `disabled`；`reasoning_effort` = `minimal` / `low` / `medium` / `high`
 *   （doubao-seed-2-1-pro；其它模型的取值集合不同，见方舟「模型支持的参数列表」）。
 * - **智谱 GLM**：`thinking.type` = `enabled` / `disabled`；`reasoning_effort` 仅 GLM-5.2 及以上支持。
 *   GLM-5.3 / 5.4 只接受 `max` / `high` / `low`，且**不能关闭思考**（传 `disabled` 会报错）。
 * - **DeepSeek 官方 API**（`api-docs.deepseek.com`「思考模式」）：
 *   - Responses API：`reasoning.effort` = `none` / `low` / `high` / `max`（`none` 关闭思考）；
 *     兼容写法 `minimal` → low、`medium` / `xhigh` → high。
 *   - Chat Completions（OpenAI 格式）：`thinking.type` = `enabled` / `disabled` + `reasoning_effort` = `low` / `high` / `max`。
 *   - Anthropic 格式：`thinking.type` + `output_config.effort` = `low` / `high` / `max`。
 *   - 官方映射表：minimal→low、low→low、medium→high、high→high、xhigh→high、max→max、ultra→max；默认 effort = high。
 * - **Anthropic Messages**：`thinking.type` + `thinking.budget_tokens`（≥1024，且必须小于 `max_tokens`）。
 *
 * 原则：**不确定就不发**。拿不到可靠映射的供应商 / 模型返回 `patch: null`，
 * 只靠系统提示里的档位说明影响模型，绝不往请求里塞可能让接口报 400 的字段。
 */

export type EffortLevel = "max" | "high" | "medium" | "low" | "off";

export const EFFORT_LEVELS: { id: EffortLevel; label: string; hint: string }[] = [
  { id: "max", label: "极高", hint: "最充分的分析，质量优先（模型不支持更高档时按最高档发）" },
  { id: "high", label: "高", hint: "先分析再给一个周全方案" },
  { id: "medium", label: "中", hint: "默认档：简要分析后给方案" },
  { id: "low", label: "低", hint: "少思考，直接给方案" },
  { id: "off", label: "关", hint: "不思考（模型不支持关闭时按最低档发）" },
];

export const DEFAULT_EFFORT: EffortLevel = "medium";

const LEVEL_IDS = new Set<string>(EFFORT_LEVELS.map((l) => l.id));

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && LEVEL_IDS.has(value);
}

/**
 * 归一化档位（兼容旧项目）：
 * - 旧的 `mode` 只有 `fast` / `thinking` 两档 → 分别映射到「低」/「高」；
 * - 缺字段 / 非法值 → 默认「中」。
 */
export function normalizeEffort(value: unknown): EffortLevel {
  if (isEffortLevel(value)) return value;
  if (value === "fast") return "low";
  if (value === "thinking") return "high";
  return DEFAULT_EFFORT;
}

export interface EffortTarget {
  providerId: string;
  /** 协议：openai-responses / openai-completions / google-generative-ai / anthropic-messages … */
  api: string;
  modelCode: string;
}

export interface EffortResolution {
  /** 要合并进请求体的原生字段；null = 不发任何参数 */
  patch: Record<string, unknown> | null;
  /** 实际发给供应商的原生取值（给 UI 说明用） */
  native: string | null;
  /** 该档位是否被降级（模型没有这么高 / 这么低的档） */
  degraded: boolean;
  /** Anthropic：thinking 预算之外还要把 max_tokens 抬到至少这么多 */
  minMaxTokens?: number;
}

const UNSUPPORTED = (): EffortResolution => ({
  patch: null,
  native: null,
  degraded: false,
});

/* ---------- OpenAI ---------- */

function openaiEffort(level: EffortLevel): { value: string; degraded: boolean } {
  switch (level) {
    case "max":
      // OpenAI 目前最高只有 high（没有 max / xhigh 的公开取值）
      return { value: "high", degraded: true };
    case "high":
      return { value: "high", degraded: false };
    case "medium":
      return { value: "medium", degraded: false };
    case "low":
      return { value: "low", degraded: false };
    case "off":
      return { value: "none", degraded: false };
  }
}

/* ---------- Google ---------- */

/** Gemini 3.7 / 3.8 Flash 不支持 MINIMAL（传了 400） */
const GEMINI_NO_MINIMAL = /gemini-3\.(?:7|8)-flash/i;
/** Gemini 3 及以后用 thinkingLevel；2.5 及更早用 thinkingBudget */
const GEMINI_LEVEL = /gemini-(?:[3-9])|gemma-?4/i;

const GEMINI_LEVELS: Record<EffortLevel, string> = {
  max: "HIGH",
  high: "HIGH",
  medium: "MEDIUM",
  low: "LOW",
  off: "MINIMAL",
};

const GEMINI_BUDGETS: Record<EffortLevel, number> = {
  max: 32768,
  high: 32768,
  medium: 8192,
  low: 2048,
  off: 0,
};

function googleEffort(modelCode: string, level: EffortLevel): EffortResolution {
  if (GEMINI_LEVEL.test(modelCode)) {
    let value = GEMINI_LEVELS[level];
    let degraded = level === "max"; // XHIGH 只有 Gemini 4 Neon / Hydrogen 支持
    if (value === "MINIMAL" && GEMINI_NO_MINIMAL.test(modelCode)) {
      value = "LOW";
      degraded = true;
    }
    return {
      patch: { generationConfig: { thinkingConfig: { thinkingLevel: value } } },
      native: value,
      degraded,
    };
  }
  const budget = GEMINI_BUDGETS[level];
  return {
    patch: { generationConfig: { thinkingConfig: { thinkingBudget: budget } } },
    native: `thinkingBudget=${budget}`,
    degraded: level === "max",
  };
}

/* ---------- 火山方舟（豆包） ---------- */

const ARK_EFFORTS: Record<Exclude<EffortLevel, "off">, string> = {
  max: "high",
  high: "high",
  medium: "medium",
  low: "low",
};

function arkEffort(level: EffortLevel): EffortResolution {
  if (level === "off") {
    return {
      patch: { thinking: { type: "disabled" } },
      native: "thinking=disabled",
      degraded: false,
    };
  }
  const value = ARK_EFFORTS[level];
  const degraded = level === "max";
  return {
    patch: { thinking: { type: "enabled" }, reasoning_effort: value },
    native: `reasoning_effort=${value}`,
    degraded,
  };
}

/* ---------- 智谱 GLM ---------- */

/** GLM-5.3 / 5.4：只接受 max / high / low，且不能关闭思考 */
const GLM_STRICT = /glm-5\.[34]/i;
/** reasoning_effort 仅 GLM-5.2 及以上支持 */
const GLM_EFFORT = /glm-(?:5\.[2-9]|[6-9])/i;

function glmEffort(modelCode: string, level: EffortLevel): EffortResolution {
  if (GLM_STRICT.test(modelCode)) {
    const value = level === "max" ? "max" : level === "low" || level === "off" ? "low" : "high";
    const degraded = level === "medium" || level === "off";
    return {
      patch: { thinking: { type: "enabled" }, reasoning_effort: value },
      native: `reasoning_effort=${value}`,
      degraded,
    };
  }

  if (level === "off") {
    return {
      patch: { thinking: { type: "disabled" } },
      native: "thinking=disabled",
      degraded: false,
    };
  }

  const supportsEffort = GLM_EFFORT.test(modelCode);
  const value = level === "max" ? "max" : level === "high" ? "high" : level === "medium" ? "medium" : "low";
  return {
    patch: supportsEffort
      ? { thinking: { type: "enabled" }, reasoning_effort: value }
      : { thinking: { type: "enabled" } },
    native: supportsEffort ? `reasoning_effort=${value}` : "thinking=enabled",
    degraded: false,
  };
}

/* ---------- DeepSeek ---------- */

/**
 * DeepSeek 官方取值只有 none / low / high / max（Responses API）。
 * 官方映射表里 medium / xhigh 都会被映射到 high，所以「中」直接发 high。
 */
const DEEPSEEK_EFFORTS: Record<EffortLevel, string> = {
  max: "max",
  high: "high",
  medium: "high",
  low: "low",
  off: "none",
};

function deepseekEffort(api: string, level: EffortLevel): EffortResolution {
  const value = DEEPSEEK_EFFORTS[level];
  const degraded = level === "medium";

  if (api === "openai-completions") {
    // Chat Completions（OpenAI 格式）：开关走 thinking.type，强度走 reasoning_effort
    if (level === "off") {
      return {
        patch: { thinking: { type: "disabled" } },
        native: "thinking=disabled",
        degraded: false,
      };
    }
    return {
      patch: { thinking: { type: "enabled" }, reasoning_effort: value },
      native: `reasoning_effort=${value}`,
      degraded,
    };
  }

  if (api === "anthropic-messages") {
    // Anthropic 格式：开关走 thinking.type，强度走 output_config.effort
    if (level === "off") {
      return {
        patch: { thinking: { type: "disabled" } },
        native: "thinking=disabled",
        degraded: false,
      };
    }
    return {
      patch: { thinking: { type: "enabled" }, output_config: { effort: value } },
      native: `output_config.effort=${value}`,
      degraded,
    };
  }

  // Responses API：reasoning.effort 一把管开关 + 强度（none = 关闭）
  return {
    patch: { reasoning: { effort: value } },
    native: value,
    degraded,
  };
}

/* ---------- Anthropic ---------- */

const ANTHROPIC_BUDGETS: Record<Exclude<EffortLevel, "off">, number> = {
  max: 16384,
  high: 8192,
  medium: 4096,
  low: 2048,
};

function anthropicEffort(level: EffortLevel): EffortResolution {
  if (level === "off") {
    return {
      patch: { thinking: { type: "disabled" } },
      native: "thinking=disabled",
      degraded: false,
    };
  }
  const budget = ANTHROPIC_BUDGETS[level];
  return {
    patch: { thinking: { type: "enabled", budget_tokens: budget } },
    native: `budget_tokens=${budget}`,
    degraded: false,
    // budget_tokens 必须小于 max_tokens
    minMaxTokens: budget + 4096,
  };
}

/**
 * 把五档翻译成当前模型的原生请求字段。
 * 拿不到可靠映射时返回 `patch: null`（不发参数）。
 */
export function resolveEffort(target: EffortTarget, level: EffortLevel): EffortResolution {
  const { providerId, api, modelCode } = target;

  if (providerId === "openai") {
    const { value, degraded } = openaiEffort(level);
    const patch =
      api === "openai-completions"
        ? { reasoning_effort: value }
        : { reasoning: { effort: value } };
    return {
      patch,
      native: value,
      degraded,
    };
  }

  if (providerId === "google" || api === "google-generative-ai") {
    return googleEffort(modelCode, level);
  }

  if (providerId === "bytedance") return arkEffort(level);
  if (providerId === "glm") return glmEffort(modelCode, level);
  if (providerId === "deepseek") return deepseekEffort(api, level);
  if (api === "anthropic-messages") return anthropicEffort(level);

  // 其它协议：Chat Completions 兼容通道按 OpenAI 的写法兜底，其余一律不发
  if (api === "openai-completions") {
    const { value, degraded } = openaiEffort(level);
    return {
      patch: { reasoning_effort: value },
      native: value,
      degraded,
    };
  }
  if (api === "openai-responses") {
    const { value, degraded } = openaiEffort(level);
    return {
      patch: { reasoning: { effort: value } },
      native: value,
      degraded,
    };
  }

  return UNSUPPORTED();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** 深合并（只合并对象，其它值直接覆盖） */
function merge(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(patch)) return patch;
  const out: Record<string, unknown> = isPlainObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    out[key] = merge(out[key], value);
  }
  return out;
}

/** 把思考强度参数合并进请求体（JSON）；失败时原样返回 */
export function applyEffortPatch(
  body: unknown,
  resolution: EffortResolution,
): unknown {
  if (!resolution.patch || !isPlainObject(body)) return body;
  const merged = merge(body, resolution.patch) as Record<string, unknown>;
  if (resolution.minMaxTokens) {
    const current = typeof merged.max_tokens === "number" ? merged.max_tokens : 0;
    if (current < resolution.minMaxTokens) merged.max_tokens = resolution.minMaxTokens;
  }
  return merged;
}
