/**
 * Agent 系统提示：让模型把一句自然语言需求变成「可执行的生成规格」。
 *
 * 设计约束（2026-12-10 用户口径）：
 * - 模型**只**看到被 `@` 的节点与技能包，不看整张画布；
 * - **只保留生图 / 参考生图两种能力** —— 扩图、改字、抠图、高清化、消除、图层分离、GIF、SVG
 *   一律在画布节点上由用户自己操作，Agent 不再代劳；
 * - 提示词与参数由模型自己写；被 `@` 的技能包给的是**一份可填空的提示词规范**（不是一堆元数据）；
 * - 支持**就地改图**：`targetNodeId` 指向被 `@` 的节点时，结果替换那张图（历史保留）；
 * - 支持**纯文本回答**：回答设计问题、给方案、写文案时 actions 为空数组；
 * - 输出必须是严格 JSON；工具 id、节点 id 会被二次校验，模型的幻觉不会变成指令。
 */

import { registry } from "../providers/registry";
import { describeRequirement } from "../models/gating";
import type { EffortLevel } from "../models/reasoning";
import type { SkillSpec, ToolSpec } from "../providers/types";
import type { MentionedNode } from "./context";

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

function skillBlock(skill: SkillSpec, markdown = ""): string {
  // 技能包只剩四样东西是有用的：叫什么、干什么、什么时候会触发、不许出现什么。
  // 其余（审批门 / 追问清单 / 自检清单 / 流程）已被访谈 + SKILL.md 取代，不再进上下文。
  const lines = [
    `### 技能包 ${skill.id}：${skill.name}（${skill.category}）`,
    `说明：${skill.description}`,
  ];
  const trigger = skill.trigger ?? [];
  if (trigger.length > 0) lines.push(`触发词：${trigger.join("、")}`);
  const negative = skill.negative ?? [];
  if (negative.length > 0) lines.push(`绝对禁止：${negative.join("；")}`);
  // 用户技能包的 SKILL.md：补充流程与注意事项（截断，避免把上下文撑爆）
  const extra = markdown.trim();
  if (extra) {
    const clipped = extra.length > 3000 ? `${extra.slice(0, 3000)}\n…（已截断）` : extra;
    lines.push(`补充说明（SKILL.md）：\n${clipped}`);
  }
  lines.push("提示词规范与本次已收集的信息见下方「技能包提示词基底」——它是硬约束，不许改写色号 / 像素 / 字体规则 / 负面清单。");
  return lines.join("\n");
}

export interface SystemPromptInput {
  nodes: MentionedNode[];
  /** 被 `@` 的技能包（**最多一个**，由调用方保证） */
  skills: SkillSpec[];
  /** 技能包 id → SKILL.md 内容（用户技能包才有） */
  skillMarkdown?: Record<string, string>;
  /** 技能包提示词基底（`composeSkillPrompt` 的产物）；空串表示本次没有技能规范 */
  skillBasePrompt?: string;
  /** 最近几轮对话（只带文本，已截断） */
  history?: { role: "user" | "agent"; text: string }[];
  /** 思考强度（五档） */
  effort: EffortLevel;
  /** 用户手动指定的图像模型偏好（null = Auto） */
  imageModelId: string | null;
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

  if (input.skills.length > 0) {
    parts.push(
      "## 被提及的技能包（按它的流程与约束产出 actions）",
      ...input.skills.map((skill) => skillBlock(skill, input.skillMarkdown?.[skill.id] ?? "")),
      "",
    );
  }

  const base = (input.skillBasePrompt ?? "").trim();
  if (base) {
    parts.push(
      "## 技能包规范（**约束清单**，不是给图像模型的提示词）",
      base,
      "",
      "按它写一条**画面描述**放进 action.prompt：具体、可拍、有镜头语言（构图 / 光位 / 材质高光 / 道具层次 / 文字块做法）。",
      "真值、画幅像素、逐字文案、禁止项必须照它执行；**不要把这些段名、编号、「不许 / 必须」的条文抄进 action.prompt** —— 图像模型读不懂说明书，抄进去只会把画面写僵。",
      "规范给的视觉手法（缎带 / 立体字 / 渐变色条 / 视觉钩子 / 道具层数）要选一种写具体，不要降级成「裸字 + 素背景」。",
      "",
    );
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
    "## 规则",
    `- size 只能取：${ASPECT_CHOICES.join(" / ")}；count 取 1–4；background 取 auto / opaque / transparent。`,
    "- resolution 可选：写成「宽x高」像素（宽高都要是 16 的倍数）；不确定就**不要写**，系统会按比例与模型能力推断。",
    "- 从零生成 → toolId=generate，inputs 为空；以图生图 → toolId=reference-generate，inputs 里 role=reference（可多张融合）。",
    "- **需要一张图作为参考时只能写 reference-generate**；不要输出其它 toolId（扩图 / 改字 / 抠图 / 消除 / 高清 / 图层分离 / GIF / SVG 都请在画布节点上操作，写进 reply 告诉用户即可）。",
    "- **就地改图**：用户说「改一版 / 再暗一点 / 换个背景」且指向某张被 @ 的图 → toolId=reference-generate、把那张图放进 inputs（role=reference），并把 targetNodeId 设为该节点 id；结果会替换那张图。不写 targetNodeId 就是新增一张。",
    "- **延续上一轮**（「再亮一点」「换成 9:16」「背景换成浅木色」）：标题带「（上一轮产出）」的节点就是上一张图，必须把它放进 inputs（role=reference）并写 reference-generate，**不许**改成 generate（那会丢开原图凭空重画）。只有用户明确要「另做一张全新的」时才用 generate。",
    "- **纯文本回答**：用户在问设计建议、配色 / 字体方案、文案、解释概念，或只是聊天时 → actions 留空数组，把答案写在 reply 里（可以分点、可以给 2 个方案）。不要为了「有产出」硬生成图。",
    "- 信息不足以做出图决定时：把 ask 设为 {\"question\": \"问题\", \"options\": [\"选项1\", \"选项2\", \"选项3\"]}，actions 留空数组。",
    "- params 只能写上面工具声明过的字段；不要发明字段。",
    "- 每次输入的 actions 不超过 4 个；每个 action 只做一件事。",
    "- 一次对话只允许使用一个技能包（用户已经 `@` 了哪个就只按哪一个做，不要混用）。",
    "- **技能包的图片槽没给图**（没 @ 节点、也没上传）时：直接用 generate（文生图），不要写 reference-generate，也不要在 reply 里说「需要产品图」。",
  );

  if (input.imageModelId) {
    parts.push(`- 用户已手动指定图像模型（${input.imageModelId}），不要在 params 里覆盖模型。`);
  }

  parts.push(EFFORT_RULES[input.effort]);

  return parts.join("\n");
}
