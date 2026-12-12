/**
 * OpenAI Images 适配器（gpt-image-2.x）。
 *
 * 已核实（2026-12-06 官方文档）：
 * - 生成：`POST {baseUrl}/images/generations`，JSON；GPT Image 只返回 `data[].b64_json`，
 *   不支持 `response_format` / `style`（传了会 400 unknown_parameter）。
 * - 编辑：`POST {baseUrl}/images/edits`，multipart；`image[]` 最多 16 张（png/webp/jpg <50MB），
 *   `mask` 必须是带 alpha 的 PNG、与首图同尺寸、<4MB；`markup` 是叠在首图上的透明 PNG，
 *   不可与 mask 同用。
 * - 通用字段：size / quality / background / output_format / output_compression / moderation /
 *   complexity / n(1–10) / frame_count(2–16) / frame_duration_ms(≥20)。
 *
 * GIF：纯提示词走生成端点；带参考图 / 原图时走编辑端点（multipart 同样接受
 * output_format=gif 与 frame_* 三项）。动图本身不支持局部重绘，调度层会拦掉 mask / markup。
 */

import {
  downloadImage,
  imageFromBase64,
  imageFromDataUrl,
  joinUrl,
  postJson,
  postMultipart,
  type MultipartPart,
} from "./http";
import {
  extOfMime,
  mimeOfOutputFormat,
  parseSize,
  toOpenAiSize,
  type GeneratedImage,
  type ImageAdapter,
  type ImageAdapterContext,
} from "./types";

function num(params: Record<string, string | number>, key: string): number | undefined {
  const raw = params[key];
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function str(params: Record<string, string | number>, key: string): string | undefined {
  const raw = params[key];
  if (raw === undefined) return undefined;
  const text = String(raw).trim();
  return text === "" ? undefined : text;
}

/** 公共字段（生成与编辑共用）；只写有值的字段，避免 unknown_parameter */
function commonFields(ctx: ImageAdapterContext): Record<string, unknown> {
  const { params } = ctx;
  const out: Record<string, unknown> = {};

  const size = str(params, "size");
  out.size = toOpenAiSize(parseSize(size));

  const n = num(params, "n");
  if (n !== undefined) out.n = Math.max(1, Math.min(10, Math.round(n)));

  for (const key of ["quality", "background", "output_format", "moderation", "complexity"]) {
    const value = str(params, key);
    if (value) out[key] = value;
  }

  const compression = num(params, "output_compression");
  if (compression !== undefined) out.output_compression = Math.max(0, Math.min(100, compression));

  // GIF 三项只在 output_format=gif 时有意义
  if (String(out.output_format ?? "").toLowerCase() === "gif") {
    const frameCount = num(params, "frame_count");
    if (frameCount !== undefined) out.frame_count = frameCount;
    const frameDuration = num(params, "frame_duration_ms");
    if (frameDuration !== undefined) out.frame_duration_ms = frameDuration;
    const frameSize = str(params, "frame_size");
    if (frameSize) out.size = frameSize; // GIF 用 frame_size 表达尺寸，禁用 aspect_ratio
  }

  return out;
}

/** 生成请求体（纯函数，便于测试） */
export function buildGenerationsBody(ctx: ImageAdapterContext): Record<string, unknown> {
  return {
    model: ctx.model.modelCode,
    prompt: ctx.prompt,
    ...commonFields(ctx),
  };
}

/** 编辑请求的 multipart 字段（纯函数，便于测试） */
export function buildEditsParts(ctx: ImageAdapterContext): MultipartPart[] {
  const parts: MultipartPart[] = [
    { name: "model", value: ctx.model.modelCode },
    { name: "prompt", value: ctx.prompt },
  ];

  const images = ctx.inputs.filter((i) => i.role === "source" || i.role === "reference");
  images.forEach((input, index) => {
    parts.push({
      name: "image[]",
      bytes: input.bytes,
      filename: `image-${index + 1}.${extOfMime(input.mime)}`,
      contentType: input.mime,
    });
  });

  const mask = ctx.inputs.find((i) => i.role === "mask");
  if (mask) {
    parts.push({
      name: "mask",
      bytes: mask.bytes,
      filename: `mask.${extOfMime(mask.mime)}`,
      contentType: mask.mime,
    });
  }

  const markup = ctx.inputs.find((i) => i.role === "markup");
  if (markup) {
    parts.push({
      name: "markup",
      bytes: markup.bytes,
      filename: `markup.${extOfMime(markup.mime)}`,
      contentType: markup.mime,
    });
  }

  const common = commonFields(ctx);
  for (const [key, value] of Object.entries(common)) {
    if (key === "size" && value === "auto") continue; // 编辑端点不传 auto 尺寸更稳妥
    parts.push({ name: key, value: String(value) });
  }

  const fidelity = str(ctx.params, "input_fidelity");
  if (fidelity) parts.push({ name: "input_fidelity", value: fidelity });

  return parts;
}

/** data[] 里一项的图片来源 */
export type ImageSource =
  | { kind: "b64"; value: string }
  | { kind: "dataUrl"; value: string }
  | { kind: "url"; value: string };

/**
 * 从 `data[]` 的一项里挑出图片来源（纯函数，便于测试）。
 *
 * 官方 GPT Image 只给 `b64_json`，但**中转站 / 代理站**常见三种变体：
 * - `url`：直接给一个可下载的图片地址（DALL·E 风格）；
 * - `url` 里塞 data URL（`data:image/png;base64,...`）；
 * - `image_url`：字符串或 `{ url }`（部分网关按 chat 风格返回）。
 * 之前只认 `b64_json`，遇到给 `url` 的代理站就报「响应里没有 b64_json 图片数据」。
 */
export function pickImageSource(record: Record<string, unknown>): ImageSource | null {
  const text = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  };

  const b64 = text(record.b64_json) ?? text(record.base64);
  if (b64) return { kind: "b64", value: b64 };

  const url = text(record.url);
  if (url) return url.startsWith("data:") ? { kind: "dataUrl", value: url } : { kind: "url", value: url };

  const imageUrl = record.image_url;
  if (typeof imageUrl === "string") {
    const value = text(imageUrl);
    if (value) return value.startsWith("data:") ? { kind: "dataUrl", value } : { kind: "url", value };
  } else if (imageUrl && typeof imageUrl === "object") {
    const value = text((imageUrl as Record<string, unknown>).url);
    if (value) return value.startsWith("data:") ? { kind: "dataUrl", value } : { kind: "url", value };
  }

  return null;
}

/** 解析失败时把响应形状说清楚，方便判断是代理站的问题还是我们的问题 */
export function describeResponseShape(json: Record<string, unknown>): string {
  const top = Object.keys(json).slice(0, 12).join("、") || "（无字段）";
  const data = json.data;
  if (!Array.isArray(data)) return `顶层字段：${top}；data 不是数组`;
  const first = data[0];
  const firstKeys =
    first && typeof first === "object" ? Object.keys(first as Record<string, unknown>).slice(0, 12).join("、") : "（不是对象）";
  return `顶层字段：${top}；data[0] 字段：${firstKeys}`;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

async function parseImages(
  ctx: ImageAdapterContext,
  json: Record<string, unknown>,
  fallbackMime: string,
  baseUrl: string,
): Promise<GeneratedImage[]> {
  const data = json.data;
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`响应里没有图片（data 为空；${describeResponseShape(json)}）`);
  }

  const out: GeneratedImage[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const source = pickImageSource(item as Record<string, unknown>);
    if (!source) continue;

    if (source.kind === "b64") {
      out.push(imageFromBase64(source.value, fallbackMime));
      continue;
    }
    if (source.kind === "dataUrl") {
      const parsed = imageFromDataUrl(source.value);
      if (parsed) out.push(parsed);
      continue;
    }
    // 代理站给的下载地址：默认不带密钥下载；如果和接口同源（多半是同一家代理站）且 401/403，
    // 再用带密钥的 fetch 试一次 —— 不同源绝不注入密钥，避免把密钥泄露给第三方地址。
    try {
      out.push(await downloadImage({ fetchPublic: ctx.fetchPublic, signal: ctx.signal }, source.value));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const authFailed = /HTTP 40[13]/.test(message);
      if (!authFailed || !sameOrigin(source.value, baseUrl)) throw e;
      out.push(await downloadImage({ fetchPublic: ctx.fetch, signal: ctx.signal }, source.value));
    }
  }

  if (out.length === 0) {
    throw new Error(`响应里没有 b64_json / url 图片数据（${describeResponseShape(json)}）`);
  }
  return out;
}

export const openaiImagesAdapter: ImageAdapter = async (ctx) => {
  const base = ctx.model.baseUrl || ctx.provider.baseUrl;
  const outputFormat = String(ctx.params.output_format ?? "png");
  const fallbackMime = mimeOfOutputFormat(outputFormat);

  const hasImageInput = ctx.inputs.length > 0;

  if (!hasImageInput) {
    const json = await postJson(ctx, joinUrl(base, "/images/generations"), buildGenerationsBody(ctx));
    return { images: await parseImages(ctx, json, fallbackMime, base) };
  }

  const json = await postMultipart(ctx, joinUrl(base, "/images/edits"), buildEditsParts(ctx));
  return { images: await parseImages(ctx, json, fallbackMime, base) };
};
