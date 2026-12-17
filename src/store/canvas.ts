/**
 * 画布 store（一个项目 = 一张画布）。
 *
 * 关键规则：
 * - 非破坏性：编辑产生新节点，原节点不动；
 * - 连线即参数：edge 表达「谁是谁的参考 / 原图」，支持多对一；
 * - 画布内容随项目持久化（见 store/projects.ts），撤销栈只在当前会话内有效；
 * - Agent 的画布写入与人工操作走同一套撤销栈。
 */

import { create } from "zustand";
import type {
  Connection,
  Edge,
  EdgeChangeset,
  Node,
  NodeChangeset,
  OnConnect,
  OnEdgesChange,
  OnNodesChange,
} from "@xyflow/react";
import { newId } from "../lib/util";
import { moveLayer } from "./layerOrder";
import { snapPosition, type AlignGuide } from "../canvas/align";
import { MAX_REFERENCE_INPUTS, NO_IMAGE_REASON, nodeHasImage, syncGenerateTasks, taskOf } from "../canvas/tasks";
import { sanitizeHistory, type NodeHistoryEntry } from "../canvas/history";
import type { SketchDoc } from "../canvas/sketch/doc";
import type { TextReplaceSession } from "../canvas/textReplaceSession";
import type { Box } from "../canvas/markupShapes";

export type StudioNodeType = "image" | "text" | "group" | "layerGroup";

export type NodeStatus = "idle" | "running" | "success" | "error";

/** 连线语义：参考图 / 原图（编辑类工具的首图）/ 提示词（提示词节点 → 其它节点）/ 派生（仅记录来源） */
export type EdgeRelation = "reference" | "source" | "prompt" | "derive";

export interface Provenance {
  sources: string[];
  prompt?: string;
  modelId?: string;
  toolId?: string;
  params?: Record<string, string | number>;
  costCny?: number;
  ts: number;
}

/* ============================================================
   图层组（图层分离的产物）
   ============================================================ */

/** 富文本 OCR 的一个样式片段 */
export interface LayerTextRun {
  text: string;
  style: {
    similar_font_family?: string;
    foreground_color?: string;
    bold?: boolean;
    italic?: boolean;
    underline?: boolean;
    strikethrough?: boolean;
    shadow?: boolean;
    translucent?: boolean;
  };
}

export interface LayerTextLine {
  box?: [number, number, number, number];
  runs: LayerTextRun[];
}

export interface LayerTextRecognition {
  text: string;
  lines: LayerTextLine[];
}

/** 图层组里的一个图层 */
export interface StudioLayer {
  id: string;
  assetHash: string;
  mime: string;
  zIndex: number;
  /** 是否为底图（底图锁定，不可拖动 / 缩放 / 旋转） */
  isBase: boolean;
  name?: string;
  description?: string;
  /** 在输出底图坐标系中的原始边界框 `[left, top, right, bottom]` */
  box?: [number, number, number, number];
  /** 图层自身的像素尺寸 */
  width?: number;
  height?: number;
  /** 用户调整后的偏移（相对原始位置，px） */
  dx: number;
  dy: number;
  scale: number;
  rotate: number;
  flipX: boolean;
  visible: boolean;
  /** 文字图层的富文本 OCR（Seedream 5.5） */
  textRecognition?: LayerTextRecognition;
  /** 用户改过的文案 / 样式（本地重排用；未改时为空 —— 未编辑的图层保持原位图，像素级保真） */
  edited?: {
    text?: string;
    color?: string;
    bold?: boolean;
    italic?: boolean;
    /** 字体族（本地字体名；缺省用 OCR 给的近似字体） */
    fontFamily?: string;
    /** 字号（底图像素；缺省由行框高度推算） */
    fontSize?: number;
    /** 字重 100–900（优先于 `bold`） */
    fontWeight?: number;
    underline?: boolean;
    strikethrough?: boolean;
    /** 字间距（底图像素） */
    letterSpacing?: number;
    /** 行高倍数（相对首行行框高度；缺省各行保持 OCR 原框） */
    lineHeight?: number;
    align?: "left" | "center" | "right";
    /** 文字阴影 */
    shadow?: boolean;
    /** 文字超出原行框时：缩字号 / 换行 / 允许溢出 */
    fit?: "shrink" | "wrap" | "overflow";
  };
  /** 图层重绘前的资产（用于「还原」） */
  previousHash?: string;
  /** 最近一次图层重绘用的说明 */
  repaintPrompt?: string;
}

export interface StudioNodeData extends Record<string, unknown> {
  title: string;
  status: NodeStatus;
  progress?: number;
  message?: string;
  /** 内容寻址 hash（节点上显示的那张 = 主图） */
  assetHash?: string;
  mime?: string;
  /**
   * 生成历史（2026-12-09 用户要求）：再次生成不会丢掉上一张，每次结果记一条，
   * 工具栏「历史」里可以回看 / 左右切换 / 设为主图（主图 = `assetHash`）。最新的在末尾。
   */
  history?: NodeHistoryEntry[];
  /**
   * @deprecated 老项目的多张产物（原来在工具栏里左右切换）。
   * 现在一次多张会落成独立节点、不再写这里；只保留读取兼容（`canvas/history.ts` 的 `historyOf`）。
   */
  variants?: { hash: string; mime: string }[];
  /** @deprecated 老项目的「当前查看第几张」，不再使用 */
  viewIndex?: number;
  aspect?: string;
  /** 生成中显示的步骤文案 */
  step?: string;
  /** 本节点正在执行 / 已执行的工具 id */
  toolId?: string;
  /** 本节点选定的模型（缺省用全局选择） */
  modelId?: string;
  /** 本节点的参数（画幅 / 张数 / 能力字段），随项目持久化，可复现 */
  params?: Record<string, string | number>;
  /** 输入提示词（画布上直接可见，便于复现） */
  prompt?: string;
  /** 扩图画框：相对卡片四边向外扩出的像素（选中「扩图」时可拖） */
  outpaintFrame?: { l: number; t: number; r: number; b: number };
  /** 扩图锁定的快捷比例（弹窗里点过比例按钮才写；没有 = 自由拖边） */
  outpaintAspect?: string;
  /**
   * 涂抹 / 圈注结果（局部编辑 / 圈注编辑 / 智能消除）：画笔点「完成」后存进来，
   * 面板的「生成」把它当作蒙版 / 标注层输入；改参数 / 改提示词不用重涂。
   */
  paint?: { kind: "mask" | "markup"; assetHash: string; boxes?: Box[] };
  /** 手绘参考图的矢量文档（`canvas/sketch/doc.ts`）：有它就能回到手绘编辑器再改 */
  sketch?: SketchDoc;

  /* ---------- 本地改文字（轨道 B） ---------- */
  /**
   * 本地改文字会话：**识别只跑一次**，OCR 行框与每行的编辑 / 已应用状态都存在这里，随项目持久化。
   * 面板 = 吸附在节点右侧的「编辑文字」（`canvas/TextReplacePanel.tsx`）。
   */
  textReplace?: TextReplaceSession;
  /** 本地改文字的结果节点：指回会话所在的原图节点（结果节点上的「编辑文字」据此重开同一个面板） */
  textReplaceSourceId?: string;

  provenance?: Provenance;

  /* ---------- 图层组（layerGroup 节点） ---------- */
  /** 底图资产 */
  baseHash?: string;
  baseMime?: string;
  /** 底图像素尺寸（图层坐标以它为基准） */
  baseWidth?: number;
  baseHeight?: number;
  layers?: StudioLayer[];
  /** 图层分离的来源节点 */
  sourceNodeId?: string;
  /** 当前选中的图层 id */
  activeLayerId?: string;
}

export type StudioNode = Node<StudioNodeData, StudioNodeType>;
export type StudioEdge = Edge<{ relation: EdgeRelation }>;

export interface CanvasSnapshot {
  nodes: StudioNode[];
  edges: StudioEdge[];
}

/** 连线结果：被规则拒绝时带上给用户看的原因 */
export interface ConnectResult {
  ok: boolean;
  /** 已经连过（幂等，不算失败） */
  existed?: boolean;
  reason?: string;
}

export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

const MAX_HISTORY = 50;
/** 吸附阈值（屏幕像素）：换算成画布坐标时要除以 zoom */
const SNAP_THRESHOLD_PX = 6;

/** 视口消毒：任何非有限数字都回落到默认值（NaN 会让 React Flow 内部 store 死循环） */
export function sanitizeViewport(v: Partial<Viewport> | undefined | null): Viewport {
  const num = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  const zoom = num(v?.zoom, 1);
  return {
    x: num(v?.x, 0),
    y: num(v?.y, 0),
    zoom: zoom > 0 ? zoom : 1,
  };
}

function cloneSnapshot(s: CanvasSnapshot): CanvasSnapshot {
  return { nodes: [...s.nodes], edges: [...s.edges] };
}

/**
 * 视图状态不该落库，也不该算「改动」：
 * - `selected`：打开项目时不该有节点是选中态（参数面板会跟着弹出来）；
 * - `dragging`：拖动中的瞬时标记；
 * - `measured`：React Flow 自己量出来的尺寸，按比例算出来的卡片尺寸才是准的。
 */
const NODE_VOLATILE_KEYS = ["selected", "dragging", "measured"] as const;
const EDGE_VOLATILE_KEYS = ["selected"] as const;

function stripKeys<T extends object>(item: T, keys: readonly string[]): T {
  const copy = { ...item } as Record<string, unknown>;
  for (const key of keys) delete copy[key];
  return copy as T;
}

/* 内容指纹：**按对象引用逐节点缓存**。
 *
 * 原来只在「整个数组」这一层缓存 —— 拖动时每帧都会生成新数组，于是每帧把整张画布
 * （含每个节点的历史、provenance、参数）序列化一遍，几十个节点就是每帧几十~上百 KB 的
 * `JSON.stringify`，是拖动卡顿的主要来源。
 * 节点的更新是**不可变**的（每次改动产生新对象），所以只有被拖的那个节点会 miss，
 * 其余节点直接命中缓存：一帧只序列化一个节点。 */
const nodePrintCache = new WeakMap<StudioNode, string>();
const edgePrintCache = new WeakMap<StudioEdge, string>();
let nodesKeyRef: StudioNode[] | null = null;
let nodesKeyCache = "";
let edgesKeyRef: StudioEdge[] | null = null;
let edgesKeyCache = "";

function nodePrint(node: StudioNode): string {
  let body = nodePrintCache.get(node);
  if (body === undefined) {
    body = JSON.stringify(stripKeys(node, NODE_VOLATILE_KEYS));
    nodePrintCache.set(node, body);
  }
  // position 单独带上：万一哪里就地改了坐标（对象引用没变），指纹也得跟着变
  return `${node.position?.x ?? 0},${node.position?.y ?? 0}|${body}`;
}

function edgePrint(edge: StudioEdge): string {
  const cached = edgePrintCache.get(edge);
  if (cached !== undefined) return cached;
  const print = JSON.stringify(stripKeys(edge, EDGE_VOLATILE_KEYS));
  edgePrintCache.set(edge, print);
  return print;
}

function nodesKey(nodes: StudioNode[]): string {
  if (nodesKeyRef !== nodes) {
    nodesKeyRef = nodes;
    nodesKeyCache = nodes.map(nodePrint).join("\n");
  }
  return nodesKeyCache;
}

function edgesKey(edges: StudioEdge[]): string {
  if (edgesKeyRef !== edges) {
    edgesKeyRef = edges;
    edgesKeyCache = edges.map(edgePrint).join("\n");
  }
  return edgesKeyCache;
}

/* ---------- 派生查询：按数组引用缓存，避免「每个节点各自全表扫一遍」 ---------- */
let nodeIndexRef: StudioNode[] | null = null;
let nodeIndexMap = new Map<string, StudioNode>();
let selectedCountRef: StudioNode[] | null = null;
let selectedCountCache = 0;

/** 按 id 取节点（O(1)；以当前 nodes 数组为键建索引） */
export function findNode(nodes: StudioNode[], id: string): StudioNode | undefined {
  if (nodeIndexRef !== nodes) {
    nodeIndexRef = nodes;
    nodeIndexMap = new Map(nodes.map((n) => [n.id, n]));
  }
  return nodeIndexMap.get(id);
}

/**
 * 选中的节点数。
 *
 * 画布上每个节点都要判断自己是不是「唯一选中」（决定要不要渲染参数面板/工具栏），
 * 以前每个节点各自 `nodes.filter(...)`，一次 store 变更就是 O(N²) —— 节点多的项目会明显卡。
 * 这里按 nodes 数组引用缓存，第一次算完后面都是 O(1)。
 */
export function selectedCountOf(nodes: StudioNode[]): number {
  if (selectedCountRef !== nodes) {
    selectedCountRef = nodes;
    let count = 0;
    for (const node of nodes) if (node.selected) count += 1;
    selectedCountCache = count;
  }
  return selectedCountCache;
}

/**
 * 会落库内容的指纹：判断「要不要保存」用。
 * 选中 / 拖动中 / 测量尺寸这些视图状态被剥掉，所以打开关闭面板、平移缩放都不会让它变。
 */
export function contentKeyOf(nodes: StudioNode[], edges: StudioEdge[]): string {
  return `${nodesKey(nodes)}|${edgesKey(edges)}`;
}

/** 节点消毒：丢弃残缺节点，补齐 position / data（缺 position 会让 MiniMap 算出 NaN） */
/** 比例（`16:9`）/ 像素（`2048x1152`）/ `auto` */
const SIZE_LIKE = /^\s*(\d+\s*:\s*\d+|\d+\s*[x×*]\s*\d+|auto)\s*$/i;
/** 分辨率还接受档位（`1K` / `1.5K` / `2K` / `3K` / `4K`） */
const TIER_LIKE = /^\s*\d+(\.\d+)?\s*K\s*$/i;

/**
 * 尺寸类参数只接受「比例 / 像素 / 档位 / auto」。
 *
 * 坏值（比如历史遗留的 `NaNxNaN`）直接丢掉：留着的话每次生成都会报「分辨率「NaNxNaN」无法解析」，
 * 而且会随项目一直存着；丢掉后调度层会按比例 + 默认档位重新推一个合法尺寸。
 */
function sanitizeSizeParams(params: unknown): Record<string, string | number> {
  if (!params || typeof params !== "object" || Array.isArray(params)) return {};
  const next: Record<string, string | number> = { ...(params as Record<string, string | number>) };
  for (const key of ["size", "target_size"] as const) {
    const value = next[key];
    if (typeof value === "string" && value.trim() !== "" && !SIZE_LIKE.test(value)) {
      delete next[key];
    }
  }
  const resolution = next.resolution;
  if (
    typeof resolution === "string" &&
    resolution.trim() !== "" &&
    !SIZE_LIKE.test(resolution) &&
    !TIER_LIKE.test(resolution)
  ) {
    delete next.resolution;
  }
  return next;
}

export function sanitizeNodes(nodes: unknown): StudioNode[] {
  if (!Array.isArray(nodes)) return [];
  const num = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return nodes
    .filter((n): n is StudioNode => !!n && typeof (n as StudioNode).id === "string")
    .map((n) => stripKeys(n, NODE_VOLATILE_KEYS))
    .map((n) => {
      // 载入时不可能还有「生成中」的节点：上次退出 / 崩溃 / 切走项目时请求已经断了，
      // 留着 `running` 会让节点永久转圈、生成按钮也点不动 —— 统一复位成 idle。
      const stale = n.data?.status === "running";
      return {
        ...n,
        type: n.type ?? "image",
        position: {
          x: num(n.position?.x, 0),
          y: num(n.position?.y, 0),
        },
        data: {
          ...(n.data ?? {}),
          title: typeof n.data?.title === "string" ? n.data.title : "节点",
          status: (stale ? "idle" : (n.data?.status ?? "idle")) as NodeStatus,
          ...(stale ? { progress: undefined, step: undefined, message: undefined } : {}),
          ...(n.data?.params !== undefined ? { params: sanitizeSizeParams(n.data.params) } : {}),
          ...(Array.isArray(n.data?.history)
            ? { history: sanitizeHistory(n.data.history) }
            : {}),
        },
      };
    });
}

export function sanitizeEdges(edges: unknown): StudioEdge[] {
  if (!Array.isArray(edges)) return [];
  return edges
    .filter(
      (e): e is StudioEdge =>
        !!e && typeof (e as StudioEdge).id === "string" && !!(e as StudioEdge).source && !!(e as StudioEdge).target,
    )
    // 旧项目里的折线边统一成贝塞尔曲线
    .map((e) => (e.type === "smoothstep" || !e.type ? { ...e, type: "default" } : e))
    .map((e) => stripKeys(e, EDGE_VOLATILE_KEYS));
}

/** 新建图片节点的入参（`addImageNode` / `addImageNodes` 共用） */
export interface NewImageNode {
  title: string;
  x: number;
  y: number;
  aspect?: string;
  status?: NodeStatus;
  prompt?: string;
  toolId?: string;
  modelId?: string;
  params?: Record<string, string | number>;
  assetHash?: string;
  mime?: string;
  provenance?: Provenance;
}

export interface CanvasState {
  nodes: StudioNode[];
  edges: StudioEdge[];
  past: CanvasSnapshot[];
  future: CanvasSnapshot[];
  viewport: Viewport;
  /** 有未保存的改动 */
  dirty: boolean;
  /** 正在拖动节点（拖动期间节点上不渲染参数面板，保证跟手） */
  dragging: boolean;
  /** 拖动时的对齐参考线（松手后自动清空） */
  guides: AlignGuide[];
  /** 画布上的一次性提示（连线被规则拒绝等），由 CanvasView 渲染并定时清掉 */
  notice: string | null;

  setNodes: (updater: StudioNode[] | ((nodes: StudioNode[]) => StudioNode[])) => void;
  setEdges: (updater: StudioEdge[] | ((edges: StudioEdge[]) => StudioEdge[])) => void;

  onNodesChange: OnNodesChange<StudioNode>;
  onEdgesChange: OnEdgesChange<StudioEdge>;
  onConnect: OnConnect;

  setViewport: (v: Viewport) => void;
  setDragging: (dragging: boolean) => void;
  clearGuides: () => void;
  showNotice: (text: string) => void;
  clearNotice: () => void;

  /** 离散操作前调用，压入撤销栈 */
  pushHistory: () => void;
  undo: () => void;
  redo: () => void;

  addImageNode: (init: NewImageNode) => string;
  /**
   * 一次新建多个图片节点（一次生成多张时用）：**只压一次撤销栈**，⌘Z 一次撤掉整批。
   */
  /**
   * 批量新建图片节点（一次生成多张时用）。
   * `keepHistory`：调用方刚刚已经压过撤销栈（一次生成应该只占一步撤销），不要再压。
   */
  addImageNodes: (inits: NewImageNode[], opts?: { keepHistory?: boolean }) => string[];
  /** 新建提示词节点（type=text）：title 是节点名，prompt 是提示词正文 */
  addTextNode: (init: { title: string; text?: string; x: number; y: number }) => string;
  /** 新建图层组节点（图层分离的结果） */
  addLayerGroupNode: (init: {
    title: string;
    x: number;
    y: number;
    baseHash: string;
    baseMime: string;
    baseWidth: number;
    baseHeight: number;
    layers: StudioLayer[];
    sourceNodeId?: string;
    toolId?: string;
    modelId?: string;
    prompt?: string;
    provenance?: Provenance;
  }) => string;
  /** 改某个图层的变换 / 可见性 / 文案 */
  updateLayer: (nodeId: string, layerId: string, patch: Partial<StudioLayer>) => void;
  /** 调整图层顺序（上移 / 下移 / 置顶 / 置底）；底图固定在最底 */
  reorderLayer: (nodeId: string, layerId: string, move: "up" | "down" | "top" | "bottom") => void;
  /** 改图层组的 data（选中图层等） */
  updateGroup: (nodeId: string, patch: Partial<StudioNodeData>) => void;

  connect: (source: string, target: string, relation?: EdgeRelation) => ConnectResult;
  /** 删掉一条连线（节点参数面板里断开参考图） */
  disconnect: (edgeId: string) => void;
  /** 只选中某个节点（null = 取消全部选中） */
  selectOnly: (id: string | null) => void;
  updateNodeData: (id: string, patch: Partial<StudioNodeData>) => void;
  setNodeStatus: (id: string, status: NodeStatus, patch?: Partial<StudioNodeData>) => void;
  removeNodes: (ids: string[]) => void;
  clear: () => void;

  /** 用项目数据整体替换画布（切换项目时调用；不写撤销栈） */
  loadSnapshot: (snapshot: CanvasSnapshot, viewport?: Viewport) => void;
  snapshot: () => CanvasSnapshot;
  markSaved: () => void;
}

export const useCanvasStore = create<CanvasState>((set, get) => ({
  nodes: [],
  edges: [],
  past: [],
  future: [],
  viewport: { x: 0, y: 0, zoom: 1 },
  dirty: false,
  dragging: false,
  guides: [],
  notice: null,

  setNodes: (updater) =>
    set((s) => ({
      nodes: typeof updater === "function" ? updater(s.nodes) : updater,
      dirty: true,
    })),

  setEdges: (updater) =>
    set((s) => ({
      edges: typeof updater === "function" ? updater(s.edges) : updater,
      dirty: true,
    })),

  // React Flow v13：changeset 自带 applyTo（v12 的 applyNodeChanges 已移除）
  onNodesChange: ((changes: NodeChangeset<StudioNode>) => {
    /**
     * 键盘删除（Backspace / Delete）与 React Flow 内部删除走的是「变更流」，
     * **不会经过 `removeNodes()`** —— 这里必须补齐它做的两件事，否则：
     * - 删掉的节点进不了撤销栈，⌘Z 要么恢复不了、要么连带回退上一次的所有改动；
     * - 删掉来源节点后，失去全部图片入边的「参考生图」不会回落成文生图，面板一直报缺输入。
     */
    const removing = changes.getByType("remove").length > 0;
    if (removing) get().pushHistory();

    set((s) => {
      let next = changes.applyTo(s.nodes);
      let edges = s.edges;
      if (removing) {
        const alive = new Set(next.map((n) => n.id));
        // 节点被删时它两端的连线也一并丢掉（不依赖 onEdgesChange 的到达顺序）
        edges = s.edges.filter((e) => alive.has(e.source) && alive.has(e.target));
        next = syncGenerateTasks(next, edges);
      }
      const prevById = new Map(s.nodes.map((n) => [n.id, n]));

      const movingIds = new Set(next.filter((n) => n.dragging === true).map((n) => n.id));
      /**
       * 松手这一帧：React Flow 收尾时（XYDrag 的 end → updateNodePositions(dragItems, false)）
       * 会用 dragItems 里「按指针算出的**未吸附**绝对位置」再发一次 position 变更（dragging=false）。
       * 我们的吸附只在 dragging=true 时生效，所以这一帧必须把位置还原成上一帧已经吸附好的值，
       * 否则节点会在松开鼠标的瞬间往指针方向弹开几个像素（对齐线贴合了、节点却没停在那）。
       */
      const endedIds = new Set(
        next
          .filter((n) => n.dragging !== true && prevById.get(n.id)?.dragging === true)
          .map((n) => n.id),
      );

      if (movingIds.size === 0 && endedIds.size === 0) {
        // 只选中 / 只量尺寸（打开关闭面板、React Flow 首次测量）不算改动，不该触发保存
        const dirty = removing || nodesKey(next) !== nodesKey(s.nodes) ? true : s.dirty;
        return { nodes: next, edges, dirty, guides: [] };
      }

      // 拖动中的节点做自动对齐：在变更落地的这一帧就改位置，
      // 这样 React Flow 下一帧按指针算出的绝对位置不会把它顶回去（不会抖、也不会累积偏移）
      const busy = new Set([...movingIds, ...endedIds]);
      const others = next.filter((n) => !busy.has(n.id)).map(rectOf);
      const zoom = s.viewport.zoom > 0 ? s.viewport.zoom : 1;
      const threshold = SNAP_THRESHOLD_PX / zoom;
      let guides: AlignGuide[] = [];

      const snapped = next.map((n) => {
        // 刚结束拖动：保持上一帧的吸附结果，不让收尾的那次 position 变更顶回去
        if (endedIds.has(n.id)) {
          const prev = prevById.get(n.id);
          if (!prev) return n;
          if (prev.position.x === n.position.x && prev.position.y === n.position.y) return n;
          return { ...n, position: prev.position };
        }
        if (!movingIds.has(n.id)) return n;
        const prev = prevById.get(n.id);
        // 这一帧位置没变（只是选中状态变化等）就不动
        if (prev && prev.position.x === n.position.x && prev.position.y === n.position.y) return n;
        if (others.length === 0) return n;

        const result = snapPosition(rectOf(n), others, threshold);
        if (guides.length === 0) guides = result.guides;
        if (result.x === n.position.x && result.y === n.position.y) return n;
        return { ...n, position: { x: result.x, y: result.y } };
      });

      const dirty = removing || nodesKey(snapped) !== nodesKey(s.nodes) ? true : s.dirty;
      return { nodes: snapped, edges, dirty, guides };
    });
  }) as OnNodesChange<StudioNode>,

  onEdgesChange: ((changes: EdgeChangeset<StudioEdge>) => {
    set((s) => {
      const next = changes.applyTo(s.edges);
      // 只选中连线不算改动
      const changed = edgesKey(next) !== edgesKey(s.edges);
      return {
        edges: next,
        // 删线（选中连线按 Delete）也要让节点任务跟着变
        nodes: changed ? syncGenerateTasks(s.nodes, next) : s.nodes,
        dirty: changed ? true : s.dirty,
      };
    });
  }) as OnEdgesChange<StudioEdge>,

  onConnect: ((connection: Connection) => {
    if (!connection.source || !connection.target) return;
    const result = get().connect(connection.source, connection.target, "reference");
    if (!result.ok && result.reason) get().showNotice(result.reason);
  }) as OnConnect,

  // 平移 / 缩放只是看画布的方式，不算项目改动：不置 dirty、不触发保存
  // （视口会随下一次真正的内容保存一起落库）
  setViewport: (viewport) => set({ viewport: sanitizeViewport(viewport) }),
  setDragging: (dragging) => set({ dragging }),
  clearGuides: () => set({ guides: [] }),
  showNotice: (text) => set({ notice: text }),
  clearNotice: () => set({ notice: null }),

  pushHistory: () =>
    set((s) => ({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), cloneSnapshot(s)],
      future: [],
    })),

  undo: () => {
    const { past, nodes, edges } = get();
    const prev = past[past.length - 1];
    if (!prev) return;
    set({
      nodes: prev.nodes,
      edges: prev.edges,
      past: past.slice(0, -1),
      future: [cloneSnapshot({ nodes, edges }), ...get().future],
      dirty: true,
    });
  },

  redo: () => {
    const { future, nodes, edges } = get();
    const next = future[0];
    if (!next) return;
    set({
      nodes: next.nodes,
      edges: next.edges,
      past: [...get().past, cloneSnapshot({ nodes, edges })],
      future: future.slice(1),
      dirty: true,
    });
  },

  addImageNode: (init) => get().addImageNodes([init])[0]!,

  addImageNodes: (inits, opts) => {
    if (inits.length === 0) return [];
    if (!opts?.keepHistory) get().pushHistory();
    const created = inits.map((init) => {
      const {
        title,
        x,
        y,
        aspect = "1:1",
        status = "idle",
        prompt,
        toolId,
        modelId,
        params,
        assetHash,
        mime,
        provenance,
      } = init;
      return {
        id: newId("img"),
        type: "image" as const,
        position: { x, y },
        data: { title, status, aspect, prompt, toolId, modelId, params, assetHash, mime, provenance },
      };
    });
    set((s) => ({ nodes: [...s.nodes, ...created], dirty: true }));
    return created.map((n) => n.id);
  },

  addTextNode: ({ title, text = "", x, y }) => {
    const id = newId("txt");
    get().pushHistory();
    set((s) => ({
      nodes: [
        ...s.nodes,
        {
          id,
          type: "text",
          position: { x, y },
          data: { title, status: "idle", prompt: text },
        },
      ],
      dirty: true,
    }));
    return id;
  },

  addLayerGroupNode: ({
    title,
    x,
    y,
    baseHash,
    baseMime,
    baseWidth,
    baseHeight,
    layers,
    sourceNodeId,
    toolId,
    modelId,
    prompt,
    provenance,
  }) => {
    const id = newId("lyr");
    get().pushHistory();
    set((s) => ({
      nodes: [
        ...s.nodes,
        {
          id,
          type: "layerGroup",
          position: { x, y },
          data: {
            title,
            status: "success",
            baseHash,
            baseMime,
            baseWidth,
            baseHeight,
            layers,
            sourceNodeId,
            toolId,
            modelId,
            prompt,
            provenance,
          },
        },
      ],
      dirty: true,
    }));
    return id;
  },

  updateLayer: (nodeId, layerId, patch) =>
    set((s) => ({
      nodes: s.nodes.map((n) =>
        n.id === nodeId && n.data.layers
          ? {
              ...n,
              data: {
                ...n.data,
                layers: n.data.layers.map((l) => (l.id === layerId ? { ...l, ...patch } : l)),
              },
            }
          : n,
      ),
      dirty: true,
    })),

  reorderLayer: (nodeId, layerId, move) => {
    const node = get().nodes.find((n) => n.id === nodeId);
    if (!node?.data.layers) return;
    const next = moveLayer(node.data.layers, layerId, move);
    if (next === node.data.layers) return;
    get().pushHistory();
    set((s) => ({
      nodes: s.nodes.map((n) =>
        n.id === nodeId ? { ...n, data: { ...n.data, layers: next } } : n,
      ),
      dirty: true,
    }));
  },

  updateGroup: (nodeId, patch) =>
    set((s) => ({
      nodes: s.nodes.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, ...patch } } : n)),
      dirty: true,
    })),

  connect: (source, target, relation = "reference") => {
    if (source === target) return { ok: false, reason: "不能把节点连到自己" };
    const { nodes, edges } = get();
    if (edges.some((e) => e.source === source && e.target === target)) {
      return { ok: true, existed: true };
    }
    const from = nodes.find((n) => n.id === source);
    const to = nodes.find((n) => n.id === target);
    if (!from || !to) return { ok: false, reason: "节点已不存在" };

    // 没有图片的节点不能连出（2026-12-09 用户要求）：空节点 / 生成中 / 手绘还没画都没有可引用的图。
    // 提示词节点本来就是「只供给提示词」，不受这条限制。
    if (from.type === "image" && !nodeHasImage(from)) {
      return { ok: false, reason: NO_IMAGE_REASON };
    }

    if (from.type === "text") {
      // 提示词节点连出去 = 给对方供给提示词（内容会拼进对方的提示词）；不受图片输入规则限制
      relation = "prompt";
    } else if (to.type === "text") {
      // 图片 → 提示词节点：作为「让模型写提示词」时的参考图
      relation = "reference";
    } else if (to.type === "layerGroup") {
      // 图层组是**产物节点**（不是任务节点）：只接受「派生」连线，不受任务输入规则限制
      relation = "derive";
    } else {
      const task = taskOf(to.data.toolId);
      if (!task) {
        return { ok: false, reason: "这个节点没有任务，不能接收图片输入；从它右侧 + 拖出去创建任务节点" };
      }
      // 文生图节点也接受图片输入（2026-12-08 用户要求）：接上第一张就变成图生图，之后按参考生图的规则（可多对一）
      const becomesReference = task.toolId === "generate";
      if (task.inputRole === "none" && !becomesReference) {
        return {
          ok: false,
          reason: `「${task.label}」节点不接受图片输入；从它右侧 + 拖出去，选择要做的任务`,
        };
      }
      const imageInputs = edges.filter(
        (e) => e.target === target && e.data?.relation !== "prompt",
      ).length;
      if (task.multiInput || becomesReference) {
        if (imageInputs >= MAX_REFERENCE_INPUTS) {
          return { ok: false, reason: `参考图最多 ${MAX_REFERENCE_INPUTS} 张` };
        }
      } else if (imageInputs >= 1) {
        return {
          ok: false,
          reason: `「${task.label}」只接受一张输入图（只有参考生图可以多对一）`,
        };
      }
      // 关系由任务决定：编辑类 = 原图（依赖图即原图），参考类 = 参考图
      relation = task.inputRole === "source" ? "source" : "reference";
    }

    get().pushHistory();
    set((s) => {
      const edges: StudioEdge[] = [
        ...s.edges,
        {
          id: newId("edge"),
          source,
          target,
          type: "default",
          data: { relation },
        },
      ];
      // 文生图节点接上图片 → 变图生图（任务与节点名一起换）
      return { edges, nodes: syncGenerateTasks(s.nodes, edges), dirty: true };
    });
    return { ok: true };
  },

  disconnect: (edgeId) => {
    if (!get().edges.some((e) => e.id === edgeId)) return;
    get().pushHistory();
    set((s) => {
      const edges = s.edges.filter((e) => e.id !== edgeId);
      // 图生图的图片入边全断 → 变回文生图
      return { edges, nodes: syncGenerateTasks(s.nodes, edges), dirty: true };
    });
  },

  selectOnly: (id) =>
    set((s) => ({
      nodes: s.nodes.map((n) => (n.id === id ? { ...n, selected: true } : n.selected ? { ...n, selected: false } : n)),
    })),

  updateNodeData: (id, patch) =>
    set((s) => ({
      nodes: s.nodes.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...patch } } : n)),
      dirty: true,
    })),

  setNodeStatus: (id, status, patch) =>
    set((s) => ({
      nodes: s.nodes.map((n) =>
        n.id === id ? { ...n, data: { ...n.data, status, ...patch } } : n,
      ),
      dirty: true,
    })),

  removeNodes: (ids) => {
    get().pushHistory();
    const drop = new Set(ids);
    set((s) => {
      const nodes = s.nodes.filter((n) => !drop.has(n.id));
      const edges = s.edges.filter((e) => !drop.has(e.source) && !drop.has(e.target));
      // 删掉来源节点后：失去全部图片入边的图生图变回文生图
      return { nodes: syncGenerateTasks(nodes, edges), edges, dirty: true };
    });
  },

  clear: () => {
    get().pushHistory();
    set({ nodes: [], edges: [], dirty: true });
  },

  loadSnapshot: (snapshot, viewport) => {
    const edges = sanitizeEdges(snapshot.edges);
    return set({
      // 载入时顺手对齐一次：老项目里「没有参考图的图生图」会变回文生图
      nodes: syncGenerateTasks(sanitizeNodes(snapshot.nodes), edges),
      edges,
      past: [],
      future: [],
      // 视口必须是有限数字，否则 React Flow 的 transform 会变成 NaN 并引发内部 store 死循环
      viewport: sanitizeViewport(viewport),
      dirty: false,
    });
  },

  // 落库用的快照：去掉选中 / 拖动中 / 测量尺寸这些视图状态
  snapshot: () => ({
    nodes: get().nodes.map((n) => stripKeys(n, NODE_VOLATILE_KEYS)),
    edges: get().edges.map((e) => stripKeys(e, EDGE_VOLATILE_KEYS)),
  }),

  markSaved: () => set({ dirty: false }),
}));

/* ============================================================
   选择器（纯函数）
   ============================================================ */

/** 某节点的全部入边（谁把它当作参考 / 原图） */
export function incomingEdges(edges: StudioEdge[], nodeId: string): StudioEdge[] {
  return edges.filter((e) => e.target === nodeId);
}

/** 画布上第一个有图的节点（项目封面用） */
export function firstAssetHash(nodes: StudioNode[]): string | null {
  for (const n of nodes) {
    const hash = n.data.assetHash;
    if (typeof hash === "string" && hash) return hash;
  }
  return null;
}

/** 新节点的落点：接在输入节点右侧，多张时纵向排开（旧接口，保留给无锚点场景） */
export function nextPosition(
  nodes: StudioNode[],
  anchors: { x: number; y: number }[],
  index = 0,
): { x: number; y: number } {
  if (anchors.length > 0) {
    const right = Math.max(...anchors.map((a) => a.x));
    const top = Math.min(...anchors.map((a) => a.y));
    return { x: right + 320, y: top + index * 220 };
  }
  const right = nodes.length > 0 ? Math.max(...nodes.map((n) => n.position.x)) : 0;
  const top = nodes.length > 0 ? Math.min(...nodes.map((n) => n.position.y)) : 0;
  return { x: right + 320, y: top + index * 220 };
}

/* ============================================================
   提示词节点（type=text）：被别的节点引用时，正文拼进对方的提示词
   ============================================================ */

/** 提示词节点的正文（旧项目里正文存在 title 上，这里一并兼容） */
export function promptTextOf(node: StudioNode): string {
  if (node.type !== "text") return "";
  const text = typeof node.data.prompt === "string" ? node.data.prompt : "";
  return text.trim() ? text : "";
}

/** 连到某个节点上的全部提示词节点（按连线顺序；正文为空的也算，面板上要显示节点名并允许断开） */
export function referencedPromptNodes(
  nodes: StudioNode[],
  edges: StudioEdge[],
  targetId: string,
): StudioNode[] {
  const sources = edges.filter((e) => e.target === targetId).map((e) => e.source);
  return nodes.filter((n) => n.type === "text" && sources.includes(n.id));
}

/** 把引用的提示词拼到本节点提示词后面：先本节点自己的，再按连线顺序追加 */
export function composePrompt(base: string, refs: { title: string; text: string }[]): string {
  const parts = [base.trim()];
  for (const ref of refs) {
    const text = ref.text.trim();
    if (text) parts.push(text);
  }
  return parts.filter(Boolean).join("\n\n");
}

/* ============================================================
   新节点落点：紧跟被引用节点之后（Agent / 拖线菜单共用）
   ============================================================ */

export const NODE_DEFAULT_WIDTH = 240;
export const NODE_DEFAULT_HEIGHT = 200;
const GAP_X = 96;
const GAP_Y = 48;
/** 避让时四周留的余量，避免两个节点贴在一起 */
const AVOID_MARGIN = 24;

interface NodeRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function rectOf(node: StudioNode): NodeRect {
  return {
    x: node.position.x,
    y: node.position.y,
    w: node.measured?.width ?? NODE_DEFAULT_WIDTH,
    h: node.measured?.height ?? NODE_DEFAULT_HEIGHT,
  };
}

function intersects(a: NodeRect, b: NodeRect): boolean {
  return (
    a.x < b.x + b.w + AVOID_MARGIN &&
    a.x + a.w + AVOID_MARGIN > b.x &&
    a.y < b.y + b.h + AVOID_MARGIN &&
    a.y + a.h + AVOID_MARGIN > b.y
  );
}

/**
 * 新节点落点：**紧跟锚点节点右侧**（同一行），多张向下排。
 *
 * - 有锚点（被 @ / 被连线的节点）→ 落在最右锚点的右边缘之后；
 * - 无锚点 → 落在整张画布最右侧节点之后；
 * - 与已有节点相交时继续向右避让，不会盖住已有内容。
 */
export function placeAfter(
  nodes: StudioNode[],
  anchorIds: string[],
  index = 0,
): { x: number; y: number } {
  const rects = nodes.map(rectOf);
  const anchors = nodes.filter((n) => anchorIds.includes(n.id));

  let x: number;
  let y: number;

  if (anchors.length > 0) {
    const anchorRects = anchors.map(rectOf);
    const right = Math.max(...anchorRects.map((r) => r.x + r.w));
    const top = Math.min(...anchorRects.map((r) => r.y));
    const tallest = Math.max(...anchorRects.map((r) => r.h));
    x = right + GAP_X;
    y = top + index * (tallest + GAP_Y);
  } else if (rects.length > 0) {
    const right = Math.max(...rects.map((r) => r.x + r.w));
    const top = Math.min(...rects.map((r) => r.y));
    x = right + GAP_X;
    y = top + index * (NODE_DEFAULT_HEIGHT + GAP_Y);
  } else {
    x = 0;
    y = index * (NODE_DEFAULT_HEIGHT + GAP_Y);
  }

  const candidate: NodeRect = { x, y, w: NODE_DEFAULT_WIDTH, h: NODE_DEFAULT_HEIGHT };
  for (let i = 0; i < 60; i += 1) {
    const hit = rects.find((r) => intersects(candidate, r));
    if (!hit) break;
    candidate.x = hit.x + hit.w + GAP_X;
  }

  return { x: candidate.x, y: candidate.y };
}

