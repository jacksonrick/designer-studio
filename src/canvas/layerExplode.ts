/**
 * 图层组拆回多个节点：把每个图层变成画布上一个独立的图片节点。
 *
 * - 非破坏性：图层组节点保留，新节点排在它右侧并连线（derive）；
 * - 底图也会变成一个节点（它是「没有其它图层时的那张图」）；
 * - 隐藏的图层跳过（用户不想再看到它）；
 * - 位置：按图层顺序横向排开，超过 4 个自动换行；
 * - **文字图层改过字** → 先按共享布局重排成新资产再拆（否则拆出来的还是原文字）。
 */

import { putAsset } from "../lib/assets";
import { useCanvasStore, type StudioLayer } from "../store/canvas";
import { sortedLayers } from "../store/layerOrder";
import { isTextEdited } from "../lib/textLayout";
import { renderEditedTextLayer } from "./layerMerge";

export interface ExplodeResult {
  ok: boolean;
  nodeIds: string[];
  message: string;
}

const COLUMNS = 4;
const NODE_W = 260;
const NODE_H = 260;

export async function explodeLayerGroup(groupNodeId: string): Promise<ExplodeResult> {
  const store = useCanvasStore.getState();
  const node = store.nodes.find((n) => n.id === groupNodeId);
  // 图片节点（2026-12-12 起的「图层文字分离」产物）与老项目的图层组节点都算
  if (!node || (node.type !== "layerGroup" && (node.data.layers?.length ?? 0) === 0)) {
    return { ok: false, nodeIds: [], message: "这个节点没有图层" };
  }

  const layers = sortedLayers(node.data.layers ?? []).filter((l) => l.visible);
  if (layers.length === 0) {
    return { ok: false, nodeIds: [], message: "没有可见的图层可拆出" };
  }

  const baseWidth = node.data.baseWidth ?? 1024;
  const baseHeight = node.data.baseHeight ?? 1024;

  store.pushHistory();
  const nodeIds: string[] = [];
  for (let index = 0; index < layers.length; index += 1) {
    const layer = layers[index] as StudioLayer;
    let assetHash = layer.assetHash;
    let mime = layer.mime;

    let layerSize = layer.width && layer.height ? { w: layer.width, h: layer.height } : null;
    if (isTextEdited(layer)) {
      const rendered = await renderEditedTextLayer(layer, baseWidth, baseHeight);
      const blob = rendered
        ? await new Promise<Blob | null>((r) => rendered.canvas.toBlob(r, "image/png"))
        : null;
      if (rendered && blob) {
        // 拆出来的图层仍是中间产物：不进素材库
        const info = await putAsset(new Uint8Array(await blob.arrayBuffer()), "image/png", undefined, true);
        assetHash = info.hash;
        mime = "image/png";
        // 改过字的文字图层：尺寸按**重排后的墨迹范围**算（文字允许溢出，不能按原图层框裁）
        layerSize = { w: rendered.rect.width, h: rendered.rect.height };
      }
    }

    const col = index % COLUMNS;
    const row = Math.floor(index / COLUMNS);
    const id = useCanvasStore.getState().addImageNode({
      title: layer.isBase ? `${node.data.title} · 底图` : `${node.data.title} · ${layer.name ?? `图层 ${index}`}`,
      x: node.position.x + 360 + col * NODE_W,
      y: node.position.y + row * NODE_H,
      aspect: layerSize ? `${Math.round(layerSize.w)}:${Math.round(layerSize.h)}` : undefined,
      status: "success",
      assetHash,
      mime,
      toolId: "layer-explode",
      provenance: {
        sources: [node.id],
        toolId: "layer-explode",
        ts: Date.now(),
      },
    });
    useCanvasStore.getState().connect(node.id, id, "derive");
    nodeIds.push(id);
  }

  if (nodeIds.length > 0) useCanvasStore.getState().selectOnly(nodeIds[nodeIds.length - 1]!);
  return {
    ok: true,
    nodeIds,
    message: `已拆出 ${nodeIds.length} 个节点`,
  };
}
