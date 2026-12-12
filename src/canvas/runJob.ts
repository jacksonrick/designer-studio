/**
 * 画布作业执行器：把「任务 + 提示词 + 输入连线」变成画布上的一个节点。
 *
 * 所有 AI / 本地能力都从这里走（节点参数面板、拖线菜单、画笔、Agent 共用），
 * 因此门控、密钥预检、落资产、计费只有一条路径。
 *
 * 规则（2026-12-08 用户要求，2026-12-09 调整）：
 * - **每个节点只做一件事**：结果永远落在**一个**节点里 —— 传 `targetNodeId` 就是**替换这个节点的图**
 *   （再次生成），不传就新建一个节点；
 * - 再次生成**不丢上一张**：每次结果记进节点的 `history`（工具栏「历史」里回看 / 设为主图）；
 * - **一次生成多张**：第一张留在节点上，其余每张落成**独立的图片节点**，依次排在第一个节点右侧；
 * - 连线即参数：输入节点按角色翻译成 原图 / 参考图 / 蒙版 / 标注层；只有「参考生图」允许多张输入图。
 */

import { registry } from "../providers";
import type { AssetRole } from "../providers/model/image/types";
import {
  composePrompt,
  promptTextOf,
  useCanvasStore,
  placeAfter,
  type StudioNode,
} from "../store/canvas";
import { cloudDefaultImageModelId } from "../store/settings";
import { useProjectStore } from "../store/projects";
import { isAbortError } from "../lib/providerFetch";
import { nextTaskTitle, taskOf } from "./tasks";
import { appendHistory, historyFileName, historyOf } from "./history";
import { beginJob, endJob } from "./jobs";

/** 一次多张时，其余图片节点相对第一个节点的横向间距（卡片宽 240 + 20 缝） */
const SIBLING_GAP_X = 260;

export interface JobInput {
  role: AssetRole;
  /** 来源节点 id（用于连线与落点） */
  nodeId?: string;
  /** 直接给定资产 hash（涂抹蒙版 / 标注层由画笔现场生成） */
  assetHash?: string;
}

export interface RunJobOptions {
  toolId: string;
  prompt: string;
  /** 与工具输入字段同名的参数（size / count / frame_count / new_text …） */
  params?: Record<string, string | number>;
  inputs?: JobInput[];
  /** 复用已有节点：结果**替换**它的图；不传则新建一个节点 */
  targetNodeId?: string;
  position?: { x: number; y: number };
  /**
   * 落点锚点：新节点紧跟这些节点右侧（同一行）。
   * Agent 的 `@` 引用会传被提及的节点；不传则按 inputs 里的节点算。
   */
  anchors?: string[];
  modelId?: string | null;
  title?: string;
}

export interface RunJobResult {
  ok: boolean;
  nodeIds: string[];
  message: string;
  costCny: number;
  /** 用户主动停止（不是失败，界面不该弹红字） */
  cancelled?: boolean;
}

function nodeById(id: string | undefined): StudioNode | undefined {
  if (!id) return undefined;
  return useCanvasStore.getState().nodes.find((n) => n.id === id);
}

function hashOf(input: JobInput): string | null {
  if (input.assetHash) return input.assetHash;
  const node = nodeById(input.nodeId);
  const hash = node?.data.assetHash;
  return typeof hash === "string" && hash ? hash : null;
}

/** 把统一参数写进工具输入（只写工具真正声明过的字段） */
function applyParams(
  toolInputs: { key: string }[],
  input: Record<string, unknown>,
  params: Record<string, string | number> | undefined,
): void {
  if (!params) return;
  const keys = new Set(toolInputs.map((f) => f.key));
  for (const [key, value] of Object.entries(params)) {
    if (keys.has(key)) input[key] = value;
  }
}

/**
 * 输入收敛：只有「参考生图」能多对一，其余任务最多一张输入图
 * （优先保留原图，其次第一张参考图）；蒙版 / 标注层与提示词节点不算输入图。
 */
function clampInputs(toolId: string, inputs: JobInput[]): JobInput[] {
  const task = taskOf(toolId);
  if (!task || task.multiInput) return inputs;
  const isText = (i: JobInput) => nodeById(i.nodeId)?.type === "text";
  const firstSource = inputs.find((i) => i.role === "source" && !isText(i));
  const firstReference = inputs.find((i) => i.role === "reference" && !isText(i));
  const keep = firstSource ?? firstReference;
  return inputs.filter(
    (i) => i.role === "mask" || i.role === "markup" || isText(i) || i === keep,
  );
}

export async function runJob(opts: RunJobOptions): Promise<RunJobResult> {
  const tool = registry.getTool(opts.toolId);
  if (!tool) {
    return { ok: false, nodeIds: [], message: `未知能力：${opts.toolId}`, costCny: 0 };
  }

  /* 1) 模型解析（能力门控统一走 registry） */
  let modelId: string | undefined;
  let modelName = "";
  if (tool.needsModel) {
    const { available, blocked } = registry.resolveModelsForTool(tool.id);
    if (available.length === 0) {
      const why = blocked[0] ? `（例如 ${blocked[0].model.displayName}）` : "";
      return {
        ok: false,
        nodeIds: [],
        message: `没有模型支持「${tool.displayName}」所需的能力${why}。到「设置 → 模型」接入后重试。`,
        costCny: 0,
      };
    }
    const preferred = opts.modelId ?? cloudDefaultImageModelId();
    const chosen = available.find((m) => m.id === preferred) ?? available[0];
    if (!chosen) {
      return { ok: false, nodeIds: [], message: "没有可用模型", costCny: 0 };
    }
    modelId = chosen.id;
    modelName = chosen.displayName;
  }

  /* 2) 输入资产（按角色归类） */
  const inputs = clampInputs(opts.toolId, opts.inputs ?? []);
  const sources: string[] = [];
  const references: string[] = [];
  let mask: string | null = null;
  let markup: string | null = null;

  for (const item of inputs) {
    const hash = hashOf(item);
    if (!hash) continue;
    if (item.role === "source") sources.push(hash);
    else if (item.role === "mask") mask = hash;
    else if (item.role === "markup") markup = hash;
    else references.push(hash);
  }

  if ((tool.inputs.some((f) => f.key === "source" && f.required) || tool.id === "text-replace") && sources.length === 0) {
    return { ok: false, nodeIds: [], message: `「${tool.displayName}」需要一张输入图：从别的节点拖一条线到这个节点`, costCny: 0 };
  }

  // 连进来的提示词节点：正文拼进本次提示词（它们没有资产，不会被当成图）。
  // 调用方如果已经自己拼过一次（节点面板就是），这里按「正文已包含」去重，避免同一段被拼两遍。
  const promptRefs = inputs
    .map((i) => nodeById(i.nodeId))
    .filter((n): n is StudioNode => !!n && n.type === "text")
    .map((n) => ({ title: n.data.title, text: promptTextOf(n) }))
    .filter((r) => r.text.trim().length > 0 && !opts.prompt.includes(r.text.trim()));
  const prompt = composePrompt(opts.prompt, promptRefs);

  const input: Record<string, unknown> = { prompt };
  if (sources[0]) input.source = sources[0];
  if (references.length > 0) input.references = references;
  if (mask) input.mask = mask;
  if (markup) input.markup = markup;
  applyParams(tool.inputs, input, opts.params);

  /* 3) 节点：复用目标节点（结果替换它的图）或新建一个；输入连线接上 */
  const canvas = useCanvasStore.getState();
  const anchorIds =
    opts.anchors && opts.anchors.length > 0
      ? opts.anchors
      : inputs.map((i) => i.nodeId).filter((x): x is string => !!x);

  let nodeId: string;
  /** 取消后要还原成的状态：原来有图就是 success，空白节点就是 idle */
  let restoreStatus: StudioNode["data"]["status"] = "idle";
  if (opts.targetNodeId) {
    const target = nodeById(opts.targetNodeId);
    if (!target) {
      return { ok: false, nodeIds: [], message: "目标节点已不存在", costCny: 0 };
    }
    nodeId = target.id;
    restoreStatus = target.data.assetHash ? "success" : "idle";
    // 替换已有内容前压一次撤销栈：⌘Z 能拿回上一张图
    canvas.pushHistory();
    canvas.setNodeStatus(nodeId, "running", {
      // 任务名创建后不能改：这里只更新执行相关字段
      toolId: tool.id,
      modelId,
      // **不写 prompt**：上面那个 `prompt` 已经拼进了连入的提示词节点正文，
      // 写回节点会把它「贴」进参数面板的输入框 —— 之后改提示词节点就不同步了。
      // 节点自己的提示词保持原样，实际发出去的提示词记在 provenance 里。
      params: opts.params,
      progress: 0,
      step: "准备输入",
      message: undefined,
    });
  } else {
    const pos = opts.position ?? placeAfter(canvas.nodes, anchorIds, 0);
    nodeId = canvas.addImageNode({
      title: opts.title ?? nextTaskTitle(tool.id, canvas.nodes),
      x: pos.x,
      y: pos.y,
      aspect: String(opts.params?.size ?? opts.params?.target_size ?? "1:1"),
      status: "running",
      prompt: opts.prompt,
      toolId: tool.id,
      modelId,
      params: opts.params,
    });
  }
  for (const item of inputs) {
    // 角色由连线规则按任务决定，这里传意图即可；被规则拒绝的连线（如多余的第二张输入图）直接跳过
    if (item.nodeId) canvas.connect(item.nodeId, nodeId, item.role === "source" ? "source" : "reference");
  }

  /* 4) 执行（可取消 + 项目归属校验）
   *
   * 2026-12-10：
   * - **取消**：同一节点只跑一个任务，`beginJob` 会 abort 上一个（切模型 / 改参数时不用干等）；
   * - **归属**：生成期间用户可能切走项目，旧画布已经 unload —— 之后的每次写入都会改到
   *   「别人的」画布上。所以每次落库前都要核对 `currentId` 还是不是开跑时那个。 */
  const projectId = useProjectStore.getState().currentId;
  const controller = beginJob(nodeId);
  const signal = controller.signal;
  /** 每次写画布前都要问一次：还是开跑时那个项目吗 */
  const sameProject = () => useProjectStore.getState().currentId === projectId;

  try {
    const executor = registry.findToolExecutor(tool.id);
    if (!executor) {
      useCanvasStore.getState().setNodeStatus(nodeId, "error", {
        message: `找不到能执行「${tool.displayName}」的 Provider`,
        step: undefined,
      });
      return { ok: false, nodeIds: [nodeId], message: "没有可执行的 Provider", costCny: 0 };
    }

    let result;
    try {
      result = await executor.execute(tool.id, input, {
        modelId,
        signal,
        onProgress: (p) => {
          if (!sameProject()) return;
          useCanvasStore.getState().updateNodeData(nodeId, { progress: p.percent, step: p.step });
        },
      });
    } catch (e) {
      // 取消：把节点还原成「原来那样」，不报错、不算失败
      if (signal.aborted || isAbortError(e)) {
        if (sameProject()) {
          useCanvasStore.getState().setNodeStatus(nodeId, restoreStatus, {
            progress: undefined,
            step: undefined,
            message: "已取消",
          });
        }
        return { ok: false, nodeIds: [nodeId], message: "已取消", costCny: 0, cancelled: true };
      }
      const message = e instanceof Error ? e.message : String(e);
      if (sameProject()) {
        useCanvasStore.getState().setNodeStatus(nodeId, "error", { message, step: undefined });
      }
      return { ok: false, nodeIds: [nodeId], message, costCny: 0 };
    }

    if (!sameProject()) {
      return {
        ok: false,
        nodeIds: [],
        message: "已切换项目，本次生成结果没有写入画布",
        costCny: 0,
      };
    }

    if (!result.ok) {
      useCanvasStore.getState().setNodeStatus(nodeId, "error", { message: result.message, step: undefined });
      return { ok: false, nodeIds: [nodeId], message: result.message, costCny: 0 };
    }

    /* 5) 产物落点（2026-12-09 用户要求）：
     *    - 第一张**替换 / 写进目标节点**，并记进它的生成历史（「再次生成」不丢上一张）；
     *    - 其余每张落成一个**独立的图片节点**（如同导入的图片：没有任务、没有参数面板），
     *      依次排在第一个节点右侧，**不避让**画布上已有的节点。 */
    const store = useCanvasStore.getState();
    const outputs = result.outputAssets;
    if (outputs.length === 0) {
      store.setNodeStatus(nodeId, "error", { message: "模型没有返回图片", step: undefined });
      return { ok: false, nodeIds: [nodeId], message: "模型没有返回图片", costCny: 0 };
    }

    const mime = result.mime ?? "image/png";
    const now = Date.now();
    const target = store.nodes.find((n) => n.id === nodeId);
    const title = target?.data.title ?? opts.title ?? tool.displayName;
    const main = outputs[0]!;
    const history = appendHistory(historyOf(target?.data, title), [
      {
        hash: main,
        mime,
        ts: now,
        name: historyFileName(title, now, mime),
        prompt,
        ...(modelId ? { modelId } : {}),
      },
    ]);

    store.setNodeStatus(nodeId, "success", {
      assetHash: main,
      mime,
      history,
      progress: 100,
      step: undefined,
      message: result.message,
      provenance: {
        sources: inputs.map((i) => i.nodeId).filter((x): x is string => !!x),
        prompt,
        modelId,
        toolId: tool.id,
        params: opts.params,
        costCny: result.costCny,
        ts: now,
      },
    });

    // 一次多张：其余每张一个独立节点，依次排在第一个节点右侧（不考虑其它节点占用）
    const siblingIds: string[] = [];
    if (outputs.length > 1) {
      const base = useCanvasStore.getState().nodes.find((n) => n.id === nodeId)?.position ?? { x: 0, y: 0 };
      siblingIds.push(
        ...useCanvasStore.getState().addImageNodes(
          outputs.slice(1).map((hash, i) => ({
            title: `${title}-${i + 2}`,
            x: base.x + (i + 1) * SIBLING_GAP_X,
            y: base.y,
            status: "success" as const,
            assetHash: hash,
            mime,
          })),
          // 本次生成开跑时已经压过撤销栈：一次生成多张也只占一步撤销
          { keepHistory: true },
        ),
      );
    }

    return {
      ok: true,
      nodeIds: [nodeId, ...siblingIds],
      message: `${tool.displayName} 完成${modelName ? `（${modelName}）` : ""}`,
      costCny: result.costCny,
    };
  } finally {
    endJob(nodeId, controller);
  }
}
