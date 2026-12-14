/**
 * 三个 Provider 契约（架构扩展点）。
 *
 * - ModelProvider：接入 LLM / 图像模型 / 本地模型
 * - ToolProvider ：提供工具（AI / 本地 AI / 图像处理）
 * - SkillProvider：提供技能包
 *
 * 约定：
 * - Provider 之间不得互相直接依赖，跨 Provider 的能力解析统一走 registry；
 * - 能力门控统一走 models/gating.ts，Provider 不得自行绕过；
 * - 新增 Provider 只需实现契约 + 注册，不改调用方。
 */

import type { ImageModelSpec, LlmApi, LlmModelSpec } from "../models/catalog";
import type { FeatureRequirement } from "../models/gating";
import type { EffortLevel } from "../models/reasoning";
import type { AssetRole } from "./model/image/types";

/** 语言模型规格与协议定义在 models/catalog.ts（与 catalog JSON 同源），此处仅做再导出 */
export type { LlmApi, LlmModelSpec };
export type { AssetRole };

export type ProviderKind = "model" | "tool" | "skill";

export interface ProviderBase {
  readonly id: string;
  readonly kind: ProviderKind;
  readonly version: string;
  readonly displayName: string;
  /** 自述能力，用于冲突检测与 UI 展示 */
  readonly capabilities: readonly string[];
}

/* ============================================================
   ModelProvider
   ============================================================ */

export interface ModelInvokeInput {
  modelId: string;
  prompt: string;
  params?: Record<string, string | number>;
  /** 输入资产（内容寻址 hash）：参考图 / 首图 / 标注层 */
  inputAssets?: string[];
  /** 与 inputAssets 一一对应的角色；缺省全部按 reference 处理 */
  roles?: AssetRole[];
  /** 触发本次调用的工具 id（写入用量记录） */
  toolId?: string;
  signal?: AbortSignal;
}

export interface ModelInvokeOutput {
  /** 输出资产 hash 列表 */
  outputAssets: string[];
  mime: string;
  /** 预估费用（元）；本地模型为 0 */
  costCny: number;
  elapsedMs: number;
  note?: string;
  /**
   * 图层拆分结果（Seedream `layer_decomposition`）：底图 + 多个透明图层。
   * `assetHash` 与 `outputAssets` 一一对应；`isBase` 标记底图。
   */
  layers?: {
    assetHash: string;
    mime: string;
    zIndex: number;
    isBase: boolean;
    name?: string;
    description?: string;
    /** 输出底图坐标系中的边界框 `[left, top, right, bottom]` */
    box?: [number, number, number, number];
    size?: string;
    /** 文字图层的富文本 OCR（Seedream 5.5） */
    textRecognition?: unknown;
  }[];
}

/** 语言模型补全输入 */
export interface LlmInvokeInput {
  modelId: string;
  system?: string;
  /** 纯文本，或「文本 + 图片」的多模态内容（vision 模型才能带图） */
  prompt: string | LlmPromptPart[];
  /** 触发本次调用的用途（写入用量记录），如 agent-intent */
  toolId?: string;
  /** 思考强度（五档：极高 / 高 / 中 / 低 / 关）；缺省 = 中。按供应商映射成原生参数 */
  effort?: EffortLevel;
  signal?: AbortSignal;
}

export type LlmPromptPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface LlmInvokeOutput {
  text: string;
  costCny: number;
  elapsedMs: number;
  modelName: string;
  /** 本次调用的 token 用量（用于写入 usage 记录） */
  inputTokens: number;
  outputTokens: number;
}

export interface ModelProvider extends ProviderBase {
  readonly kind: "model";
  listImageModels(): ImageModelSpec[];
  listLlmModels(): LlmModelSpec[];
  /** 是否就绪（密钥 / 模型文件 / 网络） */
  isAvailable(): boolean;
  unavailableReason(): string | null;
  invoke(input: ModelInvokeInput): Promise<ModelInvokeOutput>;
  /** 语言模型补全（可选实现；pi-ai 提供真实调用） */
  complete?(input: LlmInvokeInput): Promise<LlmInvokeOutput>;
  /** 语言模型流式补全：`onDelta` 每收到一段文本就回调一次 */
  completeStream?(
    input: LlmInvokeInput,
    onDelta: (delta: string) => void,
  ): Promise<LlmInvokeOutput>;
}

/* ============================================================
   ToolProvider
   ============================================================ */

export type ToolCategory = "ai" | "local-ai" | "image-ops";

export type ToolInputType =
  | "text"
  | "longtext"
  | "number"
  | "select"
  | "boolean"
  | "asset"
  | "assets"
  | "size";

export interface ToolInputField {
  key: string;
  label: string;
  type: ToolInputType;
  required?: boolean;
  placeholder?: string;
  hint?: string;
  options?: { label: string; value: string }[];
  min?: number;
  max?: number;
  step?: number;
  default?: string | number | boolean;
}

export interface ToolSpec {
  id: string;
  displayName: string;
  category: ToolCategory;
  description: string;
  /** 能力要求；缺省表示不依赖模型能力（纯本地工具） */
  requires?: FeatureRequirement;
  inputs: ToolInputField[];
  /** 是否需要先选定模型 */
  needsModel: boolean;
  /** 是否消耗云额度 */
  billable: boolean;
  /** 能力边界提示（如 GIF 的限制） */
  boundaryNote?: string;
}

export interface ToolExecutionContext {
  modelId?: string;
  signal?: AbortSignal;
  onProgress?: (p: { step: string; percent: number }) => void;
}

export interface ToolResult {
  ok: boolean;
  outputAssets: string[];
  message: string;
  costCny: number;
  elapsedMs: number;
  /** 输出资产的主 mime（画布节点显示用） */
  mime?: string;
  /** 图层拆分结果：底图 + 多个透明图层（画布据此建图层组） */
  layers?: ModelInvokeOutput["layers"];
}

export interface ToolProvider extends ProviderBase {
  readonly kind: "tool";
  listTools(): ToolSpec[];
  getTool(id: string): ToolSpec | undefined;
  execute(
    toolId: string,
    input: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolResult>;
}

/* ============================================================
   SkillProvider
   ============================================================ */

/**
 * 技能包声明：**只有 5 个字段**（2026-12-13 用户要求，别再加回来）。
 *
 * 内容（SOP / 标准参数 / 工具用法 / 追问指引 / 禁止）全部写在 `SKILL.md` 里，
 * 由系统提示注入；不再有 `slots` / `promptSpec` / `negative`，也不再有 `{{占位符}}`。
 */
export interface SkillSpec {
  id: string;
  name: string;
  /** 分类：电子商务 / 品牌视觉 / 社交媒体 / 创意风格 / 其它 */
  category: string;
  description: string;
  /** 触发词：用户说这些话就归到这个技能包（不必每次在输入框里选中） */
  trigger: string[];
}

/** Ask 回收的自由答案：字段 id → 文本 / 多选值 */
export type SkillAnswers = Record<string, string | string[]>;

export interface SkillProvider extends ProviderBase {
  readonly kind: "skill";
  listSkills(): SkillSpec[];
  loadSkill(id: string): Promise<SkillSpec | null>;
}

/* ============================================================
   汇总
   ============================================================ */

export type AnyProvider = ModelProvider | ToolProvider | SkillProvider;

export const TOOL_CATEGORY_LABEL: Record<ToolCategory, string> = {
  ai: "AI 工具",
  "local-ai": "本地 AI 工具",
  "image-ops": "图像处理工具集",
};
