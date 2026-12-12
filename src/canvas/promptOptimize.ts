/**
 * 节点参数面板里的「提示词优化」。
 *
 * 用户已经写好提示词（或只写了一句需求）时，点「优化」让语言模型重写一版更完整、可直接出图的提示词；
 * 结果**单独显示**在面板里，用户点「替换」才写回节点的提示词（不点就什么也不改）。
 *
 * 几条硬约束（2026-12-11 用户要求）：
 * - 执行模型**不给用户选**：跟「设置 → 默认模型」的 LLM 默认模型（`defaultLlmModelId`）；
 * - 只读节点当前提示词 + 连入的参考图（vision 模型才带图），不写节点数据、不压撤销栈；
 * - 不改用户明确写出的品牌名 / 文字内容 / 颜色 / 比例，只补结构与具体视觉动作。
 */

import { registry } from "../providers/registry";
import { pickLlmModel } from "../agent/intent";
import { loadThumbnails } from "../agent/context";
import { useCanvasStore } from "../store/canvas";
import { useSettingsStore } from "../store/settings";
import { DEFAULT_EFFORT, type EffortLevel } from "../models/reasoning";

const SYSTEM = `你是一位资深视觉提示词工程师，服务于一个 AI 图像生成工作台。

任务：把用户「已经写好的提示词或一句需求」重写成一版更完整、可以直接出图的中文提示词。

要求：
- 保留用户明确写出的要素：品牌名、画面文字、颜色 / 色号、比例、数量、风格取向，一个都不能替换或删除；
- 原句只是需求（例如「做个咖啡海报」）就补全成完整提示词；原句已经是提示词就润色、补细节、删掉空话；
- 结构依次覆盖：主体与动作 → 构图与镜头 → 环境与光线 → 材质与细节 → 风格与色调；
- 把「高级感 / 好看 / 大气 / 有质感」这类空话换成具体视觉做法（例如「留白 40%、单一侧光、低饱和暖调」）；
- 不添加原句里没有的品牌、人物姓名、价格、促销文案；
- 只输出提示词正文：不要标题、解释、引号、Markdown、编号或前缀。

长度 60–220 字，一段连贯的中文。`;

export interface OptimizePromptInput {
  /** 目标节点 id（读它的连入图片作为参考） */
  nodeId: string;
  /** 节点上现在的提示词（可能只是一句需求） */
  current: string;
  /** 任务名（如「文生图」「参考生图」），只用于给模型一点上下文 */
  taskName?: string;
  effort?: EffortLevel;
  signal?: AbortSignal;
}

export interface OptimizePromptResult {
  ok: boolean;
  text: string;
  message: string;
  modelName?: string;
}

/** 去掉模型偶尔带出来的代码块 / 引号 / 「提示词：」前缀 */
export function cleanOptimized(text: string): string {
  let out = text.trim();
  out = out.replace(/^```[a-z]*\n?/i, "").replace(/```$/, "").trim();
  out = out.replace(/^(提示词|优化后的提示词|Prompt)\s*[:：]\s*/i, "");
  if (out.length > 1) {
    const first = out[0];
    const last = out[out.length - 1];
    if ((first === "「" && last === "」") || (first === "“" && last === "”")) {
      out = out.slice(1, -1).trim();
    }
  }
  return out;
}

/** 节点连进来的图片节点 id（参考图，vision 模型才用） */
function referenceIds(nodeId: string): string[] {
  const { nodes, edges } = useCanvasStore.getState();
  const ids = edges.filter((e) => e.target === nodeId).map((e) => e.source);
  return nodes
    .filter((n) => ids.includes(n.id) && (n.type === "image" || n.type === "layerGroup"))
    .map((n) => n.id);
}

export async function optimizeNodePrompt(
  input: OptimizePromptInput,
): Promise<OptimizePromptResult> {
  const current = input.current.trim();
  if (!current) {
    return { ok: false, text: "", message: "先写一段提示词或需求，再点优化" };
  }

  const model = pickLlmModel(useSettingsStore.getState().defaultLlmModelId);
  const pi = registry.getModelProvider("pi");
  if (!model || !pi?.complete) {
    return { ok: false, text: "", message: "没有可用的语言模型：到「设置 → 密钥」接入后重试" };
  }

  const nodes = useCanvasStore.getState().nodes;
  const refIds = referenceIds(input.nodeId);
  const { thumbnails } = model.supportsVision
    ? await loadThumbnails(nodes, refIds)
    : { thumbnails: [] };

  const parts: (
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  )[] = [
    {
      type: "text",
      text: `任务：${input.taskName || "文生图"}\n现有提示词 / 需求：\n${current}`,
    },
  ];

  for (const thumb of thumbnails) {
    parts.push({
      type: "text",
      text: `参考图（节点 id=${thumb.nodeId}，已缩小到 ${thumb.width}×${thumb.height}）：`,
    });
    parts.push({ type: "image", data: thumb.data, mimeType: thumb.mimeType });
  }

  try {
    const out = await pi.complete({
      modelId: model.id,
      system: SYSTEM,
      prompt: parts,
      toolId: "prompt-optimize",
      effort: input.effort ?? DEFAULT_EFFORT,
      signal: input.signal,
    });
    const text = cleanOptimized(out.text);
    if (!text) return { ok: false, text: "", message: "模型没有返回内容" };
    return { ok: true, text, message: `已由 ${out.modelName} 优化`, modelName: out.modelName };
  } catch (e) {
    return { ok: false, text: "", message: e instanceof Error ? e.message : String(e) };
  }
}
