/**
 * 图像适配器契约。
 *
 * 每个适配器只负责「把统一输入翻译成某家协议的一个 HTTP 请求，并把响应还原成图片字节」。
 * 密钥注入、超时重试、代理、落盘、计费与用量记录都在调度层（`index.ts`）完成。
 */

import type { ImageModelSpec, ProviderSpec } from "../../../models/catalog";

/** 输入资产的角色 */
export type AssetRole =
  /** 原图 / 首图（编辑、扩图、改字） */
  | "source"
  /** 参考图（图生图 / 多图融合） */
  | "reference"
  /** 涂抹蒙版：alpha=0 的区域会被重绘 */
  | "mask"
  /** 透明标注层（圈注），不可与 mask 同用 */
  | "markup";

export interface ImageInput {
  role: AssetRole;
  mime: string;
  bytes: Uint8Array;
}

export interface ImageAdapterContext {
  model: ImageModelSpec;
  provider: ProviderSpec;
  prompt: string;
  /** 归一化后的参数：size / n / quality / complexity / output_format / gif 三项等 */
  params: Record<string, string | number>;
  inputs: ImageInput[];
  /** 带密钥注入的 fetch（经 Rust 桥接） */
  fetch: typeof globalThis.fetch;
  /** 不注入密钥的 fetch（下载公开 URL 用） */
  fetchPublic: typeof globalThis.fetch;
  signal?: AbortSignal;
}

export interface GeneratedImage {
  bytes: Uint8Array;
  mime: string;
}

/* ============================================================
   图层拆分（Seedream `layer_decomposition`）
   ============================================================ */

/** 边界框：`[left, top, right, bottom]`；`absolute` 为输出底图坐标系像素，`normalized` 为 [0,1000] */
export interface LayerBoundingBox {
  absolute?: [number, number, number, number];
  normalized?: [number, number, number, number];
}

/** 富文本 OCR 的一个样式片段（同一行内样式一致的一段文字） */
export interface TextRun {
  text: string;
  style: {
    /** 相似字体名；无法识别时为 `unknown` */
    similar_font_family?: string;
    /** `#RRGGBB` 大写十六进制，不含 alpha */
    foreground_color?: string;
    bold?: boolean;
    italic?: boolean;
    underline?: boolean;
    strikethrough?: boolean;
    shadow?: boolean;
    translucent?: boolean;
  };
}

/** 富文本 OCR 的一行 */
export interface TextLine {
  bounding_box?: LayerBoundingBox;
  runs: TextRun[];
}

/** 文字图层的富文本 OCR 结果（Seedream 5.5） */
export interface TextRecognition {
  /** 完整纯文本，行间以 `\n` 分隔 */
  text: string;
  lines: TextLine[];
}

/** 拆分出来的一个图层 */
export interface DecomposedLayer {
  /** 叠放顺序，数值大的在上 */
  zIndex: number;
  /** 图层在输出底图坐标系中的边界框 */
  boundingBox?: LayerBoundingBox;
  name?: string;
  description?: string;
  /** 文字图层的富文本 OCR（仅规整文字图层返回） */
  textRecognition?: TextRecognition;
  /** 是否为底图（底图只有一张，z_index 最小） */
  isBase: boolean;
  /** 实际输出尺寸 `<宽>x<高>` */
  size?: string;
  image: GeneratedImage;
}

export interface ImageAdapterResult {
  images: GeneratedImage[];
  /**
   * 图层拆分结果：底图 + 多个透明图层。
   * 存在时 `images` 仍会包含全部图片（底图在前），便于统一落资产与计费。
   */
  layers?: DecomposedLayer[];
  note?: string;
}

export type ImageAdapter = (ctx: ImageAdapterContext) => Promise<ImageAdapterResult>;

/* ============================================================
   参数归一化（纯函数，便于测试）
   ============================================================ */

/** 画幅：既可能是 "1:1" 这样的比例，也可能是 "1024x1024" 像素值 */
export interface SizeSpec {
  kind: "aspect" | "pixels" | "auto";
  aspect?: string;
  width?: number;
  height?: number;
  raw: string;
}

export function parseSize(raw: string | number | undefined): SizeSpec {
  const text = String(raw ?? "").trim();
  if (!text || text.toLowerCase() === "auto") return { kind: "auto", raw: text || "auto" };

  const aspect = /^(\d+)\s*:\s*(\d+)$/.exec(text);
  if (aspect) return { kind: "aspect", aspect: `${aspect[1]}:${aspect[2]}`, raw: text };

  const pixels = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(text);
  if (pixels) {
    const width = Number(pixels[1]);
    const height = Number(pixels[2]);
    if (width > 0 && height > 0) return { kind: "pixels", width, height, raw: text };
  }
  return { kind: "auto", raw: text };
}

/** OpenAI：推荐尺寸三档；2.6 也接受自定义 WxH（16 的倍数） */
export function toOpenAiSize(size: SizeSpec): string {
  if (size.kind === "pixels") return `${size.width}x${size.height}`;
  if (size.kind === "aspect") {
    const [w, h] = (size.aspect ?? "1:1").split(":").map(Number);
    const ratio = (w ?? 1) / (h ?? 1);
    if (Math.abs(ratio - 1) < 0.01) return "1024x1024";
    return ratio > 1 ? "1536x1024" : "1024x1536";
  }
  return "auto";
}

/** 火山方舟：档位（1K / 2K / 4K）或 WxH */
export function toArkSize(size: SizeSpec, tier = "2K"): string {
  if (size.kind === "pixels") return `${size.width}x${size.height}`;
  return tier;
}

/** 分辨率档位 → 长边像素 */
export const TIER_LONG_EDGE: Record<string, number> = {
  "1K": 1024,
  "1.5K": 1536,
  "2K": 2048,
  "3K": 3072,
  "4K": 4096,
};

/** 长边像素 → 最接近且不超过的档位（给只能传档位的协议用） */
export function tierForLongEdge(longEdge: number): string {
  const order: [string, number][] = [
    ["1K", 1024],
    ["1.5K", 1536],
    ["2K", 2048],
    ["4K", 4096],
  ];
  let picked = order[0]![0];
  for (const [tier, edge] of order) {
    if (longEdge >= edge - 1) picked = tier;
  }
  return picked;
}

/** OpenAI 标准三档尺寸（gpt-image-2.5 等只支持这三档） */
export const OPENAI_STANDARD_SIZES = ["1024x1024", "1536x1024", "1024x1536"] as const;

/** 按比例在 OpenAI 标准三档里挑一个 */
export function toOpenAiStandardSize(size: SizeSpec): string {
  if (size.kind === "pixels") {
    const w = size.width ?? 1024;
    const h = size.height ?? 1024;
    const ratio = w / h;
    if (Math.abs(ratio - 1) < 0.05) return "1024x1024";
    return ratio > 1 ? "1536x1024" : "1024x1536";
  }
  if (size.kind === "aspect") {
    const [w, h] = (size.aspect ?? "1:1").split(":").map(Number);
    const ratio = (w ?? 1) / (h ?? 1);
    if (Math.abs(ratio - 1) < 0.05) return "1024x1024";
    return ratio > 1 ? "1536x1024" : "1024x1536";
  }
  return "1024x1024";
}

/**
 * 比例 + 分辨率档位 → WxH（长边取档位像素，两边都是 16 的倍数）。
 * 仅用于支持自定义尺寸的协议（gpt-image-2.6 的 16 倍数 WxH）。
 */
export function toPixelSize(aspect: string, tier: string): string | undefined {
  const long = TIER_LONG_EDGE[tier];
  const parts = /^(\d+)\s*:\s*(\d+)$/.exec(aspect.trim());
  if (!long || !parts) return undefined;
  const w = Number(parts[1]);
  const h = Number(parts[2]);
  if (!w || !h) return undefined;
  const ratio = w / h;
  const round16 = (v: number) => Math.max(16, Math.round(v / 16) * 16);
  return ratio >= 1
    ? `${round16(long)}x${round16(long / ratio)}`
    : `${round16(long * ratio)}x${round16(long)}`;
}

const GEMINI_ASPECTS = new Set([
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9",
]);

/**
 * Nano Banana 3 的 14 种预设比例（比早期型号多 1:4 / 4:1 / 1:8 / 8:1）。
 * 适配器优先用模型自己声明的 `limits.aspectRatios`，这里只是兜底与文档。
 */
export const GEMINI_ASPECTS_NB3 = [
  "1:1",
  "3:2",
  "2:3",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "1:4",
  "4:1",
  "1:8",
  "8:1",
  "9:16",
  "16:9",
  "21:9",
] as const;

/**
 * Gemini：imageConfig.aspectRatio；像素值无法直接表达时返回 undefined。
 *
 * `allowed` 传模型自己声明的 `limits.aspectRatios`（Nano Banana 3 支持 14 种），
 * 不传则按早期型号的 10 种兜底。
 */
export function toGeminiAspect(size: SizeSpec, allowed?: string[]): string | undefined {
  const set = allowed && allowed.length > 0 ? new Set(allowed) : GEMINI_ASPECTS;
  if (size.kind === "aspect" && size.aspect && set.has(size.aspect)) {
    return size.aspect;
  }
  if (size.kind === "pixels" && size.width && size.height) {
    const g = gcd(size.width, size.height);
    const candidate = `${size.width / g}:${size.height / g}`;
    return set.has(candidate) ? candidate : undefined;
  }
  return undefined;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

/** 输出格式 → mime */
export function mimeOfOutputFormat(format: string | undefined): string {
  switch ((format ?? "png").toLowerCase()) {
    case "jpeg":
    case "jpg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "svg":
      return "image/svg+xml";
    default:
      return "image/png";
  }
}

/** 由 mime 猜文件扩展名（multipart 的 filename 需要） */
export function extOfMime(mime: string): string {
  switch (mime.toLowerCase()) {
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/svg+xml":
      return "svg";
    default:
      return "png";
  }
}
