/**
 * 技能包「访谈」：不再摆一张结构化表单，而是**先读规范、再按用户需求判断缺什么**，
 * 缺什么就用 AskCard 一次问一个问题（2026-12-11 用户要求：表单太笨，要像同事一样问）。
 *
 * - 有语言模型：让它看着规范槽位表决定「还缺哪几项、怎么问、给哪些候选」；
 * - 没有模型 / 输出不可用：退回规则——只问「必填且还没答」的非图片槽位，绝不卡流程。
 * - 图片槽不在这里问：用户 `@` 的图直接当参考图（`defaultSlotValues` 已填），没有就上不上传都行。
 */

import { registry } from "../providers/registry";
import { pickLlmModel } from "./intent";
import { isEmptySlot } from "./skillPrompt";
import type { SkillSpec, SlotValue } from "../providers/types";
import type { EffortLevel } from "../models/reasoning";

export interface SlotQuestion {
  slotId: string;
  /** 槽位名（用户气泡回显「主标题：xxx」时用） */
  label: string;
  question: string;
  options: string[];
}

export interface SlotInterviewInput {
  skill: SkillSpec;
  values: Record<string, SlotValue>;
  text: string;
  effort: EffortLevel;
  llmModelId?: string | null;
  /** 剩下的提问上限（默认 3） */
  max?: number;
}

const SYSTEM = `你是资深设计项目经理，正在帮设计师把一个技能包的需求补齐。

规则：
1. 只看「还没填」的槽位，只问**真正影响出图结果**的信息，最多 3 个问题。
2. 用户在需求里已经说过的，不要再问（比如需求里写了「火锅食材」「暖木桌面」，就别再问场景）。
3. 图片槽不问（用户已经给的图会直接用）；模型槽不存在。
4. 每个问题一句话、口语化、不超过 40 字，必要时在括号里给示例。
5. 有明确候选值（比例、风格、类型）就给 options（2–5 条）；开放式信息给空数组。
6. 只输出 JSON，不要别的文字：
{"questions":[{"slotId":"promo_text","label":"主标题","question":"主图上写什么主标题？（不超过 12 字，例如「可可夹心饼干」）","options":[]}]}`;

/** 规则兜底：必填、非图片、还没值的槽位（最多 3 个） */
export function fallbackSlotQuestions(
  skill: SkillSpec,
  values: Record<string, SlotValue>,
  max = 3,
): SlotQuestion[] {
  const out: SlotQuestion[] = [];
  for (const slot of skill.slots) {
    if (out.length >= max) break;
    if (slot.type === "image" || slot.type === "images" || slot.type === "model") continue;
    if (!slot.required) continue;
    // 注意：默认值可能是 null（`defaultSlotValues` 会给没默认的槽位写 null），
    // 不能拿 `!== undefined` 当「已填」，否则每题都被当成填好了、一句都不问
    if (!isEmptySlot(values[slot.id])) continue;
    const example = slot.placeholder ? `（例如：${slot.placeholder}）` : "";
    out.push({
      slotId: slot.id,
      label: slot.label,
      question: `${slot.label}要怎么填？${example}`,
      options: (slot.options ?? []).map((o) => o.label).slice(0, 5),
    });
  }
  return out;
}

/** 宽松解析：容忍围栏 / 脏文本；槽位必须存在、没填过、问答不重复 */
export function parseSlotQuestions(raw: string, skill: SkillSpec, max = 3): SlotQuestion[] {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let obj: unknown = null;
  try {
    obj = JSON.parse(raw.slice(start, end + 1)) as unknown;
  } catch {
    return [];
  }
  const list = obj && typeof obj === "object" ? (obj as { questions?: unknown }).questions : null;
  if (!Array.isArray(list)) return [];
  const out: SlotQuestion[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (out.length >= max) break;
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const slotId = typeof rec.slotId === "string" ? rec.slotId.trim() : "";
    const slot = skill.slots.find((s) => s.id === slotId);
    if (!slot || seen.has(slotId)) continue;
    if (slot.type === "image" || slot.type === "images" || slot.type === "model") continue;
    const question = typeof rec.question === "string" ? rec.question.trim() : "";
    if (!question) continue;
    const options = Array.isArray(rec.options)
      ? rec.options.filter((x): x is string => typeof x === "string").slice(0, 5)
      : [];
    seen.add(slotId);
    out.push({
      slotId,
      label: typeof rec.label === "string" && rec.label.trim() ? rec.label.trim().slice(0, 12) : slot.label,
      question: question.slice(0, 80),
      options,
    });
  }
  return out;
}

/** 出「还缺什么」的问题清单；模型不可用 / 失败就退回规则，永不返回 null */
export async function planSlotQuestions(input: SlotInterviewInput): Promise<SlotQuestion[]> {
  const max = input.max ?? 3;
  const fallback = fallbackSlotQuestions(input.skill, input.values, max);
  const pi = registry.getModelProvider("pi");
  const model = pickLlmModel(input.llmModelId ?? null);
  if (!pi?.complete || !model) return fallback;

  const slotLines = input.skill.slots
    .map((s) => {
      const filled = !isEmptySlot(input.values[s.id]);
      const options = (s.options ?? []).map((o) => o.label).join(" / ");
      const bits = [s.id, s.label, s.type, s.required ? "必填" : "可选"];
      if (options) bits.push(`候选：${options}`);
      if (s.placeholder) bits.push(`示例：${s.placeholder}`);
      bits.push(filled ? "已填" : "未填");
      return `- ${bits.join("，")}`;
    })
    .join("\n");

  const spec = (input.skill.promptSpec ?? "").trim();
  const userPrompt = [
    `技能包：${input.skill.name}`,
    spec ? `规范（决定这张图要什么）：\n${spec}` : "",
    `槽位表：\n${slotLines}`,
    `用户需求：${input.text || "（只 @ 了技能包，没有额外文字）"}`,
    `最多问 ${max} 个问题，请列出还缺什么。`,
  ]
    .filter(Boolean)
    .join("\n\n");

  try {
    const out = await pi.complete({
      modelId: model.id,
      system: SYSTEM,
      prompt: [{ type: "text", text: userPrompt }],
      toolId: "skill-slot-interview",
      effort: input.effort,
    });
    const parsed = parseSlotQuestions(out.text, input.skill, max);
    return parsed.length > 0 ? parsed : fallback;
  } catch {
    // 问不出来也要能出图：退回规则（必填项）
    return fallback;
  }
}
