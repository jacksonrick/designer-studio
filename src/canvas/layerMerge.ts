/**
 * 图层合并：按图层当前的位置 / 缩放 / 旋转 / 显隐，把图层数据组合成一张图。
 *
 * - 纯本地（Canvas 2D），不消耗额度——「合并生成新图片（不消耗积分）」；
 * - **图片节点（2026-12-12 用户要求，和「本地改文字」一致）**：合成结果**替换该节点的主图**，
 *   旧图与新图都记进 `data.history`，节点工具栏「历史」里可以回看 / 设为主图；
 *   图层结构原样保留，可以反复调整、反复合并；
 * - **老项目的图层组节点（`layerGroup`）**：保持原行为 —— 结果另存为图层组右侧的新图片节点
 *   （固定右侧 50px、顶部齐平，不做避让），原图层组保留（非破坏性）。
 * - 文字图层若被改过文案 / 颜色 / 粗斜体，先按 OCR 的逐行包围盒本地重排文字，
 *   再替换原图层（这样改字不需要重新生成整图）。
 */

import { assetDataUrl, putAsset } from "../lib/assets";
import { useCanvasStore, type StudioLayer, type StudioNode } from "../store/canvas";
import { prepareFamilies } from "../lib/fonts";
import { layoutTextLayer } from "../lib/textLayout";
import { createCanvasMeasurer, drawTextLayout, textCaps } from "../lib/textRender";
import { replaceNodeImage } from "./replaceImage";

/** 合并结果与图层组的间距（px） */
const MERGE_GAP = 50;

/**
 * 合并结果的落点：**图层组右侧 50px、顶部齐平**，不避让已有节点。
 *
 * 之前试过「往右避让」和「往下避让」，画布节点一多就得到处找；固定位置更可预期，
 * 多次合并的结果会叠在同一处（需要时自己拖开即可）。
 */
export function mergePosition(node: StudioNode): { x: number; y: number } {
  const width = node.measured?.width ?? 320;
  return { x: node.position.x + width + MERGE_GAP, y: node.position.y };
}

export interface MergeResult {
  ok: boolean;
  nodeId?: string;
  /** 新节点的名字 */
  title?: string;
  message: string;
}

async function loadImage(hash: string): Promise<HTMLImageElement | null> {
  try {
    const url = await assetDataUrl(hash);
    return await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = url;
    });
  } catch {
    return null;
  }
}

/** 重排后的文字图层：画布 + 它在图层框坐标系里覆盖的范围（可能比图层框大 —— 文字允许溢出） */
export interface RenderedTextLayer {
  canvas: HTMLCanvasElement;
  /** 画布覆盖的范围（相对**图层框左上角**，底图像素；`x / y` 可以为负 = 向左 / 上溢出） */
  rect: { x: number; y: number; width: number; height: number };
}

/**
 * 文字图层被编辑过 → 按共享布局本地重排成一张替换图（透明底）；未编辑返回 null。
 *
 * **画布必须覆盖文字的墨迹范围，而不是图层框**（2026-12-12 用户反馈「字体超出框外，合并后超出的文字不见了」）：
 * 文字默认「允许溢出」（字号调大 / 文案变长），预览里 DOM 是能画到框外的，
 * 合并时如果按图层框裁画布，溢出的字就被裁掉了 —— 预览和结果就对不上。
 */
export async function renderEditedTextLayer(
  layer: StudioLayer,
  baseWidth: number,
  baseHeight: number,
): Promise<RenderedTextLayer | null> {
  // 字体先准备好（2026-12-12）：macOS 按需下载字体不喂字节给 `FontFace` 的话，
  // 合并导出会悄悄回退成默认黑体，和舞台上的预览对不上
  await prepareFamilies([
    layer.edited?.fontFamily,
    ...(layer.textRecognition?.lines ?? []).flatMap((line) =>
      (line.runs ?? []).map((run) => run.style?.similar_font_family),
    ),
  ]);

  const layout = layoutTextLayer(
    layer,
    { width: baseWidth, height: baseHeight },
    createCanvasMeasurer(),
    textCaps(),
  );
  if (!layout) return null;

  const box = layer.box ?? [0, 0, baseWidth, baseHeight];
  const boxWidth = Math.max(1, box[2] - box[0]);
  const boxHeight = Math.max(1, box[3] - box[1]);

  // 墨迹范围 = 图层框 ∪ 每一行的行框 ∪ 每一段文字的实际宽度（都相对图层框左上角）
  let minX = 0;
  let minY = 0;
  let maxX = boxWidth;
  let maxY = boxHeight;
  let maxFont = 0;
  for (const line of layout.lines) {
    minX = Math.min(minX, line.box[0]);
    maxX = Math.max(maxX, line.box[2]);
    minY = Math.min(minY, line.box[1]);
    maxY = Math.max(maxY, line.box[3]);
    for (const seg of line.segments) {
      minX = Math.min(minX, seg.x);
      maxX = Math.max(maxX, seg.x + seg.width);
      maxFont = Math.max(maxFont, seg.style.fontSize);
    }
  }
  // 字形墨迹（上下伸展）+ 阴影模糊会超出行框，再留一圈余量
  const pad = Math.ceil(Math.max(4, maxFont * 0.75));
  minX = Math.floor(minX - pad);
  minY = Math.floor(minY - pad);
  maxX = Math.ceil(maxX + pad);
  maxY = Math.ceil(maxY + pad);
  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  // 与 DOM 预览同一份布局，只是换成 Canvas 画（图层框左上角在画布里的位置 = 抵消掉溢出量）
  drawTextLayout(ctx, layout, { x: -minX, y: -minY });
  return { canvas, rect: { x: minX, y: minY, width, height } };
}

export async function mergeLayers(groupNodeId: string): Promise<MergeResult> {
  const store = useCanvasStore.getState();
  const node = store.nodes.find((n) => n.id === groupNodeId);
  // 新的「图层文字分离」把图层数据放在**图片节点**上；老项目里还是图层组节点
  const isGroup = node?.type === "layerGroup";
  const hasLayers = (node?.data.layers?.length ?? 0) > 0;
  if (!node || (!isGroup && !hasLayers)) {
    return { ok: false, message: "这个节点没有图层" };
  }
  const layers = node.data.layers ?? [];
  if (layers.length === 0) return { ok: false, message: "图层组是空的" };

  const baseWidth = node.data.baseWidth ?? 1024;
  const baseHeight = node.data.baseHeight ?? 1024;

  const canvas = document.createElement("canvas");
  canvas.width = baseWidth;
  canvas.height = baseHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) return { ok: false, message: "浏览器不支持 Canvas 2D" };

  for (const layer of [...layers].sort((a, b) => a.zIndex - b.zIndex)) {
    if (!layer.visible) continue;
    const box = layer.box ?? [0, 0, layer.width ?? baseWidth, layer.height ?? baseHeight];
    const w = Math.max(1, box[2] - box[0]);
    const h = Math.max(1, box[3] - box[1]);
    const cx = box[0] + layer.dx + w / 2;
    const cy = box[1] + layer.dy + h / 2;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate((layer.rotate * Math.PI) / 180);
    ctx.scale(layer.scale * (layer.flipX ? -1 : 1), layer.scale);

    const edited = await renderEditedTextLayer(layer, baseWidth, baseHeight);
    if (edited) {
      // 画布覆盖的是**墨迹范围**（可能比图层框大）：按它自己的 rect 画，溢出的字才不会被裁掉
      ctx.drawImage(
        edited.canvas,
        -w / 2 + edited.rect.x,
        -h / 2 + edited.rect.y,
        edited.rect.width,
        edited.rect.height,
      );
    } else {
      const img = await loadImage(layer.assetHash);
      if (img) ctx.drawImage(img, -w / 2, -h / 2, w, h);
    }
    ctx.restore();
  }

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) return { ok: false, message: "合成失败" };

  const bytes = new Uint8Array(await blob.arrayBuffer());
  const info = await putAsset(bytes, "image/png");

  const canvasStore = useCanvasStore.getState();

  // 图片节点：**替换节点主图** + 旧图 / 新图都记进历史（2026-12-12 用户要求，和「本地改文字」一致）。
  // 图层结构原样保留 —— 可以继续调图层、再合并，合并结果永远落在同一个节点上。
  if (!isGroup) {
    canvasStore.pushHistory();
    replaceNodeImage(node.id, {
      hash: info.hash,
      mime: "image/png",
      message: "已合并并替换节点图（旧图在「历史」里）",
    });
    return {
      ok: true,
      nodeId: node.id,
      title: node.data.title,
      message: "已合并并替换节点图",
    };
  }

  // 老项目的图层组节点：保持「另存为新节点」的旧行为（原图层组保留，非破坏性）
  // 同一个图层组可以反复合并：已有几份合并结果就顺延编号，位置避开已有节点
  const mergedBefore = canvasStore.nodes.filter(
    (n) =>
      n.data.toolId === "layer-merge" && (n.data.provenance?.sources ?? []).includes(node.id),
  ).length;
  const title =
    mergedBefore === 0
      ? `${node.data.title} · 合并`
      : `${node.data.title} · 合并 ${mergedBefore + 1}`;
  const pos = mergePosition(node);

  const newId = canvasStore.addImageNode({
    title,
    x: pos.x,
    y: pos.y,
    aspect: `${baseWidth}:${baseHeight}`,
    status: "success",
    assetHash: info.hash,
    mime: "image/png",
    toolId: "layer-merge",
    provenance: {
      sources: [node.id],
      toolId: "layer-merge",
      ts: Date.now(),
    },
  });
  canvasStore.connect(node.id, newId, "derive");

  return {
    ok: true,
    nodeId: newId,
    title,
    message: `已合并为「${title}」`,
  };
}
