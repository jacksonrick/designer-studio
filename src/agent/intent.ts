/**
 * 意图理解：把「一句需求 + 被 @ 的资源」变成可执行的生成规格。
 *
 * - 有可用语言模型时：由模型写提示词与参数（用户不需要会写提示词）；
 * - 被 `@` 的技能包提供**可填空的提示词规范**，模型以它为基底写，不自由发挥；
 * - 模型不可用 / 输出不可用时：回落本地规则（关键词 → 工具），绝不把模型的幻觉当指令执行；
 * - 二次校验：toolId 必须是生图 / 参考生图、nodeId 必须属于可引用集合、params 只保留工具声明过的字段；
 * - 支持「就地改图」（targetNodeId）与「纯文本回答」（actions 为空）。
 */

import { registry } from "../providers/registry";
import { getProvider, listLlmModels, type LlmModelSpec } from "../models/catalog";
import { hasKeyForModel, useCredentialsStore } from "../store/credentials";
import { useSettingsStore } from "../store/settings";
import type { SkillAnswers, SkillSpec, ToolSpec } from "../providers/types";
import { describeMentionedNodes, loadThumbnails } from "./context";
import type { Mention } from "./mentions";
import { AGENT_TOOL_IDS, ASPECT_CHOICES, buildSystemPrompt } from "./prompt";
import { answersBlock } from "./standards";
import type { EffortLevel } from "../models/reasoning";
import type { StudioNode } from "../store/canvas";
import { newId } from "../lib/util";
import { skillMarkdownOf } from "../skills/userSkills";

export interface AgentActionInput {
  nodeId: string;
  role: "source" | "reference";
}

export interface AgentAction {
  id: string;
  toolId: string;
  title: string;
  prompt: string;
  params: Record<string, string | number>;
  inputs: AgentActionInput[];
  /** 就地改图：结果替换这个节点的图（必须是可引用集合里的节点） */
  targetNodeId?: string | null;
}

/** Ask 字段类型（由模型决定，前端只负责渲染） */
export type AskFieldType =
  | "text"
  | "longtext"
  | "number"
  | "boolean"
  | "color"
  | "select"
  | "multiselect";

export interface AgentAskField {
  id: string;
  label: string;
  type: AskFieldType;
  required?: boolean;
  placeholder?: string;
  /** 一句话说明（卡片上 label 后的 ⓘ） */
  hint?: string;
  options?: string[];
  default?: string;
}

/** 信息不足时的结构化追问：**一次问全**，字段由模型理解 SOP 后决定 */
export interface AgentAsk {
  title: string;
  fields: AgentAskField[];
}

export type IntentKind = "actions" | "answer";

export interface IntentDraft {
  /** actions = 要出图；answer = 纯文本回答（不出图） */
  kind: IntentKind;
  reply: string;
  thinking?: string;
  ask: AgentAsk | null;
  actions: AgentAction[];
  /** llm = 模型规划；local = 本地规则兜底 */
  source: "llm" | "local";
  modelName?: string;
  costCny: number;
  elapsedMs: number;
  /** 校验过程中丢掉 / 修正的内容，用于在面板上如实告知 */
  notes: string[];
  /** 被 @ 的图像模型（高优先级，覆盖模型偏好） */
  forcedModelId: string | null;
}

const MAX_ACTIONS = 4;
const PROVIDER_PRIORITY = ["openai", "google", "bytedance", "deepseek", "glm"];

function priorityOf(providerId: string): number {
  const idx = PROVIDER_PRIORITY.indexOf(providerId);
  return idx === -1 ? PROVIDER_PRIORITY.length : idx;
}

/** 可用的语言模型：支持工具调用 + 已配置密钥 + 供应商已启用 */
export function availableLlmModels(): LlmModelSpec[] {
  const keys = useCredentialsStore.getState().items;
  return listLlmModels()
    .filter(
      (m) =>
        m.supportsToolCalling &&
        hasKeyForModel(keys, m) &&
        (getProvider(m.providerId)?.enabled ?? false),
    )
    .sort((a, b) => priorityOf(a.providerId) - priorityOf(b.providerId));
}

/**
 * 显式选中的模型：只要「供应商启用 + 有密钥」就认，**不再强制 `supportsToolCalling`**。
 *
 * 为什么（2026-12-11 用户反馈「我选的是 deepseek-v4.1-flash，报错却是 gpt-6.2-sol」）：
 * 用户自建 / 导入的模型经常没声明 `supportsToolCalling`，于是被 `availableLlmModels()` 过滤掉、
 * 再被「退到候选里第一个」的兜底悄悄换成目录里的 `llmModels[0]`（`gpt-6.2-sol`，那条渠道根本没通）。
 * 用户明明选了模型，实际请求的却是另一个 —— 这种静默替换比报错糟得多。
 * 我们的结构化输出走的是纯文本 JSON，不依赖 provider 的 tool calling。
 */
function findUsableLlmModel(id: string): LlmModelSpec | null {
  const keys = useCredentialsStore.getState().items;
  const spec = listLlmModels().find((m) => m.id === id);
  if (!spec) return null;
  if (!hasKeyForModel(keys, spec)) return null;
  if (!(getProvider(spec.providerId)?.enabled ?? false)) return null;
  return spec;
}

export function pickLlmModel(preferredId?: string | null): LlmModelSpec | null {
  const models = availableLlmModels();
  const preferred = (preferredId ?? "").trim();
  if (preferred && preferred !== "auto") {
    const hit = models.find((m) => m.id === preferred) ?? findUsableLlmModel(preferred);
    if (hit) return hit;
  }
  // 没选 / 选了不可用：先看「设置 → 默认模型」里的默认语言模型，再退到第一个可用
  const fallbackId = (useSettingsStore.getState().defaultLlmModelId ?? "").trim();
  if (fallbackId) {
    const hit = models.find((m) => m.id === fallbackId) ?? findUsableLlmModel(fallbackId);
    if (hit) return hit;
  }
  return models[0] ?? null;
}

/* ============================================================
   解析与校验
   ============================================================ */

function sanitizeParams(
  tool: ToolSpec,
  raw: unknown,
  notes: string[],
): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  if (!raw || typeof raw !== "object") return out;
  const declared = new Map(tool.inputs.map((f) => [f.key, f]));

  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const field = declared.get(key);
    if (!field) {
      notes.push(`忽略了未声明的参数「${key}」`);
      continue;
    }
    if (field.type === "number") {
      const num = Number(value);
      if (!Number.isFinite(num)) continue;
      const min = field.min ?? -Infinity;
      const max = field.max ?? Infinity;
      out[key] = Math.min(max, Math.max(min, num));
      continue;
    }
    if (field.type === "boolean") {
      out[key] = value === true || value === "true" ? "true" : "false";
      continue;
    }
    const text = typeof value === "string" ? value.trim() : String(value ?? "").trim();
    if (!text) continue;
    if (key === "size" && !ASPECT_CHOICES.includes(text)) {
      notes.push(`比例「${text}」不在支持列表里，已忽略`);
      continue;
    }
    out[key] = text;
  }

  if (out.count !== undefined) {
    const count = Number(out.count);
    out.count = Math.min(4, Math.max(1, Math.round(count) || 1));
  }
  return out;
}

/**
 * 输入收敛：只接受「可引用集合」里的节点。
 *
 * 可引用集合 = 本次被 `@` 的节点 + 上一轮 Agent 产出的节点（对话记忆），
 * 后者让「这张不行再来一张」不必重新 `@`。
 */
function sanitizeInputs(
  raw: unknown,
  allowed: Set<string>,
  notes: string[],
): AgentActionInput[] {
  const out: AgentActionInput[] = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const nodeId = (item as { nodeId?: unknown }).nodeId;
    const role = (item as { role?: unknown }).role;
    if (typeof nodeId !== "string" || !allowed.has(nodeId)) {
      notes.push("丢弃了一个未被 @ 的节点");
      continue;
    }
    if (out.some((i) => i.nodeId === nodeId)) continue;
    out.push({ nodeId, role: role === "source" ? "source" : "reference" });
  }
  return out;
}

export const ASK_FIELD_TYPES: AskFieldType[] = [
  "text",
  "longtext",
  "number",
  "boolean",
  "color",
  "select",
  "multiselect",
];

/** Ask 字段最多几个（模型偶尔一次问一堆，硬截断；前端也就一屏） */
export const MAX_ASK_FIELDS = 6;

function slugifyFieldId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
}

/**
 * 解析模型给的 `ask.fields`（宽松 + 二次校验）。
 *
 * - type 必须命中白名单（`image / images / size / model / brand_kit` 这些旧类型一律丢掉）；
 * - `select / multiselect` 必须给 2–5 个选项，否则降级成 text；
 * - id 去重；最多 6 个字段。
 */
export function parseAskFields(
  raw: unknown,
  notes: string[] = [],
  max = MAX_ASK_FIELDS,
): AgentAskField[] {
  if (!Array.isArray(raw)) return [];
  const out: AgentAskField[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= max) {
      notes.push(`超过 ${max} 个提问字段，已截断`);
      break;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    if (!label) continue;
    const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!rawId) continue;
    const rawType = typeof rec.type === "string" ? rec.type.trim() : "text";
    // 图片 / 模型 / 品牌套件这些旧类型：表单不管，直接丢掉
    if (rawType === "image" || rawType === "images" || rawType === "model" || rawType === "brand_kit" || rawType === "size") {
      notes.push("提问里出现了图片 / 模型类字段（请直接用 @ 节点或对话设置）");
      continue;
    }
    // 未知类型不丢字段，降级成文本输入
    const safeType: AskFieldType = (ASK_FIELD_TYPES as readonly string[]).includes(rawType)
      ? (rawType as AskFieldType)
      : "text";
    const id = slugifyFieldId(rawId) || `field_${out.length + 1}`;
    if (seen.has(id)) continue;
    const options = Array.isArray(rec.options)
      ? rec.options
          .map((o) => {
            if (typeof o === "string") return o.trim();
            if (o && typeof o === "object" && typeof (o as { label?: unknown }).label === "string") {
              return String((o as { label: string }).label).trim();
            }
            return "";
          })
          .filter(Boolean)
          .slice(0, 5)
      : [];
    const multi = safeType === "select" || safeType === "multiselect";
    const type: AskFieldType = multi && options.length < 2 ? "text" : safeType;
    seen.add(id);
    out.push({
      id,
      label: label.slice(0, 16),
      type,
      required: rec.required === true ? true : undefined,
      placeholder: typeof rec.placeholder === "string" ? rec.placeholder.slice(0, 60) : undefined,
      hint: typeof rec.hint === "string" ? rec.hint.slice(0, 60) : undefined,
      options: type === "select" || type === "multiselect" ? options : undefined,
      default: typeof rec.default === "string" ? rec.default : undefined,
    });
  }
  return out;
}

export interface ParseIntentContext {
  mentioned: Set<string>;
  /** 额外可引用（上一轮产出）；缺省 = 没有 */
  allowedExtra?: Set<string>;
  skills: SkillSpec[];
  userText: string;
  /** 允许「就地改图」的节点（只有图片节点能被替换；缺省 = 与可引用集合同名） */
  targetable?: Set<string>;
}

/** 把模型输出的原始 JSON 变成可执行动作；返回 null 表示完全不可用 */
export function parseIntent(
  raw: string,
  ctx: ParseIntentContext,
): Omit<IntentDraft, "source" | "modelName" | "costCny" | "elapsedMs" | "forcedModelId"> | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }

  const notes: string[] = [];
  const actions: AgentAction[] = [];
  const allowed = new Set([...ctx.mentioned, ...(ctx.allowedExtra ?? [])]);
  const targetable = ctx.targetable ?? allowed;
  const skill = ctx.skills[0] ?? null;

  const rawActions = Array.isArray(obj.actions) ? obj.actions : [];
  for (const item of rawActions) {
    if (actions.length >= MAX_ACTIONS) break;
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const toolId = typeof rec.toolId === "string" ? rec.toolId.trim() : "";
    let tool = registry.getTool(toolId);

    if (!tool) {
      notes.push(`丢弃了不存在的工具「${toolId || "空"}」`);
      continue;
    }
    // 画布能力收缩：Agent 只做生图，其余请在节点上操作
    if (!AGENT_TOOL_IDS.has(tool.id)) {
      notes.push(`「${tool.displayName}」请到画布节点上操作，Agent 只负责生图`);
      continue;
    }

    // 就地改图：targetNodeId 决定「替换哪张图」
    const rawTarget = typeof rec.targetNodeId === "string" ? rec.targetNodeId.trim() : "";
    let targetNodeId: string | null = null;
    if (rawTarget) {
      if (targetable.has(rawTarget)) targetNodeId = rawTarget;
      else notes.push("丢弃了一个不可引用的就地改图目标");
    }

    // 模型给的才是画面描述；没给才退回用户需求（技能包的规范说明书不再直接进图像提示词）
    const prompt =
      typeof rec.prompt === "string" && rec.prompt.trim()
        ? rec.prompt.trim()
        : ctx.userText.trim();
    let promptForAction = prompt;
    let params = sanitizeParams(tool, rec.params, notes);
    let inputs = sanitizeInputs(rec.inputs, allowed, notes);

    // 就地改图必须是「参考生图」，并且把目标图放进 inputs，否则模型会把原图丢掉
    if (targetNodeId) {
      if (!inputs.some((i) => i.nodeId === targetNodeId)) {
        inputs = [{ nodeId: targetNodeId, role: "reference" }, ...inputs];
      }
      if (tool.id !== "reference-generate" && registry.getTool("reference-generate")) {
        tool = registry.getTool("reference-generate")!;
      }
    }

    // 生图却带了参考图 → 换成参考图生图
    if (tool.id === "generate" && inputs.length > 0 && registry.getTool("reference-generate")) {
      tool = registry.getTool("reference-generate")!;
      inputs = inputs.map((i) => ({ ...i, role: "reference" as const }));
    }

    // 参考图生图却没有有效参考图 → 先用被 @ 的图补齐；一张都没有才退回纯生图
    if (tool.id === "reference-generate" && inputs.length === 0) {
      const fallback = [...ctx.mentioned].slice(0, 10);
      if (fallback.length > 0) {
        inputs = fallback.map((nodeId) => ({ nodeId, role: "reference" as const }));
        notes.push("参考图缺失，已用被 @ 的节点补齐");
      } else {
        tool = registry.getTool("generate")!;
      }
    }

    if (skill) {
      // 技能包一次只出一张图：多张会变成一排没人要的变体（这也是「一张正稿」的语义）
      params = { ...params, count: 1 };
    }

    // 技能包一次只出一张图：模型偶尔返回两个动作（会变成两张图），只保留第一个
    if (skill && actions.length >= 1) {
      notes.push("技能包一次只出一张图，已忽略多余的生成动作");
      continue;
    }

    actions.push({
      id: newId("act"),
      toolId: tool.id,
      title:
        typeof rec.title === "string" && rec.title.trim()
          ? rec.title.trim().slice(0, 24)
          : (skill?.name ?? tool.displayName),
      prompt: promptForAction,
      params,
      inputs,
      targetNodeId,
    });
  }

  let ask: AgentAsk | null = null;
  if (obj.ask && typeof obj.ask === "object") {
    const a = obj.ask as Record<string, unknown>;
    const title = typeof a.title === "string" ? a.title.trim().slice(0, 24) : "";
    const fields = parseAskFields(a.fields, notes);
    if (fields.length > 0) ask = { title: title || "补充信息", fields };
  }

  const reply = typeof obj.reply === "string" ? obj.reply.trim() : "";
  const thinking = typeof obj.thinking === "string" ? obj.thinking.trim() : undefined;

  if (actions.length === 0 && !ask) {
    // 没有动作但有正经回复 = 纯文本回答（设计建议 / 方案 / 文案），不是失败
    if (reply.length >= 2) {
      return { kind: "answer", reply, thinking, ask: null, actions, notes };
    }
    return null;
  }
  return { kind: "actions", reply, thinking, ask, actions, notes };
}

/* ============================================================
   本地规则兜底
   ============================================================ */

export function localIntent(
  text: string,
  mentioned: Set<string>,
  skill?: SkillSpec | null,
): Omit<IntentDraft, "source" | "modelName" | "costCny" | "elapsedMs" | "forcedModelId"> {
  const t = text.toLowerCase();
  const ids = [...mentioned];
  const notes: string[] = ["未接入可用的语言模型（或模型输出不可用），已按本地规则执行"];
  const first = ids[0];
  // 没有语言模型时 SOP 读不了，只能把用户需求原样交给图像模型
  const prompt = text;

  const make = (
    toolId: string,
    inputs: AgentActionInput[],
    params: Record<string, string | number> = {},
    targetNodeId: string | null = null,
  ): AgentAction | null => {
    const tool = registry.getTool(toolId);
    if (!tool) return null;
    return {
      id: newId("act"),
      toolId,
      title: skill?.name ?? tool.displayName,
      prompt,
      params: skill ? { ...params, count: 1 } : params,
      inputs,
      targetNodeId,
    };
  };

  let action: AgentAction | null = null;
  if (first) {
    const refs: AgentActionInput[] = ids.map((nodeId) => ({ nodeId, role: "reference" as const }));
    // 「改 / 换 / 调」+ 只有一张图 → 就地改图；其余按参考生图出新图
    if (ids.length === 1 && /改|换|调整|修改|去掉|加|暗|亮|风格/.test(t)) {
      action = make("reference-generate", refs, {}, first);
    } else {
      action = make("reference-generate", refs);
    }
  } else {
    action = make("generate", []);
  }

  return {
    kind: "actions",
    reply: action ? `按本地规则执行「${registry.getTool(action.toolId)?.displayName ?? action.toolId}」` : "",
    ask: null,
    actions: action ? [action] : [],
    notes,
  };
}

/* ============================================================
   主入口
   ============================================================ */

export interface PlanIntentInput {
  text: string;
  mentions: Mention[];
  nodes: StudioNode[];
  /** 最近几轮对话（用于理解指代；已由调用方裁剪长度） */
  history?: { role: "user" | "agent"; text: string }[];
  /** 上一轮 Agent 产出的节点 id（允许直接引用，不必重新 @） */
  recentNodeIds?: string[];
  /** Ask 回收的答案（字段 id → 值）；没有就是空 */
  answers?: SkillAnswers;
  /** 答案字段的标签（`field.id → label`，回显与拼上下文用） */
  answerLabels?: Record<string, string>;
  /** 用户在「方案确认」里选定的视觉方向（拼进规范基底） */
  direction?: string;
  /** 思考强度（五档：极高 / 高 / 中 / 低 / 关） */
  effort: EffortLevel;
  /** 用户选定的语言模型；null = 自动（按供应商优先级） */
  llmModelId: string | null;
  signal?: AbortSignal;
  /** 流式回调：每收到一段模型输出就回调（用于在面板上逐字显示回复） */
  onDelta?: (delta: string) => void;
}

/**
 * 从**可能不完整**的 JSON 文本里宽松取出一个字符串字段，用于流式预览。
 *
 * 模型输出是严格 JSON，流式过程中必然是半截；这里不做完整解析，
 * 只找 `"key"` 后面那对引号之间的内容（支持 `\"` / `\n` 等转义）。
 * 取不到就返回空串，绝不抛错。
 */
export function extractPartialField(raw: string, key: string): string {
  const marker = `"${key}"`;
  const at = raw.indexOf(marker);
  if (at < 0) return "";
  let i = at + marker.length;
  while (i < raw.length && /\s/.test(raw[i]!)) i += 1;
  if (raw[i] !== ":") return "";
  i += 1;
  while (i < raw.length && /\s/.test(raw[i]!)) i += 1;
  if (raw[i] !== '"') return "";

  let out = "";
  i += 1;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === "\\") {
      const next = raw[i + 1];
      if (next === undefined) break; // 转义还没收完
      out += next === "n" ? "\n" : next === "t" ? "\t" : next;
      i += 2;
      continue;
    }
    if (ch === '"') return out;
    out += ch;
    i += 1;
  }
  // 还没收尾：把已读到的部分返回（流式预览要的就是这个）
  return out;
}

/**
 * 触发词匹配：用户没 `@` 技能包、但说了「电商主图」这类词时，自动选中该技能。
 *
 * 命中多个时取**最长触发词**（「电商主图」优先于「主图」），避免宽泛词抢走具体技能。
 */
export function skillByTrigger(text: string): SkillSpec | null {
  const t = text.toLowerCase();
  let best: { skill: SkillSpec; len: number } | null = null;
  for (const skill of registry.allSkills()) {
    for (const word of skill.trigger ?? []) {
      const w = word.trim().toLowerCase();
      if (!w || !t.includes(w)) continue;
      if (!best || w.length > best.len) best = { skill, len: w.length };
    }
  }
  return best?.skill ?? null;
}

/** 一次输入只允许一个技能包：按提及顺序取第一个 */
export function primarySkill(mentions: Mention[]): SkillSpec | null {
  const mention = mentions.find((m) => m.kind === "skill");
  return mention ? (registry.getSkill(mention.id) ?? null) : null;
}

export async function planIntent(input: PlanIntentInput): Promise<IntentDraft> {
  const started = Date.now();
  const nodeMentions = input.mentions.filter((m) => m.kind === "node").map((m) => m.id);
  const skill = primarySkill(input.mentions);
  const skills = skill ? [skill] : [];
  const forcedModelId = input.mentions.find((m) => m.kind === "model")?.id ?? null;

  const extraIds = (input.recentNodeIds ?? []).filter((id) => !nodeMentions.includes(id));
  const described = describeMentionedNodes(input.nodes, [...nodeMentions, ...extraIds]);  // 只有带图的节点能当原图 / 参考图；提示词节点的正文进上下文（下面单独拼进需求）
  const allowedExtra = new Set(
    described.filter((n) => extraIds.includes(n.id) && n.kind !== "text").map((n) => n.id),
  );
  const mentioned = new Set(
    described.filter((n) => n.kind !== "text" && nodeMentions.includes(n.id)).map((n) => n.id),
  );
  const promptNodes = described.filter((n) => n.kind === "text" && n.text);

  // 节点标题：被 @ 的 + 上一轮产出的（后者没进 described 也要显示成人话，不能只显示 id）
  const nodeTitles: Record<string, string> = Object.fromEntries(
    described.map((n) => [n.id, n.title]),
  );
  for (const id of allowedExtra) {
    if (nodeTitles[id]) continue;
    const node = input.nodes.find((n) => n.id === id);
    if (node) nodeTitles[id] = node.data.title ?? "图片";
  }

  // 参考图（进「本次输入」块，让模型知道这次的图是哪几张、几张）
  const refTitles = [...mentioned].map((id) => `@${nodeTitles[id] ?? id}`);
  const answers = answersBlock(input.answers ?? {}, input.answerLabels ?? {}, refTitles);
  const skillPack = skill
    ? { spec: skill, markdown: skillMarkdownOf(skill.id) }
    : null;

  // null = 自动：先看「设置 → 默认模型」的 LLM 默认模型，没有再按供应商优先级
  const model = pickLlmModel(
    input.llmModelId ?? useSettingsStore.getState().defaultLlmModelId,
  );
  const pi = registry.getModelProvider("pi");

  if (!model || !pi?.complete) {
    return {
      ...localIntent(input.text, mentioned, skill),
      source: "local",
      costCny: 0,
      elapsedMs: Date.now() - started,
      forcedModelId,
    };
  }

  // vision 模型才带缩略图；顺带把像素尺寸回填进节点描述
  const { thumbnails, sizes } = model.supportsVision
    ? await loadThumbnails(input.nodes, [...nodeMentions])
    : { thumbnails: [], sizes: {} };
  for (const node of described) {
    const size = sizes[node.id];
    if (size) {
      node.width = size.width;
      node.height = size.height;
    }
  }

  const system = buildSystemPrompt({
    nodes: described.map((n) =>
      allowedExtra.has(n.id) ? { ...n, title: `${n.title}（上一轮产出）` } : n,
    ),
    skill: skillPack,
    answers,
    history: input.history ?? [],
    effort: input.effort,
    imageModelId: forcedModelId,
    direction: input.direction,
  });

  const parts: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [
    { type: "text", text: `用户需求：${input.text}` },
  ];
  for (const node of promptNodes) {
    parts.push({
      type: "text",
      text: `被 @ 的提示词节点「${node.title}」的正文（请把它当作提示词的一部分，不要当成图片）：\n${node.text}`,
    });
  }
  for (const thumb of thumbnails) {
    parts.push({
      type: "text",
      text: `参考图（节点 id=${thumb.nodeId}，已缩小到 ${thumb.width}×${thumb.height}）：`,
    });
    parts.push({ type: "image", data: thumb.data, mimeType: thumb.mimeType });
  }

  try {
    const invoke = {
      modelId: model.id,
      system,
      prompt: parts,
      toolId: "agent-intent",
      effort: input.effort,
      signal: input.signal,
    };
    // 有流式实现就走流式（面板上逐字出回复），否则整包
    const out = pi.completeStream && input.onDelta
      ? await pi.completeStream(invoke, input.onDelta)
      : await pi.complete(invoke);
    const parsed = parseIntent(out.text, {
      mentioned,
      allowedExtra,
      targetable: new Set(described.filter((n) => n.kind === "image").map((n) => n.id)),
      skills,
      userText: input.text,
    });
    if (!parsed) {
      return {
        ...localIntent(input.text, mentioned, skill),
        source: "local",
        costCny: out.costCny,
        elapsedMs: Date.now() - started,
        forcedModelId,
      };
    }
    return {
      ...parsed,
      source: "llm",
      modelName: out.modelName,
      costCny: out.costCny,
      elapsedMs: Date.now() - started,
      forcedModelId,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      ...localIntent(input.text, mentioned, skill),
      source: "local",
      costCny: 0,
      elapsedMs: Date.now() - started,
      forcedModelId,
      notes: [`语言模型调用失败（${message}），已按本地规则执行`],
    };
  }
}
