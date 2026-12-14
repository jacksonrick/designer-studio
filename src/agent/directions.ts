/**
 * 方案确认：在动手出图之前，先给 2–3 套**视觉方向**让用户选。
 *
 * 为什么要有这一步（2026-12-11 用户反馈，对标 Lovart）：
 * 一次性直接出图，模型只能按规范套一个安全但平庸的版式；先出方向 → 用户选 → 再写终稿，
 * 才能做到「同一张主图有暖木下午茶 / 冷调实验室 / 极简纯白」这种真正的分岔，
 * 也避免用户在错的风格上反复改。
 *
 * 纯调用 + 宽松解析，任何失败都返回 null（调用方退回「直接生成」，绝不卡流程）。
 */

import { registry } from "../providers/registry";
import { pickLlmModel } from "./intent";
import { skillMarkdownOf } from "../skills/userSkills";
import { answersBlock } from "./standards";
import type { SkillAnswers, SkillSpec } from "../providers/types";
import type { EffortLevel } from "../models/reasoning";

export interface SkillDirection {
  /** 方向名（4–8 字，能当标签用） */
  name: string;
  /** 一句话说清这套方向的气质 */
  summary: string;
  /** 具体做法：场景 / 道具 / 光线 / 色号的差异点（给用户看的第二行） */
  treatment: string;
}

export interface DirectionInput {
  skill: SkillSpec;
  answers?: SkillAnswers;
  answerLabels?: Record<string, string>;
  text: string;
  effort: EffortLevel;
  llmModelId?: string | null;
  signal?: AbortSignal;
}

const SYSTEM = `你是资深商业视觉创意总监。用户已经填好一个技能包的参数，你要在动手出图之前，先给出 3 套**明显不同、都能直接落地**的视觉方向。

要求：
1. 三套必须在三件事上有真实差异，不是换几个形容词：
   - **商业力度**：大促转化（高饱和 / 强对比 / 促销缎带 / 丰盛堆叠）↔ 品质日常（高调柔光 / 浅色底 / 精品陈列 / 大留白）；
   - **视觉钩子**：丰盛堆叠 / 悬浮腾空 / 使用场景 / 剖面切开（各选不同的一种）；
   - **文字块做法**：缎带横幅 / 立体艺术字 / 渐变色条（各选不同的一种）。
2. 每套都要在当前技能包规范内落地：画幅与像素、逐字文案、商品真值锚点、禁止项不许违反。
3. 三套的「气质」要真的拉开（例如：暖木丰盛 / 冷白极简 / 深色高级），不要三套都是暖白底。
4. 方向名 4–8 个汉字；summary 一句话（≤30 字，写清「力度 + 钩子」）；treatment ≤90 字，必须写全四件事：场景与道具、光位与材质、主色色号、文字块怎么做。
5. 只输出 JSON，不要别的文字：
{"directions":[{"name":"暖木丰盛","summary":"大促档，丰盛堆叠 + 缎带压字，一眼看到划算","treatment":"暖木桌面 + 竹篮围合三层堆叠；侧逆窗光带热气；主色 #C8321E 与 #F2E8D8；主标题压弧形缎带、价格做吊牌"}]}`;

function extractJson(raw: string): unknown {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
}

function cleanName(raw: string): string {
  return raw.replace(/^[「"'“*\s]+|[」"'”*\s]+$/g, "").trim().slice(0, 12);
}

/**
 * 宽松兜底：模型没按 JSON 输出、而是写成「1. 方向名 —— 一句话做法」这种列表时也能收。
 * （Lovart 的确认卡本质就是一串带做法的方向名，格式不必苛刻）
 */
export function parseDirectionLines(raw: string): SkillDirection[] {
  const out: SkillDirection[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim().replace(/^[-*•]\s*/, "");
    const m = /^(?:方向\s*)?([ABCabc1-3])[.、:：)）]\s*(.+)$/.exec(text);
    if (!m) continue;
    const rest = (m[2] ?? "").trim();
    if (!rest) continue;
    const cut = rest.search(/——|—|：|:/);
    const name = cleanName(cut > 0 ? rest.slice(0, cut) : rest.slice(0, 12));
    const details = (cut > 0 ? rest.slice(cut + 1).replace(/^[—：:\s]+/, "") : "").trim();
    if (!name) continue;
    out.push({
      name,
      summary: details.slice(0, 40),
      treatment: (details || rest).slice(0, 120),
    });
    if (out.length >= 3) break;
  }
  return out.length >= 2 ? out : [];
}

export function parseDirections(raw: string): SkillDirection[] {
  const obj = extractJson(raw);
  const list = obj && typeof obj === "object" ? (obj as { directions?: unknown }).directions : null;
  if (Array.isArray(list)) {
    const out: SkillDirection[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === "string" ? cleanName(rec.name) : "";
      if (!name) continue;
      const summary = typeof rec.summary === "string" ? rec.summary.trim().slice(0, 40) : "";
      const treatment =
        typeof rec.treatment === "string" ? rec.treatment.trim().slice(0, 120) : summary;
      out.push({ name, summary, treatment });
      if (out.length >= 3) break;
    }
    // 少于两套等于没给方向：调用方据此退回「直接生成」
    if (out.length >= 2) return out;
  }
  return parseDirectionLines(raw);
}

export type DirectionResult =
  | { ok: true; directions: SkillDirection[]; modelName: string }
  | { ok: false; error: string };

/**
 * 出三套方向。**每种失败都带原因**（2026-12-11 用户反馈「说给三套方向却没给」）：
 * 静默退回直接生成，用户只看到一句空承诺，比报错还糟。
 */
export async function proposeDirections(input: DirectionInput): Promise<DirectionResult> {
  const pi = registry.getModelProvider("pi");
  const model = pickLlmModel(input.llmModelId ?? null);
  if (!pi?.complete) return { ok: false, error: "没有可用的语言模型通道" };
  if (!model) {
    const picked = (input.llmModelId ?? "").trim();
    return {
      ok: false,
      error: picked
        ? `你选的模型「${picked}」不可用（没配密钥，或供应商已停用）`
        : "还没有可用的语言模型（对话左下角选一个、并在设置里配好密钥）",
    };
  }
  const label = model.displayName || model.modelCode;

  const sop = skillMarkdownOf(input.skill.id).trim();
  const answers = answersBlock(input.answers ?? {}, input.answerLabels ?? {});
  const userPrompt = [
    `技能：${input.skill.name}（${input.skill.category}）`,
    sop ? `SOP（必须遵守）：\n${sop}` : "",
    answers ? `本次输入：\n${answers}` : "",
    `用户需求：${input.text || "（没有额外文字，按技能默认意图）"}`,
    "请给出 3 套差异明显的视觉方向。",
  ]
    .filter(Boolean)
    .join("\n\n");

  // 出方向最多等 60 秒：规范本身很长，读规范再想三套方向本来就要时间；
  // 超时也必须落回「直接生成」，不能把「开始生成」永远挂住。
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  const onAbort = () => controller.abort();
  input.signal?.addEventListener("abort", onAbort);

  try {
    const request = pi.complete({
      modelId: model.id,
      system: SYSTEM,
      prompt: [{ type: "text", text: userPrompt }],
      toolId: "skill-directions",
      effort: input.effort,
      signal: controller.signal,
    });
    request.catch(() => undefined);
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("方向生成超时（60 秒）")), 60_000),
    );
    const out = await Promise.race([request, timeout]);
    const directions = parseDirections(out.text);
    if (directions.length < 2) {
      return { ok: false, error: `${label} 这次没按格式给出方向（只拿到一段没法用的文本）` };
    }
    return { ok: true, directions, modelName: out.modelName };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg.includes("超时") ? `${label} ${msg}` : `${label} 调用失败：${msg}` };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
  }
}
