/**
 * 对话里的上传：图片 → 资产 + 画布节点 → 自动 `@` 引用。
 *
 * 为什么落成画布节点：Agent 的一切引用都是「节点」（inputs / targetNodeId 都是节点 id），
 * 上传的图不先变成节点就没法被引用，也没法在原地继续改。
 */

import { putAsset } from "../lib/assets";
import { placeAfter, useCanvasStore } from "../store/canvas";
import { useChatStore } from "../store/chat";

export interface ChatUploadResult {
  nodeIds: string[];
  skipped: number;
  error?: string;
}

function isImageFile(file: File): boolean {
  if (file.type.startsWith("image/")) return true;
  return /\.(png|jpe?g|webp|gif|svg|avif|bmp)$/i.test(file.name);
}

/** 上传一批图片：写资产 → 建节点 → 加进输入框的 `@` 提及 */
export async function importChatImages(files: File[]): Promise<ChatUploadResult> {
  const images = files.filter(isImageFile);
  const nodeIds: string[] = [];
  let error: string | undefined;

  for (const [index, file] of images.entries()) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const mime = file.type || "image/png";
      const asset = await putAsset(bytes, mime, file.name);
      const pos = placeAfter(useCanvasStore.getState().nodes, [], index);
      const id = useCanvasStore.getState().addImageNode({
        title: file.name.replace(/\.[^.]+$/, "") || "上传图片",
        x: pos.x,
        y: pos.y,
        status: "success",
        assetHash: asset.hash,
        mime,
      });
      nodeIds.push(id);
      useChatStore.getState().addMention({ kind: "node", id, label: file.name.replace(/\.[^.]+$/, "") || "上传图片" });
    } catch (e) {
      error = `${file.name}：${e instanceof Error ? e.message : String(e)}`;
    }
  }

  return { nodeIds, skipped: files.length - images.length, error };
}
