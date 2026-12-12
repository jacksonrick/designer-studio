/**
 * 提示词节点（type=text）的模型生成。
 *
 * 提示词节点有两个用途：
 * 1. **让模型帮你写提示词**：给它一句需求（+ 可选参考图），模型产出可直接用的画面提示词；
 * 2. **被其它节点引用**：连线到图片节点后，它的正文会拼进那个节点的提示词。
 *
 * 这里只负责第 1 条；第 2 条在 `runJob` / `NodeInspector` 里拼接。
 */

import { registry } from "../providers/registry";
import { pickLlmModel } from "../agent/intent";
import { loadThumbnails } from "../agent/context";
import { useCanvasStore } from "../store/canvas";
import { useSettingsStore } from "../store/settings";
import { DEFAULT_EFFORT, type EffortLevel } from "../models/reasoning";

const SYSTEM = `你是一位资深的视觉提示词工程师，服务于一个 AI 图像生成工作台。

任务：把用户的「需求」改写成一段可以直接喂给图像模型的中文提示词。

要求：
- 只输出提示词正文，不要标题、解释、引号或 Markdown；
- 依次覆盖：主体与动作 → 环境与光线 → 构图与镜头 → 材质与细节 → 风格与色调；
- 保留用户明确指定的要素（品牌名、文字内容、比例、颜色），不要擅自替换；
- 用户需求里没有的信息不要凭空添加具体品牌、人物姓名或价格；
- 长度 60–220 字，句子连贯，不要写成关键词堆砌。`;

export interface GeneratePromptInput {
  /** 提示词节点 id */
  nodeId: string;
  /** 用户写的一句话需求 */
  instruction: string;
  /** 指定语言模型；null = 自动（先看「设置 → 默认模型」的 LLM 默认模型） */
  llmModelId?: string | null;
  /** 思考强度（五档）；缺省 = 中 */
  effort?: EffortLevel;
  signal?: AbortSignal;
  /** 流式回调：模型每写一段就回调（用于在节点上逐字显示） */
  onDelta?: (delta: string) => void;
}

export interface GeneratePromptResult {
  ok: boolean;
  text: string;
  message: string;
  modelName?: string;
}

/** 节点连进来的图片节点 id（作为写提示词的参考） */
export function referenceNodeIds(nodeId: string): string[] {
  const { nodes, edges } = useCanvasStore.getState();
  const ids = edges.filter((e) => e.target === nodeId).map((e) => e.source);
  return nodes
    .filter((n) => ids.includes(n.id) && (n.type === "image" || n.type === "layerGroup"))
    .map((n) => n.id);
}

export async function generatePromptText(
  input: GeneratePromptInput,
): Promise<GeneratePromptResult> {
  const instruction = input.instruction.trim();
  if (!instruction) {
    return { ok: false, text: "", message: "先写一句需求，模型才知道要写什么" };
  }

  const model = pickLlmModel(
    input.llmModelId ?? useSettingsStore.getState().defaultLlmModelId,
  );
  const pi = registry.getModelProvider("pi");
  if (!model || !pi?.complete) {
    return {
      ok: false,
      text: "",
      message: "没有可用的语言模型：到「设置 → 密钥」接入后重试",
    };
  }

  const nodes = useCanvasStore.getState().nodes;
  const refIds = referenceNodeIds(input.nodeId);
  const { thumbnails } = model.supportsVision
    ? await loadThumbnails(nodes, refIds)
    : { thumbnails: [] };

  const parts: (
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  )[] = [{ type: "text", text: `需求：${instruction}` }];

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
      system: SYSTEM,
      prompt: parts,
      toolId: "prompt-node",
      effort: input.effort ?? DEFAULT_EFFORT,
      signal: input.signal,
    };
    const out =
      pi.completeStream && input.onDelta
        ? await pi.completeStream(invoke, input.onDelta)
        : await pi.complete(invoke);
    const text = out.text.trim();
    if (!text) return { ok: false, text: "", message: "模型没有返回内容" };
    return { ok: true, text, message: `已由 ${out.modelName} 写好提示词`, modelName: out.modelName };
  } catch (e) {
    return {
      ok: false,
      text: "",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}
