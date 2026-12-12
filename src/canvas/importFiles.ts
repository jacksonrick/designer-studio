/**
 * 本地图片文件 → 画布图片节点（工具栏「导入图片」与「从文件管理器拖入画布」共用）。
 */
import { assetThumb, putAsset } from "../lib/assets";
import { useCanvasStore } from "../store/canvas";

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif|heic|heif|tiff?)$/i;

/** 拖进来的文件只收图片：靠 mime，或 mime 为空时（部分系统）靠扩展名 */
export function isImageFile(file: File): boolean {
  if (file.type) return file.type.startsWith("image/");
  return IMAGE_EXT.test(file.name);
}

export interface ImportResult {
  imported: number;
  skipped: number;
  error?: string;
}

/** 新节点的默认尺寸（与双击空白处新建时一致），用于把落点当中心 */
const NODE_W = 240;
const NODE_H = 240;
const GAP_X = 260;
const GAP_Y = 280;
const PER_ROW = 3;

/** 已经入库的素材（本地导入 / 从素材库选择共用） */
export interface ImportedAsset {
  title: string;
  hash: string;
  mime: string;
}

/**
 * 卡片实际高度（宽固定 240，高按缩略图比例）：用 64px 缩略图量比例，不读原图。
 * 量不到（SVG / 解码失败）就按 1:1 估。
 */
async function cardHeight(hash: string): Promise<number> {
  try {
    const thumb = await assetThumb(hash, 64);
    if (thumb.width > 0 && thumb.height > 0) {
      return Math.max(90, Math.round((NODE_W * thumb.height) / thumb.width));
    }
  } catch {
    // 读不到缩略图：按 1:1 估
  }
  return NODE_W;
}

/**
 * 把一批**已在素材库**的图排进画布：**第一张在 `center`（视口中心）正中间**，后面的依次往右排，
 * 每行最多 3 个、换行回到第一张的左边并接在上一行下面；同一批内部**不重合**。
 *
 * 行高按每张卡片的真实比例算（宽 240），所以高矮不一的图也不会压到一起。
 * 不避让画布上已有的节点（用户明确「不用管占用」），需要整体摊开用左下角「整理画布」。
 * 最后一个节点会被选中。
 */
export async function addImportedAssetNodes(
  items: ImportedAsset[],
  center: { x: number; y: number },
): Promise<string[]> {
  if (items.length === 0) return [];
  const heights = await Promise.all(items.map((item) => cardHeight(item.hash)));

  const store = useCanvasStore.getState();
  const ids: string[] = [];
  const firstX = center.x - NODE_W / 2;
  let x = firstX;
  let rowTop = center.y - (heights[0] ?? NODE_W) / 2;
  let rowHeight = 0;

  for (const [index, item] of items.entries()) {
    const height = heights[index] ?? NODE_W;
    if (index > 0 && index % PER_ROW === 0) {
      x = firstX;
      rowTop += rowHeight + (GAP_Y - NODE_H);
      rowHeight = 0;
    }
    ids.push(
      store.addImageNode({
        title: item.title || "导入图片",
        x,
        y: rowTop,
        status: "success",
        assetHash: item.hash,
        mime: item.mime,
      }),
    );
    x += GAP_X;
    rowHeight = Math.max(rowHeight, height);
  }

  const last = ids[ids.length - 1];
  if (last) useCanvasStore.getState().selectOnly(last);
  return ids;
}

/**
 * 把一批文件导入画布：第一个节点以 `origin`（flow 坐标）为中心，
 * 其余按行向右排开，每行最多 3 个；每个文件一个独立的图片节点。
 */
export async function importImageFiles(
  files: File[],
  origin: { x: number; y: number },
): Promise<ImportResult> {
  const images = files.filter(isImageFile);
  if (images.length === 0) {
    return { imported: 0, skipped: files.length, error: "只支持图片文件（PNG / JPG / WebP / GIF / SVG 等）" };
  }

  const store = useCanvasStore.getState();
  let imported = 0;
  let firstId: string | null = null;
  let error: string | undefined;

  for (const [index, file] of images.entries()) {
    const col = index % PER_ROW;
    const row = Math.floor(index / PER_ROW);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const mime = file.type || "image/png";
      const asset = await putAsset(bytes, mime, file.name);
      const id = store.addImageNode({
        title: file.name.replace(/\.[^.]+$/, "") || "导入图片",
        x: origin.x - NODE_W / 2 + col * GAP_X,
        y: origin.y - NODE_H / 2 + row * GAP_Y,
        status: "success",
        assetHash: asset.hash,
        mime,
      });
      firstId ??= id;
      imported += 1;
    } catch (e) {
      // 单张失败不阻断其余
      error = `${file.name}：${e instanceof Error ? e.message : String(e)}`;
    }
  }

  if (firstId) useCanvasStore.getState().selectOnly(firstId);

  return { imported, skipped: files.length - images.length, error };
}
