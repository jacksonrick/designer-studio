/**
 * 火山方舟 Images 适配器（doubao-seedream 系列）。
 *
 * 已核实（2026-12-06 官方文档 https://console.volcengine.com/ark/region:cn-beijing/docs/image-generation-api）：
 * - `POST {baseUrl}/images/generations`，JSON；
 * - 参考图字段是 `image`：`string` 或 `string[]`，支持 URL 或 `data:image/<fmt>;base64,...`
 *   （5.5 / 5.0 最多 10 张，4.0 最多 14 张；单张 ≤30MB）；
 * - `size` 可传档位（1K / 1.5K / 2K / 4K）或 `WxH`（方式 2，尺寸可控）；
 * - `background`：`auto` / `transparent` / `opaque`（5.5 文生图 + 图生图都支持 RGBA；5.0 仅单张透明 PNG 图生图）；
 * - `sequential_image_generation` + `sequential_image_generation_options.max_images`：组图，**仅 4.0**；
 * - `layer_decomposition` + `layer_decomposition_options{max_images, text_recognition}`：图层拆分（5.5 / 5.0），
 *   响应 `data[]` 带 `z_index` / `bounding_box` / `name` / `description` / `text_recognition`；
 * - `response_format` 可选 `url` / `b64_json`；`watermark` 默认 true。
 *
 * 方舟没有独立的「编辑端点」：图生图 / 指令改图都走同一个端点 + `image` 参考图。
 * 蒙版（mask）与标注层（markup）方舟不直接支持，这里退化为「参考图 + 指令」并明确提示。
 */

import { bytesToBase64 } from "../../../lib/assets";
import { downloadImage, imageFromBase64, imageFromDataUrl, joinUrl, postJson } from "./http";
import {
  mimeOfOutputFormat,
  parseSize,
  toArkSize,
  type DecomposedLayer,
  type ImageAdapter,
  type ImageAdapterContext,
  type LayerBoundingBox,
  type TextLine,
  type TextRecognition,
  type TextRun,
} from "./types";

function dataUrl(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

/** 参数里的布尔开关：可能是 boolean，也可能是字符串 "true" */
function flag(value: string | number | undefined): boolean {
  return value === "true" || value === 1 || value === "1";
}

function num4(value: unknown): [number, number, number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  const nums = value.map((v) => Number(v));
  return nums.every((n) => Number.isFinite(n)) ? (nums as [number, number, number, number]) : undefined;
}

function parseBox(value: unknown): LayerBoundingBox | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const absolute = num4(record.absolute);
  const normalized = num4(record.normalized);
  if (!absolute && !normalized) return undefined;
  return { absolute, normalized };
}

function parseRuns(value: unknown): TextRun[] {
  if (!Array.isArray(value)) return [];
  const runs: TextRun[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const text = typeof record.text === "string" ? record.text : "";
    const rawStyle = (record.style ?? {}) as Record<string, unknown>;
    runs.push({
      text,
      style: {
        similar_font_family:
          typeof rawStyle.similar_font_family === "string" ? rawStyle.similar_font_family : undefined,
        foreground_color:
          typeof rawStyle.foreground_color === "string" ? rawStyle.foreground_color : undefined,
        bold: typeof rawStyle.bold === "boolean" ? rawStyle.bold : undefined,
        italic: typeof rawStyle.italic === "boolean" ? rawStyle.italic : undefined,
        underline: typeof rawStyle.underline === "boolean" ? rawStyle.underline : undefined,
        strikethrough: typeof rawStyle.strikethrough === "boolean" ? rawStyle.strikethrough : undefined,
        shadow: typeof rawStyle.shadow === "boolean" ? rawStyle.shadow : undefined,
        translucent: typeof rawStyle.translucent === "boolean" ? rawStyle.translucent : undefined,
      },
    });
  }
  return runs;
}

function parseTextRecognition(value: unknown): TextRecognition | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const text = typeof record.text === "string" ? record.text : "";
  const rawLines = Array.isArray(record.lines) ? record.lines : [];
  const lines: TextLine[] = [];
  for (const item of rawLines) {
    if (!item || typeof item !== "object") continue;
    const line = item as Record<string, unknown>;
    lines.push({ bounding_box: parseBox(line.bounding_box), runs: parseRuns(line.runs) });
  }
  if (!text && lines.length === 0) return undefined;
  return { text, lines };
}

/** 请求体（纯函数，便于测试） */
export function buildArkBody(ctx: ImageAdapterContext): Record<string, unknown> {
  const { params, inputs, model, prompt } = ctx;
  const size = parseSize(String(params.size ?? ""));
  const tier = String(params.size_tier ?? "2K");
  const layerMode = flag(params.layer_decomposition);

  const body: Record<string, unknown> = {
    model: model.modelCode,
    prompt,
    response_format: "b64_json",
    watermark: false,
  };

  if (layerMode) {
    // 图层拆分场景：size 只能传档位（auto / 1K / 1.5K / 2K），不能传像素；不能传 background
    body.size = String(params.layer_size ?? "auto");
    body.layer_decomposition = true;
    const options: Record<string, unknown> = {};
    const maxImages = Number(params.layer_max_images);
    if (Number.isFinite(maxImages) && maxImages >= 2) options.max_images = Math.round(maxImages);
    if (flag(params.layer_text_recognition)) {
      options.text_recognition = true;
    }
    if (Object.keys(options).length > 0) body.layer_decomposition_options = options;
  } else {
    // 图片生成场景：优先发像素值（官方方式 2，尺寸可控）；拿不到像素才回落档位
    body.size = size.kind === "pixels" ? `${size.width}x${size.height}` : toArkSize(size, tier);
  }

  const outputFormat = String(params.output_format ?? "").toLowerCase();
  if (outputFormat === "png" || outputFormat === "jpeg") body.output_format = outputFormat;

  // 透明通道模式（Seedream 5.5 / 5.0 支持）：auto / transparent / opaque
  // 图层拆分场景传入 background 会报错，调度层已拦；这里再兜一层
  if (!layerMode) {
    const background = String(params.background ?? "").trim().toLowerCase();
    if (background) body.background = background;
  }

  const seed = Number(params.seed);
  if (Number.isFinite(seed) && seed >= -1) body.seed = Math.round(seed);

  // 组图（仅 4.0）：sequential_image_generation=auto + max_images
  const sequential = String(params.sequential_image_generation ?? "").trim().toLowerCase();
  if (sequential === "auto") {
    body.sequential_image_generation = "auto";
    const maxImages = Number(params.max_sequential_images);
    if (Number.isFinite(maxImages) && maxImages >= 1) {
      body.sequential_image_generation_options = { max_images: Math.round(maxImages) };
    }
  }

  // 参考图：source / reference / mask / markup 全部作为参考图传入
  if (inputs.length > 0) {
    const urls = inputs.map((i) => dataUrl(i.mime, i.bytes));
    body.image = urls.length === 1 ? urls[0] : urls;
  }

  return body;
}

/** 解析图层拆分响应（纯函数，便于测试） */
export function parseArkLayers(
  data: unknown[],
  images: { bytes: Uint8Array; mime: string }[],
): DecomposedLayer[] | undefined {
  const hasLayerMeta = data.some(
    (item) => item && typeof item === "object" && "z_index" in (item as Record<string, unknown>),
  );
  if (!hasLayerMeta || images.length === 0) return undefined;

  const layers: DecomposedLayer[] = [];
  let imageIndex = 0;
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const image = images[imageIndex];
    imageIndex += 1;
    if (!image) break;
    layers.push({
      zIndex: Number(record.z_index ?? imageIndex - 1),
      boundingBox: parseBox(record.bounding_box),
      name: typeof record.name === "string" ? record.name : undefined,
      description: typeof record.description === "string" ? record.description : undefined,
      textRecognition: parseTextRecognition(record.text_recognition),
      // 底图只有一张，官方约定 z_index 最小的那张
      isBase: false,
      size: typeof record.size === "string" ? record.size : undefined,
      image,
    });
  }
  if (layers.length === 0) return undefined;

  const minZ = Math.min(...layers.map((l) => l.zIndex));
  for (const layer of layers) layer.isBase = layer.zIndex === minZ;
  return layers.sort((a, b) => a.zIndex - b.zIndex);
}

export const arkImagesAdapter: ImageAdapter = async (ctx) => {
  const base = ctx.model.baseUrl || ctx.provider.baseUrl;
  const json = await postJson(ctx, joinUrl(base, "/images/generations"), buildArkBody(ctx));

  const data = json.data;
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error("响应里没有图片（data 为空）");
  }

  const layerMode = flag(ctx.params.layer_decomposition);
  // 图层始终以 PNG 输出；底图格式由 output_format 决定
  const baseMime = mimeOfOutputFormat(String(ctx.params.output_format ?? "png"));

  const images = [];
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;

    const b64 = record.b64_json;
    if (typeof b64 === "string" && b64) {
      images.push(imageFromBase64(b64, baseMime));
      continue;
    }
    const url = record.url;
    if (typeof url === "string" && url) {
      if (url.startsWith("data:")) {
        const parsed = imageFromDataUrl(url);
        if (parsed) images.push(parsed);
      } else {
        images.push(await downloadImage(ctx, url));
      }
    }
  }

  if (images.length === 0) throw new Error("响应里既没有 b64_json 也没有可下载的 url");

  const layers = layerMode ? parseArkLayers(data, images) : undefined;

  const hasMask = ctx.inputs.some((i) => i.role === "mask" || i.role === "markup");
  return {
    images,
    layers,
    note: hasMask
      ? "方舟不支持蒙版 / 标注层，已退化为「参考图 + 指令」，改动范围可能超出涂抹区域"
      : undefined,
  };
};
