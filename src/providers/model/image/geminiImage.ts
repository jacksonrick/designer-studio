/**
 * Google Gemini 图像适配器（Nano Banana 系列）。
 *
 * 已核实（2026-12-06 / 2026-12-11 官方文档，generateContent REST 写法）：
 * - `POST {baseUrl}/models/{modelCode}:generateContent`，JSON；
 * - `contents[].parts[]`：图片 `{ inlineData: { mimeType, data(base64) } }` + 文本 `{ text }`
 *   （官方示例把图片放在文本之前；参考图上限见 catalog `limits.maxReferences`）；
 * - `generationConfig.responseModalities`：`["TEXT","IMAGE"]`；
 * - `generationConfig.thinkingConfig.thinkingLevel`：`MINIMAL` / `MEDIUM`（默认）/ `HIGH`；
 * - `generationConfig.imageConfig`：
 *   - `aspectRatio`（Nano Banana 3 支持 14 种预设，见 `limits.aspectRatios`）；
 *   - `imageSize`：`1K` / `2K` / `4K` / `8K` 或自定义 `WIDTHxHEIGHT`（**与 aspectRatio 互斥**）；
 *   - `background`：`TRANSPARENT` / `OPAQUE` / `AUTO`（Nano Banana 3 原生 RGBA，仅 v1beta）；
 *   - `task`：`SVG_LAYERING`（分层可编辑 SVG）/ `UPSCALE`（直接上采样）；
 * - **输出格式不能指定**（2026-12-11 实测）：Gemini API 的 `ImageConfig` 里**没有**任何 mime 字段 ——
 *   `imageOutputOptions` / `outputMimeType` / `personGeneration` 都是 **Vertex 专有**，
 *   官方 `generativelanguage.googleapis.com` 的 schema 会直接 400
 *   （`Unknown name "imageOutputOptions" at 'generation_config.image_config'`），且**发生在校验密钥之前**。
 *   所以透明背景 / 图层拆分都**只能靠 `background` + 提示词**，输出格式由模型定（透明必带 alpha）；
 * - 蒙版编辑：`part.imageMetadata.referenceType` = `BASE_IMAGE`（被编辑的原图，最多 1 张）
 *   / `MASK`（**白色 = 要改的区域**，必须是无损 PNG 且与 base 同尺寸）；
 * - 图层拆分（Nano Banana 3）：**没有 task 参数**（实测 `task=LAYER_DECOMPOSITION` 会被官方枚举拒绝），
 *   纯提示词驱动；`background` 必须留空或 `AUTO`（设成 TRANSPARENT 会把底图也挖成透明）；
 *   响应按 z-order 依次返回多张图：**第一张 = 移除前景并补全后的底图**，其后是各透明前景层；
 * - 分层 SVG：响应 parts 顺序为 `[image/svg+xml, image/png]`（后者是扁平预览，0 token）；
 *   只接受 PNG / JPEG / WebP 输入图；内嵌位图层上限 2K；
 * - 响应 `candidates[].content.parts[].inlineData { mimeType, data }`；**必须跳过 `thought: true` 的 part**；
 * - 鉴权用 `x-goog-api-key`（由 Rust 按 provider.authStyle 注入）。
 */

import { bytesToBase64 } from "../../../lib/assets";
import { readPngMeta } from "../../../lib/png";
import { imageFromBase64, joinUrl, postJson } from "./http";
import { toBinaryMaskPng } from "./geminiMask";
import {
  parseSize,
  toGeminiAspect,
  type DecomposedLayer,
  type GeneratedImage,
  type ImageAdapter,
  type ImageAdapterContext,
} from "./types";

const THINKING_LEVELS = new Set(["MINIMAL", "MEDIUM", "HIGH"]);

const BACKGROUNDS: Record<string, string> = {
  transparent: "TRANSPARENT",
  opaque: "OPAQUE",
  auto: "AUTO",
};

/** 参数里的布尔开关：可能是 boolean，也可能是字符串 "true" */
function flag(value: string | number | undefined): boolean {
  return value === "true" || value === 1 || value === "1";
}

function isSvgMode(params: Record<string, string | number>): boolean {
  return String(params.output_format ?? "").toLowerCase() === "svg";
}

/** 请求体（纯函数，便于测试）。蒙版字节必须已经是「白 = 要改」的二值 PNG（见 `geminiMask.ts`）。 */
export function buildGeminiBody(ctx: ImageAdapterContext): Record<string, unknown> {
  const { params, prompt, inputs, model } = ctx;
  const layerMode = flag(params.layer_decomposition);
  const svgMode = isSvgMode(params);
  const hasMask = inputs.some((i) => i.role === "mask");

  /* 图片 part 在前、文本在后（官方示例的顺序）；有蒙版时按 referenceType 标角色 */
  const parts: Record<string, unknown>[] = [];
  let baseMarked = false;
  for (const input of inputs) {
    const part: Record<string, unknown> = {
      inlineData: { mimeType: input.mime, data: bytesToBase64(input.bytes) },
    };
    if (hasMask) {
      if (input.role === "mask") {
        part.imageMetadata = { referenceType: "MASK" };
      } else if (!baseMarked && (input.role === "source" || input.role === "reference")) {
        // 每轮最多一张 BASE_IMAGE；没标 source 时退而求其次用第一张参考图
        part.imageMetadata = { referenceType: "BASE_IMAGE" };
        baseMarked = true;
      }
    }
    parts.push(part);
  }
  parts.push({ text: prompt });

  const imageConfig: Record<string, unknown> = {};

  /* 分辨率：图层拆分走 layer_size；SVG 省略时官方默认 2K；普通生成回落模型默认档位 */
  const rawSize = String(params.image_size ?? "").trim();
  const customPixels = /^\d+\s*[x×*]\s*\d+$/i.test(rawSize);
  const imageSize = layerMode
    ? String(params.layer_size ?? "").trim()
    : svgMode
      ? rawSize
      : rawSize || String(model.defaults.resolution ?? "").trim();
  if (imageSize) imageConfig.imageSize = imageSize;

  /* 比例：自定义像素与 aspectRatio 互斥；图层拆分不传比例（保持原图画幅，层间才能严格对齐） */
  if (!layerMode && !customPixels) {
    const aspect = toGeminiAspect(parseSize(String(params.size ?? "")), model.limits.aspectRatios);
    if (aspect) imageConfig.aspectRatio = aspect;
  }

  /* 背景：图层拆分必须留空 / AUTO（TRANSPARENT 会把底图也挖成透明）；SVG 不吃背景 */
  if (!layerMode && !svgMode) {
    const background = String(params.background ?? "").trim().toLowerCase();
    const mapped = BACKGROUNDS[background];
    if (mapped) imageConfig.background = mapped;
  }

  if (svgMode) imageConfig.task = "SVG_LAYERING";

  /* 输出格式：Gemini API 的 imageConfig **没有任何 mime 字段**（imageOutputOptions / outputMimeType
     都是 Vertex 专有，官方 schema 会 400），所以这里不能也不该发 —— 透明 / 图层靠 background + 提示词，
     格式由模型决定。`output_format: jpeg` 对 Gemini 无效，只在调度层提醒。 */

  const generationConfig: Record<string, unknown> = { responseModalities: ["TEXT", "IMAGE"] };

  /* 思考强度：图层拆分官方建议 HIGH（层间对齐更准），用户显式指定时听用户的 */
  const declared = String(params.thinking_level ?? model.defaults.thinking_level ?? "")
    .trim()
    .toUpperCase();
  const thinkingLevel = layerMode && !params.thinking_level ? "HIGH" : declared;
  if (THINKING_LEVELS.has(thinkingLevel)) {
    generationConfig.thinkingConfig = { thinkingLevel };
  }

  if (Object.keys(imageConfig).length > 0) generationConfig.imageConfig = imageConfig;

  return {
    contents: [{ role: "user", parts }],
    generationConfig,
  };
}

/** 解析响应里的 inlineData 图片（纯函数，便于测试）；跳过 `thought: true` 的思考 part */
export function parseGeminiImages(json: Record<string, unknown>) {
  const candidates = json.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    const feedback = json.promptFeedback;
    const reason =
      feedback && typeof feedback === "object"
        ? String((feedback as Record<string, unknown>).blockReason ?? "")
        : "";
    throw new Error(reason ? `请求被拦截：${reason}` : "响应里没有 candidates");
  }

  const images: GeneratedImage[] = [];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const content = (candidate as Record<string, unknown>).content;
    if (!content || typeof content !== "object") continue;
    const parts = (content as Record<string, unknown>).parts;
    if (!Array.isArray(parts)) continue;

    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const record = part as Record<string, unknown>;
      // 思考 part 里也会带图 / 文本，混进图层索引会让整组图层错位
      if (record.thought === true) continue;
      const inline = record.inlineData;
      if (!inline || typeof inline !== "object") continue;
      const data = (inline as Record<string, unknown>).data;
      const mime =
        typeof (inline as Record<string, unknown>).mimeType === "string"
          ? String((inline as Record<string, unknown>).mimeType)
          : "image/png";
      if (typeof data === "string" && data) images.push(imageFromBase64(data, mime));
    }
  }

  if (images.length === 0) throw new Error("响应里没有 inlineData 图片数据");
  return images;
}

/**
 * 图层拆分结果 → 统一图层结构（纯函数）。
 *
 * Gemini 不返回 `z_index` / `bounding_box` / 名称：图层是**全画布对齐**的，
 * 顺序即 z-order（第 0 张 = 补全后的底图）。所以框统一给整张画布，
 * 尺寸从 PNG 头里读（读不到就留空，由画布侧退回底图尺寸）。
 */
export function parseGeminiLayers(images: GeneratedImage[]): DecomposedLayer[] | undefined {
  if (images.length < 2) return undefined;
  return images.map((image, index) => {
    const meta = readPngMeta(image.bytes);
    return {
      zIndex: index,
      isBase: index === 0,
      name: index === 0 ? "底图" : `图层 ${index}`,
      // 全画布：归一化 [0,1000] 会在调度层按底图像素换算
      boundingBox: { normalized: [0, 0, 1000, 1000] },
      size: meta ? `${meta.width}x${meta.height}` : undefined,
      image,
    };
  });
}

/**
 * 分层 SVG 的产物挑选（纯函数）：优先 `image/svg+xml`，
 * 模型没给 SVG（组装失败）时退回扁平 PNG 预览并如实说明。
 */
export function pickSvgOutput(
  images: GeneratedImage[],
): { image: GeneratedImage; note?: string } | null {
  const first = images[0];
  if (!first) return null;
  const svg = images.find((i) => i.mime === "image/svg+xml");
  if (svg) return { image: svg };
  return {
    image: first,
    note: "模型没有返回分层 SVG，只给了扁平预览图（SVG 组装失败时官方仍会返回 PNG 预览）",
  };
}

/**
 * 请求失败时补一句「大概率是什么原因、怎么改」。
 *
 * 背景（2026-12-11 实测 new-api 中转）：中转站上 `POST /v1/models/{code}:generateContent`
 * 这条路由是**存在**的（会走到鉴权才返回 401），`GET` 同一路径则直接 404 `Invalid URL`。
 * 所以 401 基本都是「鉴权方式 / 密钥 / 分组」问题，404 才是「地址拼错」。
 */
function describeGeminiFailure(
  error: unknown,
  url: string,
  ctx: ImageAdapterContext,
): string {
  const raw = error instanceof Error ? error.message : String(error);
  const authStyle = ctx.model.authStyle ?? ctx.provider.authStyle;
  const status = /^HTTP (\d{3})/.exec(raw)?.[1];

  /* schema 不认字段：请求体里带了官方 imageConfig 没有的字段（多为 Vertex 专有） */
  if (/Unknown name|Invalid value at|unsupported \w+ field/i.test(raw)) {
    return (
      `${raw}｜这是请求体字段不被服务端接受（不是密钥或网络问题）。` +
      "Gemini API 的 imageConfig 只认 aspectRatio / imageSize / background / task；" +
      "imageOutputOptions / outputMimeType / personGeneration 是 Vertex 专有，发到 generativelanguage 必然 400。" +
      "中转站若也报同类错误，说明它按同样的白名单做了拦截。"
    );
  }

  if (status === "401" || status === "403") {
    const hints: string[] = [];
    if (authStyle === "google-api-key") {
      hints.push(
        "当前鉴权方式是 x-goog-api-key（Google 官方写法）；中转站只认 Authorization: Bearer，" +
          "到「设置 → 在线模型 → Google → 鉴权方式」改成 Bearer",
      );
    }
    hints.push("确认密钥没有填错、且该密钥的分组里有这个模型（中转站按分组放行模型）");
    return `${raw}｜${hints.join("；")}`;
  }

  if (status === "404") {
    const hints = [
      `请求地址 ${url} 在服务端不存在`,
      "中转站通常只提供 POST 的 /v1 或 /v1beta 前缀；baseUrl 建议填到版本段为止（如 https://你的中转/v1）",
      "官方端点请确认 baseUrl 是 https://generativelanguage.googleapis.com/v1beta",
    ];
    if (/v1beta/i.test(url) && !/generativelanguage\.googleapis\.com/i.test(url)) {
      hints.push("该中转的 v1beta 路径若不可用，把 baseUrl 改成 /v1 再试");
    }
    return `${raw}｜${hints.join("；")}`;
  }

  return raw;
}

export const geminiImageAdapter: ImageAdapter = async (ctx) => {
  const base = ctx.model.baseUrl || ctx.provider.baseUrl;
  const url = joinUrl(base, `/models/${encodeURIComponent(ctx.model.modelCode)}:generateContent`);

  const notes: string[] = [];
  let inputs = ctx.inputs;

  /* 输出格式：Gemini 的 imageConfig 没有 mime 字段（见文件头），用户选了 JPEG 只能如实说明 */
  const wantFormat = String(ctx.params.output_format ?? "").toLowerCase();
  if (wantFormat === "jpeg" || wantFormat === "jpg") {
    notes.push("Gemini API 不支持指定输出格式（imageConfig 没有 mime 字段），仍按模型默认格式返回");
  }

  /* 蒙版极性换算：画笔蒙版（alpha=0 = 要改）→ Gemini 二值 PNG（白 = 要改） */
  if (ctx.inputs.some((i) => i.role === "mask")) {
    inputs = await Promise.all(
      ctx.inputs.map(async (input) =>
        input.role === "mask"
          ? { ...input, bytes: await toBinaryMaskPng(input), mime: "image/png" }
          : input,
      ),
    );
    notes.push("蒙版已转成 Gemini 需要的二值 PNG（白色 = 重绘区域）");
  }
  if (ctx.inputs.some((i) => i.role === "markup")) {
    notes.push("Gemini 没有标注层语义：圈注已作为参考图发送，改动范围可能超出圈选区域");
  }

  let json: Record<string, unknown>;
  try {
    json = await postJson(ctx, url, buildGeminiBody({ ...ctx, inputs }));
  } catch (e) {
    throw new Error(describeGeminiFailure(e, url, ctx));
  }
  const images = parseGeminiImages(json);

  if (isSvgMode(ctx.params)) {
    const picked = pickSvgOutput(images);
    if (!picked) throw new Error("响应里没有图片数据");
    if (picked.note) notes.push(picked.note);
    return { images: [picked.image], note: notes.join("；") || undefined };
  }

  if (flag(ctx.params.layer_decomposition)) {
    const layers = parseGeminiLayers(images);
    if (!layers) {
      throw new Error(
        "图层拆分只返回了 1 张图：模型没有按提示词拆出多个图层（可以在「拆分说明」里点名要拆出的元素）",
      );
    }
    notes.push(
      `共 ${layers.length} 张（1 张补全底图 + ${layers.length - 1} 个透明图层），每层按输出档位单独计费`,
    );
    return { images, layers, note: notes.join("；") || undefined };
  }

  return { images, note: notes.join("；") || undefined };
};
