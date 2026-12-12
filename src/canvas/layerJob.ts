/**
 * 图层文字分离执行器：把「图片 + 拆分说明」变成节点上的图层数据（1 张底图 + N 个透明图层）。
 *
 * 与 `runJob` 的区别：产物不是一张图，而是「底图 + N 个图层」，因此不走「一张产物一个节点」的路径。
 *
 * 唯一入口 `runLayerTextSplit(taskNodeId)`（任务节点）：从连线拿原图，默认开启富文本 OCR，
 * **成功后任务节点直接转成图片节点**（2026-12-12 用户要求：不再删任务节点、另建图层组节点）——
 * 主图 = 原图，图层数据（`layers` / `baseHash` / `baseWidth` / `baseHeight`）挂在这个节点上，
 * 面板吸附在它右侧并**直接进入图层编辑**，文字图层可双击改字 / 换字体（见 `textLayout.ts`）。
 * 「图层分离」入口已移除（2026-12-08 用户要求）：只拆图层 = 参数「识别文字图层」选「否」。
 *
 * 规则：
 * - 非破坏性：原图片节点保留，任务节点与它之间的连线保留；
 * - 底图锁定：底图 `isBase` 的图层不可拖动 / 缩放 / 旋转；
 * - 图层坐标以输出底图为基准（`bounding_box.absolute`），合并时按用户调整后的变换合成。
 */

import { registry } from "../providers";
import { assetDataUrl, markAssetsInternal } from "../lib/assets";
import {
  useCanvasStore,
  type StudioLayer,
  type LayerTextRecognition,
} from "../store/canvas";
import { cloudDefaultImageModelId } from "../store/settings";
import { useProjectStore } from "../store/projects";
import { isAbortError } from "../lib/providerFetch";
import { beginJob, endJob } from "./jobs";
import { useLayerEditorStore } from "./layerStore";
import { parseWxH } from "./layerSize";

/** 图层任务只有一个工具：图层文字分离（「图层分离」入口已移除） */
const LAYER_TEXT_SPLIT_TOOL = "layer-text-split";

export interface LayerSplitResult {
  ok: boolean;
  /** 图层数据落在哪个节点上（任务节点转成的图片节点） */
  nodeId?: string;
  message: string;
  costCny: number;
  /** 用户主动停止（不是失败） */
  cancelled?: boolean;
}

/** 读图片自然尺寸（用于把归一化选区换算成像素坐标） */
export async function readImageSize(hash: string): Promise<{ width: number; height: number } | null> {
  try {
    const url = await assetDataUrl(hash);
    return await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = () => resolve(null);
      img.src = url;
    });
  } catch {
    return null;
  }
}

function boxOf(value: unknown): [number, number, number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  const nums = value.map((v) => Number(v));
  return nums.every((n) => Number.isFinite(n)) ? (nums as [number, number, number, number]) : undefined;
}

function parseTextRecognition(value: unknown): LayerTextRecognition | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const text = typeof record.text === "string" ? record.text : "";
  const rawLines = Array.isArray(record.lines) ? record.lines : [];
  const lines = rawLines
    .filter((l): l is Record<string, unknown> => !!l && typeof l === "object")
    .map((line) => {
      const bb = (line.bounding_box ?? {}) as Record<string, unknown>;
      const rawRuns = Array.isArray(line.runs) ? line.runs : [];
      return {
        box: boxOf(bb.absolute) ?? boxOf(bb.normalized),
        runs: rawRuns
          .filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
          .map((run) => ({
            text: typeof run.text === "string" ? run.text : "",
            style: ((run.style ?? {}) as Record<string, unknown>) as LayerTextRecognition["lines"][number]["runs"][number]["style"],
          })),
      };
    });
  if (!text && lines.length === 0) return undefined;
  return { text, lines };
}

export interface SplitLayersOptions {
  /** 输入图所在节点（连线 + provenance 用） */
  sourceNodeId: string;
  sourceHash: string;
  /** 原图 MIME（任务节点转成图片节点后主图就是原图） */
  sourceMime?: string;
  prompt: string;
  params?: {
    layer_max_images?: number;
    layer_size?: string;
    layer_text_recognition?: boolean;
  };
  modelId?: string | null;
  /**
   * 图层数据写进哪个节点（2026-12-12 起 = 任务节点本身）：成功后它直接转成图片节点，
   * 不再建图层组节点。缺省才走老的「新建 layerGroup 节点」路径。
   */
  targetNodeId?: string;
  /** 图层组落点（画布坐标；只在没有 `targetNodeId` 时用） */
  position?: { x: number; y: number };
  /** 图层节点标题（只在没有 `targetNodeId` 时用） */
  title?: string;
  /** 执行期间把进度写到哪个节点（原图节点 / 任务节点） */
  progressNodeId: string;
}

/** 拆图 + 建图层组 */
export async function splitLayers(opts: SplitLayersOptions): Promise<LayerSplitResult> {
  const store = useCanvasStore.getState();
  const tool = registry.getTool(LAYER_TEXT_SPLIT_TOOL);
  if (!tool) return { ok: false, message: "图层分离能力未注册", costCny: 0 };

  /* 模型解析：Seedream 5.5 / 5.0 与 Nano Banana 3 都支持图层拆分 */
  const { available, blocked } = registry.resolveModelsForTool(tool.id);
  if (available.length === 0) {
    const why = blocked[0] ? `（例如 ${blocked[0].model.displayName}）` : "";
    return {
      ok: false,
      message: `没有模型支持图层拆分${why}。到「设置 → 模型」接入 Seedream 5.5 / 5.0 / Nano Banana 3 后重试。`,
      costCny: 0,
    };
  }
  const preferred = opts.modelId ?? cloudDefaultImageModelId();
  /** 节点上显式选过模型就听节点的（用户点过就得算数） */
  const explicit = opts.modelId ? available.find((m) => m.id === opts.modelId) : undefined;
  /** 要不要富文本 OCR：图层任务默认开；关掉就只是「拆图层」（不要求 rich_text_ocr 模型） */
  let wantOcr = opts.params?.layer_text_recognition ?? true;
  let ocrNote = "";

  let chosen = explicit;
  if (!chosen) {
    chosen = wantOcr
      ? (available.find((m) => m.id === preferred && m.features.includes("rich_text_ocr")) ??
        available.find((m) => m.features.includes("rich_text_ocr")))
      : (available.find((m) => m.id === preferred) ?? available[0]);
  }
  if (!chosen) {
    // 没有支持 OCR 的模型时不能硬卡住：只要有能拆图层的模型就降级成「只拆图层」
    chosen = available.find((m) => m.id === preferred) ?? available[0];
  }
  if (!chosen) {
    return {
      ok: false,
      message: "没有可用于图层拆分的模型。到「设置 → 模型」接入后重试。",
      costCny: 0,
    };
  }
  if (wantOcr && !chosen.features.includes("rich_text_ocr")) {
    // Nano Banana 3 拆出来的图层没有文字识别：如实降级，不要让用户以为文字能改
    wantOcr = false;
    ocrNote = `模型「${chosen.displayName}」不支持富文本 OCR：本次只拆图层，文字图层不能改字（要改字请用 Seedream 5.5）`;
  }

  const size = await readImageSize(opts.sourceHash);
  const executor = registry.findToolExecutor(tool.id);
  if (!executor) return { ok: false, message: "找不到能执行图层分离的 Provider", costCny: 0 };

  /* 归属 + 取消：和 runJob 同一套（生成期间切走项目就不能再往画布写） */
  const projectId = useProjectStore.getState().currentId;
  const controller = beginJob(opts.progressNodeId);
  const signal = controller.signal;
  const sameProject = () => useProjectStore.getState().currentId === projectId;

  try {
    store.setNodeStatus(opts.progressNodeId, "running", { step: "图层分离中", progress: 10 });

    let result;
    try {
      result = await executor.execute(
        tool.id,
        {
          source: opts.sourceHash,
          prompt: opts.prompt,
          layer_max_images: opts.params?.layer_max_images ?? 30,
          layer_size: opts.params?.layer_size ?? "auto",
          layer_text_recognition: wantOcr,
        },
        {
          modelId: chosen.id,
          signal,
          onProgress: (p) => {
            if (!sameProject()) return;
            useCanvasStore
              .getState()
              .updateNodeData(opts.progressNodeId, { progress: p.percent, step: p.step });
          },
        },
      );
    } catch (e) {
      // 取消：任务节点还原成「还没开始」，不报错
      if (signal.aborted || isAbortError(e)) {
        if (sameProject()) {
          useCanvasStore.getState().setNodeStatus(opts.progressNodeId, "idle", {
            step: undefined,
            progress: undefined,
            message: "已取消",
          });
        }
        return { ok: false, message: "已取消", costCny: 0, cancelled: true };
      }
      const message = e instanceof Error ? e.message : String(e);
      if (sameProject()) {
        useCanvasStore
          .getState()
          .setNodeStatus(opts.progressNodeId, "error", { step: undefined, progress: undefined, message });
      }
      return { ok: false, message, costCny: 0 };
    }

    if (!sameProject()) {
      return { ok: false, message: "已切换项目，本次拆分结果没有写入画布", costCny: 0 };
    }

    if (!result.ok || !result.layers || result.layers.length === 0) {
      const message = result.message || "模型没有返回图层";
      useCanvasStore
        .getState()
        .setNodeStatus(opts.progressNodeId, "error", { step: undefined, progress: undefined, message });
      return { ok: false, message, costCny: 0 };
    }

    /* 把图层元数据转成画布图层 */
    const base = result.layers.find((l) => l.isBase) ?? result.layers[0];
    const baseSize = parseWxH(base?.size);
    // 底图尺寸：模型给了就用模型的，否则用原图尺寸；两个都读不到就如实报错 ——
    // 不能编一个 1024×1024（图层位置 / 合并都按底图尺寸算，编错会让整组图层错位）
    if (!baseSize && !size) {
      const message = "读不到原图尺寸，无法建立图层组：请重新导入这张图片后重试";
      useCanvasStore
        .getState()
        .setNodeStatus(opts.progressNodeId, "error", { step: undefined, progress: undefined, message });
      return { ok: false, message, costCny: 0 };
    }
    const baseWidth = baseSize?.[0] ?? size?.width ?? 0;
    const baseHeight = baseSize?.[1] ?? size?.height ?? 0;

    const layers: StudioLayer[] = result.layers.map((layer, index) => {
      const layerSize = parseWxH(layer.size);
      return {
        id: `layer_${index}_${Date.now().toString(36)}`,
        assetHash: layer.assetHash,
        mime: layer.mime,
        zIndex: layer.zIndex,
        isBase: layer.isBase,
        name: layer.name,
        description: layer.description,
        box: layer.box,
        width: layerSize?.[0],
        height: layerSize?.[1],
        dx: 0,
        dy: 0,
        scale: 1,
        rotate: 0,
        flipX: false,
        visible: true,
        textRecognition: parseTextRecognition(layer.textRecognition),
      };
    });

    // 拆出来的底图 + 各图层都是**中间产物**：不进素材库（否则一次拆分就塞进几十张图）
    await markAssetsInternal(result.layers.map((layer) => layer.assetHash));

    // 中间产物标记是异步的：回来时用户可能已经切走了
    if (!sameProject()) {
      return { ok: false, message: "已切换项目，本次拆分结果没有写入画布", costCny: 0 };
    }

    const canvas = useCanvasStore.getState();
    const provenance = {
      sources: [opts.sourceNodeId],
      prompt: opts.prompt,
      modelId: chosen.id,
      toolId: tool.id,
      costCny: result.costCny,
      ts: Date.now(),
    };

    // 2026-12-12 用户要求：任务节点**直接转成图片节点**（主图 = 原图，图层数据挂在它上面），
    // 不再删掉任务节点另建图层组节点 —— 和「本地改文字」一样，面板吸附在这个节点右侧。
    if (opts.targetNodeId) {
      const target = canvas.nodes.find((n) => n.id === opts.targetNodeId);
      if (!target) {
        return { ok: false, message: "任务节点已不存在，本次拆分结果没有写入画布", costCny: 0 };
      }
      canvas.pushHistory();
      useCanvasStore.getState().updateNodeData(opts.targetNodeId, {
        status: "success",
        step: undefined,
        progress: undefined,
        message: undefined,
        title: opts.title ?? target.data.title,
        assetHash: opts.sourceHash,
        mime: opts.sourceMime ?? target.data.mime ?? "image/png",
        aspect: `${baseWidth}:${baseHeight}`,
        baseHash: base?.assetHash ?? "",
        baseMime: base?.mime ?? "image/png",
        baseWidth,
        baseHeight,
        layers,
        sourceNodeId: opts.sourceNodeId,
        activeLayerId: undefined,
        // 任务身份清掉：它现在是图片节点，不再有参数面板 / 生成按钮
        toolId: undefined,
        modelId: undefined,
        prompt: undefined,
        params: undefined,
        provenance,
      });
      return {
        ok: true,
        nodeId: opts.targetNodeId,
        message: `已拆出 ${layers.length - 1} 个图层${ocrNote ? `（${ocrNote}）` : ""}`,
        costCny: result.costCny,
      };
    }

    // 老路径（没有指定落点）：新建图层组节点
    const groupId = canvas.addLayerGroupNode({
      title: opts.title ?? "图层组",
      x: opts.position?.x ?? 0,
      y: opts.position?.y ?? 0,
      baseHash: base?.assetHash ?? "",
      baseMime: base?.mime ?? "image/png",
      baseWidth,
      baseHeight,
      layers,
      sourceNodeId: opts.sourceNodeId,
      toolId: tool.id,
      modelId: chosen.id,
      prompt: opts.prompt,
      provenance,
    });
    canvas.connect(opts.sourceNodeId, groupId, "derive");

    // 进度节点只是「被当作输入 / 执行中」，产物在图层组里
    useCanvasStore
      .getState()
      .setNodeStatus(opts.progressNodeId, "success", { step: undefined, progress: undefined, message: undefined });

    return {
      ok: true,
      nodeId: groupId,
      message: `已拆出 ${layers.length - 1} 个图层${ocrNote ? `（${ocrNote}）` : ""}`,
      costCny: result.costCny,
    };
  } finally {
    endJob(opts.progressNodeId, controller);
  }
}

/**
 * 图层文字分离（任务节点）：原图来自连线，产物是**这个任务节点自己**上的图层数据。
 *
 * - 「识别文字图层」默认开（文字图层可双击改字 / 换字体 / 调字号）；选「否」就只是拆图层；
 * - **成功后任务节点直接转成图片节点**（2026-12-12 用户要求，不再删任务节点另建图层组节点）：
 *   主图 = 原图，图层数据挂在这个节点上，面板吸附在它右侧；
 * - **成功后直接进图层编辑**：默认选中第一个文字图层。
 */
export async function runLayerTextSplit(taskNodeId: string, prompt?: string): Promise<LayerSplitResult> {
  const store = useCanvasStore.getState();
  const task = store.nodes.find((n) => n.id === taskNodeId);
  if (!task) return { ok: false, message: "任务节点已不存在", costCny: 0 };

  /** 原图 = 连进来的那张有图的节点（依赖图即原图） */
  const sourceEdge = store.edges.find((e) => e.target === taskNodeId && e.data?.relation !== "prompt");
  const source = sourceEdge ? store.nodes.find((n) => n.id === sourceEdge.source) : undefined;
  if (!source || !source.data.assetHash) {
    return { ok: false, message: "「图层文字分离」需要一张输入图：从别的节点拖一条线到这个节点", costCny: 0 };
  }

  const params = task.data.params ?? {};
  const result = await splitLayers({
    sourceNodeId: source.id,
    sourceHash: source.data.assetHash,
    sourceMime: source.data.mime,
    prompt: prompt ?? task.data.prompt ?? "",
    params: {
      layer_max_images: Number(params.layer_max_images ?? 30) || 30,
      layer_size: String(params.layer_size ?? "auto"),
      layer_text_recognition: String(params.layer_text_recognition ?? "true") !== "false",
    },
    modelId: task.data.modelId ?? null,
    // 落点 = 任务节点自己：成功后它转成图片节点（主图 = 原图 + 图层数据）
    targetNodeId: taskNodeId,
    title: `${source.data.title} · 文字图层`,
    progressNodeId: taskNodeId,
  });

  if (result.ok && result.nodeId) {
    useCanvasStore.getState().selectOnly(result.nodeId);
    // 默认选中第一个文字图层 → 右侧面板里直接就是它的属性（不用先找入口）
    const node = useCanvasStore.getState().nodes.find((n) => n.id === result.nodeId);
    const firstText = node?.data.layers?.find((l) => l.textRecognition && !l.isBase);
    if (node && firstText) {
      useCanvasStore.getState().updateGroup(node.id, { activeLayerId: firstText.id });
    }
    // 直接进图层编辑：整个图层面板贴到节点右侧（2026-12-08 用户要求，不再有独立的文字浮层）
    useLayerEditorStore.getState().toEditing(result.nodeId);
  }
  return result;
}
