/** 展示用的格式化小工具（素材库 / 工具箱共用） */

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** mime → 格式名（PNG / JPG / WebP / GIF …） */
export function formatOf(mime: string): string {
  const sub = mime.split("/")[1] ?? "";
  if (!sub) return mime;
  return (sub === "jpeg" ? "jpg" : sub).toUpperCase();
}

/** 素材显示名：有原始文件名就用文件名，否则用哈希前缀 */
export function assetLabel(asset: { hash: string; name: string | null }): string {
  return asset.name?.trim() || asset.hash.slice(0, 8);
}
