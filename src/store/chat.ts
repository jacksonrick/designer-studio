/**
 * 对话 / Agent store（Lovart agent 模式）。
 *
 * 核心规则（2026-12-06 用户明确 + lovart.ai 官方文档核对）：
 * - Agent **不读取、不操作整张画布**；只能通过 `@节点名` 引用某张图；
 * - 提示词与参数由模型理解后自动生成，用户不需要会写提示词；
 * - 生成结果永远是**新节点**，紧跟被引用节点之后；原图不动；
 * - `@技能包` 增强生成：按它的 pipeline / askWhen / selfCheck / never 约束模型；
 * - 每次输入最多 10 个元素（`@` 提及 + 未来的附件）；
 * - 输入框右下角：模型偏好（Auto / 手动）、Thinking / Fast；
 * - 计划卡只在技能包声明了审批门（`approvalGates`）时出现，默认直接生成。
 */

import { proposeDirections, type SkillDirection } from "../agent/directions";
import { planSlotQuestions, type SlotQuestion } from "../agent/slotInterview";
import { create } from "zustand";
import { registry } from "../providers";
import { useProjectStore } from "./projects";
import { useCanvasStore } from "./canvas";
import { cloudDefaultImageModelId, useSettingsStore } from "./settings";
import {
  extractPartialField,
  planIntent,
  primarySkill,
  skillByTrigger,
  type AgentAction,
  type IntentDraft,
} from "../agent/intent";
import { defaultSlotValues, missingRequiredSlots } from "../agent/skillPrompt";
import type { SkillSlot, SkillSpec, SlotValue } from "../providers/types";
import { MAX_MENTIONS, sameMention, type Mention } from "../agent/mentions";
import { DEFAULT_EFFORT, normalizeEffort, type EffortLevel } from "../models/reasoning";
import { runJob } from "../canvas/runJob";
import { imageCostCny, hasPrice } from "../models/pricing";
import { newId } from "../lib/util";
import {
  chatDb,
  enqueueChatWrite,
  flushChatWrites,
  type ConversationRow,
  type MessageRow,
} from "../lib/chatDb";

export interface ChatMessage {
  id: string;
  role: "user" | "agent" | "system";
  text: string;
  ts: number;
  nodeRefs?: string[];
  /** 消息里带出的提及（用于回显用户 @ 了什么） */
  mentions?: Mention[];
}

export type ActionStatus = "pending" | "running" | "done" | "error";

export interface ActionState {
  id: string;
  toolId: string;
  toolName: string;
  title: string;
  modelName?: string;
  status: ActionStatus;
  note?: string;
  costCny: number;
  durationMs: number;
  nodeIds: string[];
}

export interface AgentRun {
  id: string;
  /** 创建时间：消息流按它和 `messages` 合并排序（否则后发的追问会跑到上一张执行卡上面） */
  ts: number;
  /** 用户原始需求 */
  text: string;
  status: "planning" | "running" | "done" | "error" | "awaiting-approval";
  reply: string;
  thinking?: string;
  planner?: string;
  actions: ActionState[];
  notes: string[];
  costCny: number;
  elapsedMs: number;
}

/** 技能包补信息表单里的一个字段（2026-12-11 用户要求：一次全部填完再发送） */
export interface AskField {
  slotId: string;
  label: string;
  /** 控件类型，由槽位类型决定（select/size → 平铺按钮；multiselect → 多选按钮；boolean → 是 / 否） */
  type: SkillSlot["type"];
  options?: { label: string; value: string }[];
  placeholder?: string;
  hint?: string;
}

export interface Ask {
  id: string;
  /** `direction` = 方案确认（三套视觉方向）；`slot` = 技能包缺信息（**一张卡问完所有缺项**） */
  kind?: "ask" | "direction" | "slot";
  /** 第几题（`slot` 用）：卡片标题显示「补充信息 2/3」 */
  step?: { label: string; index: number; total: number };
  /** `slot` 卡的所有字段；一次填完点一次「发送」 */
  fields?: AskField[];
  question: string;
  options: { label: string; value: string; hint?: string }[];
  allowFreeText: boolean;
  /**
   * 出这张追问卡时的上下文（2026-12-11 用户反馈：选完方案又弹技能包表单）。
   * 用户选完**直接带着原技能槽位重新规划**，不再走 `send`（那条路会重新触发槽位表单）。
   */
  context?: { text: string; mentions: Mention[]; skillValues?: Record<string, SlotValue> };
}

/**
 * 技能包「访谈」进行中：缺什么就问什么，一次一张卡（2026-12-11 用户要求替换掉结构化表单）。
 *
 * 图片槽不进队列：用户 `@` 的图在 `values` 里已经填好（`defaultSlotValues`），没有就按文生图走。
 */
export interface SlotAskState {
  skillId: string;
  /** 触发这次访谈的原始需求与提及（最后一题答完原样带回方案确认） */
  text: string;
  mentions: Mention[];
  values: Record<string, SlotValue>;
  /** 还没问的问题（第一项 = 当前这张卡） */
  queue: SlotQuestion[];
  total: number;
}

const WELCOME: ChatMessage = {
  id: "welcome",
  role: "agent",
  text: "直接说需求即可。输入 @ 引用画布上的节点，左下角「技能」按钮选技能包；提示词与参数我自己写，结果作为新节点紧跟被引用的图。",
  ts: 0,
};

interface PendingApproval {
  text: string;
  mentions: Mention[];
  draft: IntentDraft;
}

export interface ChatState {
  messages: ChatMessage[];
  /** 当前输入框里的 `@` 提及 */
  mentions: Mention[];
  /** 思考强度（五档：极高 / 高 / 中 / 低 / 关），默认「中」 */
  effort: EffortLevel;
  /** 语言模型：null = 跟随「设置 → 默认模型」的 LLM 默认模型；`AUTO_MODEL` = 自动选择 */
  llmModelId: string | null;
  /** 图像模型：null = 跟随「设置 → 默认模型」的图像默认模型；`AUTO_MODEL` = 自动选择 */
  imageModelId: string | null;
  /**
   * Agent 浮窗是否展开。**跟项目画布走**：随项目 chat JSON 一起存，
   * 切项目时各自恢复自己的状态（入口按钮在画布右上角，不在左侧栏）。
   */
  open: boolean;
  runs: AgentRun[];
  ask: Ask | null;
  pending: PendingApproval | null;
  /** 技能包访谈（有值时逐题问，问完进方案确认） */
  slotAsk: SlotAskState | null;
  /** 当前对话正在用的技能包 + 已填槽位（追问答复 / 「再亮一点」继续沿用，不重开表单） */
  activeSkill: { skillId: string; values: Record<string, SlotValue> } | null;
  /** 上一轮 Agent 产出的节点 id（对话记忆里可以直接引用，不必重新 @） */
  recentNodeIds: string[];
  busy: boolean;
  /** 「思考中」那行写什么（null = 不显示）；方案确认 / 写提示词各说各的，别再堆卡片 */
  busyLabel: string | null;
  /** 提及上限提示（超出 10 个时） */
  mentionHint: string | null;
  /** 当前对话 id（新建 / 切换时换掉） */
  conversationId: string;
  /** 历史对话（当前对话不在这里；正文在 `messages` 表，这里只有元信息） */
  conversations: ChatConversation[];
  /** 当前项目 id（会话归属；没打开项目时为 null，此时不落库） */
  projectId: string | null;

  /** 打开项目时载入它的会话与消息（conversations + messages 两张表） */
  loadProject: (projectId: string) => Promise<void>;

  addMention: (m: Mention) => void;
  removeMention: (kind: Mention["kind"], id: string) => void;
  clearMentions: () => void;
  setEffort: (effort: EffortLevel) => void;
  setLlmModelId: (id: string | null) => void;
  setImageModelId: (id: string | null) => void;
  setOpen: (open: boolean) => void;

  send: (text: string, slotValues?: Record<string, SlotValue>) => Promise<void>;
  answerAsk: (value: string) => Promise<void>;
  /** 技能包补信息卡：一次提交所有字段（用户答案汇总成一条气泡） */
  answerSlots: (values: Record<string, string | string[]>) => Promise<void>;
  skipAsk: () => Promise<void>;
  approvePlan: () => Promise<void>;
  cancelPlan: () => void;
  clear: () => void;
  /** 新建对话（在库里建一条空会话，当前这条的标题写回库） */
  newConversation: () => Promise<void>;
  /** 切到某条历史对话（按 id 从库里取消息） */
  switchConversation: (id: string) => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;

  /** 只恢复项目级轻量设置（浮窗显隐 / 思考强度 / 模型偏好） */
  hydrate: (json: string) => void;
  /** 只写项目级轻量设置（消息已在 `messages` 表里） */
  serialize: () => {
    effort: EffortLevel;
    llmModelId: string | null;
    imageModelId: string | null;
    open: boolean;
    conversationId: string;
  };
}

/**
 * 单调递增的消息时间戳。
 *
 * 消息与执行卡现在都落 `messages` 表、按 `seq` 排序；UI 的时间线按 `ts` 排。
 * 同一个 tick 里连续 push（用户消息 → 执行卡 → 完成气泡）会拿到相同 `Date.now()`，
 * 排序就变成「看运气」——这里保证同一进程内严格递增。
 */
let lastTs = 0;
function nextTs(): number {
  const now = Date.now();
  lastTs = now > lastTs ? now : lastTs + 1;
  return lastTs;
}

/** 当前会话 id（消息归属 / 写队列的 key） */
function currentConversationId(): string {
  return useChatStore.getState().conversationId;
}

/** 会话级设置（思考强度 + 两个模型选择），随会话存 */
function conversationSettings(): string {
  const s = useChatStore.getState();
  return JSON.stringify({
    effort: s.effort,
    llmModelId: s.llmModelId,
    imageModelId: s.imageModelId,
  });
}

/** 把当前会话的设置写回 `conversations.settings`（思考强度 / 两个模型） */
function saveConversationSettings(): void {
  const { conversationId, projectId } = useChatStore.getState();
  if (!projectId || !conversationId) return;
  const settings = conversationSettings();
  enqueueChatWrite(`conv:${conversationId}`, () =>
    chatDb.saveConversationSettings(conversationId, settings),
  );
}

/**
 * 首条用户消息 → 用它的前 24 字当会话标题写回库（列表里才不是「新对话」）。
 *
 * **必须在 `pushMessage("user", …)` 之前调**：这个方法靠「还没有用户消息」判断是不是首条，
 * 先 push 再调判断恒为真，标题永远写不进库（2026-12-12 用户反馈「切换后切换前那条不见了」的根因）。
 */
function ensureConversationTitle(text: string): void {
  const s = useChatStore.getState();
  if (s.messages.some((m) => m.role === "user" && m.text.trim())) return;
  if (!s.projectId || !s.conversationId) return;
  const title = conversationTitle([
    { id: "tmp", role: "user", text, ts: 0 },
  ]);
  const conversationId = s.conversationId;
  enqueueChatWrite(`conv:${conversationId}`, () =>
    chatDb.renameConversation(conversationId, title),
  );
}

function parseObject<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

function pushMessage(
  role: ChatMessage["role"],
  text: string,
  extra?: Partial<Pick<ChatMessage, "nodeRefs" | "mentions">>,
): void {
  const id = newId("msg");
  const ts = nextTs();
  const conversationId = currentConversationId();
  useChatStore.setState((s) => ({
    messages: [...s.messages, { id, role, text, ts, ...extra }],
  }));
  // 气泡按条追加进 messages 表（kind = text），`nodeRefs` 放 meta 一起带走
  enqueueChatWrite(`conv:${conversationId}`, () =>
    chatDb.append({
      id,
      conversationId,
      role,
      kind: "text",
      content: text,
      mentions: JSON.stringify(extra?.mentions ?? []),
      meta: JSON.stringify(extra?.nodeRefs?.length ? { nodeRefs: extra.nodeRefs } : {}),
      ts,
    }),
  );
  useProjectStore.getState().scheduleSave();
}

/** 执行卡落库：整条 run 塞 `meta`，`content` 另存一份回复正文（按文本查也方便） */
function persistRun(run: AgentRun): void {
  enqueueChatWrite(`run:${run.id}`, () =>
    chatDb.update(run.id, {
      content: run.reply,
      meta: JSON.stringify(run),
      ts: run.ts,
    }),
  );
}

function toActionState(action: AgentAction): ActionState {
  const tool = registry.getTool(action.toolId);
  const { available } = registry.resolveModelsForTool(action.toolId);
  const preferred = cloudDefaultImageModelId();
  const chosen = available.find((m) => m.id === preferred) ?? available[0];
  return {
    id: action.id,
    toolId: action.toolId,
    toolName: tool?.displayName ?? action.toolId,
    title: action.title,
    modelName: chosen?.displayName,
    status: "pending",
    costCny: chosen ? imageCostCny(chosen) * Number(action.params.count ?? 1) : 0,
    durationMs: 0,
    nodeIds: [],
  };
}

function updateRun(
  runId: string,
  patch: (run: AgentRun) => AgentRun,
  opts: { save?: boolean } = {},
): void {
  let next: AgentRun | null = null;
  useChatStore.setState((s) => {
    const runs = s.runs.map((r) => {
      if (r.id !== runId) return r;
      const updated = patch(r);
      next = updated;
      return updated;
    });
    return { runs };
  });
  // 执行卡按条更新（流式逐段不写盘，只在最终状态写一次 —— 逐字落盘会把 SQLite 打爆）
  if (opts.save !== false && next) persistRun(next);
}

function updateAction(runId: string, actionId: string, patch: Partial<ActionState>): void {
  updateRun(runId, (run) => ({
    ...run,
    actions: run.actions.map((a) => (a.id === actionId ? { ...a, ...patch } : a)),
  }));
}

/** 一次执行里产出的节点（对话记忆 / 刷新后恢复 `recentNodeIds` 用） */
function producedNodeIds(runs: AgentRun[]): string[] {
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const ids = runs[i]!.actions.flatMap((a) => a.nodeIds);
    if (ids.length > 0) return ids;
  }
  return [];
}

/**
 * 刷新 / 切会话时把执行卡救回来（从 `messages` 表的一行 `kind = run` 还原）。
 *
 * 半截的 run（`planning` / `running`）在页面重载后不可能继续，标成 error 并留一句说明，
 * 免得永远转圈；已经出图的保持 done。
 */
function reviveRun(row: MessageRow): AgentRun | null {
  const raw = parseObject<Partial<AgentRun>>(row.meta, {});
  if (typeof raw.id !== "string" || !raw.id) return null;
  const status = raw.status;
  const interrupted = status === "planning" || status === "running";
  return {
    id: raw.id,
    ts: typeof raw.ts === "number" && raw.ts > 0 ? raw.ts : row.ts,
    text: typeof raw.text === "string" ? raw.text : "",
    status: interrupted ? "error" : (status ?? "done"),
    reply: typeof raw.reply === "string" ? raw.reply : row.content,
    thinking: typeof raw.thinking === "string" ? raw.thinking : undefined,
    planner: typeof raw.planner === "string" ? raw.planner : undefined,
    actions: Array.isArray(raw.actions)
      ? raw.actions.map((a) => ({
          ...a,
          status: a.status === "running" || a.status === "pending" ? "error" : a.status,
          note:
            a.status === "running" || a.status === "pending"
              ? "页面刷新，这次执行已中断"
              : a.note,
        }))
      : [],
    notes: Array.isArray(raw.notes) ? raw.notes.filter((n) => typeof n === "string") : [],
    costCny: typeof raw.costCny === "number" ? raw.costCny : 0,
    elapsedMs: typeof raw.elapsedMs === "number" ? raw.elapsedMs : 0,
  };
}

/** 一组 `messages` 行 → UI 要的「气泡 + 执行卡」两段（时间线在 ChatPanel 里合并） */
function rowsToState(rows: MessageRow[]): { messages: ChatMessage[]; runs: AgentRun[] } {
  const messages: ChatMessage[] = [];
  const runs: AgentRun[] = [];
  for (const row of rows) {
    if (row.kind === "run") {
      const run = reviveRun(row);
      if (run) runs.push(run);
      continue;
    }
    const meta = parseObject<{ nodeRefs?: unknown }>(row.meta, {});
    const mentions = parseObject<Mention[]>(row.mentions, []);
    messages.push({
      id: row.id,
      role: row.role,
      text: row.content,
      ts: row.ts,
      mentions: Array.isArray(mentions) ? mentions : [],
      nodeRefs: Array.isArray(meta.nodeRefs)
        ? meta.nodeRefs.filter((x): x is string => typeof x === "string")
        : undefined,
    });
  }
  return { messages, runs };
}

function toConversation(row: ConversationRow): ChatConversation {
  return {
    id: row.id,
    title: row.title,
    updatedAt: row.updated_at,
    messageCount: row.message_count,
  };
}

/** 执行一批动作：每个动作走 runJob（门控 / 密钥 / 落资产 / 计费只有这一条路径） */
async function executeActions(
  runId: string,
  draft: IntentDraft,
  mentions: Mention[],
  skillModelId?: string | null,
): Promise<void> {
  const anchorIds = mentions.filter((m) => m.kind === "node").map((m) => m.id);
  const modelPref = draft.forcedModelId ?? skillModelId ?? effectiveImageModelId();

  for (const action of draft.actions) {
    const started = Date.now();
    updateAction(runId, action.id, { status: "running" });

    const result = await runJob({
      toolId: action.toolId,
      prompt: action.prompt,
      params: action.params,
      inputs: action.inputs.map((i) => ({ role: i.role, nodeId: i.nodeId })),
      anchors: anchorIds,
      modelId: modelPref,
      title: action.title,
      // 就地改图：结果替换这张图（历史仍在，⌘Z 能拿回上一张）
      targetNodeId: action.targetNodeId ?? undefined,
    });

    const tool = registry.getTool(action.toolId);
    if (!result.ok) {
      updateAction(runId, action.id, {
        status: "error",
        note: result.message,
        durationMs: Date.now() - started,
      });
      updateRun(runId, (run) => ({ ...run, status: "error" }));
      return;
    }

    // runJob 内部按能力门控重新选过模型，这里回填实际模型名
    const node = useCanvasStore.getState().nodes.find((n) => n.id === result.nodeIds[0]);
    const actualModelId = node?.data.modelId;
    updateAction(runId, action.id, {
      status: "done",
      nodeIds: result.nodeIds,
      costCny: result.costCny,
      durationMs: Date.now() - started,
      modelName: actualModelId
        ? registry.allImageModels().find((m) => m.id === actualModelId)?.displayName
        : undefined,
      note: tool?.boundaryNote,
    });
    updateRun(runId, (run) => ({ ...run, costCny: run.costCny + result.costCny }));
  }

  updateRun(runId, (run) => ({ ...run, status: "done" }));

  // 对话记忆：这一轮产出的节点下一轮可以直接引用（「这张再亮一点」不用重新 @）
  const produced = useChatStore
    .getState()
    .runs.find((r) => r.id === runId)
    ?.actions.flatMap((a) => a.nodeIds) ?? [];
  if (produced.length > 0) useChatStore.setState({ recentNodeIds: produced });
}

/** 显式「自动选择」：与 null（跟随「设置 → 默认模型」的默认模型）区分开 */
export const AUTO_MODEL = "auto";

/** 实际生效的语言模型 id；null = 自动（按供应商优先级挑一个已配密钥的） */
export function effectiveLlmModelId(): string | null {
  const { llmModelId } = useChatStore.getState();
  if (llmModelId === AUTO_MODEL) return null;
  return llmModelId ?? useSettingsStore.getState().defaultLlmModelId;
}

/** 实际生效的图像模型 id；null = 自动（由 Agent / 调度层按能力选） */
export function effectiveImageModelId(): string | null {
  const { imageModelId } = useChatStore.getState();
  if (imageModelId === AUTO_MODEL) return null;
  return imageModelId ?? cloudDefaultImageModelId();
}

/** 最近几轮对话（给模型的对话记忆；只带文本，做长度裁剪） */
function conversationHistory(): { role: "user" | "agent"; text: string }[] {
  const messages = useChatStore
    .getState()
    .messages.filter((m) => m.id !== "welcome" && m.text.trim().length > 0);
  // 最后一条就是刚 push 的这句（会单独作为「用户需求」发一次），这里去掉避免重复
  const history = messages.slice(0, -1).slice(-8).map((m) => ({
    role: m.role === "user" ? ("user" as const) : ("agent" as const),
    text: m.text.slice(0, 600),
  }));
  // 执行卡的回复正文不再进 messages（避免和气泡重复），但要进上下文：把最近几轮补在后面
  const runs = useChatStore.getState().runs.slice(-3);
  for (const run of runs) {
    const said = [run.reply, ...run.actions.map((a) => a.title)].filter(Boolean).join("；").slice(0, 600);
    if (said) history.push({ role: "agent", text: said });
  }
  return history;
}

/** 像「再亮一点」「换成 9:16」这种短句 = 在延续上一轮，继续沿用同一个技能包 */
function looksLikeFollowUp(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 30) return false;
  // 「做一张 / 画一个 / 生成」是新的创建需求，不算延续上一轮
  if (/做|画|生成|设计|来一张|出一张|搞一张/.test(t)) return false;
  return /再|改|换|调|亮|暗|深|浅|大|小|一点|版|尺寸|比例|背景|文字|风格|重来|不行/.test(t);
}

/**
 * 一次规划的完整流程：流式回复 → 校验后的动作 → 追问 / 审批 / 执行。
 *
 * `slotValues` 是技能包表单填上来的槽位取值；有值时提示词以技能规范为基底。
 */
/**
 * 一条历史对话（当前对话不在这里）。
 *
 * 2026-12-11 迭代 48：正文不再跟着会话对象走 —— 消息在 `messages` 表里按条存，
 * 这里只留列表需要的元信息，切换时按 `id` 去库里取。
 */
export interface ChatConversation {
  id: string;
  /** 标题：第一条用户消息（创建 / 首次发送时写回库） */
  title: string;
  updatedAt: number;
  /** 消息条数（含执行卡），列表上能看出这条聊了多久 */
  messageCount: number;
}

/** 标题：第一条用户消息，压掉换行、截断 24 字 */
function conversationTitle(messages: ChatMessage[]): string {
  const first = messages.find((m) => m.role === "user" && m.text.trim());
  const text = (first?.text ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "新对话";
  return text.length > 24 ? `${text.slice(0, 24)}…` : text;
}

/** 切对话 / 新建对话时要清掉的临时状态（追问 / 表单 / 本轮产出） */
const TRANSIENT_RESET = {
  runs: [] as AgentRun[],
  ask: null,
  pending: null,
  activeSkill: null,
  recentNodeIds: [] as string[],
  mentions: [] as Mention[],
  mentionHint: null,
};

/**
 * 方案确认（对标 Lovart）：先出 3 套视觉方向，用户选一套再出终稿。
 *
 * 任何失败（没配语言模型 / 解析不出来）都**直接进生成**，不能让确认环节卡住出图。
 */
async function beginDirections(
  text: string,
  mentions: Mention[],
  values: Record<string, SlotValue>,
  skill: SkillSpec,
): Promise<void> {
  const set = useChatStore.setState;
  const get = useChatStore.getState;

  // 方案确认**不占一张执行卡**（2026-12-11 用户反馈「确认方案后消息是空的」）：
  // 这段只是「想方向」，结果由下面的 AskCard 承载，过程用面板底部一行状态说明即可。
  set({ busy: true, busyLabel: `正在按「${skill.name}」的规范想三套方向…` });

  const result = await proposeDirections({
    skill,
    values,
    text,
    effort: get().effort,
    llmModelId: effectiveLlmModelId(),
    signal: undefined,
  });

  if (!result.ok) {
    set({ busyLabel: null });
    pushMessage(
      "agent",
      `这次没能给你三套方向（${result.error}），我直接按「${skill.name}」的规范出图。想先选方向，可以在对话左下角换一个语言模型再试。`,
    );
    await runPlan(text, mentions, values);
    return;
  }

  const letters = ["A", "B", "C"];
  const options = result.directions.map((d: SkillDirection, i: number) => {
    const label = `方向${letters[i] ?? i + 1}·${d.name}`;
    const value = [`${label}`, d.summary, d.treatment].filter(Boolean).join(" —— ");
    return { label, value, hint: [d.summary, d.treatment].filter(Boolean).join("；") };
  });

  set({
    busy: false,
    busyLabel: null,
    ask: {
      id: newId("ask"),
      kind: "direction",
      question: `「${skill.name}」三套方向，选一套我就按规范写终稿出图。`,
      options,
      allowFreeText: true,
      context: { text, mentions, skillValues: values },
    },
  });
}

/**
 * 把访谈队列变成**一张卡**：所有缺项一次列出来，用户填完点一次「发送」。
 *
 * 2026-12-11 用户要求：「提问应该全部回答完成再一次发送，而不是一个问题一个消息气泡」。
 * 仍然由 LLM 决定问什么（不是首轮摊全量槽位表），只是把问答从「逐题」改成「一次填完」。
 */
function askOfSlot(state: SlotAskState): Ask {
  const skill = registry.getSkill(state.skillId) ?? null;
  const fields: AskField[] = state.queue.map((q) => {
    const slot = skill?.slots.find((s) => s.id === q.slotId);
    const options =
      q.options.length > 0
        ? q.options.map((o) => ({ label: o, value: o }))
        : (slot?.options ?? []).map((o) => ({ label: o.label, value: o.value }));
    return {
      slotId: q.slotId,
      label: q.label,
      type: slot?.type ?? "text",
      options,
      placeholder: slot?.placeholder,
      hint: q.question,
    };
  });
  return {
    id: newId("ask"),
    kind: "slot",
    question:
      fields.length > 1
        ? `「${skill?.name ?? "技能包"}」还差 ${fields.length} 项，填完一起出图（不确定的可以留空）。`
        : `「${skill?.name ?? "技能包"}」还差 1 项，填完就按规范出图。`,
    options: [],
    allowFreeText: false,
    fields,
    context: { text: state.text, mentions: state.mentions, skillValues: state.values },
  };
}

/** 用户答的文本按槽位类型规整（数字槽不能留成字符串，否则出图参数失效） */
function coerceSlotValue(skill: SkillSpec | null, slotId: string, value: string): SlotValue {
  const slot = skill?.slots.find((x) => x.id === slotId);
  const raw = value.trim();
  if (slot?.type === "number" || slot?.type === "slider") {
    const n = Number(raw.replace(/[^\d.\-]/g, ""));
    return Number.isFinite(n) ? n : raw;
  }
  if (slot?.type === "multiselect") {
    return raw.split(/[、,，/]/).map((x) => x.trim()).filter(Boolean);
  }
  return raw;
}

async function runPlan(
  text: string,
  mentions: Mention[],
  slotValues?: Record<string, SlotValue>,
  direction?: string,
): Promise<void> {
  const set = useChatStore.setState;
  const get = useChatStore.getState;

  // 追问（「再亮一点」「换成 9:16」）且这一轮没 @ 新图 → 自动把**上一轮产出的图**当参考，
  // 否则会退化成「新的文生图节点」，等于把上一张丢掉（2026-12-11 用户反馈）。
  const followUp = looksLikeFollowUp(text);
  const hasImageMention = mentions.some((m) => m.kind === "node");
  const recentImages = followUp && !hasImageMention
    ? get()
        .recentNodeIds.map((id) => useCanvasStore.getState().nodes.find((n) => n.id === id))
        .filter((n): n is NonNullable<typeof n> => !!n && n.type !== "text")
        .slice(0, 3)
    : [];
  const refMentions: Mention[] = recentImages.map((n) => ({
    kind: "node" as const,
    id: n.id,
    label: n.data.title ?? "上一张图",
  }));
  const usedMentions = refMentions.length > 0 ? [...mentions, ...refMentions] : mentions;

  // 技能包：图片槽还空着（这一轮没 @ 图）但延续上一轮 → 把产出图填进图片槽，
  // 提示词里就不会再出现「本次没有提供图片」，也不会走文生图。
  const planSkill = primarySkill(usedMentions);
  const planValues =
    planSkill && slotValues && refMentions.length > 0
      ? defaultSlotValues(planSkill, refMentions.map((m) => m.id), slotValues)
      : slotValues;
  if (planSkill && planValues) {
    set({ activeSkill: { skillId: planSkill.id, values: planValues } });
  }

  const runId = newId("run");
  const conversationId = currentConversationId();
  const bootRun: AgentRun = {
    id: runId,
    ts: nextTs(),
    text,
    status: "planning",
    reply: "",
    actions: [],
    notes: [],
    costCny: 0,
    elapsedMs: 0,
  };
  set((s) => ({
    runs: [...s.runs, bootRun],
    busy: true,
    busyLabel: "正在读规范、写提示词…",
  }));
  // 执行卡也是 messages 表里的一行（kind = run）：id 用 runId，后续 update 直接对得上
  enqueueChatWrite(`run:${runId}`, () =>
    chatDb.append({
      id: runId,
      conversationId,
      role: "agent",
      kind: "run",
      content: "",
      meta: JSON.stringify(bootRun),
      ts: bootRun.ts,
    }),
  );

  // 流式：把模型正在写的回复逐段贴到执行卡上（JSON 半截也无所谓，只取 reply 字段）
  let streamed = "";
  const draft = await planIntent({
    text,
    mentions: usedMentions,
    nodes: useCanvasStore.getState().nodes,
    history: conversationHistory(),
    recentNodeIds: get().recentNodeIds,
    skillValues: planValues,
    direction,
    effort: get().effort,
    llmModelId: effectiveLlmModelId(),
    onDelta: (delta) => {
      streamed += delta;
      const partial = extractPartialField(streamed, "reply");
      if (partial) updateRun(runId, (run) => ({ ...run, reply: partial }), { save: false });
    },
  });

  // 确定性兜底：延续上一轮却被规划成「纯文生图」→ 强制改成参考那几张图，
  // 不能因为模型一时判断失误就把用户的原图丢掉（2026-12-11 用户反馈）。
  if (refMentions.length > 0) {
    const refs = refMentions.map((m) => ({ nodeId: m.id, role: "reference" as const }));
    for (const action of draft.actions) {
      if (action.toolId === "generate" && action.inputs.length === 0) {
        action.toolId = "reference-generate";
        action.inputs = refs;
        if (!draft.notes.includes("延续上一轮：已把上一张图作为参考")) {
          draft.notes.push("延续上一轮：已把上一张图作为参考");
        }
      }
    }
  }

  updateRun(runId, (run) => ({
    ...run,
    reply: draft.reply,
    thinking: draft.thinking,
    planner: draft.source === "llm" ? `${draft.modelName}` : "本地规则",
    actions: draft.actions.map(toActionState),
    notes: draft.notes,
    elapsedMs: draft.elapsedMs,
    costCny: draft.costCny,
    status: draft.ask ? "done" : "running",
  }));

  if (draft.ask) {
    set({
      busy: false,
      busyLabel: null,
      ask: {
        id: newId("ask"),
        question: draft.ask.question,
        options: draft.ask.options.map((o) => ({ label: o, value: o })),
        allowFreeText: true,
        context: { text, mentions, skillValues: slotValues },
      },
    });
    return;
  }

  // 纯文本回答：设计建议 / 方案 / 文案 —— 不出图也是正常结果
  if (draft.kind === "answer" || draft.actions.length === 0) {
    if (draft.kind === "answer") {
      updateRun(runId, (run) => ({ ...run, status: "done" }));
      set({ busy: false, busyLabel: null });
      return;
    }
    updateRun(runId, (run) => ({ ...run, status: "error" }));
    set({ busy: false, busyLabel: null });
    pushMessage("agent", draft.reply || "这次没有可执行的动作，换个说法再试一次。");
    return;
  }

  // 未内置参考单价时如实提示（不做预算上限，只做预估）
  const unpriced = draft.actions.some((a) => {
    const { available } = registry.resolveModelsForTool(a.toolId);
    const chosen = available[0];
    return !!chosen && chosen.kind === "cloud" && !hasPrice(chosen.pricing.estimateUsd);
  });
  if (unpriced) {
    updateRun(runId, (run) => ({
      ...run,
      notes: [...run.notes, "有模型未内置参考单价，费用预估按 ¥0 计算"],
    }));
  }

  // 图像模型统一用「对话左下角」的设置（2026-12-11 用户要求，技能包不再让你选模型）
  await executeActions(runId, draft, usedMentions);

  const run = get().runs.find((r) => r.id === runId);
  const created = run?.actions.flatMap((a) => a.nodeIds) ?? [];
  const failed = run?.actions.some((a) => a.status === "error") ?? false;

  // 回复正文由执行卡承载（RunCard 渲染 run.reply），这里只留一条**短**消息带节点引用，
  // 避免「卡片一段 + 气泡一段」把同一句话回声两遍（2026-12-11 用户反馈「消息回显非常乱」）
  set({ busy: false, busyLabel: null });
  pushMessage(
    "agent",
    failed
      ? "执行中断：失败的节点已留在画布上，可以直接重试或改提示词。"
      : `已生成 ${created.length} 个节点`,
    { nodeRefs: created },
  );
}

export const useChatStore = create<ChatState>((set, get) => ({
  messages: [WELCOME],
  mentions: [],
  effort: DEFAULT_EFFORT,
  llmModelId: null,
  imageModelId: null,
  open: true,
  runs: [],
  ask: null,
  slotAsk: null,
  busyLabel: null,
  pending: null,
  activeSkill: null,
  recentNodeIds: [],
  busy: false,
  mentionHint: null,
  conversationId: newId("conv"),
  conversations: [],
  projectId: null,

  addMention: (m) => {
    const { mentions } = get();
    if (mentions.some((x) => sameMention(x, m))) return;
    // 一次对话只允许一个技能包：再 `@` 第二个就把前一个换掉（不叠加）
    if (m.kind === "skill" && mentions.some((x) => x.kind === "skill")) {
      const others = mentions.filter((x) => x.kind !== "skill");
      set({
        mentions: [...others, m],
        mentionHint: `一次只能用 1 个技能包，已换成「${m.label}」`,
      });
      return;
    }
    if (mentions.length >= MAX_MENTIONS) {
      set({ mentionHint: `每次输入最多 ${MAX_MENTIONS} 个元素` });
      return;
    }
    set({ mentions: [...mentions, m], mentionHint: null });
  },

  removeMention: (kind, id) =>
    set((s) => ({
      mentions: s.mentions.filter((m) => !(m.kind === kind && m.id === id)),
      mentionHint: null,
    })),

  clearMentions: () => set({ mentions: [], mentionHint: null }),

  setEffort: (effort) => {
    set({ effort });
    saveConversationSettings();
    useProjectStore.getState().scheduleSave();
  },
  // 模型选择是**会话级**设置（每个会话可以不一样），改了就写回 conversations.settings
  setLlmModelId: (id) => {
    set({ llmModelId: id });
    saveConversationSettings();
  },
  setImageModelId: (id) => {
    set({ imageModelId: id });
    saveConversationSettings();
  },

  setOpen: (open) => {
    set({ open });
    // 显隐跟项目走：写进当前项目的 chat JSON
    useProjectStore.getState().scheduleSave();
  },

  send: async (text, slotValues) => {
    const raw = text.trim();
    if (get().busy) return;

    const mentions = [...get().mentions];
    // 只 @ 了技能包、没写需求也允许发送：拿技能包名字当需求（表单会补上其余信息）
    if (!raw && !mentions.some((m) => m.kind === "skill")) return;
    // 没 `@` 技能包、但说了触发词（如「电商主图」）→ 自动选中，等价于 `@` 了它
    let skill = primarySkill(mentions) ?? skillByTrigger(raw);
    const active = get().activeSkill;
    // 延续上一轮（「再亮一点」「换成 9:16」）→ 继续用同一个技能包与已填槽位
    if (!skill && active && get().recentNodeIds.length > 0 && looksLikeFollowUp(raw)) {
      skill = registry.getSkill(active.skillId) ?? null;
    }
    if (!raw && !skill) return;
    // 没写需求时用技能包名字当需求（技能规范本身已经写死了画面规则）
    const trimmed = raw || skill!.name;
    if (skill && !mentions.some((m) => m.kind === "skill" && m.id === skill!.id)) {
      mentions.push({ kind: "skill", id: skill.id, label: skill.name });
    }
    // 技能包槽位：@ 过图就自动填进图片槽；上一轮填过且这次没换图 → 直接沿用，不再出表单
    const imageIds = mentions.filter((m) => m.kind === "node").map((m) => m.id);
    const sameSkill = !!skill && active?.skillId === skill.id;
    const reuse =
      !slotValues &&
      skill &&
      sameSkill &&
      imageIds.length === 0 &&
      missingRequiredSlots(skill, active!.values).length === 0
        ? active!.values
        : undefined;
    const values = slotValues ?? reuse;

    // 标题要在 push 之前算（判断「首条用户消息」才成立）
    ensureConversationTitle(trimmed);
    pushMessage("user", trimmed, { mentions });
    set({ mentions: [], mentionHint: null, busy: true, ask: null });

    if (skill && skill.slots.length > 0 && !values) {
      // 不再摆结构化表单（2026-12-11 用户要求）：先读规范、看还缺什么，缺什么就问什么
      const base = defaultSlotValues(skill, imageIds, sameSkill ? active!.values : {}, {
        replaceImages: imageIds.length > 0,
      });
      set({ busy: true, busyLabel: `正在读「${skill.name}」的规范，看还缺哪些信息…` });
      const questions = await planSlotQuestions({
        skill,
        values: base,
        text: trimmed,
        effort: get().effort,
        llmModelId: effectiveLlmModelId(),
      });
      if (questions.length === 0) {
        set({ activeSkill: { skillId: skill.id, values: base } });
        await beginDirections(trimmed, mentions, base, skill);
        return;
      }
      const state: SlotAskState = {
        skillId: skill.id,
        text: trimmed,
        mentions,
        values: base,
        queue: questions,
        total: questions.length,
      };
      set({ busy: false, busyLabel: null, slotAsk: state, ask: askOfSlot(state) });
      return;
    }

    await runPlan(trimmed, mentions, values);
  },

  answerAsk: async (value) => {
    const ask = get().ask;
    if (!ask || get().busy) return;

    // 技能包补信息：现在是「一张卡填完再一次提交」（见 answerSlots）。
    // 这里只兼容旧入口：把单值当成第一个字段的回答，仍然走一次性提交。
    if (ask.kind === "slot") {
      const first = ask.fields?.[0];
      if (!first) {
        set({ ask: null, slotAsk: null });
        return;
      }
      await get().answerSlots({ [first.slotId]: value });
      return;
    }

    set({ ask: null, mentions: [], mentionHint: null, busy: true });
    // 追问的答复**并入原始需求重新规划**，技能槽位与 `@` 的资源都沿用 —— 不再走 `send`
    const ctx = ask.context;
    const lastUser = [...get().messages].reverse().find((m) => m.role === "user");
    const base = ctx?.text ?? lastUser?.text ?? "";
    const mentions = ctx?.mentions ?? lastUser?.mentions ?? [];
    if (ask.kind === "direction") {
      // 选中的方向也留一条气泡（只回显方向名，别把整段 treatment 刷屏）
      const picked = ask.options.find((o) => o.value === value)?.label ?? value;
      pushMessage("user", picked, { mentions: ctx?.mentions ?? [] });
      // 选中的方向单独传给规划器（拼进规范基底），不再塞进需求文本
      await runPlan(base, mentions, ctx?.skillValues, value);
      return;
    }
    pushMessage("user", value, { mentions: ctx?.mentions ?? [] });
    await runPlan(`${base}\n选择：${value}`, mentions, ctx?.skillValues);
  },

  answerSlots: async (answers) => {
    const st = get().slotAsk;
    const ask = get().ask;
    const skill = st ? (registry.getSkill(st.skillId) ?? null) : null;
    if (!st || !skill || !ask) {
      set({ ask: null, slotAsk: null });
      return;
    }
    const values = { ...st.values };
    const lines: string[] = [];
    for (const field of ask.fields ?? []) {
      const raw = answers[field.slotId];
      const text = Array.isArray(raw) ? raw.join("、") : String(raw ?? "").trim();
      if (!text) continue;
      values[field.slotId] = coerceSlotValue(skill, field.slotId, text);
      lines.push(`${field.label}：${text}`);
    }
    // 全部答案汇总成**一条**气泡（用户要看得见自己填了什么，但不要一条一题刷屏）
    pushMessage("user", lines.length > 0 ? lines.join("\n") : "（都留空了，按默认假设出图）");
    set({ ask: null, slotAsk: null, mentions: [], mentionHint: null, busy: true });
    set({ activeSkill: { skillId: skill.id, values } });
    try {
      await beginDirections(st.text, st.mentions, values, skill);
    } catch (e) {
      set({ busy: false, busyLabel: null });
      pushMessage(
        "agent",
        `方案确认这一步失败了：${e instanceof Error ? e.message : String(e)}。可以直接再发一次需求再试。`,
      );
    }
  },

  skipAsk: async () => {
    const ask = get().ask;
    if (!ask || get().busy) return;

    // 访谈里跳过 = 剩下的都不答，按默认假设进方案确认
    if (ask.kind === "slot") {
      const st = get().slotAsk;
      set({ ask: null, slotAsk: null, mentions: [], mentionHint: null });
      if (!st) return;
      const skill = registry.getSkill(st.skillId);
      if (!skill) return;
      pushMessage("user", "（跳过补充，按默认假设出图）");
      set({ busy: true, activeSkill: { skillId: skill.id, values: st.values } });
      try {
        await beginDirections(st.text, st.mentions, st.values, skill);
      } catch (e) {
        set({ busy: false, busyLabel: null });
        pushMessage(
          "agent",
          `方案确认这一步失败了：${e instanceof Error ? e.message : String(e)}。可以直接再发一次需求再试。`,
        );
      }
      return;
    }

    set({ ask: null, mentions: [], mentionHint: null, busy: true });
    const ctx = ask.context;
    const lastUser = [...get().messages].reverse().find((m) => m.role === "user");
    const base = ctx?.text ?? lastUser?.text ?? "";
    const mentions = ctx?.mentions ?? lastUser?.mentions ?? [];
    pushMessage("user", "（跳过补充，按你的默认假设继续）");
    await runPlan(`${base}\n（未补充信息，按你的默认假设执行）`, mentions, ctx?.skillValues);
  },

  approvePlan: async () => {
    const pending = get().pending;
    if (!pending || get().busy) return;
    set({ pending: null, busy: true });

    const runId = newId("run");
    const conversationId = currentConversationId();
    const bootRun: AgentRun = {
      id: runId,
      ts: nextTs(),
      text: pending.text,
      status: "running",
      reply: pending.draft.reply,
      planner: "已确认的方案",
      actions: pending.draft.actions.map(toActionState),
      notes: pending.draft.notes,
      costCny: 0,
      elapsedMs: 0,
    };
    set((s) => ({ runs: [...s.runs, bootRun] }));
    enqueueChatWrite(`run:${runId}`, () =>
      chatDb.append({
        id: runId,
        conversationId,
        role: "agent",
        kind: "run",
        content: bootRun.reply,
        meta: JSON.stringify(bootRun),
        ts: bootRun.ts,
      }),
    );

    await executeActions(runId, pending.draft, pending.mentions);

    const run = get().runs.find((r) => r.id === runId);
    const created = run?.actions.flatMap((a) => a.nodeIds) ?? [];
    set({ busy: false, busyLabel: null });
    pushMessage("agent", `已按确认的方案生成 ${created.length} 个节点。`, { nodeRefs: created });
  },

  cancelPlan: () => {
    set({ pending: null });
    pushMessage("agent", "已取消，画布未改动。");
  },

  clear: () => {
    set({
      messages: [WELCOME],
      ...TRANSIENT_RESET,
      conversationId: newId("conv"),
      conversations: [],
    });
  },

  /**
   * 载入某个项目的对话（打开项目时调用）。
   *
   * 2026-12-11 迭代 48：会话与消息都在 `conversations` / `messages` 表里，
   * 打开项目 = 拉最近一条会话 + 它的消息；一条都没有就新建一条空会话。
   */
  loadProject: async (projectId) => {
    // 先等上一个项目的写入落地，否则切项目时消息可能写串到旧会话
    await flushChatWrites();
    let rows: ConversationRow[] = [];
    try {
      rows = await chatDb.listConversations(projectId);
    } catch (e) {
      console.error("[chat] 读取会话失败：", e);
    }
    if (rows.length === 0) {
      try {
        const created = await chatDb.createConversation(projectId, "新对话", conversationSettings());
        rows = [created];
      } catch (e) {
        console.error("[chat] 新建会话失败：", e);
      }
    }

    const current = rows[0];
    let messages: ChatMessage[] = [WELCOME];
    let runs: AgentRun[] = [];
    if (current) {
      try {
        const restored = rowsToState(await chatDb.messages(current.id));
        if (restored.messages.length > 0) messages = restored.messages;
        runs = restored.runs;
      } catch (e) {
        console.error("[chat] 读取消息失败：", e);
      }
    }

    // 会话自己的模型 / 思考强度优先（用户在每个会话里可能选了不同的）
    const settings = parseObject<{
      effort?: unknown;
      llmModelId?: string | null;
      imageModelId?: string | null;
    }>(current?.settings, {});

    set({
      // TRANSIENT_RESET 里有空 runs / recentNodeIds，先在它前面铺开，再覆盖成本次载入的真实值
      ...TRANSIENT_RESET,
      projectId,
      conversationId: current?.id ?? newId("conv"),
      conversations: rows.slice(1).map(toConversation),
      messages,
      runs,
      recentNodeIds: producedNodeIds(runs),
      effort: normalizeEffort(settings.effort ?? get().effort),
      llmModelId: typeof settings.llmModelId === "string" ? settings.llmModelId : get().llmModelId,
      imageModelId:
        typeof settings.imageModelId === "string" ? settings.imageModelId : get().imageModelId,
    });
  },

  newConversation: async () => {
    const { messages, conversationId, projectId } = get();
    // 当前会话聊过 → 把标题写回库（标题只在库里存一份，列表直接用）
    if (messages.some((m) => m.role === "user")) {
      await chatDb.renameConversation(conversationId, conversationTitle(messages)).catch(() => {});
    }
    if (!projectId) {
      // 没打开项目（极端情况）：只在内存里换一条空对话，不落库
      set({ conversationId: newId("conv"), messages: [WELCOME], ...TRANSIENT_RESET });
      return;
    }
    try {
      const created = await chatDb.createConversation(projectId, "新对话", conversationSettings());
      // 旧会话刚才只活在前端（还没进过历史列表）——重新从库里拉一遍，它才真正变成「历史」
      const list = await chatDb.listConversations(projectId).catch(() => []);
      set({
        conversationId: created.id,
        conversations: list.filter((c) => c.id !== created.id).map(toConversation),
        messages: [WELCOME],
        ...TRANSIENT_RESET,
      });
    } catch (e) {
      console.error("[chat] 新建会话失败：", e);
    }
  },

  switchConversation: async (id) => {
    const { projectId, conversationId, messages, conversations } = get();
    if (!projectId || id === conversationId) return;
    // 先把队列里没落盘的消息写完，否则读目标对话时可能读到半截，切回来那条也会缺消息
    await flushChatWrites();

    // 切换前把当前对话的名字写进库：不写的话它在历史里永远叫「新对话」，
    // 用户切走以后就分不清哪条是刚才聊的（2026-12-12 反馈「不显示切换前那一条」）
    const currentTitle = conversationTitle(messages);
    if (messages.some((m) => m.role === "user" && m.text.trim())) {
      await chatDb.renameConversation(conversationId, currentTitle).catch(() => {});
    }

    try {
      const rows = await chatDb.messages(id);
      const restored = rowsToState(rows);
      // 目标标成「最近使用」，切回来 / 重新打开项目时它排在最前
      await chatDb.touchConversation(id).catch(() => {});
      const list = await chatDb.listConversations(projectId);
      const target = list.find((c) => c.id === id);
      const settings = parseObject<{ effort?: unknown; llmModelId?: string | null; imageModelId?: string | null }>(
        target?.settings,
        {},
      );

      const others = list.filter((c) => c.id !== id).map(toConversation);
      // 库里的列表万一漏了切换前那条（写过标题但读取失败），用内存里的标题补上，
      // 保证「切走之后还能在列表里看到它」
      if (!others.some((c) => c.id === conversationId)) {
        others.unshift({
          id: conversationId,
          title: currentTitle,
          updatedAt: Date.now(),
          messageCount: messages.length,
        });
      }

      const runs = restored.runs;
      set({
        conversationId: id,
        conversations: others,
        // 有内容的会话不再前置欢迎语（那是空白对话的提示，塞在历史对话顶部很怪）
        messages: restored.messages.length > 0 ? restored.messages : [WELCOME],
        ...TRANSIENT_RESET,
        runs,
        recentNodeIds: producedNodeIds(runs),
        effort: normalizeEffort(settings.effort ?? get().effort),
        llmModelId: typeof settings.llmModelId === "string" ? settings.llmModelId : null,
        imageModelId:
          typeof settings.imageModelId === "string" ? settings.imageModelId : get().imageModelId,
      });
    } catch (e) {
      console.error("[chat] 切换会话失败：", e);
      // 切不动就把目标从历史里拿掉，免得点着没反应还一直留在列表里
      set({ conversations: conversations.filter((c) => c.id !== id) });
    }
  },

  deleteConversation: async (id) => {
    const { conversationId, projectId } = get();
    await chatDb.deleteConversation(id).catch(() => {});
    const rows = projectId ? await chatDb.listConversations(projectId).catch(() => []) : [];
    if (id === conversationId) {
      // 删的是当前这条：回到同项目的最近一条（没有就先空着，下次发送会新建）
      const next = rows[0];
      if (next) {
        await get().switchConversation(next.id);
      } else if (projectId) {
        const created = await chatDb
          .createConversation(projectId, "新对话", conversationSettings())
          .catch(() => null);
        set({
          conversationId: created?.id ?? newId("conv"),
          conversations: [],
          messages: [WELCOME],
          ...TRANSIENT_RESET,
        });
      }
      return;
    }
    set({ conversations: rows.filter((r) => r.id !== id).map(toConversation) });
  },

  /**
   * 只恢复**项目级轻量设置**（浮窗显隐 / 思考强度 / 模型偏好）。
   *
   * 消息与会话正文在两张表里，由 `loadProject` 载入 —— 这个方法刻意不再解析老 JSON 的
   * `messages` / `runs`（2026-12-11 用户明确：历史数据不兼容不迁移）。
   */
  hydrate: (json) => {
    const parsed = parseObject<{
      effort?: unknown;
      /** 旧项目的两档模式（fast / thinking），已升级为五档思考强度 */
      mode?: unknown;
      llmModelId?: string | null;
      imageModelId?: string | null;
      open?: boolean;
    }>(json, {});
    set({
      // 旧项目里的 autonomy 字段已废弃；旧 fast / thinking 映射到「低」/「高」，缺字段默认「中」
      effort: normalizeEffort(parsed.effort ?? parsed.mode),
      llmModelId: typeof parsed.llmModelId === "string" ? parsed.llmModelId : null,
      imageModelId: typeof parsed.imageModelId === "string" ? parsed.imageModelId : null,
      // 旧项目没存过显隐状态：默认展开
      open: typeof parsed.open === "boolean" ? parsed.open : true,
    });
  },

  /**
   * 项目级轻量状态（浮窗显隐 / 思考强度 / 模型偏好 / 当前会话 id）。
   *
   * **消息与执行卡不再进这里**（2026-12-11 迭代 48）：它们在 `messages` 表按条存，
   * `projects.chat` 只剩这几十字节，保存项目时不再整段重写对话。
   */
  serialize: () => ({
    effort: get().effort,
    llmModelId: get().llmModelId,
    imageModelId: get().imageModelId,
    open: get().open,
    conversationId: get().conversationId,
  }),
}));
