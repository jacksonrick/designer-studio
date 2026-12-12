/**
 * 被提及节点的上下文（Agent 只能看到这些）。
 *
 * 硬规则：**不把整张画布喂给模型**。只有 `@` 到的节点才会进入上下文，
 * 且只带「名称 / 类型 / 像素尺寸 / mime」；vision 模型额外附一张缩小后的缩略图。
 */

import { getAsset, bytesToBase64 } from "../lib/assets";
import { promptTextOf, type StudioNode } from "../store/canvas";
import { isMentionableNode } from "./mentions";

export interface MentionedNode {
  id: string;
  title: string;
  kind: "image" | "layerGroup" | "text";
  /** 提示词节点的正文（只有 kind=text 有） */
  text?: string;
  mime?: string;
  /** 资产像素尺寸（读不到时为空） */
  width?: number;
  height?: number;
  aspect?: string;
}

export interface NodeThumbnail {
  nodeId: string;
  data: string;
  mimeType: string;
  width: number;
  height: number;
}

/** 缩略图长边上限：够模型看清构图，又不至于把 4K 原图塞进上下文 */
const THUMB_MAX_EDGE = 768;
const MAX_THUMBS = 4;

function assetHashOf(node: StudioNode): string | null {
  if (node.type === "layerGroup") {
    return typeof node.data.baseHash === "string" ? node.data.baseHash : null;
  }
  return typeof node.data.assetHash === "string" ? node.data.assetHash : null;
}

/** 读一张资产并解码成位图（非桌面环境 / 解码失败时返回 null） */
async function decodeAsset(hash: string): Promise<ImageBitmap | null> {
  try {
    const { mime, bytes } = await getAsset(hash);
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    const blob = new Blob([buffer], { type: mime });
    return await createImageBitmap(blob);
  } catch {
    return null;
  }
}

/** 被提及节点的结构化描述（不含像素） */
export function describeMentionedNodes(
  nodes: StudioNode[],
  mentionIds: string[],
): MentionedNode[] {
  const wanted = new Set(mentionIds);
  return nodes
    .filter((n) => wanted.has(n.id) && isMentionableNode(n))
    .map((n) => {
      if (n.type === "text") {
        return {
          id: n.id,
          title: n.data.title || "提示词节点",
          kind: "text" as const,
          text: promptTextOf(n),
        };
      }
      return {
        id: n.id,
        title: n.data.title || "未命名节点",
        kind: n.type === "layerGroup" ? ("layerGroup" as const) : ("image" as const),
        mime: n.type === "layerGroup" ? n.data.baseMime : n.data.mime,
        aspect: n.data.aspect,
      };
    });
}

/**
 * 为 vision 模型准备缩略图，同时回填像素尺寸。
 * 失败（无 IPC / 非图像资产 / 解码失败）时静默跳过该节点。
 */
export async function loadThumbnails(
  nodes: StudioNode[],
  mentionIds: string[],
): Promise<{ thumbnails: NodeThumbnail[]; sizes: Record<string, { width: number; height: number }> }> {
  const wanted = new Set(mentionIds);
  const targets = nodes
    .filter((n) => wanted.has(n.id) && n.type !== "text" && isMentionableNode(n))
    .slice(0, MAX_THUMBS);

  const thumbnails: NodeThumbnail[] = [];
  const sizes: Record<string, { width: number; height: number }> = {};

  for (const node of targets) {
    const hash = assetHashOf(node);
    if (!hash) continue;
    const bitmap = await decodeAsset(hash);
    if (!bitmap) continue;

    sizes[node.id] = { width: bitmap.width, height: bitmap.height };

    const scale = Math.min(1, THUMB_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) continue;
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();

    const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
    const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
    if (!base64) continue;
    thumbnails.push({ nodeId: node.id, data: base64, mimeType: "image/jpeg", width: w, height: h });
  }

  return { thumbnails, sizes };
}

/** 把缩略图字节转成 base64（供测试与调试用） */
export function thumbnailToBase64(bytes: Uint8Array): string {
  return bytesToBase64(bytes);
}
