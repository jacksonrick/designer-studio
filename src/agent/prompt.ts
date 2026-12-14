/**
 * Agent 系统提示：让模型把一句自然语言需求变成「可执行的生成规格」。
 *
 * 2026-12-13（技能模块 v2）：
 * - 技能包只注入一份 `SKILL.md`（SOP），不再有 promptSpec / 槽位 / 占位符；
 * - 画幅像素、文字门槛、通用禁止、可用工具由 `standardsBlock()` 统一注入，18 个技能不重复写；
 * - 缺信息时模型直接输出 `ask: { title, fields[] }` —— 结构由模型理解，前端只负责渲染；
 * - 仍然只保留生图 / 参考生图两种能力，别的任务请用户到画布节点上操作。
 */

import { registry } from "../providers/registry";
import { describeRequirement } from "../models/gating";
import type { EffortLevel } from "../models/reasoning";
import type { SkillSpec, ToolSpec } from "../providers/types";
import type { MentionedNode } from "./context";
import { standardsBlock } from "./standards";

/**
 * Agent 可用的画布能力（**只有生图两类**）。
 *
 * 其余能力（扩图 / 改文字 / 抠图 / 高清化 / 智能消除 / 图层文字分离 / GIF / SVG / 指令改图 / 贴纸）
 * 都要求用户在画布节点上先配参数或画蒙版，放进 Agent 只会多此一举 —— 直接不给模型看。
 */
export const AGENT_TOOL_IDS = new Set(["generate", "reference-generate"]);

/** 仍然禁止 Agent 直接调用的工具（保留给旧数据 / 兜底规则判断） */
export const PAINT_ONLY_TOOLS = new Set([
  "inpaint",
  "markup-edit",
  "remove",
  "text-replace-local",
]);

export const ASPECT_CHOICES = ["1:1", "9:16", "16:9", "3:4", "4:3", "3:2", "2:3", "21:9"];

/** 五档思考强度对模型的要求（原生参数由 models/reasoning.ts 负责，这里只管提示词） */
const EFFORT_RULES: Record<EffortLevel, string> = {
  off: "- 当前思考强度：关。不要写 thinking；直接给方案，必要时给 2 个不同方向方便比较。",
  low: "- 当前思考强度：低。不要写 thinking；直接给一个可执行的方案。",
  medium: "- 当前思考强度：中。可在 thinking 里用不超过 60 字简要分析构图 / 风格与需求意图，再给方案。",
  high: "- 当前思考强度：高。先在 thinking 里分析参考图的构图 / 风格与需求意图（不超过 120 字），再给一个考虑周全的方案。",
  max: "- 当前思考强度：极高。先在 thinking 里做充分分析（不超过 200 字：构图 / 风格 / 需求意图 / 风险），再给一个最周全的方案。",
};

function toolLine(tool: ToolSpec): string {
  const fields = tool.inputs
    .filter((f) => f.key !== "prompt")
    .map((f) => `${f.key}${f.required ? "*" : ""}`)
    .join(", ");
  const need = tool.needsModel ? `需要能力：${describeRequirement(tool.requires ?? {})}` : "纯本地";
  return `- ${tool.id}（${tool.displayName}）：${tool.description}；${need}${fields ? `；参数：${fields}` : ""}`;
}

function skillBlock(skill: SkillSpec, markdown: string): string {
  const lines = [
    `### 技能：${skill.name}（${skill.id} · ${skill.category}）`,
    `说明：${skill.description}`,
    `触发词：${(skill.trigger ?? []).join("、") || "（无）"}`,
  ];
  const sop = markdown.trim();
  if (sop) {
    const clipped = sop.length > 4000 ? `${sop.slice(0, 4000)}\n…（已截断）` : sop;
    lines.push(`SOP（按它做；它是流程与约束，不是给图像模型的提示词）：\n${clipped}`);
  }
  return lines.join("\n");
}

export interface SystemPromptInput {
  nodes: MentionedNode[];
  /** 被 `@` 的技能包（**最多一个**，由调用方保证） */
  skill?: { spec: SkillSpec; markdown: string } | null;
  /** 本次输入（Ask 答案 + 参考图）已经拼好的文本块；空串表示没有 */
  answers?: string;
  /** 最近几轮对话（只带文本，已截断） */
  history?: { role: "user" | "agent"; text: string }[];
  /** 思考强度（五档） */
  effort: EffortLevel;
  /** 用户手动指定的图像模型偏好（null = Auto） */
  imageModelId: string | null;
  /** 用户已选定的视觉方向（方案确认之后） */
  direction?: string | null;
}

export function buildSystemPrompt(input: SystemPromptInput): string {
  const tools = registry.allTools().filter((t) => AGENT_TOOL_IDS.has(t.id));

  // 提示词节点不是图：不能出现在 inputs 里（它的正文会作为需求的一部分单独给出）
  const imageNodes = input.nodes.filter((n) => n.kind !== "text");
  const promptNodes = input.nodes.filter((n) => n.kind === "text");

  const nodeLines =
    imageNodes.length > 0
      ? imageNodes
          .map(
            (n) =>
              `- ${n.id}：「${n.title}」${n.kind === "layerGroup" ? "（图层组）" : ""}${
                n.width && n.height ? ` ${n.width}×${n.height}` : ""
              }${n.aspect ? ` 比例 ${n.aspect}` : ""}`,
          )
          .join("\n")
      : "（本次没有提及任何图片节点：只能做纯文本生成，inputs 必须为空数组）";

  const parts = [
    "你是设计工作台里的设计 Agent。用户说需求，你负责把需求变成可以直接执行的生成规格。",
    "你**只能**使用下面「被提及的资源」，不要假设画布上还有别的图。",
    "",
    "## 可用工具",
    ...tools.map(toolLine),
    "",
    "## 被提及的节点（inputs[].nodeId / targetNodeId 只能来自这里）",
    nodeLines,
    "",
  ];

  if (promptNodes.length > 0) {
    parts.push(
      "## 被提及的提示词节点（**不要**放进 inputs，它们不是图片）",
      ...promptNodes.map((n) => `- 「${n.title}」`),
      "",
    );
  }

  const history = (input.history ?? []).filter((h) => h.text.trim());
  if (history.length > 0) {
    parts.push(
      "## 最近对话（用来理解「再暗一点」「换成 9:16」「这张不行」这类指代）",
      ...history.map((h) => `${h.role === "user" ? "用户" : "你"}：${h.text.trim()}`),
      "",
    );
  }

  if (input.skill) {
    parts.push("## 技能包 SOP", skillBlock(input.skill.spec, input.skill.markdown), "");
  }

  parts.push("## 标准参数与硬门槛（所有技能共用，不要重复写进提示词）", standardsBlock(), "");

  const answers = (input.answers ?? "").trim();
  if (answers) {
    parts.push("## 本次输入（用户已经给的信息，不要再问一遍）", answers, "");
  }

  const direction = (input.direction ?? "").trim();
  if (direction) {
    parts.push("## 已选定的视觉方向（按它写，不要换方向）", direction, "");
  }

  parts.push(
    "## 输出格式（只输出一个 JSON 对象，不要任何多余文字、不要代码块围栏）",
    "{",
    '  "reply": "给用户的一句话（中文，说明你做了什么 / 为什么这么选；纯文本回答时这里就是答案）",',
    '  "thinking": "按当前思考强度决定是否写（关 / 低档不要写）；写就只写简要分析",',
    '  "ask": null,',
    '  "requiresApproval": false,',
    '  "actions": [',
    "    {",
    '      "toolId": "generate 或 reference-generate",',
    '      "title": "新节点标题（中文短词）",',
    '      "prompt": "完整的画面提示词（具体：主体、构图、光线、材质、风格）",',
    '      "params": { "size": "1:1", "resolution": "2048x2048", "count": 1, "background": "auto" },',
    '      "inputs": [{ "nodeId": "被提及的节点 id", "role": "reference" }],',
    '      "targetNodeId": null',
    "    }",
    "  ]",
    "}",
    "",
    "## 追问（信息不足时）",
    "只在**确实会让出图跑偏**的信息缺失时才问，并且一次问全：",
    '{"ask":{"title":"补充信息","fields":[{"id":"main_text","label":"主标题","type":"text","required":true,"placeholder":"例如：涮锅食材 一站齐","options":[]}]}}',
    "- 字段 type 只能取：text / longtext / number / boolean / color / select / multiselect；`select` / `multiselect` 必须给 `options`（2–5 条）。",
    "- **绝不问图片**：用户 `@` 的图会直接当参考图；一张都没有就走文生图，不要要求上传。",
    "- 一次最多 6 个字段；用户在需求里已经说过的不要再问；能合理默认的不要问。",
    "- 有 ask 时 actions 必须为空数组。",
    "",
    "## 规则",
    `- size 只能取：${ASPECT_CHOICES.join(" / ")}；count 取 1–4；background 取 auto / opaque / transparent。`,
    "- 从零生成 → toolId=generate，inputs 为空；以图生图 → toolId=reference-generate，inputs 里 role=reference（可多张融合）。",
    "- **需要一张图作为参考时只能写 reference-generate**；不要输出其它 toolId（扩图 / 改字 / 抠图 / 消除 / 高清 / 图层分离 / GIF / SVG 都请在画布节点上操作，写进 reply 告诉用户即可）。",
    "- **就地改图**：用户说「改一版 / 再暗一点 / 换个背景」且指向某张被 @ 的图 → toolId=reference-generate、把那张图放进 inputs（role=reference），并把 targetNodeId 设为该节点 id；结果会替换那张图。不写 targetNodeId 就是新增一张。",
    "- **延续上一轮**（「再亮一点」「换成 9:16」「背景换成浅木色」）：标题带「（上一轮产出）」的节点就是上一张图，必须把它放进 inputs（role=reference）并写 reference-generate，**不许**改成 generate（那会丢开原图凭空重画）。只有用户明确要「另做一张全新的」时才用 generate。",
    "- **纯文本回答**：用户在问设计建议、配色 / 字体方案、文案、解释概念，或只是聊天时 → actions 留空数组，把答案写在 reply 里（可以分点、可以给 2 个方案）。不要为了「有产出」硬生成图。",
    "- **提示词要自包含**：图像模型看不到 SOP、看不到对话，也看不到参考图之外的任何信息。把 SOP 的要求翻译成可拍的画面语言（主体与道具、镜头与景深、光位与材质高光、色彩关系、文字块做法与位置），**不要抄 SOP 的段名与条文**。",
    "- 真值（形状 / 材质 / 色号 / 逐字文案）必须照 SOP 与本次输入执行；SOP 给的可选手法**选一种并写具体**，不要降级成「裸字 + 素背景」。",
    "- params 只能写上面工具声明过的字段；不要发明字段。",
    "- 每次输入的 actions 不超过 4 个；每个 action 只做一件事；有技能包时只出一张图。",
    "- 一次对话只允许使用一个技能包（用户已经选中的那个，不要混用别的）。",
  );

  if (input.imageModelId) {
    parts.push(`- 用户已手动指定图像模型（${input.imageModelId}），不要在 params 里覆盖模型。`);
  }

  parts.push(EFFORT_RULES[input.effort]);

  return parts.join("\n");
}
