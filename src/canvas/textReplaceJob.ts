/**
 * 本地改文字（轨道 B）的执行逻辑：识别 / 单行应用 / 删除一行 / 重新识别。
 *
 * 规则：
 * - **一个任务节点一套会话**（2026-12-09 用户反馈「一个原图连了多个本地改文字节点，点一个却在另一个节点打开面板」）：
 *   会话存在**拥有者节点**（点「编辑文字」的那个节点）的 `data.textReplace` 里；OCR / 擦除读的是它指向的**原图**。
 *   多个任务节点各有各的会话与落点，互不串。
 * - **识别只跑一次**：结果随项目持久化，再次打开面板直接用。
 * - **点一行「应用」= 把这一行连同其它已应用的行一起，从原图重新擦除 + 重渲染**，结果写进会话记的
 *   结果节点（任务节点 = 它自己；原图节点 = 没有就新建到它右侧）。每次应用都是幂等的累积效果，关掉面板也不会丢。
 * - 原图节点**永远不动**（文字以外的像素不动；原图本身也不改）。
 */

import { getAsset, putAsset } from "../lib/assets";
import {
  detectLineColors,
  eraseTextLines,
  overflowScaleFor,
  replaceTextLocally,
  runOcr,
  scaledMaskLine,
  type ErasedBase,
  type TextReplacement,
} from "../lib/localAi";
import { placeAfter, useCanvasStore } from "../store/canvas";
import { replaceNodeImage } from "./replaceImage";
import {
  appliedReplacements,
  DEFAULT_ROW_STYLE,
  isRowApplied,
  isRowEdited,
  snapshotOf,
  type TextReplaceRow,
  type TextReplaceSession,
} from "./textReplaceSession";

export interface TextReplaceJobResult {
  ok: boolean;
  message: string;
}

const TOOL_ID = "text-replace-local";

/** 拥有者 → 原图节点 id（任务节点记了来源；原图自己就是来源） */
function sourceIdOf(ownerId: string): string {
  const owner = useCanvasStore.getState().nodes.find((n) => n.id === ownerId);
  return owner?.data.textReplaceSourceId ?? ownerId;
}

/** 默认落点：任务节点（记了来源）→ 结果就落在它自己身上；原图节点 → 首次应用时新建结果节点 */
function defaultTargetOf(ownerId: string): string | undefined {
  const owner = useCanvasStore.getState().nodes.find((n) => n.id === ownerId);
  return owner?.data.textReplaceSourceId ? ownerId : undefined;
}

/**
 * 擦除底图缓存：**慢的一步是 LaMa 擦除**（CPU 推理，几秒），而它只跟「擦哪些行」有关，
 * 跟文案 / 字体 / 字号无关。所以按「行框集合 + 原图 hash」缓存擦好的底图：
 * - 只改文案 / 样式后点「重新应用」、删掉一行**没应用过**的行 → 直接复用，秒回；
 * - 新增 / 删掉一行**已应用**的行 → 行框集合变了，必须重新擦（这才是真正需要等的那一下）。
 */
interface EraseCacheEntry {
  sourceHash: string;
  key: string;
  erased: ErasedBase;
}
const eraseCache = new Map<string, EraseCacheEntry>();
/** 缓存上限（每条是一张擦干净的整图，别把内存撑爆） */
const ERASE_CACHE_MAX = 3;

function eraseKey(replacements: TextReplacement[]): string {
  return replacements
    .map((r) => {
      const b = r.line.box;
      // 擦除范围还跟「放大倍数」有关（用户把字号调得比框大 → 蒙版要跟着放大）
      const scale = overflowScaleFor(r, r.color ?? "#111111").toFixed(3);
      return `${b.points.map((p) => `${p[0]},${p[1]}`).join(" ")}@${b.angle}@${scale}`;
    })
    .sort()
    .join(";");
}

/** 擦除用的行：字号被用户调大时把框等比放大（盖住放大后的新文字；原文字本来就在框里） */
function maskLines(replacements: TextReplacement[]) {
  return replacements.map((r) => scaledMaskLine(r.line, overflowScaleFor(r, r.color ?? "#111111")));
}

/** 擦除 + 重渲染（能复用缓存就跳过 LaMa） */
async function renderReplacements(
  sourceId: string,
  hash: string,
  bytes: Uint8Array,
  replacements: TextReplacement[],
) {
  const key = eraseKey(replacements);
  const cached = eraseCache.get(sourceId);
  let erased: ErasedBase;
  if (cached && cached.sourceHash === hash && cached.key === key) {
    erased = cached.erased;
  } else {
    erased = await eraseTextLines(bytes, maskLines(replacements));
    // 只留最近几张：先删掉最久没用的（Map 按插入顺序）
    if (eraseCache.size >= ERASE_CACHE_MAX && !eraseCache.has(sourceId)) {
      const oldest = eraseCache.keys().next().value;
      if (oldest) eraseCache.delete(oldest);
    }
    eraseCache.delete(sourceId);
    eraseCache.set(sourceId, { sourceHash: hash, key, erased });
  }
  return replaceTextLocally(bytes, replacements, { erased });
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 把「已应用」标记合并回最新的会话（跑 LaMa 期间用户可能又改了别的行 / 删了行）。
 * 行身份用 OCR 行对象本身（`line` 引用不变），所以按下标算好的结果不会错位。
 */
function mergeApplied(
  ownerId: string,
  next: TextReplaceSession,
  appliedRows: TextReplaceRow[],
): TextReplaceSession {
  const fresh = useCanvasStore.getState().nodes.find((n) => n.id === ownerId)?.data.textReplace;
  if (!fresh) return next;
  const applied = new Map(appliedRows.map((r) => [r.line, r.applied ?? null]));
  return {
    ...fresh,
    targetNodeId: next.targetNodeId,
    rows: fresh.rows.map((r) =>
      applied.has(r.line) ? { ...r, applied: applied.get(r.line) ?? null } : r,
    ),
  };
}

/** 把「删掉这一行」合并回最新的会话（同样按行身份找） */
function mergeRemoved(
  ownerId: string,
  next: TextReplaceSession,
  removed: TextReplaceRow,
): TextReplaceSession {
  const fresh = useCanvasStore.getState().nodes.find((n) => n.id === ownerId)?.data.textReplace;
  if (!fresh) return next;
  return {
    ...fresh,
    targetNodeId: next.targetNodeId,
    rows: fresh.rows.filter((r) => r.line !== removed.line),
  };
}

/** 把结果节点还原成原图（已应用的效果全部撤掉时用；空任务节点没有图就不动） */
function resetTargetToSource(sourceId: string, targetNodeId: string | undefined): void {
  if (!targetNodeId) return;
  const store = useCanvasStore.getState();
  const source = store.nodes.find((n) => n.id === sourceId);
  const target = store.nodes.find((n) => n.id === targetNodeId);
  if (!source?.data.assetHash || !target?.data.assetHash) return;
  // 还原也是一次「替换节点图」：旧图同样记进历史（2026-12-12 用户要求：每次替换都要能回看）
  replaceNodeImage(targetNodeId, {
    hash: source.data.assetHash,
    mime: source.data.mime ?? "image/png",
    message: undefined,
  });
}

/**
 * 识别一次（OCR + 自动猜文字颜色），写进**拥有者节点**。
 *
 * 已有会话时**不会重新识别**（`force` 才是「重新识别」）。
 */
export async function recognizeTextReplace(
  ownerId: string,
  options: { force?: boolean } = {},
): Promise<TextReplaceJobResult> {
  const store = useCanvasStore.getState();
  const owner = store.nodes.find((n) => n.id === ownerId);
  if (!owner) return { ok: false, message: "这个节点已经不在了" };
  const sourceId = sourceIdOf(ownerId);
  const source = store.nodes.find((n) => n.id === sourceId);
  const hash = source?.data.assetHash;
  if (!source || !hash) return { ok: false, message: "原图节点还没有图片，无法识别文字" };

  const existing = owner.data.textReplace;
  if (existing && !options.force) return { ok: true, message: "已识别" };

  try {
    const { bytes } = await getAsset(hash);
    const result = await runOcr(bytes);
    // 自动猜每行的文字颜色，失败不影响主流程（退回深灰）
    const colors = await detectLineColors(bytes, result.lines).catch(() => []);
    const rows: TextReplaceRow[] = result.lines.map((line, index) => ({
      line,
      autoColor: colors[index],
      text: line.text,
      ...DEFAULT_ROW_STYLE,
      applied: null,
    }));
    const canvas = useCanvasStore.getState();
    canvas.pushHistory();
    canvas.updateNodeData(ownerId, {
      textReplace: {
        recognizedAt: Date.now(),
        sourceId,
        rows,
        targetNodeId: defaultTargetOf(ownerId) ?? existing?.targetNodeId,
      },
    });
    // 重新识别后行与结果对不上了：结果节点还原成原图，避免留着上一版的文字
    if (options.force) resetTargetToSource(sourceId, existing?.targetNodeId);
    return {
      ok: true,
      message: rows.length === 0 ? (result.note ?? "没有检测到文字") : `识别到 ${rows.length} 行文字`,
    };
  } catch (e) {
    return { ok: false, message: errorMessage(e) };
  }
}

/**
 * 应用若干行（单行「应用」与「一键应用」共用）：把这些行标成已应用，
 * 然后连同其它已应用的行一起，从原图重新擦除 + 重渲染到结果节点。
 */
async function applyRows(
  ownerId: string,
  rowIndexes: number[],
): Promise<TextReplaceJobResult> {
  const store = useCanvasStore.getState();
  const owner = store.nodes.find((n) => n.id === ownerId);
  const session = owner?.data.textReplace;
  const sourceId = session?.sourceId ?? sourceIdOf(ownerId);
  const source = store.nodes.find((n) => n.id === sourceId);
  const hash = source?.data.assetHash;
  if (!owner || !session || !source || !hash) return { ok: false, message: "还没有识别结果" };

  const wanted = new Set(rowIndexes);
  const targets = session.rows.filter((_, i) => wanted.has(i));
  if (targets.length === 0) return { ok: false, message: "这一行已经不在了" };
  if (targets.some((r) => !r.text.trim())) {
    return { ok: false, message: "文字不能为空（想恢复原样请点这一行的「删除」）" };
  }

  // 应用那一刻拍快照：之后继续改文案 / 样式不算已应用，要重新应用
  const rows = session.rows.map((r, i) => (wanted.has(i) ? { ...r, applied: snapshotOf(r) } : r));
  const next: TextReplaceSession = { ...session, rows };
  const appliedRows = rows.filter((_, i) => wanted.has(i));
  const replacements = appliedReplacements(next);
  if (replacements.length === 0) return { ok: false, message: "没有可应用的文字" };

  try {
    const { bytes } = await getAsset(hash);
    const out = await renderReplacements(sourceId, hash, bytes, replacements);
    const info = await putAsset(out.bytes, out.mime);

    const canvas = useCanvasStore.getState();
    canvas.pushHistory();
    let targetId = next.targetNodeId;
    if (!targetId || !canvas.nodes.some((n) => n.id === targetId)) {
      // 还没有结果节点（原图节点直接点「编辑文字」）：新建到拥有者右侧并连线（原图不动）
      const pos = placeAfter(canvas.nodes, [ownerId], 0);
      targetId = canvas.addImageNode({
        title: "本地改文字",
        x: pos.x,
        y: pos.y,
        aspect: `${out.width}:${out.height}`,
        status: "running",
        toolId: TOOL_ID,
      });
      canvas.connect(ownerId, targetId, "source");
      canvas.updateNodeData(targetId, { textReplaceSourceId: sourceId });
      next.targetNodeId = targetId;
    }
    // 跑 LaMa 期间用户可能又改了别的行 / 删了行：按行身份（OCR 行对象）合并，别把中间改动冲掉
    canvas.updateNodeData(ownerId, { textReplace: mergeApplied(ownerId, next, appliedRows) });
    // 替换结果节点主图 + 旧图 / 新图都记进历史（节点工具栏「历史」里可回看 / 设为主图）
    replaceNodeImage(targetId, {
      hash: info.hash,
      mime: out.mime,
      message: out.note,
      provenance: {
        sources: [sourceId],
        prompt: replacements.map((r) => `${r.line.text} → ${r.text}`).join("；"),
        modelId: "local",
        toolId: TOOL_ID,
        costCny: 0,
        ts: Date.now(),
      },
    });
    return { ok: true, message: out.note ?? "已应用" };
  } catch (e) {
    return { ok: false, message: errorMessage(e) };
  }
}

/** 应用某一行：把这一行标成已应用，然后连同其它已应用的行一起重渲染到结果节点 */
export async function applyTextReplaceRow(
  ownerId: string,
  rowIndex: number,
): Promise<TextReplaceJobResult> {
  return applyRows(ownerId, [rowIndex]);
}

/**
 * **一键应用**（2026-12-09 用户要求）：把所有「改过但还没应用」的行一次性应用，
 * 只跑一次擦除 + 重渲染（比一个个点「应用」快得多）。
 */
export async function applyAllTextReplaceRows(
  ownerId: string,
): Promise<TextReplaceJobResult> {
  const session = useCanvasStore.getState().nodes.find((n) => n.id === ownerId)?.data.textReplace;
  if (!session) return { ok: false, message: "还没有识别结果" };
  const pending = session.rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => isRowEdited(row) && row.text.trim() !== "" && !isRowApplied(row));
  if (pending.length === 0) return { ok: true, message: "没有需要应用的改动" };
  return applyRows(
    ownerId,
    pending.map((p) => p.index),
  );
}

/**
 * 删除一条识别结果。
 *
 * 这一行**没应用过** → 结果节点一个像素都不会变，**不重跑任何东西**（以前会白白跑一次 LaMa 擦除，卡几秒）；
 * **已应用过** → 结果节点上它的效果要一起消失：按剩下的已应用行重新擦除 + 重渲染
 * （行框集合变了，LaMa 必须重跑，这是真正需要等的那一下）；一行都不剩就把结果节点还原成原图。
 */
export async function deleteTextReplaceRow(
  ownerId: string,
  rowIndex: number,
): Promise<TextReplaceJobResult> {
  const store = useCanvasStore.getState();
  const owner = store.nodes.find((n) => n.id === ownerId);
  const session = owner?.data.textReplace;
  const sourceId = session?.sourceId ?? sourceIdOf(ownerId);
  const source = store.nodes.find((n) => n.id === sourceId);
  const hash = source?.data.assetHash;
  if (!owner || !session || !source || !hash) return { ok: false, message: "还没有识别结果" };

  const removed = session.rows[rowIndex];
  if (!removed) return { ok: false, message: "这一行已经不在了" };
  const rows = session.rows.filter((_, i) => i !== rowIndex);
  const next: TextReplaceSession = { ...session, rows };
  const replacements = appliedReplacements(next);
  const targetId = next.targetNodeId;
  const target = targetId ? store.nodes.find((n) => n.id === targetId) : undefined;
  const targetHasImage = !!target?.data.assetHash;

  try {
    // 这一行本来就没应用过：结果节点不用动，直接删记录（不跑 LaMa，秒回）
    if (!removed.applied) {
      store.pushHistory();
      store.updateNodeData(ownerId, { textReplace: mergeRemoved(ownerId, next, removed) });
      return { ok: true, message: "已删除这一行" };
    }

    if (!targetHasImage || replacements.length === 0) {
      // 结果节点还是空的 / 一行都不剩：只删记录；结果节点有图就还原成原图
      store.pushHistory();
      store.updateNodeData(ownerId, { textReplace: mergeRemoved(ownerId, next, removed) });
      if (targetHasImage) resetTargetToSource(sourceId, targetId);
      return { ok: true, message: "已删除这一行" };
    }

    const { bytes } = await getAsset(hash);
    const out = await renderReplacements(sourceId, hash, bytes, replacements);
    const info = await putAsset(out.bytes, out.mime);
    const canvas = useCanvasStore.getState();
    canvas.pushHistory();
    canvas.updateNodeData(ownerId, { textReplace: mergeRemoved(ownerId, next, removed) });
    replaceNodeImage(targetId!, {
      hash: info.hash,
      mime: out.mime,
      message: out.note,
    });
    return { ok: true, message: "已删除这一行（已重新擦除并重渲染剩下的行）" };
  } catch (e) {
    return { ok: false, message: errorMessage(e) };
  }
}
