/**
 * 资产读写封装（内容寻址，Rust 侧 blake3）。
 *
 * - 字节在前端以 `Uint8Array` 流转，落盘与读取都经 IPC（base64）；
 * - data URL 做进程内缓存，避免同一张图在多个节点重复读取。
 */

import { ipc, isDesktop, type AssetInfo } from "./ipc";

export type { AssetInfo };

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * 写入资产，返回内容哈希；`name` 为导入时的原始文件名（可选）。
 *
 * `internal = true` 表示**中间产物**（手绘草图 / 涂抹蒙版 / 圈注标注层）：
 * 节点照常能读、能继续编辑，但**不出现在素材库**（2026-12-08 用户要求）。
 */
export async function putAsset(
  bytes: Uint8Array,
  mime: string,
  name?: string,
  internal = false,
): Promise<AssetInfo> {
  if (!isDesktop()) throw new Error("非桌面环境：无法写入本地资产库");
  return ipc.assetPut(bytesToBase64(bytes), mime, name, internal);
}

/**
 * 把一批**已存在**的资产标成中间产物（不进素材库）。
 *
 * 图层文字分离的产物（底图 + 各图层 + 重绘前后版本）走这里（2026-12-08 用户要求：分离的图层不进素材库）。
 * 只加标记、不删文件：节点照常能读。失败不阻塞主流程，只在控制台告警。
 */
export async function markAssetsInternal(hashes: string[]): Promise<void> {
  const unique = [...new Set(hashes.map((h) => h.trim()).filter(Boolean))];
  if (unique.length === 0 || !isDesktop()) return;
  try {
    await ipc.assetMarkInternal(unique);
  } catch (e) {
    console.warn("[assets] 标记中间产物失败（不影响画布使用）", e);
  }
}

/**
 * 原图字节缓存（LRU，**有上限**）。
 *
 * 以前是无限增长的 Map：一整天用下来，看过的每张 4K 图（几 MB）× 几十张都会一直常驻，
 * 加上 data URL 那份 base64，轻松吃掉几百 MB —— 而切项目时才有机会释放。
 * 现在按「字节数 + 条数」双上限淘汰，最久没用的先走；被淘汰的下次从磁盘重读。
 */
const payloadCache = new Map<string, { mime: string; bytes: Uint8Array }>();
const PAYLOAD_CACHE_MAX_BYTES = 96 * 1024 * 1024;
const PAYLOAD_CACHE_MAX_ENTRIES = 48;
let payloadCacheBytes = 0;

function dropPayload(hash: string): void {
  const hit = payloadCache.get(hash);
  if (!hit) return;
  payloadCacheBytes -= hit.bytes.byteLength;
  payloadCache.delete(hash);
}

function rememberPayload(hash: string, value: { mime: string; bytes: Uint8Array }): void {
  dropPayload(hash);
  payloadCache.set(hash, value);
  payloadCacheBytes += value.bytes.byteLength;
  while (
    payloadCache.size > 1 &&
    (payloadCacheBytes > PAYLOAD_CACHE_MAX_BYTES || payloadCache.size > PAYLOAD_CACHE_MAX_ENTRIES)
  ) {
    const oldest = payloadCache.keys().next().value;
    if (oldest === undefined) break;
    dropPayload(oldest);
  }
}

/** 读取资产字节与 mime（带缓存） */
export async function getAsset(hash: string): Promise<{ mime: string; bytes: Uint8Array }> {
  const cached = payloadCache.get(hash);
  if (cached) {
    // 命中要刷新 LRU 顺序（否则热图会被当成最旧的先淘汰）
    payloadCache.delete(hash);
    payloadCache.set(hash, cached);
    return cached;
  }
  if (!isDesktop()) throw new Error("非桌面环境：无法读取本地资产库");

  const payload = await ipc.assetGet(hash);
  const value = { mime: payload.mime, bytes: base64ToBytes(payload.bytes_base64) };
  rememberPayload(hash, value);
  return value;
}

/** data URL 缓存（base64 字符串，同样有上限：它比字节还大 1/3） */
const dataUrlCache = new Map<string, string>();
const DATA_URL_CACHE_MAX_ENTRIES = 32;
const DATA_URL_CACHE_MAX_CHARS = 64 * 1024 * 1024;
let dataUrlCacheChars = 0;

function dropDataUrl(hash: string): void {
  const hit = dataUrlCache.get(hash);
  if (!hit) return;
  dataUrlCacheChars -= hit.length;
  dataUrlCache.delete(hash);
}

function rememberDataUrl(hash: string, url: string): void {
  dropDataUrl(hash);
  dataUrlCache.set(hash, url);
  dataUrlCacheChars += url.length;
  while (
    dataUrlCache.size > 1 &&
    (dataUrlCacheChars > DATA_URL_CACHE_MAX_CHARS ||
      dataUrlCache.size > DATA_URL_CACHE_MAX_ENTRIES)
  ) {
    const oldest = dataUrlCache.keys().next().value;
    if (oldest === undefined) break;
    dropDataUrl(oldest);
  }
}

/** 资产 → data URL（画布节点显示用；带缓存） */
export async function assetDataUrl(hash: string): Promise<string> {
  const cached = dataUrlCache.get(hash);
  if (cached) {
    dataUrlCache.delete(hash);
    dataUrlCache.set(hash, cached);
    return cached;
  }
  const { mime, bytes } = await getAsset(hash);
  const url = `data:${mime};base64,${bytesToBase64(bytes)}`;
  rememberDataUrl(hash, url);
  return url;
}

/* ---------- 缩略图（素材库 / 封面 / 参考图 chip 共用） ---------- */

export interface ThumbInfo {
  /** data URL（后端已给 base64，这里不再解码 / 编码） */
  url: string;
  /** 宽 / 高（像素），只用于算宽高比；解码失败时为 0，布局按 1:1 兜底 */
  width: number;
  height: number;
}

/** 缩略图档位：按显示尺寸就近向上取，避免给 20px 的 chip 生成 512px */
const THUMB_STEPS = [64, 128, 256, 512] as const;

function snapThumbSize(px: number): number {
  for (const step of THUMB_STEPS) {
    if (px <= step) return step;
  }
  return 512;
}

/** 缩略图内存缓存（LRU）：key = `<hash>:<size>` */
const thumbCache = new Map<string, ThumbInfo>();
const THUMB_CACHE_MAX = 400;
/** 同一个 key 的在途请求合并，避免重复 IPC */
const thumbInflight = new Map<string, Promise<ThumbInfo>>();

/** 同时最多发多少个缩略图请求（避免一次性把主线程 / IPC 打满） */
const THUMB_CONCURRENCY = 6;
let thumbActive = 0;
const thumbQueue: (() => void)[] = [];

async function withThumbSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (thumbActive >= THUMB_CONCURRENCY) {
    await new Promise<void>((resolve) => thumbQueue.push(resolve));
  }
  thumbActive += 1;
  try {
    return await fn();
  } finally {
    thumbActive -= 1;
    thumbQueue.shift()?.();
  }
}

function rememberThumb(key: string, value: ThumbInfo): void {
  thumbCache.delete(key);
  thumbCache.set(key, value);
  while (thumbCache.size > THUMB_CACHE_MAX) {
    const oldest = thumbCache.keys().next().value;
    if (oldest === undefined) break;
    thumbCache.delete(oldest);
  }
}

/**
 * 资产缩略图（长边 ≤ `size` 像素，自动按 64 / 128 / 256 / 512 取档）。
 *
 * 后端首次生成后落在 `cache/thumbs/`，之后直接读缓存；前端这里只做**内存 LRU + 并发限流**，
 * 不会把整张原图读进来（那是 `assetDataUrl` 的事，只在预览 / 下载 / 编辑时用）。
 */
export async function assetThumb(hash: string, size = 512): Promise<ThumbInfo> {
  const px = snapThumbSize(Math.max(1, Math.round(size)));
  const key = `${hash}:${px}`;
  const cached = thumbCache.get(key);
  if (cached) {
    // 刷新 LRU 顺序
    thumbCache.delete(key);
    thumbCache.set(key, cached);
    return cached;
  }
  const inflight = thumbInflight.get(key);
  if (inflight) return inflight;

  const task = withThumbSlot(async () => {
    const payload = await ipc.assetThumb(hash, px);
    const info: ThumbInfo = {
      url: `data:${payload.mime};base64,${payload.bytes_base64}`,
      width: payload.width,
      height: payload.height,
    };
    rememberThumb(key, info);
    return info;
  }).finally(() => {
    thumbInflight.delete(key);
  });

  thumbInflight.set(key, task);
  return task;
}

/** data URL → 字节与 mime（解析模型返回或用户粘贴的 data URL） */
export function parseDataUrl(dataUrl: string): { mime: string; bytes: Uint8Array } | null {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl.trim());
  if (!m) return null;
  const mime = m[1];
  const b64 = m[2];
  if (!mime || !b64) return null;
  return { mime, bytes: base64ToBytes(b64) };
}

/** 丢弃单个资产的内存缓存（素材被删除后调用，避免界面继续显示旧图） */
export function forgetAsset(hash: string): void {
  dropPayload(hash);
  dropDataUrl(hash);
  for (const key of [...thumbCache.keys()]) {
    if (key.startsWith(`${hash}:`)) thumbCache.delete(key);
  }
}

/** 清空全部内存缓存（缓存清理后调用；后续读取会重新从磁盘加载） */
export function clearAssetCaches(): void {
  payloadCache.clear();
  payloadCacheBytes = 0;
  dataUrlCache.clear();
  dataUrlCacheChars = 0;
  thumbCache.clear();
}

/**
 * 只丢**原图**的内存缓存（`payloadCache` / `dataUrlCache`），缩略图保留。
 *
 * 切项目时调用：上一个项目几十张原图（可能上百 MB 的 base64）不该一直常驻；
 * 缩略图留着，切回来卡片立刻有图。原图下次用到时从磁盘重读。
 */
export function releaseOriginalCaches(): void {
  payloadCache.clear();
  payloadCacheBytes = 0;
  dataUrlCache.clear();
  dataUrlCacheChars = 0;
}
