/**
 * 节点参数面板：选中节点后长在它正下方。
 *
 * 布局：任务名 → 输入（原图 / 参考图 / 提示词节点）→ 提示词 → 分辨率 / 比例 / 背景 / 生成数量（按钮组）
 * → 其余任务字段，底栏是「模型 ▾ + 生成」。
 *
 * 每个节点自带一套参数（写回节点 data），因此随项目持久化、可复现、可逐节点重跑。
 *
 * 规则（2026-12-08 用户要求）：
 * - **每个节点只做一件事**：任务由拖手柄菜单决定，面板里**不能切换**；
 * - 输入来自**连线**：依赖图就是它的原图 / 参考图，节点自己不需要先有图；
 * - 执行结果**替换这个节点的图**（再次生成），不再生成新节点；多张产物在节点工具栏里切换 / 设为主图。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { optimizeNodePrompt } from "./promptOptimize";
import {
  Sparkles,
  Square,
  Type as TypeIcon,
  X,
} from "lucide-react";
import { registry } from "../providers";
import type { ToolInputField } from "../providers/types";
import { getImageModel, providerLabel } from "../models/catalog";
import {
  composePrompt,
  promptTextOf,
  useCanvasStore,
  type StudioNode,
} from "../store/canvas";
import { useSettingsStore } from "../store/settings";
import { useChatStore } from "../store/chat";
import { useCatalogStore } from "../store/catalog";
import { hasKeyForModel, useCredentialsStore } from "../store/credentials";
import { imageCostCny, hasPrice } from "../models/pricing";
import { formatCny } from "../lib/util";
import {
  SKETCH_TASK_ID,
  taskOf,
  ASPECT_OPTIONS,
  RESOLUTION_OPTIONS,
  BACKGROUND_OPTIONS,
  COUNT_OPTIONS,
} from "./tasks";
import { parseSize } from "../providers/model/image/types";
import { usePainterStore } from "./painterStore";
import { useOutpaintStore } from "./outpaintStore";
import { bboxTag } from "./markupShapes";
import { useTextReplaceStore } from "./textReplaceStore";
import { PANEL_WIDTH, inspectorLayer, useInspectorPosition } from "./inspectorPosition";
import { runJob, type JobInput } from "./runJob";
import { cancelJob } from "./jobs";
import { runLayerTextSplit } from "./layerJob";
import { AssetThumb } from "./AssetThumb";

const CONTROL: React.CSSProperties = {
  background: "var(--surface-control)",
  color: "var(--text-primary)",
  border: "0.5px solid var(--border-subtle)",
};

/** 面板里所有输入框 / 下拉统一 32px 高（与全局 --control-h 一致） */
const FIELD_CLASS = "h-[32px] rounded-[8px] px-2 text-[12px] leading-[16px]";

/** 按钮组：选中项白描边 */
function groupButtonStyle(active: boolean, disabled = false): React.CSSProperties {
  return {
    background: "var(--surface-control)",
    color: disabled
      ? "var(--text-tertiary)"
      : active
        ? "var(--text-primary)"
        : "var(--text-secondary)",
    border: active ? "1px solid var(--text-primary)" : "0.5px solid var(--border-subtle)",
    opacity: disabled ? 0.45 : 1,
  };
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-[13px] leading-[18px]" style={{ color: "var(--text-secondary)" }}>
      {children}
    </span>
  );
}

/** 比例小图标：按比例画一个小圆角矩形 */
function AspectGlyph({ aspect }: { aspect: string }) {
  const [w, h] = aspect.split(":").map(Number);
  const ratio = w && h ? w / h : 1;
  const max = 12;
  const width = ratio >= 1 ? max : Math.max(5, Math.round(max * ratio));
  const height = ratio >= 1 ? Math.max(5, Math.round(max / ratio)) : max;
  return (
    <span
      aria-hidden
      style={{
        width,
        height,
        borderRadius: 3,
        border: "1.2px solid currentColor",
        display: "inline-block",
      }}
    />
  );
}

/** 比例 + 长边像素 → 16 倍数 WxH */
function pixelsForAspect(aspect: string, longEdge: number): { w: number; h: number } {
  const [aw, ah] = aspect.split(":").map(Number);
  const ratio = aw && ah ? aw / ah : 1;
  const round16 = (v: number) => Math.max(16, Math.round(v / 16) * 16);
  return ratio >= 1
    ? { w: round16(longEdge), h: round16(longEdge / ratio) }
    : { w: round16(longEdge * ratio), h: round16(longEdge) };
}

/** 分辨率预设的长边像素（按模型总像素范围过滤） */
const LONG_EDGE_PRESETS = [1536, 2048, 2816, 3840];

/** 面板里要渲染的「其余」参数字段：排除提示词、资产类与四组 */
const GROUP_KEYS = new Set(["prompt", "size", "resolution", "background", "count"]);

/**
 * 出图尺寸跟着原图走的任务（工具请求里带 `size_follows_source`，见 `builtinToolProvider`）：
 * 面板上不给比例 / 分辨率，只提示一句，免得用户以为能把 9:16 的图改成方的。
 */
const FOLLOWS_SOURCE_TOOLS = new Set(["text-replace", "instruction-edit", "sticker"]);

function paramFields(toolId: string): ToolInputField[] {
  const tool = registry.getTool(toolId);
  if (!tool) return [];
  return tool.inputs.filter(
    (f) =>
      !GROUP_KEYS.has(f.key) && f.type !== "asset" && f.type !== "assets" && f.type !== "longtext",
  );
}

function defaultParams(toolId: string): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  const tool = registry.getTool(toolId);
  if (!tool) return out;
  for (const f of tool.inputs) {
    if (f.key === "prompt") continue;
    if (f.type === "asset" || f.type === "assets" || f.type === "longtext") continue;
    if (f.default !== undefined && typeof f.default !== "boolean") out[f.key] = f.default;
    else if (f.type === "size") out[f.key] = "1:1";
  }
  return out;
}

export function NodeInspector({ node }: { node: StudioNode }) {
  const nodes = useCanvasStore((s) => s.nodes);
  const edges = useCanvasStore((s) => s.edges);
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  const disconnect = useCanvasStore((s) => s.disconnect);
  const effective = useCatalogStore((s) => s.effective);
  const keys = useCredentialsStore((s) => s.items);
  /** 「设置 → 默认模型」的图像默认模型：节点没单独选过时先选它 */
  const defaultModelId = useSettingsStore((s) => s.defaultImageModelId);
  const chatOpen = useChatStore((s) => s.open);
  const openPainter = usePainterStore((s) => s.openPainter);
  const openOutpaint = useOutpaintStore((s) => s.openOutpaint);
  const openTextReplace = useTextReplaceStore((s) => s.openTextReplace);

  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 自定义宽高默认收起（保持面板不滚动）；当前尺寸不在预设里时自动展开 */
  const [customOpen, setCustomOpen] = useState(false);
  /**
   * 提示词优化（2026-12-11 用户要求）：结果**单独显示**在输入框下方，点「替换」才写回节点；
   * 执行模型固定用「设置 → 默认模型」的 LLM 默认模型，不让人选。
   */
  const [opt, setOpt] = useState<{ running: boolean; text: string; message: string }>({
    running: false,
    text: "",
    message: "",
  });
  const optAbort = useRef<AbortController | null>(null);
  /** 任务创建后不能切换：认不出任务（导入的图片 / 手绘节点）就没有参数面板 */
  const task = taskOf(node.data.toolId);
  const toolId = task?.toolId ?? "";
  const tool = toolId && toolId !== SKETCH_TASK_ID ? registry.getTool(toolId) : undefined;
  const hasAsset = typeof node.data.assetHash === "string" && node.data.assetHash.length > 0;
  const hasPromptField = tool?.inputs.some((f) => f.key === "prompt") ?? false;
  const promptRequired = tool?.inputs.some((f) => f.key === "prompt" && f.required) ?? false;
  /**
   * 带蒙版 / 标注层的编辑（局部编辑 / 圈注编辑 / 智能消除）：出图尺寸**跟着原图走**，
   * 面板上的比例 / 分辨率不生效 —— 云端要求蒙版与首图同尺寸，请求尺寸也必须一致（见 `alignOverlay.ts`）
   */
  const sizeFollowsSource = !!task?.paint;
  const hasSize = !sizeFollowsSource && (tool?.inputs.some((f) => f.key === "size") ?? false);
  const hasResolution =
    !sizeFollowsSource && (tool?.inputs.some((f) => f.key === "resolution") ?? false);
  const hasBackground = tool?.inputs.some((f) => f.key === "background") ?? false;
  const hasCount = tool?.inputs.some((f) => f.key === "count") ?? false;

  const params = node.data.params ?? {};
  /** 扩图的目标画幅由「调整」弹窗写（`data.outpaintFrame`），面板里不再给下拉 */
  const fields = useMemo(
    () => paramFields(toolId).filter((f) => !(task?.frame && f.key === "target_size")),
    [toolId, task?.frame],
  );

  // 换了节点就把上一版的优化结果收掉（避免张冠李戴）
  useEffect(() => {
    optAbort.current?.abort();
    setOpt({ running: false, text: "", message: "" });
  }, [node.id]);

  useEffect(() => () => optAbort.current?.abort(), []);

  async function runOptimize() {
    if (opt.running) return;
    const current = node.data.prompt ?? "";
    if (!current.trim()) {
      setOpt({ running: false, text: "", message: "先写一句需求或提示词，再点优化" });
      return;
    }
    optAbort.current?.abort();
    const ac = new AbortController();
    optAbort.current = ac;
    setOpt({ running: true, text: "", message: "" });
    const result = await optimizeNodePrompt({
      nodeId: node.id,
      current,
      taskName: tool?.displayName,
      signal: ac.signal,
    });
    if (ac.signal.aborted) return;
    setOpt({ running: false, text: result.text, message: result.message });
  }

  /** 面板落点：始终在节点正下方、不跟随画布缩放（见 `inspectorPosition.ts`） */
  const { pos, panelRef } = useInspectorPosition(
    node.id,
    `${toolId}|${node.position.x}|${node.position.y}|${nodes.length}|${chatOpen}`,
  );

  // 切换任务时补齐该任务的默认参数
  useEffect(() => {
    if (!toolId) return;
    const defaults = defaultParams(toolId);
    const missing = Object.keys(defaults).filter((k) => params[k] === undefined);
    if (missing.length === 0) return;
    const patch: Record<string, string | number> = {};
    for (const k of missing) {
      const value = defaults[k];
      if (value !== undefined) patch[k] = value;
    }
    updateNodeData(node.id, { params: { ...params, ...patch } });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toolId, node.id]);

  const models = useMemo(() => {
    if (!toolId) return [];
    const { available } = registry.resolveModelsForTool(toolId);
    return available;
  }, [toolId, effective]);

  /** 模型按供应商分组（本地模型单独一组） */
  const groupedModels = useMemo(() => {
    const groups = new Map<string, typeof models>();
    for (const m of models) {
      const label = m.kind === "cloud" ? providerLabel(m.providerId) : "本地";
      const list = groups.get(label);
      if (list) list.push(m);
      else groups.set(label, [m]);
    }
    return [...groups.entries()].map(([label, list]) => ({ label, models: list }));
  }, [models]);

  // 节点自己选过就用节点的；没选过先看「设置 → 默认模型」的图像默认模型（只认云模型：
  // 本地模型是图像处理算法，不能当默认模型）；都没有才取第一个可用的
  const modelId = models.find((m) => m.id === node.data.modelId)?.id
    ?? models.find((m) => m.id === defaultModelId && m.kind === "cloud")?.id
    ?? models[0]?.id
    ?? "";
  const model = models.find((m) => m.id === modelId);
  const modelSpec = model ? getImageModel(model.id) : undefined;

  /** 尺寸控制方式：像素（Seedream / 2.6）/ 标准三档（2.5）/ 只能档位（Gemini） */
  const sizeMode: "pixels" | "standard" | "tier" = useMemo(() => {
    const declared = modelSpec?.limits?.sizeMode;
    if (declared) return declared;
    const api = modelSpec?.imageApi;
    return api === "openai-images" || api === "openai-compatible-images" ? "standard" : "tier";
  }, [modelSpec]);

  /** 只能传档位时的档位选项（来自 catalog） */
  const declaredTiers = useMemo(
    () => modelSpec?.params?.find((p) => p.key === "resolution")?.options?.map((o) => o.value),
    [modelSpec],
  );
  const tierOptions = useMemo(
    () => (declaredTiers && declaredTiers.length > 0 ? declaredTiers : RESOLUTION_OPTIONS),
    [declaredTiers],
  );

  /** 当前分辨率（像素）；没填就按比例 + 默认长边推一个 */
  const currentPixels = useMemo(() => {
    const parsed = parseSize(String(params.resolution ?? ""));
    if (parsed.kind === "pixels" && parsed.width && parsed.height) {
      return { w: parsed.width, h: parsed.height };
    }
    return pixelsForAspect(String(params.size ?? "1:1"), 2048);
  }, [params.resolution, params.size]);

  /** 像素预设：按模型总像素范围过滤 */
  const pixelPresets = useMemo(() => {
    const aspect = String(params.size ?? "1:1");
    const [minTotal, maxTotal] = modelSpec?.limits?.pixelRange ?? [0, Number.MAX_SAFE_INTEGER];
    return LONG_EDGE_PRESETS.map((edge) => pixelsForAspect(aspect, edge))
      .map((px) => ({ ...px, text: `${px.w}x${px.h}`, total: px.w * px.h }))
      .filter((px) => px.total >= minTotal && px.total <= maxTotal);
  }, [params.size, modelSpec]);

  /** 当前尺寸不在预设里（用户手填过）→ 自动展开自定义宽高 */
  const customNeeded = useMemo(() => {
    if (sizeMode !== "pixels") return false;
    const text = `${currentPixels.w}x${currentPixels.h}`;
    return !pixelPresets.some((px) => px.text === text);
  }, [sizeMode, currentPixels, pixelPresets]);

  useEffect(() => {
    if (customNeeded) setCustomOpen(true);
  }, [customNeeded]);

  /** 当前像素是否超出模型允许范围（面板里提前提示，调度层还会再校验一次） */
  const pixelOutOfRange = useMemo(() => {
    const range = modelSpec?.limits?.pixelRange;
    if (!range) return null;
    const total = currentPixels.w * currentPixels.h;
    if (total < range[0] || total > range[1]) {
      return `当前 ${currentPixels.w}×${currentPixels.h}（${total} 像素）超出该模型范围 ${range[0]}–${range[1]}`;
    }
    return null;
  }, [modelSpec, currentPixels]);

  /** 背景：OpenAI 与火山方舟有 background 字段；Gemini 只有 Nano Banana 3 支持；透明背景还要模型能力 */
  const backgroundSupport = useMemo(() => {
    const api = modelSpec?.imageApi;
    const supportsField =
      api === "openai-images" ||
      api === "openai-compatible-images" ||
      api === "ark-images" ||
      (api === "gemini-image" && (modelSpec?.features?.includes("transparent_bg") ?? false));
    return {
      opaque: supportsField,
      transparent: supportsField && (modelSpec?.features?.includes("transparent_bg") ?? false),
    };
  }, [modelSpec]);

  /** 入边 = 参考图（**只有图片才叫参考**）；原图 = 自身（编辑类） */
  const incoming = useMemo(
    () =>
      edges
        .filter((e) => e.target === node.id)
        .map((e) => ({ edge: e, node: nodes.find((n) => n.id === e.source) }))
        .filter(
          (x): x is { edge: typeof x.edge; node: StudioNode } =>
            !!x.node && x.node.type !== "text",
        ),
    [edges, nodes, node.id],
  );

  /**
   * 连进来的提示词节点：它们的正文会拼进本节点的提示词。
   * 面板上显示**节点名**（不叫「参考」），正文为空也照样显示，方便断开。
   */
  const promptRefs = useMemo(
    () =>
      edges
        .filter((e) => e.target === node.id)
        .map((e) => ({ edge: e, node: nodes.find((n) => n.id === e.source) }))
        .filter(
          (x): x is { edge: typeof x.edge; node: StudioNode } =>
            !!x.node && x.node.type === "text",
        )
        .map((x) => ({
          id: x.node.id,
          edgeId: x.edge.id,
          title: x.node.data.title,
          text: promptTextOf(x.node),
        })),
    [nodes, edges, node.id],
  );

  const needsSource = task?.inputRole === "source";
  /** 输入图（依赖图）：有资产的那张；画笔 / 改字面板都在它上面开 */
  const inputNode = incoming.find((x) => !!x.node.data.assetHash)?.node;
  const sourceReady = !needsSource || !!inputNode;

  /**
   * 本次实际会发出去的提示词 = 本节点自己的 + 连进来的提示词节点正文。
   * **提示词必填的判断按它算**（2026-12-09 用户要求：接了提示词节点时，节点自己不填也能生成）。
   */
  const composedPrompt = composePrompt(node.data.prompt ?? "", promptRefs);
  const hasPrompt = composedPrompt.trim().length > 0;

  /** 可用参考图数量（入边里有图的） */
  const refCount = incoming.filter((x) => !!x.node.data.assetHash).length;
  const requiresRefs = tool?.inputs.some((f) => f.key === "references" && f.required) ?? false;
  /** 必填的非资产参数是否都填了（如改文字的新文案） */
  const missingRequired = fields.some(
    (f) => f.required && (params[f.key] === undefined || String(params[f.key]).trim() === ""),
  );

  function setParam(key: string, value: string | number) {
    const next = { ...params, [key]: value };
    const patch: Parameters<typeof updateNodeData>[1] = { params: next };
    // 只有「输出比例」会改这张卡片的形状；扩图的 target_size 属于**结果节点**，不能改原图卡片
    if (key === "size") patch.aspect = String(value);
    updateNodeData(node.id, patch);
  }

  /** 换比例：分辨率保持当前长边，重算另一条边（像素模式） */
  function setAspect(aspect: string) {
    const next: Record<string, string | number> = { ...params, size: aspect };
    if (sizeMode === "pixels") {
      const longEdge = Math.max(currentPixels.w, currentPixels.h);
      const px = pixelsForAspect(aspect, longEdge);
      next.resolution = `${px.w}x${px.h}`;
    }
    updateNodeData(node.id, { params: next, aspect });
  }

  /** 换像素尺寸 */
  function setPixels(w: number, h: number) {
    // 输入框被清空 / 填了非法值时 `Number()` 会给 NaN：绝不能把 `NaNxNaN` 写进节点参数
    // （否则每次生成都会报「分辨率「NaNxNaN」无法解析」，而且会随项目一直存着）
    if (!Number.isFinite(w) || !Number.isFinite(h)) return;
    const width = Math.max(16, Math.round(w));
    const height = Math.max(16, Math.round(h));
    updateNodeData(node.id, { params: { ...params, resolution: `${width}x${height}` } });
  }

  /** 涂抹 / 圈注类任务：画笔点「完成」后才有蒙版 / 标注层（`data.paint`） */
  const paintReady = !task?.paint || node.data.paint?.kind === task.paint;
  /** 扩图：弹窗点「完成」后才有画框与目标画幅（`data.outpaintFrame`） */
  const frameReady = !task?.frame || !!node.data.outpaintFrame;

  /**
   * 「这个节点正在跑」——本地 running 只是乐观态，面板卸载重挂就丢了；
   * 节点状态 `running` 才是准的（也用来避免重复提交 → 重复计费 / 结果互相覆盖）。
   * 两者任一为真时，底栏按钮变成「停止」。
   */
  const busy = running || node.data.status === "running";

  const canRun =
    !running &&
    // 这个节点已经在生成中就不要再发一次（面板卸载重挂会丢掉本地 `running`，
    // 不看节点状态的话同一个节点能被重复提交 → 重复计费、结果互相覆盖）
    node.data.status !== "running" &&
    !!tool &&
    sourceReady &&
    paintReady &&
    frameReady &&
    (!promptRequired || hasPrompt) &&
    (!tool.needsModel || !!modelId) &&
    !missingRequired &&
    (!requiresRefs || refCount > 0);

  const count = Number(params.count ?? 1) || 1;
  const estimate = model ? imageCostCny(model) * count : 0;

  async function generate() {
    if (!canRun || !tool || !task) return;
    setRunning(true);
    setError(null);

    // 输入全部来自连线：依赖图就是原图（编辑类）或参考图（参考类）
    const inputs: JobInput[] = incoming
      .filter(({ node: src }) => !!src.data.assetHash)
      .map(({ node: src }) => ({
        role: task.inputRole === "source" ? ("source" as const) : ("reference" as const),
        nodeId: src.id,
      }));

    let prompt = composedPrompt;

    // 图层文字分离：产物是**图层组**（不是图片节点），走专用执行器
    if (toolId === "layer-text-split") {
      const result = await runLayerTextSplit(node.id, prompt);
      setRunning(false);
      if (result.cancelled) return;
      if (!result.ok) setError(result.message);
      return;
    }

    // 涂抹 / 圈注：蒙版 / 标注层是画笔点「完成」时存下来的资产（改参数 / 改提示词不用重涂）
    if (task.paint) {
      const paint = node.data.paint;
      if (!paint || paint.kind !== task.paint) {
        setRunning(false);
        setError(task.paint === "mask" ? "先点「涂抹」画出要处理的区域，再生成" : "先点「圈注」圈出要改的位置，再生成");
        return;
      }
      inputs.push({ role: task.paint, assetHash: paint.assetHash });
      // 框选的像素坐标：模型支持交互编辑时写进提示词（Seedream 的 <bbox> 语法）
      if (paint.boxes && paint.boxes.length > 0 && model?.features.includes("interactive_edit")) {
        prompt = `${prompt}；修改区域：${paint.boxes.map(bboxTag).join(" ")}`;
      }
      // 智能消除没有提示词字段：给个占位，别发空串
      if (!prompt.trim() && !hasPromptField) prompt = "消除涂抹区域";
    }

    const result = await runJob({
      toolId,
      prompt,
      params,
      inputs,
      // 再次生成 = 替换这个节点的图（不再新建节点）
      targetNodeId: node.id,
      modelId: modelId || null,
      title: node.data.title,
    });

    setRunning(false);
    // 取消不是失败：不弹红字（节点已经还原成「生成前那样」）
    if (result.cancelled) return;
    if (!result.ok) setError(result.message);
  }

  const layer = typeof document === "undefined" ? null : inspectorLayer();
  if (!tool || !task || !layer) return null;

  return createPortal(
    <div
      ref={panelRef}
      data-role="node-inspector"
      className="chrome nodrag nowheel absolute flex flex-col rounded-[14px] border"
      style={{
        borderColor: "var(--border-subtle)",
        width: PANEL_WIDTH,
        left: pos?.left ?? 0,
        top: pos?.top ?? 0,
        transform: "translateX(-50%)",
        pointerEvents: "auto",
        // 首次测量前先不显示，避免闪一下在左上角
        visibility: pos ? "visible" : "hidden",
      }}
      role="group"
      aria-label="节点参数"
      onPointerDown={(e) => e.stopPropagation()}
    >
      {/* 内容区：按内容自然全高（不限高、不滚动）；底栏跟在内容下面 */}
      <div className="flex flex-col gap-1 p-2 [&>*]:shrink-0">
        {/* 任务：这个节点只做这一件事，创建后不能切换 */}
        <div className="flex items-center gap-1">
          <span
            data-role="node-task"
            className="shrink-0 rounded-[6px] px-1 py-0.5 text-[13px] leading-[16px]"
            style={{ color: "var(--text-primary)" }}
          >
            {task.label}
          </span>
          <span className="min-w-0 truncate text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            {task.hint}
          </span>
        </div>

        {/* 输入：原图 / 参考图 / 提示词节点（全部来自连线） */}
        {(incoming.length > 0 || promptRefs.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {promptRefs.map((ref) => (
              <span
                key={`prompt-${ref.id}`}
                data-role="prompt-ref"
                className="flex h-[32px] max-w-[220px] items-center gap-1 rounded-[8px] px-2 text-[12px] leading-[16px]"
                style={CONTROL}
                title={ref.text || "这个提示词节点还没有正文"}
              >
                <TypeIcon size={13} aria-hidden style={{ color: "var(--text-tertiary)" }} />
                <span className="min-w-0 truncate">{ref.title}</span>
                <button
                  type="button"
                  aria-label="断开这个提示词节点"
                  onClick={() => disconnect(ref.edgeId)}
                  className="shrink-0 opacity-70 hover:opacity-100"
                >
                  <X size={12} aria-hidden />
                </button>
              </span>
            ))}
            {incoming.map(({ edge, node: src }) => (
              <span
                key={edge.id}
                data-role={needsSource ? "source-chip" : "reference-chip"}
                className="flex h-[32px] items-center gap-1 rounded-[8px] p-1 pr-1.5 text-[12px] leading-[16px]"
                style={CONTROL}
              >
                <AssetThumb hash={src.data.assetHash} size={20} />
                {needsSource ? "原图" : "参考"}
                <button
                  type="button"
                  aria-label={needsSource ? "断开这张原图" : "断开这张参考图"}
                  onClick={() => disconnect(edge.id)}
                  className="opacity-70 hover:opacity-100"
                >
                  <X size={12} aria-hidden />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* 提示词 */}
        {hasPromptField && promptRefs.length > 0 && (
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            生成时把提示词节点的正文拼在这段提示词之后
          </p>
        )}
        {hasPromptField && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
              提示词
            </span>
            <button
              type="button"
              data-role="prompt-optimize"
              onClick={() => void runOptimize()}
              disabled={opt.running}
              title="用默认语言模型重写一版更完整的提示词（不会自动替换）"
              className="flex h-[24px] items-center gap-1 rounded-[6px] px-1.5 text-[11px] leading-[16px] hover:bg-[var(--surface-control)] disabled:opacity-50"
              style={{ color: "var(--text-secondary)" }}
            >
              <Sparkles size={12} aria-hidden />
              {opt.running ? "优化中…" : "优化"}
            </button>
          </div>
        )}
        {hasPromptField && (
          <textarea
            data-role="prompt-input"
            value={node.data.prompt ?? ""}
            onChange={(e) => updateNodeData(node.id, { prompt: e.target.value })}
            rows={3}
            placeholder={
              promptRefs.length > 0
                ? "已连入提示词节点：这里可以留空，也可以再补充"
                : "描述你想要生成的画面"
            }
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void generate();
              }
            }}
            className="w-full resize-y rounded-[8px] px-2 py-1.5 text-[13px] leading-[20px] outline-none"
            style={{ ...CONTROL, minHeight: 68 }}
          />
        )}
        {hasPromptField && (opt.running || opt.text || opt.message) && (
          <div
            data-role="prompt-optimize-result"
            className="flex flex-col gap-2 rounded-[8px] p-2"
            style={{ background: "var(--surface-app)", border: "0.5px solid var(--border-subtle)" }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                优化结果
              </span>
              <button
                type="button"
                aria-label="关闭优化结果"
                onClick={() => setOpt({ running: false, text: "", message: "" })}
                className="flex h-[20px] w-[20px] items-center justify-center rounded-[6px] hover:bg-[var(--surface-control)]"
                style={{ color: "var(--text-tertiary)" }}
              >
                <X size={12} aria-hidden />
              </button>
            </div>
            <p
              className="max-h-[140px] overflow-y-auto whitespace-pre-wrap text-[12px] leading-[18px]"
              style={{ color: opt.text ? "var(--text-primary)" : "var(--text-tertiary)" }}
            >
              {opt.running ? "正在重写…" : opt.text || opt.message}
            </p>
            {!opt.running && opt.text && (
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  data-role="prompt-optimize-again"
                  onClick={() => void runOptimize()}
                  className="h-[26px] rounded-[6px] px-2 text-[11px] leading-[16px] hover:bg-[var(--surface-control)]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  再优化
                </button>
                <button
                  type="button"
                  data-role="prompt-optimize-replace"
                  onClick={() => {
                    updateNodeData(node.id, { prompt: opt.text });
                    setOpt({ running: false, text: "", message: "" });
                  }}
                  className="h-[26px] rounded-[6px] px-2 text-[11px] leading-[16px]"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  替换
                </button>
              </div>
            )}
          </div>
        )}

        {/* 四组参数 */}
        {task.paint && !paintReady && (
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            先点下面的「{task.paint === "mask" ? "涂抹" : "圈注"}」在原图上画好区域，完成后再生成
          </p>
        )}
        {task.frame && !frameReady && (
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            先点下面的「调整」拖出要扩展的画幅，完成后再生成
          </p>
        )}
        {task.frame && frameReady && (
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            目标画幅 {String(params.target_size ?? "1:1")}
          </p>
        )}
        {sizeFollowsSource && (
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            出图尺寸跟随原图（带蒙版 / 标注的编辑不能改画幅）
          </p>
        )}
        {FOLLOWS_SOURCE_TOOLS.has(toolId) && (
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            出图尺寸跟随原图（{toolId === "sticker" ? "只抠主体，不换画幅" : "只改内容，不换画幅"}）
          </p>
        )}

        {hasResolution && (
          <div className="flex flex-col gap-1">
            <SectionLabel>分辨率</SectionLabel>

            {sizeMode === "pixels" && (
              <>
                <div className="grid grid-cols-5 gap-1">
                  {pixelPresets.map((px) => (
                    <button
                      key={px.text}
                      type="button"
                      aria-pressed={`${currentPixels.w}x${currentPixels.h}` === px.text}
                      onClick={() => setPixels(px.w, px.h)}
                      className="h-[32px] rounded-[8px] text-[11px] leading-[14px]"
                      style={groupButtonStyle(`${currentPixels.w}x${currentPixels.h}` === px.text)}
                    >
                      {px.w}×{px.h}
                    </button>
                  ))}
                  <button
                    type="button"
                    aria-expanded={customOpen}
                    onClick={() => setCustomOpen((v) => !v)}
                    className="h-[32px] rounded-[8px] text-[11px] leading-[14px]"
                    style={groupButtonStyle(customOpen)}
                  >
                    自定义
                  </button>
                </div>
                {/* 自定义宽高：分辨率很重要，不能只给档位 */}
                {customOpen && (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min={16}
                      step={16}
                      value={currentPixels.w}
                      aria-label="宽度"
                      onChange={(e) => setPixels(Number(e.target.value), currentPixels.h)}
                      className={`w-[76px] ${FIELD_CLASS}`}
                      style={CONTROL}
                    />
                    <span className="text-[12px]" style={{ color: "var(--text-tertiary)" }}>
                      ×
                    </span>
                    <input
                      type="number"
                      min={16}
                      step={16}
                      value={currentPixels.h}
                      aria-label="高度"
                      onChange={(e) => setPixels(currentPixels.w, Number(e.target.value))}
                      className={`w-[76px] ${FIELD_CLASS}`}
                      style={CONTROL}
                    />
                    <span className="text-[12px]" style={{ color: "var(--text-tertiary)" }}>
                      px
                    </span>
                  </div>
                )}
                {pixelOutOfRange && (
                  <p className="text-[12px] leading-[16px]" style={{ color: "var(--status-danger)" }}>
                    {pixelOutOfRange}
                  </p>
                )}
              </>
            )}

            {sizeMode === "standard" && (
              <div className="grid grid-cols-3 gap-1.5">
                {["1024x1024", "1536x1024", "1024x1536"].map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={String(params.resolution ?? "") === value}
                    onClick={() => setParam("resolution", value)}
                    className="h-[32px] rounded-[8px] text-[12px] leading-[16px]"
                    style={groupButtonStyle(String(params.resolution ?? "") === value)}
                  >
                    {value.replace("x", "×")}
                  </button>
                ))}
              </div>
            )}

            {sizeMode === "tier" && (
              <div className="grid grid-cols-4 gap-1.5">
                {tierOptions.map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={String(params.resolution ?? "") === value}
                    onClick={() => setParam("resolution", value)}
                    className="h-[32px] rounded-[8px] text-[12px] leading-[16px]"
                    style={groupButtonStyle(String(params.resolution ?? "") === value)}
                  >
                    {value}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {hasSize && (
          <div className="flex flex-col gap-1">
            <SectionLabel>比例</SectionLabel>
            <div className="grid grid-cols-8 gap-1">
              {ASPECT_OPTIONS.map((a) => (
                <button
                  key={a}
                  type="button"
                  aria-pressed={String(params.size ?? "1:1") === a}
                  aria-label={`比例 ${a}`}
                  onClick={() => setAspect(a)}
                  className="flex h-[44px] flex-col items-center justify-center gap-0.5 rounded-[8px] text-[11px] leading-[14px]"
                  style={groupButtonStyle(String(params.size ?? "1:1") === a)}
                >
                  <AspectGlyph aspect={a} />
                  {a}
                </button>
              ))}
            </div>
          </div>
        )}

        {(hasBackground || hasCount) && (
          <div className="grid grid-cols-2 gap-3">
            {hasBackground && (
              <div className="flex flex-col gap-1">
                <SectionLabel>背景</SectionLabel>
                <div className="grid grid-cols-3 gap-1.5">
                  {BACKGROUND_OPTIONS.map((o) => {
                    const disabled =
                      (o.value === "opaque" && !backgroundSupport.opaque) ||
                      (o.value === "transparent" && !backgroundSupport.transparent);
                    const active = String(params.background ?? "auto") === o.value;
                    return (
                      <button
                        key={o.value}
                        type="button"
                        disabled={disabled}
                        title={disabled ? "当前模型不支持" : undefined}
                        aria-pressed={active}
                        onClick={() => setParam("background", o.value)}
                        className="h-[32px] rounded-[8px] text-[12px] leading-[16px] disabled:cursor-not-allowed"
                        style={groupButtonStyle(active, disabled)}
                      >
                        {o.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {hasCount && (
              <div className="flex flex-col gap-1">
                <SectionLabel>生成数量</SectionLabel>
                <div className="grid grid-cols-3 gap-1.5">
                  {COUNT_OPTIONS.map((n) => (
                    <button
                      key={n}
                      type="button"
                      aria-pressed={count === n}
                      onClick={() => setParam("count", n)}
                      className="h-[32px] rounded-[8px] text-[12px] leading-[16px]"
                      style={groupButtonStyle(count === n)}
                    >
                      {n}张
                    </button>
                  ))}
                </div>
              </div>
            )}

          </div>
        )}

        {/* 其余能力字段（扩图目标画幅 / 改文字新文案 / 放大倍数 / GIF 帧参数） */}
        {fields.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {fields.map((f) => {
              const value = params[f.key] ?? f.default ?? "";
              const label = (
                <span
                  className="text-[12px] leading-[16px]"
                  style={{ color: "var(--text-tertiary)" }}
                >
                  {f.label}
                </span>
              );

              // 布尔字段是「开 / 关」，必须给选择器而不是让人手输 true / false
              if (f.type === "boolean") {
                const boolValue = String(value === "" ? "false" : value) === "true" ? "true" : "false";
                return (
                  <label key={f.key} className="flex items-center gap-1">
                    {label}
                    <select
                      value={boolValue}
                      aria-label={f.label}
                      data-role={`param-${f.key}`}
                      onChange={(e) => setParam(f.key, e.target.value)}
                      className={FIELD_CLASS}
                      style={CONTROL}
                    >
                      <option value="true">是</option>
                      <option value="false">否</option>
                    </select>
                  </label>
                );
              }

              if (f.type === "select" && f.options) {
                return (
                  <label key={f.key} className="flex items-center gap-1">
                    {label}
                    <select
                      value={String(value)}
                      aria-label={f.label}
                      data-role={`param-${f.key}`}
                      onChange={(e) => setParam(f.key, e.target.value)}
                      className={FIELD_CLASS}
                      style={CONTROL}
                    >
                      {f.options.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </label>
                );
              }

              if (f.type === "size") {
                return (
                  <label key={f.key} className="flex items-center gap-1">
                    {label}
                    <select
                      value={String(value || "1:1")}
                      aria-label={f.label}
                      data-role={`param-${f.key}`}
                      onChange={(e) => setParam(f.key, e.target.value)}
                      className={FIELD_CLASS}
                      style={CONTROL}
                    >
                      {(ASPECT_OPTIONS.includes(String(value))
                        ? ASPECT_OPTIONS
                        : [String(value), ...ASPECT_OPTIONS]
                      ).map((a) => (
                        <option key={a} value={a}>
                          {a}
                        </option>
                      ))}
                    </select>
                  </label>
                );
              }

              if (f.type === "number") {
                return (
                  <label key={f.key} className="flex items-center gap-1">
                    {label}
                    <input
                      type="number"
                      value={Number(value)}
                      min={f.min}
                      max={f.max}
                      step={f.step ?? 1}
                      aria-label={f.label}
                      onChange={(e) => setParam(f.key, Number(e.target.value))}
                      className={`w-[64px] ${FIELD_CLASS}`}
                      style={CONTROL}
                    />
                  </label>
                );
              }

              return (
                <label key={f.key} className="flex w-full items-center gap-1">
                  {label}
                  <input
                    value={String(value)}
                    placeholder={f.placeholder}
                    aria-label={f.label}
                    onChange={(e) => setParam(f.key, e.target.value)}
                    className={`min-w-0 flex-1 ${FIELD_CLASS}`}
                    style={CONTROL}
                  />
                </label>
              );
            })}
          </div>
        )}
      </div>

      {/* 底栏：模型 + 汇总 chip + 生成（固定，不参与滚动） */}
      <div
        className="flex shrink-0 items-center gap-1.5 border-t p-2"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        {tool.needsModel && (
          <select
            value={modelId}
            aria-label="模型"
            title={
              model && model.kind === "cloud" && !hasPrice(model.pricing.estimateUsd)
                ? "该模型未内置参考单价：费用预估按 ¥0 计"
                : undefined
            }
            onChange={(e) => {
              const id = e.target.value || null;
              // 只改这个节点；默认模型在「设置 → 默认模型」里改
              updateNodeData(node.id, { modelId: id ?? undefined });
            }}
            className={`min-w-0 flex-1 truncate ${FIELD_CLASS}`}
            style={CONTROL}
          >
            {models.length === 0 && <option value="">没有支持该能力的模型</option>}
            {groupedModels.map((group) => (
              <optgroup key={group.label} label={group.label}>
                {group.models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName}
                    {m.id === defaultModelId ? "（默认）" : ""}
                    {m.kind === "cloud" && !hasKeyForModel(keys, m) ? "（未配置密钥）" : ""}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        )}

        {task.panel === "text-replace" ? (
          <button
            type="button"
            onClick={() => {
              if (!inputNode) return;
              // 任务节点记下来源：会话归**这个任务节点**，结果落在它上面，面板吸附在它右侧
              //（下次点它左上角「编辑文字」能重开同一会话；多个任务节点各改各的）
              updateNodeData(node.id, { textReplaceSourceId: inputNode.id });
              openTextReplace({ ownerId: node.id, anchorId: node.id });
            }}
            disabled={!inputNode || running}
            className="flex h-[32px] shrink-0 items-center gap-1.5 rounded-[8px] px-3 text-[13px] leading-[18px] font-medium disabled:opacity-40"
            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
          >
            识别并改字
          </button>
        ) : (
          <>
            {/* 扩图：弹窗里拖画框（点「完成」后写进节点），生成统一走右边这个按钮 */}
            {task.frame && (
              <button
                type="button"
                data-role="outpaint-open"
                onClick={() => {
                  if (!inputNode) return;
                  openOutpaint({ sourceNodeId: inputNode.id, targetNodeId: node.id });
                }}
                disabled={!inputNode || running}
                className="flex h-[32px] shrink-0 items-center gap-1.5 rounded-[8px] px-3 text-[13px] leading-[18px] disabled:opacity-40"
                style={{ border: "0.5px solid var(--border-strong)", color: "var(--text-primary)" }}
              >
                {frameReady ? "重新调整" : "调整"}
              </button>
            )}
            {/* 涂抹 / 圈注：只负责画（弹窗里点「完成」后存进节点），生成统一走右边这个按钮 */}
            {task.paint && (
              <button
                type="button"
                data-role="paint-open"
                onClick={() => {
                  if (!inputNode) return;
                  openPainter({
                    nodeId: inputNode.id,
                    targetNodeId: node.id,
                    toolId,
                    kind: task.paint as "mask" | "markup",
                  });
                }}
                disabled={!inputNode || running}
                className="flex h-[32px] shrink-0 items-center gap-1.5 rounded-[8px] px-3 text-[13px] leading-[18px] disabled:opacity-40"
                style={{ border: "0.5px solid var(--border-strong)", color: "var(--text-primary)" }}
              >
                {task.paint === "mask"
                  ? paintReady
                    ? "重新涂抹"
                    : "涂抹"
                  : paintReady
                    ? "重新圈注"
                    : "圈注"}
              </button>
            )}
            <button
              type="button"
              // 生成中同一颗按钮就是「停止」：不新增第二个按钮，少一个误点的地方
              onClick={() => {
                if (busy) {
                  cancelJob(node.id);
                  return;
                }
                void generate();
              }}
              disabled={!busy && !canRun}
              title={busy ? "停止这次生成（已发出的请求可能仍会计费）" : undefined}
              className="flex h-[32px] shrink-0 items-center gap-1.5 rounded-[8px] px-3 text-[13px] leading-[18px] font-medium disabled:opacity-40"
              style={
                busy
                  ? { border: "0.5px solid var(--border-strong)", color: "var(--text-primary)" }
                  : { background: "var(--accent)", color: "var(--accent-text)" }
              }
            >
              {busy ? (
                <Square size={12} aria-hidden />
              ) : (
                <Sparkles size={14} aria-hidden />
              )}
              <span>{busy ? "停止" : hasAsset ? "再次生成" : "生成"}</span>
              {!busy && tool.billable && estimate > 0 && (
                <span className="text-[12px]" style={{ color: "var(--text-tertiary)" }}>
                  {formatCny(estimate)}
                </span>
              )}
            </button>
          </>
        )}
      </div>

      {error && (
        <p className="text-[12px] leading-[16px] px-2 py-1" style={{ color: "var(--status-danger)" }}>
          {error}
        </p>
      )}
    </div>,
    layer,
  );
}
