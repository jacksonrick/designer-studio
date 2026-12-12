/**
 * 适配器共用的 HTTP 工具。
 *
 * - 请求一律走调度层给的 `fetch`（经 Rust 桥接，密钥只在 Rust 注入）；
 * - multipart 在前端自行拼装后以二进制整体走桥接（不依赖浏览器 FormData）；
 * - 错误统一转成可读文案：优先取响应体里的 `error.message` / `error.code`。
 */

import { base64ToBytes, bytesToBase64 } from "../../../lib/assets";
import type { GeneratedImage, ImageAdapterContext } from "./types";

export function joinUrl(base: string, path: string): string {
  const b = base.trim().replace(/\/+$/, "");
  const p = path.trim();
  if (!p) return b;
  return p.startsWith("/") ? `${b}${p}` : `${b}/${p}`;
}

/**
 * 从错误响应体里提取可读信息。
 *
 * `url` 会拼进文案：接中转站时 404 / 401 最常见的两种原因是「路由拼错」与「鉴权方式不对」，
 * 只报状态码根本看不出我们实际打到了哪个地址。
 */
export async function readErrorMessage(res: Response, url?: string): Promise<string> {
  let detail = "";
  try {
    const text = await res.text();
    if (text) {
      try {
        const json = JSON.parse(text) as Record<string, unknown>;
        const err = json.error;
        if (typeof err === "string") detail = err;
        else if (err && typeof err === "object") {
          const e = err as Record<string, unknown>;
          const message = typeof e.message === "string" ? e.message : "";
          const code = typeof e.code === "string" ? e.code : "";
          detail = [code, message].filter(Boolean).join("：");
        } else if (typeof json.message === "string") {
          detail = json.message;
        } else {
          detail = text.slice(0, 400);
        }
      } catch {
        detail = text.slice(0, 400);
      }
    }
  } catch {
    detail = "";
  }
  const where = url ? ` · ${url}` : "";
  return `HTTP ${res.status}${where}${detail ? `：${detail}` : ""}`;
}

export async function ensureOk(res: Response, url?: string): Promise<void> {
  if (!res.ok) throw new Error(await readErrorMessage(res, url));
}

export async function readJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`响应不是合法 JSON：${text.slice(0, 200)}`);
  }
  if (!json || typeof json !== "object") throw new Error("响应顶层不是对象");

  // 有些网关用 200 + { error: {...} } 表示失败
  const obj = json as Record<string, unknown>;
  const err = obj.error;
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    const message = typeof e.message === "string" ? e.message : "未知错误";
    const code = typeof e.code === "string" ? e.code : "";
    throw new Error([code, message].filter(Boolean).join("："));
  }
  return obj;
}

export async function postJson(
  ctx: Pick<ImageAdapterContext, "fetch" | "signal">,
  url: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await ctx.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: ctx.signal,
  });
  await ensureOk(res, url);
  return readJson(res);
}

/* ============================================================
   multipart/form-data
   ============================================================ */

export interface MultipartPart {
  name: string;
  /** 文本字段 */
  value?: string;
  /** 文件字段 */
  bytes?: Uint8Array;
  filename?: string;
  contentType?: string;
}

export function randomBoundary(): string {
  const rand = Math.random().toString(36).slice(2, 12);
  return `----StudioFormBoundary${rand}${Date.now().toString(36)}`;
}

const encoder = new TextEncoder();

/** 拼装 multipart 请求体（纯函数，便于测试） */
export function buildMultipart(parts: MultipartPart[], boundary: string): Uint8Array {
  const chunks: Uint8Array[] = [];

  for (const part of parts) {
    let header = `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"`;
    if (part.bytes) {
      header += `; filename="${part.filename ?? "file"}"`;
      header += `\r\nContent-Type: ${part.contentType ?? "application/octet-stream"}`;
    }
    header += "\r\n\r\n";
    chunks.push(encoder.encode(header));
    chunks.push(part.bytes ?? encoder.encode(part.value ?? ""));
    chunks.push(encoder.encode("\r\n"));
  }

  chunks.push(encoder.encode(`--${boundary}--\r\n`));

  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export async function postMultipart(
  ctx: Pick<ImageAdapterContext, "fetch" | "signal">,
  url: string,
  parts: MultipartPart[],
): Promise<Record<string, unknown>> {
  const boundary = randomBoundary();
  const body = buildMultipart(parts, boundary);
  const res = await ctx.fetch(url, {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    body: toBodyInit(body),
    signal: ctx.signal,
  });
  await ensureOk(res, url);
  return readJson(res);
}

/** TS 6 下 Uint8Array<ArrayBufferLike> 不能直接当 BodyInit，复制到独立 ArrayBuffer */
export function toBodyInit(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

/* ============================================================
   响应 → 图片字节
   ============================================================ */

/** base64 字符串 → 图片（mime 由调用方给） */
export function imageFromBase64(b64: string, mime: string): GeneratedImage {
  return { bytes: base64ToBytes(b64), mime };
}

/** data URL → 图片 */
export function imageFromDataUrl(dataUrl: string): GeneratedImage | null {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl.trim());
  if (!m || !m[1] || !m[2]) return null;
  return { bytes: base64ToBytes(m[2]), mime: m[1] };
}

/** 下载公开 URL（经桥接，不注入密钥） */
export async function downloadImage(
  ctx: Pick<ImageAdapterContext, "fetchPublic" | "signal">,
  url: string,
): Promise<GeneratedImage> {
  const res = await ctx.fetchPublic(url, { method: "GET", signal: ctx.signal });
  await ensureOk(res, url);
  const mime = res.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
  const buffer = await res.arrayBuffer();
  return { bytes: new Uint8Array(buffer), mime };
}

export { bytesToBase64, base64ToBytes };
