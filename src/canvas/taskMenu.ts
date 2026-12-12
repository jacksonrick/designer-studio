/**
 * 任务菜单的**内容与落点逻辑**：拖线菜单（`ConnectMenu`）与节点工具栏的快捷操作共用。
 *
 * 行为（2026-12-08 用户要求）：
 * - 选中的任务决定下一个节点是什么任务节点，节点名 = 任务名 + 序号（扩图1、扩图2…），之后不能切换；
 * - 「新节点」组（文生图 / GIF / SVG / 手绘）不连图片输入；只有从提示词节点拖出来时才连提示词；
 * - 「以这张图为输入」组把来源连成它的原图 / 参考图（依赖图就是原图，任务节点自己不需要先有图）；
 * - 需要先画一笔的（局部编辑 / 圈注 / 消除）**不自动弹窗**：先在任务节点的参数面板里配提示词 / 模型 / 参数，
 *   点面板上的「涂抹 / 圈注」才打开画笔，画完点「完成」再回面板点「生成」。
 */

import {
  Eraser,
  Expand,
  Film,
  Image as ImageIcon,
  Images as ImagesIcon,
  Layers,
  Paintbrush,
  Pencil,
  PencilSparkles,
  Scissors,
  Shapes,
  Sparkles,
  Type as TypeIcon,
  Wand2,
  type LucideIcon,
} from "lucide-react";
import { useCanvasStore, placeAfter } from "../store/canvas";
import { assetThumb } from "../lib/assets";
import { NO_IMAGE_REASON, REFERENCE_TASK_ID, nextTaskTitle, nodeHasImage, SKETCH_TASK_ID, taskOf } from "./tasks";
import { useTextReplaceStore } from "./textReplaceStore";
import { useSketchStore } from "./sketch/sketchStore";

export interface TaskMenuItem {
  key: string;
  label: string;
  icon: LucideIcon;
  /** 任务 id；提示词节点为 "text" */
  toolId: string;
  hint?: string;
}

/** 新节点能做的事：生图（文生图 / GIF / SVG）或手绘 */
export const FRESH_ITEMS: TaskMenuItem[] = [
  { key: "text", label: "提示词", icon: TypeIcon, toolId: "text", hint: "写一段提示词，连到别的节点上" },
  { key: "generate", label: "文生图", icon: ImageIcon, toolId: "generate", hint: "由提示词直接生成" },
  { key: "gif", label: "GIF 动图", icon: Film, toolId: "gif", hint: "由提示词生成动图" },
  { key: "svg", label: "SVG 矢量", icon: Shapes, toolId: "svg", hint: "直出静态矢量" },
  { key: "sketch", label: "手绘参考图", icon: PencilSparkles, toolId: SKETCH_TASK_ID, hint: "画一张草图，再从它拖线出去生成" },
];

/**
 * 从**提示词节点**拖出来的菜单（2026-12-09 用户要求：不能是空的）。
 *
 * 提示词节点没有画面，所以只列「用这段提示词能做的事」：文生图 / 图生图 / GIF / SVG。
 * 「图生图」建出来的节点此时还没有参考图，`syncGenerateTasks` 会让它先按文生图显示，
 * 把参考图拖进来之后自动变成图生图（参考生图）。
 */
export const PROMPT_ITEMS: TaskMenuItem[] = [
  { key: "generate", label: "文生图", icon: ImageIcon, toolId: "generate", hint: "用这段提示词直接生成" },
  { key: "reference-generate", label: "图生图", icon: ImagesIcon, toolId: "reference-generate", hint: "建好后把参考图拖进这个节点，它会自动变成图生图" },
  { key: "gif", label: "GIF 动图", icon: Film, toolId: "gif", hint: "用这段提示词生成动图" },
  { key: "svg", label: "SVG 矢量", icon: Shapes, toolId: "svg", hint: "用这段提示词直出静态矢量" },
];

/** 以这张图为输入的任务 */
export const INPUT_ITEMS: TaskMenuItem[] = [
  { key: "reference-generate", label: "参考生图", icon: ImageIcon, toolId: "reference-generate", hint: "以这张图为参考生成新图（可以再连更多参考图）" },
  { key: "instruction-edit", label: "指令改图", icon: Wand2, toolId: "instruction-edit", hint: "用一句话改这张图" },
  { key: "sticker", label: "贴纸提取", icon: Scissors, toolId: "sticker", hint: "把主体提取成透明背景贴纸" },
  { key: "inpaint", label: "局部编辑", icon: Paintbrush, toolId: "inpaint", hint: "先涂抹要重绘的区域" },
  { key: "markup-edit", label: "圈注编辑", icon: Pencil, toolId: "markup-edit", hint: "圈出要改的位置" },
  { key: "outpaint", label: "扩图", icon: Expand, toolId: "outpaint", hint: "向外扩展画幅" },
  { key: "text-replace", label: "改文字", icon: TypeIcon, toolId: "text-replace", hint: "替换图里的文案" },
  { key: "gif-ref", label: "GIF 动图", icon: Film, toolId: "gif", hint: "以这张图为参考生成动图" },
  { key: "layer-text-split", label: "图层文字分离", icon: Layers, toolId: "layer-text-split", hint: "拆成图层，文字图层可改字 / 换字体 / 调字号" },
  { key: "remove", label: "智能消除", icon: Eraser, toolId: "remove", hint: "涂抹即消（本地）" },
  { key: "matting", label: "抠图", icon: Scissors, toolId: "matting", hint: "本地主体分割" },
  { key: "upscale", label: "高清化", icon: Sparkles, toolId: "upscale", hint: "本地超分 2× / 4×" },
  { key: "text-replace-local", label: "本地改文字", icon: TypeIcon, toolId: "text-replace-local", hint: "OCR 定位 → 擦除 → 原位重渲染" },
];

/** 节点工具栏放在一级的常用任务（其余进「更多」下拉） */
export const PRIMARY_INPUT_KEYS = ["reference-generate", "inpaint"] as const;

export function inputItem(key: string): TaskMenuItem | undefined {
  return INPUT_ITEMS.find((i) => i.key === key);
}

/**
 * 在**空白处**新建一个节点（右键菜单 / 工具栏用）：新节点只能「生图」或「手绘」，外加提示词节点。
 *
 * - 不连任何输入线（要输入就从一个节点拖线出去）；
 * - 节点名 = 任务名 + 序号（文生图1、GIF 动图1…），提示词节点是「提示词 N」；
 * - 手绘：建好直接进手绘编辑器；
 * - 建完选中它，参数面板随即出现在它下方。
 */
export function createFreshNode(toolId: string, flowPos: { x: number; y: number }): string {
  const store = useCanvasStore.getState();

  if (toolId === "text") {
    const promptCount = store.nodes.filter((n) => n.type === "text").length;
    const id = store.addTextNode({ title: `提示词 ${promptCount + 1}`, x: flowPos.x, y: flowPos.y });
    store.selectOnly(id);
    return id;
  }

  const id = store.addImageNode({
    title: nextTaskTitle(toolId, store.nodes),
    x: flowPos.x,
    y: flowPos.y,
    status: "idle",
    toolId,
  });
  store.selectOnly(id);

  if (toolId === SKETCH_TASK_ID) useSketchStore.getState().openSketch(id);
  return id;
}

/**
 * 让新建的任务节点在**还没出图时**就长成原图的样子（卡片宽度固定，高度按比例算）。
 *
 * 比例取原图缩略图的宽高（与原图节点卡片用的是同一份数据，所以两边卡片一样高）；
 * 读不到就保持默认 1:1 —— 只影响占位，不影响出图。
 *
 * 只影响**空节点的样子**：出图后卡片按真实图片比例重算；出图尺寸由任务自己决定
 * （改文字 / 指令改图 / 贴纸提取 / 带蒙版的编辑跟原图走，参考生图 / 扩图看面板与弹窗）。
 */
function inheritSourceAspect(sourceId: string, newId: string): void {
  const source = useCanvasStore.getState().nodes.find((n) => n.id === sourceId);
  const hash = source?.data.assetHash;
  if (!hash) return;
  void assetThumb(hash, 512)
    .then((thumb) => {
      if (!(thumb.width > 0 && thumb.height > 0)) return;
      const node = useCanvasStore.getState().nodes.find((n) => n.id === newId);
      // 节点已被删 / 已经出图：不要覆盖
      if (!node || node.data.assetHash) return;
      useCanvasStore
        .getState()
        .updateNodeData(newId, { aspect: `${thumb.width}:${thumb.height}` });
    })
    .catch((e) => {
      console.warn("[taskMenu] 读原图比例失败，改文字节点保持默认占位：", e instanceof Error ? e.message : String(e));
    });
}

/**
 * 从来源节点创建一个任务节点（并按任务接上连线 / 打开画笔或面板）。
 * 返回新建节点的 id；图层分离（不建节点）返回 null。
 */
export function pickTask(opts: {
  sourceId: string;
  sourceType: "image" | "text";
  toolId: string;
  /** 新节点落点（画布坐标）；不传就紧跟来源节点右侧并避让已有节点 */
  flowPos?: { x: number; y: number };
}): string | null {
  const { sourceId, sourceType, toolId } = opts;
  const store = useCanvasStore.getState();
  const flowPos = opts.flowPos ?? placeAfter(store.nodes, [sourceId], 0);

  // 没有图片的节点不能连出（2026-12-09 用户要求）：先拦住，别先建一个没有输入的空任务节点
  const source = store.nodes.find((n) => n.id === sourceId);
  if (sourceType === "image" && !nodeHasImage(source)) {
    store.showNotice(NO_IMAGE_REASON);
    return null;
  }

  if (toolId === "text") {
    const promptCount = store.nodes.filter((n) => n.type === "text").length;
    const id = store.addTextNode({ title: `提示词 ${promptCount + 1}`, x: flowPos.x, y: flowPos.y });
    // 图片 → 提示词节点：作为「让模型写提示词」时的参考图
    store.connect(sourceId, id);
    store.selectOnly(id);
    return id;
  }

  // 「图层分离」入口已移除（2026-12-08 用户要求）：图层任务统一走「图层文字分离」节点，
  // 想要「只拆图层、不识别文字」把参数里的「识别文字图层」选「否」即可

  const task = taskOf(toolId);
  const id = store.addImageNode({
    title: nextTaskTitle(toolId, store.nodes),
    x: flowPos.x,
    y: flowPos.y,
    status: "idle",
    toolId,
  });

  const usesImage = task?.inputRole !== "none";
  if (sourceType === "text") {
    // 提示词节点拖出来：正文拼进新节点的提示词
    store.connect(sourceId, id);
    // 「图生图」此时还没有参考图：`connect` 里的 `syncGenerateTasks` 会把它还原成文生图，
    // 把参考图拖进来之后才变成图生图 —— 这里给一句提示，别让用户以为建错了
    if (toolId === REFERENCE_TASK_ID) {
      useCanvasStore
        .getState()
        .showNotice("把参考图拖到这个节点上，它会自动变成图生图（参考生图）");
    }
  } else if (usesImage) {
    // 依赖图就是它的原图 / 参考图（连线规则会按任务把关系定成 source / reference）
    store.connect(sourceId, id);
  }
  // 从图片拖出来的任务节点：占位比例跟原图走（不然 9:16 的原图旁边会冒出一个方块）
  if (sourceType === "image" && usesImage) inheritSourceAspect(sourceId, id);
  store.selectOnly(id);

  // 手绘：节点建好直接进编辑器
  if (toolId === SKETCH_TASK_ID) {
    useSketchStore.getState().openSketch(id);
    return id;
  }

  // 需要专用面板的任务（本地改文字）：任务节点记下来源，会话归**这个任务节点**（面板贴它右侧）
  if (task?.panel === "text-replace" && sourceType === "image") {
    useCanvasStore.getState().updateNodeData(id, { textReplaceSourceId: sourceId });
    useTextReplaceStore.getState().openTextReplace({ ownerId: id, anchorId: id });
  }
  return id;
}
