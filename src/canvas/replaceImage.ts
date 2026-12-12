/**
 * 替换节点主图并把「旧图 + 新图」都记进 `data.history`（2026-12-12 用户要求）。
 *
 * 「图层合并」与「本地改文字」每次替换节点图都走这里 —— 结果落在**同一个节点**上，
 * 旧图不会被覆盖掉，节点工具栏「历史」里可以回看 / 「设为主图」切回去；
 * 切换历史只换主图，图层结构（`layers`）与改字会话（`textReplace`）一个字段都不动。
 *
 * 历史怎么写：`historyOf` 会把「只有主图、没有 history」的老数据兜底读成一条主图，
 * 所以第一次替换时旧图自然在历史里；同 hash 会被 `appendHistory` 去重。
 */

import { findNode, useCanvasStore, type Provenance } from "../store/canvas";
import { appendHistory, historyFileName, historyOf, type NodeHistoryEntry } from "./history";

export interface ReplaceImageInput {
  hash: string;
  mime: string;
  /** 写进历史条目的提示词 / 模型（可选） */
  prompt?: string;
  modelId?: string;
  /** 写进节点 `message` 的一句结果说明（可选） */
  message?: string;
  provenance?: Provenance;
}

/** 替换节点主图 + 追加历史（调用方负责先 `pushHistory()` 压撤销栈） */
export function replaceNodeImage(nodeId: string, next: ReplaceImageInput): void {
  const canvas = useCanvasStore.getState();
  const node = findNode(canvas.nodes, nodeId);
  if (!node) return;
  const title = node.data.title;
  const now = Date.now();
  const entries: NodeHistoryEntry[] = [];
  if (node.data.assetHash) {
    const prevTs = node.data.provenance?.ts ?? 0;
    const prevMime = node.data.mime ?? "image/png";
    entries.push({
      hash: node.data.assetHash,
      mime: prevMime,
      ts: prevTs,
      name: historyFileName(title, prevTs, prevMime),
    });
  }
  entries.push({
    hash: next.hash,
    mime: next.mime,
    ts: now,
    name: historyFileName(title, now, next.mime),
    ...(next.prompt ? { prompt: next.prompt } : {}),
    ...(next.modelId ? { modelId: next.modelId } : {}),
  });
  canvas.setNodeStatus(nodeId, "success", {
    assetHash: next.hash,
    mime: next.mime,
    history: appendHistory(historyOf(node.data, title), entries),
    progress: 100,
    step: undefined,
    // 显式传 `message: undefined` = 清掉上一条结果说明；不传 = 保留原样
    ...("message" in next ? { message: next.message } : {}),
    ...(next.provenance ? { provenance: next.provenance } : {}),
  });
}
