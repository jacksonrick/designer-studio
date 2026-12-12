/**
 * 节点任务表：**每个图片节点只做一件事**。
 *
 * 规则（2026-12-08 用户要求）：
 * - 新节点（空白处 / 工具栏新建）只能是「生图」或「手绘」：文生图 / GIF / SVG / 手绘；
 * - 任务节点由**拖动手柄弹出的菜单**创建，节点名 = 任务名 + 序号（扩图1、扩图2…），**创建后不能切换**；
 * - 任务节点的输入来自**连线**：依赖图就是它的原图 / 参考图，节点自己不需要先有图；
 * - **只有「参考生图」可以多对一**（多张图连一个节点），其余任务一张输入图、一个节点对多个下游。
 *
 * 能力门控仍然统一走 `providers/registry`；这里只描述「在画布上怎么用」。
 */

/** 任务需要的图片输入：不需要 / 参考图 / 原图（依赖图即原图） */
export type TaskInputRole = "none" | "reference" | "source";

export interface NodeTask {
  /** 工具 id；「手绘」不是工具，用 `SKETCH_TASK_ID` */
  toolId: string;
  /** 节点名（= 任务名）：扩图1、扩图2… */
  label: string;
  inputRole: TaskInputRole;
  /** 是否允许多张输入图（只有参考生图） */
  multiInput: boolean;
  /** 执行前必须先在输入图上画蒙版 / 标注层 */
  paint?: "mask" | "markup";
  /** 执行前先打开专用面板（不是画笔） */
  panel?: "text-replace";
  /** 执行前先在弹窗里拖扩图画框（和画笔一样：弹窗只负责调整，生成在面板点） */
  frame?: boolean;
  /** 本地模型能力（零成本、素材不出机） */
  local?: boolean;
  /** 能不能从空白处直接新建（只有生图与手绘） */
  fresh: boolean;
  hint?: string;
}

/** 手绘任务：不是 registry 里的工具，节点上只有草图 */
export const SKETCH_TASK_ID = "sketch";

/** 多对一（参考生图）的参考图上限 */
export const MAX_REFERENCE_INPUTS = 10;

/**
 * 节点有没有图（2026-12-09 用户要求：**没有图片的节点不允许连接下一个节点**）。
 *
 * 空节点 / 生成中 / 手绘还没画 → false：既不能从它右侧 `+` 拖出任务节点，
 * 也不能把线拖到别的节点上（`store.connect` / `taskMenu.pickTask` / `CanvasView` 拖线结束都按它拦）。
 * 只看 `data.assetHash`（对外提供的那张 = 主图）；提示词节点与图层组不适用这条规则。
 */
export function nodeHasImage(node: { data?: { assetHash?: string } } | undefined): boolean {
  return typeof node?.data?.assetHash === "string" && node.data.assetHash.length > 0;
}

/** 「没有图片」的统一提示（拖线菜单 / 连线 / 快捷操作共用同一句） */
export const NO_IMAGE_REASON = "这个节点还没有图片，先生成一张再连接下一个节点";

export const NODE_TASKS: NodeTask[] = [
  /* ---------- 新节点能做的事：生图 / 手绘 ---------- */
  {
    toolId: "generate",
    label: "文生图",
    inputRole: "none",
    multiInput: false,
    fresh: true,
    hint: "由提示词直接生成",
  },
  {
    toolId: "gif",
    label: "GIF 动图",
    inputRole: "reference",
    multiInput: false,
    fresh: true,
    hint: "原生输出循环动图，可参考",
  },
  {
    toolId: "svg",
    label: "SVG 矢量",
    inputRole: "none",
    multiInput: false,
    fresh: true,
    hint: "直出静态矢量",
  },
  {
    toolId: SKETCH_TASK_ID,
    label: "手绘",
    inputRole: "none",
    multiInput: false,
    fresh: true,
    hint: "画一张草图，再参考生成",
  },

  /* ---------- 以依赖图为输入的任务（拖手柄创建） ---------- */
  {
    toolId: "reference-generate",
    label: "参考生图",
    inputRole: "reference",
    multiInput: true,
    fresh: false,
    hint: "根据参考图生成新的图片（支持多张）",
  },
  {
    toolId: "instruction-edit",
    label: "指令改图",
    inputRole: "source",
    multiInput: false,
    fresh: false,
    hint: "用一句话改这张图",
  },
  {
    toolId: "sticker",
    label: "贴纸提取",
    inputRole: "source",
    multiInput: false,
    fresh: false,
    hint: "把主体提取成透明背景贴纸",
  },
  {
    toolId: "inpaint",
    label: "局部编辑",
    inputRole: "source",
    multiInput: false,
    paint: "mask",
    fresh: false,
    hint: "在输入图上涂抹要重绘的区域",
  },
  {
    toolId: "markup-edit",
    label: "圈注编辑",
    inputRole: "source",
    multiInput: false,
    paint: "markup",
    fresh: false,
    hint: "在输入图上圈出要改的位置",
  },
  {
    toolId: "outpaint",
    label: "扩图",
    inputRole: "source",
    multiInput: false,
    frame: true,
    fresh: false,
    hint: "使用云端模型，扩展图片画幅",
  },
  {
    toolId: "text-replace",
    label: "改文字",
    inputRole: "source",
    multiInput: false,
    fresh: false,
    hint: "使用云端模型，替换图片里的文案",
  },
  {
    toolId: "layer-text-split",
    label: "图层文字分离",
    inputRole: "source",
    multiInput: false,
    fresh: false,
    hint: "将图片拆成底图 + 多个透明图层，含文字识别",
  },
  {
    toolId: "remove",
    label: "智能消除",
    inputRole: "source",
    multiInput: false,
    paint: "mask",
    local: true,
    fresh: false,
    hint: "涂抹即消，使用本地模型，消除图片上的内容",
  },
  {
    toolId: "matting",
    label: "抠图",
    inputRole: "source",
    multiInput: false,
    local: true,
    fresh: false,
    hint: "使用本地模型，将图片分割主体与背景",
  },
  {
    toolId: "upscale",
    label: "高清化",
    inputRole: "source",
    multiInput: false,
    local: true,
    fresh: false,
    hint: "使用本地模型，将图片高清化，支持2倍/4倍",
  },
  {
    toolId: "text-replace-local",
    label: "本地改文字",
    inputRole: "source",
    multiInput: false,
    panel: "text-replace",
    local: true,
    fresh: false,
    hint: "OCR 定位 → 擦除 → 原位重渲染",
  },
];

/** 已下线的任务 → 回落成什么（老项目里还留着这些 toolId） */
const REMOVED_TASK_FALLBACK: Record<string, string> = {
  "group-generate": "generate",
};

/** 老项目 / 异常数据里的 toolId → 现在有效的任务 id；认不出来返回 undefined（导入的图片节点没有任务） */
export function resolveTaskId(toolId: string | undefined | null): string | undefined {
  if (typeof toolId !== "string" || !toolId) return undefined;
  const mapped = REMOVED_TASK_FALLBACK[toolId] ?? toolId;
  return NODE_TASKS.some((t) => t.toolId === mapped) ? mapped : undefined;
}

export function taskOf(toolId: string | undefined | null): NodeTask | undefined {
  const id = resolveTaskId(toolId);
  return id ? NODE_TASKS.find((t) => t.toolId === id) : undefined;
}

/** 节点任务名：任务名 + 序号（扩图1、扩图2…），序号按同任务已有节点数往后排 */
export function nextTaskTitle(
  toolId: string,
  nodes: { data: { toolId?: string } }[],
): string {
  const task = taskOf(toolId);
  const label = task?.label ?? "图片节点";
  const same = nodes.filter((n) => resolveTaskId(n.data.toolId) === task?.toolId).length;
  return `${label}${same + 1}`;
}

/* ---------- 文生图 ↔ 图生图：节点有没有图片入边，决定它是哪一种 ---------- */

/** 文生图节点接上图片引用后变成的任务（图生图，可多对一） */
export const REFERENCE_TASK_ID = "reference-generate";

interface SyncNode {
  id: string;
  type?: string;
  data: { toolId?: string; title?: string };
}

interface SyncEdge {
  source: string;
  target: string;
  data?: { relation?: string } | undefined;
}

/**
 * 让「生图节点」的任务跟它的**图片入边**保持一致（2026-12-08 用户要求）：
 *
 * - 文生图节点一旦被引用（接上图片入边）→ 变成图生图（参考生图，可多对一）；
 * - 图生图的图片入边全部断开 / 来源被删 → 变回文生图（否则它没有参考图可生成）。
 *
 * 提示词节点的入边不算图片引用；来源节点已不存在的悬空边也不算。
 * 纯函数、幂等：没有要改的节点时原样返回同一个数组。
 */
export function syncGenerateTasks<N extends SyncNode>(nodes: N[], edges: SyncEdge[]): N[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const imageInputs = new Map<string, number>();
  for (const e of edges) {
    if (e.data?.relation === "prompt") continue;
    const from = byId.get(e.source);
    if (!from || from.type === "text") continue;
    imageInputs.set(e.target, (imageInputs.get(e.target) ?? 0) + 1);
  }

  let changed = false;
  const next = nodes.map((n) => {
    const toolId = resolveTaskId(n.data.toolId);
    if (toolId !== "generate" && toolId !== REFERENCE_TASK_ID) return n;
    const want = (imageInputs.get(n.id) ?? 0) > 0 ? REFERENCE_TASK_ID : "generate";
    if (toolId === want) return n;
    changed = true;
    const others = nodes.filter((o) => o.id !== n.id);
    return {
      ...n,
      data: { ...n.data, toolId: want, title: nextTaskTitle(want, others) },
    } as N;
  });
  return changed ? next : nodes;
}

export const ASPECT_OPTIONS = ["1:1", "9:16", "16:9", "3:4", "4:3", "3:2", "2:3", "21:9"];

/** 分辨率档位（面板会按模型能力收窄） */
export const RESOLUTION_OPTIONS = ["1.5K", "2K", "3K"];

/** 背景（三档；透明背景要模型能力支持） */
export const BACKGROUND_OPTIONS: { label: string; value: string }[] = [
  { label: "自动", value: "auto" },
  { label: "保留背景", value: "opaque" },
  { label: "透明背景", value: "transparent" },
];

/** 生成数量（一次生成多张 → 全部落进同一个节点，可切换 / 设为主图） */
export const COUNT_OPTIONS = [1, 2, 4];
