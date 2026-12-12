/**
 * 图像适配器调度层 + 图像模型 Provider。
 *
 * 职责（适配器只管协议翻译，其余都在这里）：
 * 1. 解析模型 / 供应商 / 协议 → 选适配器；
 * 2. 按 hash 读回输入资产字节；
 * 3. **本地前置校验**（GIF 参数、标注层尺寸与 alpha、mask 与 markup 互斥、GIF 不接受局部重绘输入）；
 * 4. 经 `providerFetch` 桥接发请求（密钥只在 Rust 注入）；公开 URL 下载用不注入密钥的桥接；
 * 5. 结果写入内容寻址资产库，记录用量，返回 hash + mime + 预估费用。
 */

import { getImageModel, getProvider, listCloudImageModels, type ImageModelSpec } from "../../../models/catalog";
import { imageCostCny } from "../../../models/pricing";
import {
  validateGifParams,
  validateMarkupLayer,
  withMarkupPromptSuffix,
} from "../../../models/constraints";
import {
  TIER_LONG_EDGE,
  parseSize,
  tierForLongEdge,
  toOpenAiStandardSize,
  toPixelSize,
  type SizeSpec,
} from "./types";
import { getAsset, putAsset } from "../../../lib/assets";
import { readPngMeta } from "../../../lib/png";
import { absolutizeTextRecognition, resolveLayerBox } from "./layerBox";
import { createProviderFetch, describeNetError, isAbortError } from "../../../lib/providerFetch";
import { ipc, isDesktop } from "../../../lib/ipc";
import { hasKeyForModel, useCredentialsStore } from "../../../store/credentials";
import type {
  LlmModelSpec,
  ModelInvokeInput,
  ModelInvokeOutput,
  ModelProvider,
} from "../../types";
import type { AssetRole, ImageAdapter, ImageInput } from "./types";
import { openaiImagesAdapter } from "./openaiImages";
import { arkImagesAdapter } from "./arkImages";
import { geminiImageAdapter } from "./geminiImage";
import {
  alignOverlaysToFirstImage,
  fitImageToSize,
  readDisplaySize,
  resolveTarget,
} from "./alignOverlay";

/** 协议 → 适配器。`openai-compatible-images` 与 OpenAI 同形（中转站普遍兼容）。 */
const ADAPTERS: Record<string, ImageAdapter> = {
  "openai-images": openaiImagesAdapter,
  "openai-compatible-images": openaiImagesAdapter,
  "ark-images": arkImagesAdapter,
  "gemini-image": geminiImageAdapter,
};

/**
 * 生图请求的超时（5 分钟）。
 *
 * 图像生成比聊天慢得多（4K / 多参考 / 排队），沿用聊天默认的 120s 会出现
 * 「图还在画、前端先报超时」。超过 5 分钟基本是服务端卡住，报超时是合理的。
 */
const IMAGE_TIMEOUT_MS = 300_000;

export function adapterFor(api: string | undefined): ImageAdapter | null {
  if (!api) return null;
  return ADAPTERS[api] ?? null;
}

export function supportedImageApis(): string[] {
  return Object.keys(ADAPTERS);
}

/* ============================================================
   本地前置校验
   ============================================================ */

/** 请求里的宽高比（比例串 / 像素串都能算；auto 或坏值返回 undefined） */
function requestedRatio(size: SizeSpec): number | undefined {
  if (size.kind === "aspect") {
    const [w, h] = (size.aspect ?? "").split(":").map(Number);
    return w && h ? w / h : undefined;
  }
  if (size.kind === "pixels") {
    return size.width && size.height ? size.width / size.height : undefined;
  }
  return undefined;
}

/** `1536x1024` → 1.5 */
function ratioOfSize(size: string): number | undefined {
  const m = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(size.trim());
  const w = Number(m?.[1]);
  const h = Number(m?.[2]);
  return w > 0 && h > 0 ? w / h : undefined;
}

/** 请求比例 → 展示文案（`16:9` / `1536x1024` / `auto`） */
function describeRatio(size: SizeSpec): string {
  if (size.kind === "aspect" && size.aspect) return size.aspect;
  if (size.kind === "pixels" && size.width && size.height) return `${size.width}x${size.height}`;
  return "auto";
}

/** 实际比例 → 展示文案（标准三档只有 1:1 / 3:2 / 2:3） */
function describeRatioOfNumber(ratio: number): string {
  if (Math.abs(ratio - 1) < 0.02) return "1:1";
  return ratio > 1 ? "3:2" : "2:3";
}

export interface PreflightResult {
  ok: boolean;
  errors: string[];
  /** 请求被「悄悄改了」的说明（尺寸吸附到三档等），要如实告诉用户 */
  notes: string[];
  /** 规整后的参数（GIF 三项等） */
  params: Record<string, string | number>;
  prompt: string;
}

export function preflight(
  model: ImageModelSpec,
  prompt: string,
  params: Record<string, string | number>,
  inputs: ImageInput[],
): PreflightResult {
  const errors: string[] = [];
  const notes: string[] = [];
  const next: Record<string, string | number> = { ...params };
  let finalPrompt = prompt.trim();

  const outputFormat = String(next.output_format ?? "").toLowerCase();

  /* GIF：本地把参数规整 + 校验；支持参考图 / 原图引导（此时走编辑端点），不支持局部重绘 */
  if (outputFormat === "gif") {
    if (!model.features.includes("gif")) {
      errors.push(`模型「${model.displayName}」不支持 GIF 输出`);
    }
    const guides = inputs.filter((i) => i.role === "source" || i.role === "reference");
    if (guides.length > 0 && !model.features.includes("image_to_image")) {
      errors.push(`模型「${model.displayName}」不支持参考图输入，GIF 只能由提示词生成`);
    }
    if (inputs.some((i) => i.role === "mask" || i.role === "markup")) {
      errors.push("GIF 不支持局部重绘：不接受蒙版 / 标注层输入（参考图与原图可以）");
    }
    const gif = validateGifParams({
      frame_count: next.frame_count === undefined ? undefined : Number(next.frame_count),
      frame_duration_ms:
        next.frame_duration_ms === undefined ? undefined : Number(next.frame_duration_ms),
      frame_size: next.frame_size === undefined ? undefined : String(next.frame_size),
    });
    if (!gif.ok) errors.push(...gif.errors);
    next.frame_count = gif.normalized.frame_count;
    next.frame_duration_ms = gif.normalized.frame_duration_ms;
    next.frame_size = gif.normalized.frame_size;
    delete next.size; // GIF 用 frame_size，禁止 aspect_ratio
  }

  /* SVG：一次一张；分层 SVG（Gemini `task = SVG_LAYERING`）可以带输入图 */
  if (outputFormat === "svg") {
    if (!model.features.includes("svg")) {
      errors.push(`模型「${model.displayName}」不支持 SVG 输出`);
    }
    const acceptsInput = model.limits.svgAcceptsInput === true;
    if (inputs.length > 0 && !acceptsInput) errors.push("SVG 只能由提示词生成（仅生成端点）");
    if (acceptsInput && inputs.some((i) => i.role === "mask" || i.role === "markup")) {
      errors.push("分层 SVG 不能与蒙版 / 标注层同时使用（官方明确不兼容）");
    }
    const svgTiers = model.limits.svgSizeTiers;
    const wantSvgTier = String(next.image_size ?? next.resolution ?? "").trim();
    if (svgTiers && wantSvgTier && !svgTiers.includes(wantSvgTier)) {
      errors.push(
        `分层 SVG 的分辨率只能是 ${svgTiers.join(" / ")}（内嵌位图层上限 2K，不能 4K / 8K；当前 ${wantSvgTier}）`,
      );
    }
    next.n = 1;
  }

  /* ============================================================
     图层拆分
     - Seedream `layer_decomposition`：只能单张输入图（png / jpeg）；size 只能传档位；
       不能传 background；图层始终以 PNG 输出；任一图层失败整体报错。
     - Gemini Nano Banana 3：纯提示词驱动（没有 task 参数）；background 必须留空或 AUTO
       （设成 TRANSPARENT 会把底图也挖成透明）；图层数量由模型决定（3~6 张，含底图）；
       不返回富文本 OCR。
     ============================================================ */
  const layerMode = next.layer_decomposition === "true" || next.layer_decomposition === 1;
  if (layerMode) {
    if (!model.features.includes("layer_decomposition")) {
      errors.push(`模型「${model.displayName}」不支持图层拆分（Seedream 5.5 / 5.0 与 Nano Banana 3 支持）`);
    }
    const gemini = model.imageApi === "gemini-image";
    const sources = inputs.filter((i) => i.role === "source" || i.role === "reference");
    if (sources.length !== 1) {
      errors.push(`图层拆分只能输入一张待拆分图（当前 ${sources.length} 张）`);
    }
    if (inputs.some((i) => i.role === "mask" || i.role === "markup")) {
      errors.push("图层拆分不接受蒙版 / 标注层");
    }
    const src = sources[0];
    const allowedMimes = gemini ? ["image/png", "image/jpeg", "image/webp"] : ["image/png", "image/jpeg"];
    if (src && !allowedMimes.includes(src.mime)) {
      errors.push(`图层拆分的输入图只能是 ${allowedMimes.join(" / ").replace(/image\//g, "").toUpperCase()}`);
    }
    const layerBackground = String(next.background ?? "").trim().toLowerCase();
    if (layerBackground && layerBackground !== "auto") {
      errors.push(
        gemini
          ? "图层拆分不能传背景：设成透明会把底图也挖成透明（留空或「自动」）"
          : "图层拆分场景不能传背景参数（图层会自动输出透明 PNG）",
      );
    }
    delete next.background;

    const tiers = model.limits.layerSizeTiers ?? ["auto", "1K", "1.5K", "2K"];
    const wantTier = String(next.layer_size ?? "auto").trim() || "auto";
    if (tiers.includes(wantTier)) {
      next.layer_size = wantTier;
    } else if (wantTier === "auto") {
      // 模型没有「自动」档（Gemini 只给 1K / 2K）：落回默认档位并如实说明，不静默改
      const fallback = tiers.includes(String(model.defaults.resolution ?? ""))
        ? String(model.defaults.resolution)
        : (tiers[0] ?? "2K");
      next.layer_size = fallback;
      notes.push(`图层拆分分辨率按 ${fallback} 输出（该模型不支持「自动」）`);
    } else {
      errors.push(`图层拆分的分辨率只能是 ${tiers.join(" / ")}（当前 ${wantTier}）`);
    }

    const [minImages, maxImages] = model.limits.layerMaxImages ?? [2, 100];
    const wantMax = Number(next.layer_max_images ?? 30);
    if (model.limits.layerCountByModel) {
      // 图层数量由模型自己决定，没有 max_images 参数可传
      if (Number.isFinite(wantMax) && wantMax > maxImages) {
        notes.push(
          `图层数量由模型决定（一次 ${minImages}~${maxImages} 张，含底图），「最多输出图片数」不生效`,
        );
      }
      delete next.layer_max_images;
    } else if (!Number.isFinite(wantMax) || wantMax < minImages || wantMax > maxImages) {
      errors.push(`最大输出图片数需在 ${minImages}–${maxImages} 之间（当前 ${next.layer_max_images}）`);
    } else {
      next.layer_max_images = Math.round(wantMax);
    }
    if (next.layer_text_recognition === "true" || next.layer_text_recognition === 1) {
      if (!model.limits.layerTextRecognition) {
        errors.push(`模型「${model.displayName}」不支持富文本 OCR（只有 Seedream 5.5 支持）`);
      }
    } else {
      delete next.layer_text_recognition;
    }
    // 图层拆分不做像素尺寸归一化，也不出多张
    delete next.size;
    delete next.resolution;
    delete next.size_tier;
    next.n = 1;
  }

  /* ============================================================
     输出尺寸：像素优先（Seedream 方式 2 / gpt-image-2.6 自定义），按协议归一化
     - `size` 始终是比例（如 16:9）；`resolution` 是 `宽x高` 像素值或档位（1K / 2K …）
     - 绝不把档位字符串发给支持像素的协议：档位只是「由模型自己判断尺寸」，尺寸不可控
     ============================================================ */
  const api = model.imageApi;
  const openai = api === "openai-images" || api === "openai-compatible-images";
  const sizeMode = model.limits.sizeMode ?? (openai ? "standard" : "tier");
  const rawResolution = String(next.resolution ?? "").trim();
  const aspect = String(next.size ?? "1:1");
  const sizeSpec = parseSize(aspect);
  /** GIF 用 frame_size 表达尺寸、SVG 不吃尺寸：这两种输出不做尺寸归一化 */
  const skipSize = outputFormat === "gif" || outputFormat === "svg" || layerMode;

  /** 目标像素（宽x高）：优先用 resolution；没有就按比例 + 默认长边推一个 */
  function resolvePixels(): { width: number; height: number } | null {
    const px = parseSize(rawResolution);
    if (px.kind === "pixels" && px.width && px.height) return { width: px.width, height: px.height };
    const tier = TIER_LONG_EDGE[rawResolution]
      ? rawResolution
      : String(model.defaults.resolution ?? "2K");
    if (!TIER_LONG_EDGE[tier]) return null;
    const text = toPixelSize(aspect, tier);
    const parsed = text ? parseSize(text) : null;
    if (parsed?.kind === "pixels" && parsed.width && parsed.height) {
      return { width: parsed.width, height: parsed.height };
    }
    return null;
  }

  if (!skipSize && sizeMode === "pixels") {
    // 支持像素的协议：永远发像素值，绝不发档位（档位 = 让模型自己判断尺寸，尺寸不可控）
    const px = resolvePixels();
    if (!px) {
      errors.push(
        rawResolution
          ? `分辨率「${rawResolution}」无法解析，请填「宽x高」像素值（如 2048x1152）`
          : "无法按比例推算像素尺寸，请填「宽x高」像素值",
      );
    } else {
      const total = px.width * px.height;
      const [minTotal, maxTotal] = model.limits.pixelRange ?? [0, Number.MAX_SAFE_INTEGER];
      const [minRatio, maxRatio] = model.limits.aspectRange ?? [1 / 16, 16];
      const ratio = px.width / px.height;
      if (total < minTotal || total > maxTotal) {
        errors.push(
          `尺寸 ${px.width}x${px.height}（${total} 像素）超出「${model.displayName}」允许范围：${minTotal}–${maxTotal}`,
        );
      }
      if (ratio < minRatio - 1e-6 || ratio > maxRatio + 1e-6) {
        errors.push(`宽高比 ${px.width}:${px.height} 超出允许范围（${minRatio}–${maxRatio}）`);
      }
      // 16 的倍数（自定义尺寸协议的要求）
      const round16 = (v: number) => Math.max(16, Math.round(v / 16) * 16);
      next.size = `${round16(px.width)}x${round16(px.height)}`;
    }
    delete next.size_tier;
  } else if (sizeMode === "tier") {
    // 只能传档位的协议（Gemini）：像素值按长边折算成档位
    if (!skipSize && rawResolution) {
      const px = resolvePixels();
      next.image_size = TIER_LONG_EDGE[rawResolution]
        ? rawResolution
        : px
          ? tierForLongEdge(Math.max(px.width, px.height))
          : rawResolution;
    }
  } else if (!skipSize) {
    // 标准三档（gpt-image-2.5 等）：按比例吸附
    const standard = toOpenAiStandardSize(sizeSpec);
    next.size = standard;
    /**
     * 只有 1:1 / 3:2 / 2:3 三档：16:9、4:5 这类请求会被**静默吸附**成最接近的档位，
     * 用户拿到的图和面板上选的比例不一样却不知道为什么 —— 这里如实记一条说明。
     */
    const wanted = requestedRatio(sizeSpec);
    const produced = ratioOfSize(standard);
    if (wanted && produced && Math.abs(wanted - produced) / Math.max(wanted, produced) > 0.02) {
      notes.push(
        `模型只支持 1:1 / 3:2 / 2:3：请求的 ${describeRatio(sizeSpec)} 已按 ${standard}（${describeRatioOfNumber(produced)}）输出`,
      );
    }
  }

  /* 背景：OpenAI 与火山方舟有 background 字段；Gemini 只有 Nano Banana 3 支持（原生 RGBA） */
  const background = String(next.background ?? "").trim().toLowerCase();
  const supportsBackground =
    openai ||
    api === "ark-images" ||
    (api === "gemini-image" && model.features.includes("transparent_bg"));
  if (!layerMode && background && background !== "auto") {
    if (!supportsBackground) {
      errors.push("当前模型不支持背景设置（只有 OpenAI 图像协议、火山方舟 Seedream 与 Nano Banana 3 支持）");
    } else if (background === "transparent" && !model.features.includes("transparent_bg")) {
      errors.push(`模型「${model.displayName}」不支持透明背景`);
    } else if (
      background === "transparent" &&
      String(next.output_format ?? "").toLowerCase() === "jpeg" &&
      api !== "gemini-image"
    ) {
      errors.push("透明背景不能与 JPEG 输出同时使用（请改用 PNG）");
    }
  }

  /**
   * Nano Banana 3 的新能力（透明背景 / 图层拆分 / 分层 SVG / 蒙版编辑）只在 v1beta 可用：
   * baseUrl 被改成 v1 时这些请求会直接 400，这里提前如实提醒。
   */
  if (model.limits.requiresBeta) {
    const usesBetaOnly =
      layerMode ||
      outputFormat === "svg" ||
      background === "transparent" ||
      inputs.some((i) => i.role === "mask");
    const base = String(model.baseUrl ?? "");
    if (usesBetaOnly && base && !/v1beta/i.test(base)) {
      notes.push("透明背景 / 图层拆分 / 分层 SVG / 蒙版编辑仅 v1beta 可用：当前 baseUrl 不是 v1beta，可能返回 400");
    }
  }

  /* 蒙版与标注层互斥 */
  const mask = inputs.find((i) => i.role === "mask");
  const markup = inputs.find((i) => i.role === "markup");
  if (mask && markup) errors.push("蒙版（mask）与标注层（markup）不能同时使用");
  /* 标注层：必须与首图同尺寸、含透明像素 */
  if (markup) {
    const source = inputs.find((i) => i.role === "source");
    const markupMeta = readPngMeta(markup.bytes);
    if (!markupMeta) {
      errors.push("标注层必须是 PNG 文件");
    } else if (source) {
      const sourceMeta = readPngMeta(source.bytes);
      if (sourceMeta) {
        const check = validateMarkupLayer(sourceMeta, {
          width: markupMeta.width,
          height: markupMeta.height,
          hasAlpha: markupMeta.hasAlpha,
          flattened: !markupMeta.hasAlpha,
          byteSize: markup.bytes.byteLength,
        });
        if (!check.ok) errors.push(...check.errors);
      }
    } else if (!markupMeta.hasAlpha) {
      errors.push("标注层必须包含透明像素（PNG 需带 alpha 通道）");
    }
    finalPrompt = withMarkupPromptSuffix(finalPrompt);
  }

  /* 蒙版：PNG 带 alpha，且必须与首图同尺寸（云端对带蒙版编辑的硬约束） */
  if (mask) {
    const meta = readPngMeta(mask.bytes);
    if (!meta) errors.push("蒙版必须是 PNG 文件");
    else {
      if (!meta.hasAlpha) errors.push("蒙版必须带 alpha 通道（alpha=0 的区域才会被重绘）");
      const first = inputs.find((i) => i.role === "source") ?? inputs.find((i) => i.role === "reference");
      const firstMeta = first ? readPngMeta(first.bytes) : null;
      if (firstMeta && (firstMeta.width !== meta.width || firstMeta.height !== meta.height)) {
        errors.push(
          `蒙版尺寸 ${meta.width}x${meta.height} 与首图 ${firstMeta.width}x${firstMeta.height} 不一致（云端会直接报 invalid_image_size）`,
        );
      }
    }
  }

  /* 参考图数量上限 */
  const refCount = inputs.filter((i) => i.role === "reference" || i.role === "source").length;
  const maxReferences = model.limits.maxReferences;
  if (maxReferences !== undefined && refCount > maxReferences) {
    errors.push(`参考图数量超过模型上限（${refCount} > ${maxReferences}）`);
  }

  /* 张数上限：OpenAI 1–10，其余按 4 兜底 */
  const n = Number(next.n ?? 1);
  const maxN = model.imageApi === "openai-images" || model.imageApi === "openai-compatible-images" ? 10 : 4;
  if (!layerMode && Number.isFinite(n) && n > maxN) {
    errors.push(`单次最多生成 ${maxN} 张（当前 ${n}）`);
  }

  return { ok: errors.length === 0, errors, notes, params: next, prompt: finalPrompt };
}

/* ============================================================
   调用
   ============================================================ */

export async function invokeImage(input: ModelInvokeInput): Promise<ModelInvokeOutput> {
  if (!isDesktop()) throw new Error("非桌面环境：无法通过 Rust 侧出网");

  const model = getImageModel(input.modelId);
  if (!model) throw new Error(`未知图像模型：${input.modelId}`);
  if (model.kind !== "cloud") throw new Error(`模型「${model.displayName}」是本地模型，不走云端适配器`);
  if (!model.enabled) throw new Error(`模型「${model.displayName}」已停用`);

  const provider = getProvider(model.providerId);
  if (!provider) throw new Error(`模型「${model.displayName}」引用了不存在的供应商：${model.providerId}`);
  if (!provider.enabled) throw new Error(`供应商「${provider.displayName}」已停用`);

  const api = model.imageApi ?? provider.imageApi;
  const adapter = adapterFor(api);
  if (!adapter) {
    throw new Error(
      `协议「${api ?? "未指定"}」暂无图像适配器（已支持：${supportedImageApis().join("、")}）`,
    );
  }

  // 密钥预检：给出可读提示，而不是等 401
  const authStyle = model.authStyle ?? provider.authStyle;
  if (authStyle !== "none") {
    const store = useCredentialsStore.getState();
    if (store.items.length === 0) await store.load();
    if (!hasKeyForModel(useCredentialsStore.getState().items, model)) {
      throw new Error(
        `尚未为「${provider.displayName}」配置密钥：到「设置 → 模型」填写供应商密钥后重试`,
      );
    }
  }

  // 读回输入资产
  const roles: AssetRole[] = input.roles ?? (input.inputAssets ?? []).map(() => "reference");
  const inputs: ImageInput[] = [];
  for (let i = 0; i < (input.inputAssets ?? []).length; i += 1) {
    const hash = input.inputAssets?.[i];
    if (!hash) continue;
    const asset = await getAsset(hash);
    inputs.push({ role: roles[i] ?? "reference", mime: asset.mime, bytes: asset.bytes });
  }

  const rawParams = input.params ?? {};
  const openaiApi = api === "openai-images" || api === "openai-compatible-images";
  const sizeMode = model.limits.sizeMode ?? (openaiApi ? "standard" : "tier");
  const hasOverlay = inputs.some((i) => i.role === "mask" || i.role === "markup");

  // 发请求前把蒙版 / 标注层对齐到首图尺寸（云端对带蒙版编辑的硬约束，见 alignOverlay.ts）
  const alignOpts = {
    roundTo: sizeMode === "pixels" ? 16 : undefined,
    pixelRange: model.limits.pixelRange,
    // 蒙版编辑有单独的单边上限（Gemini Nano Banana 3 = 2K）：首图与蒙版一起缩到上限内
    maxEdge:
      hasOverlay && model.limits.maskMaxEdge
        ? Math.min(model.limits.maxEdge ?? Number.MAX_SAFE_INTEGER, model.limits.maskMaxEdge)
        : model.limits.maxEdge,
    standardSizes:
      sizeMode === "standard"
        ? ([
            [1024, 1024],
            [1536, 1024],
            [1024, 1536],
          ] as [number, number][])
        : undefined,
  };
  const aligned = await alignOverlaysToFirstImage(inputs, alignOpts);

  // 带蒙版 / 标注层编辑：请求尺寸**跟着首图走**（面板上的比例 / 分辨率在这里不生效），
  // 否则服务端会先把首图缩放到请求尺寸再校验蒙版 → 400 invalid_image_size
  const params = { ...rawParams };
  /**
   * 「改文字」等任务要求**出图尺寸 = 原图尺寸**（2026-12-08 用户要求：改文字节点尺寸与原图节点一致）：
   * 请求尺寸跟着原图走，产物再按原图像素重采样回去（比例对不上就不动，避免拉变形）。
   * 这个标记只给我们自己看，绝不能发给模型。
   */
  const followSource = String(params.size_follows_source ?? "").trim() === "true";
  delete params.size_follows_source;
  let sourceSize: { width: number; height: number } | null = null;
  if (hasOverlay && aligned.requestSize) {
    const { width, height } = aligned.requestSize;
    params.resolution = `${width}x${height}`;
    params.size = `${width}x${height}`;
    delete params.size_tier;
  } else if (followSource) {
    const src = aligned.inputs.find((i) => i.role === "source") ?? aligned.inputs[0];
    sourceSize = src ? await readDisplaySize(src) : null;
    const target = sourceSize
      ? resolveTarget(sourceSize.width, sourceSize.height, alignOpts)
      : null;
    // 读不到原图尺寸（0 / NaN）就放弃跟随原图：绝不能把 `NaNxNaN` / `0x0` 发进请求
    if (sourceSize && target && target.width > 0 && target.height > 0) {
      params.resolution = `${target.width}x${target.height}`;
      params.size = `${target.width}x${target.height}`;
      delete params.size_tier;
    } else {
      sourceSize = null;
    }
  }

  const check = preflight(model, input.prompt, params, aligned.inputs);
  if (!check.ok) throw new Error(`本地校验未通过：${check.errors.join("；")}`);

  const started = Date.now();
  const fetchWithKey = createProviderFetch({
    providerId: provider.id,
    modelId: model.id,
    // 模型级覆盖优先：同一个供应商下只把某一个模型指向中转时，鉴权方式可能不同
    auth: authStyle,
    // 生图比聊天慢得多：4K / 多参考一张几十秒到几分钟，
    // 沿用聊天的 120s 默认值会「图还在画、这边先超时」。
    timeoutMs: IMAGE_TIMEOUT_MS,
  });
  const fetchPublic = createProviderFetch({
    providerId: provider.id,
    modelId: model.id,
    auth: "none",
    timeoutMs: IMAGE_TIMEOUT_MS,
  });

  let result;
  try {
    result = await adapter({
      model,
      provider,
      prompt: check.prompt,
      params: check.params,
      inputs: aligned.inputs,
      fetch: fetchWithKey,
      fetchPublic,
      signal: input.signal,
    });
  } catch (e) {
    // 用户主动取消：原样抛出去（上层按「已取消」收尾，不要包成网络错误）
    if (isAbortError(e) || input.signal?.aborted) throw e;
    // 把「我们实际发了什么尺寸」一起带上，再失败时能一眼定位
    const first = aligned.inputs.find((i) => i.role === "source") ?? aligned.inputs[0];
    const firstMeta = first ? readPngMeta(first.bytes) : null;
    const overlay = aligned.inputs.find((i) => i.role === "mask" || i.role === "markup");
    const overlayMeta = overlay ? readPngMeta(overlay.bytes) : null;
    const sent = [
      firstMeta ? `首图 ${firstMeta.width}x${firstMeta.height}` : "首图尺寸未知（非 PNG）",
      overlayMeta ? `${overlay?.role === "mask" ? "蒙版" : "标注层"} ${overlayMeta.width}x${overlayMeta.height}` : "",
      `请求 size=${String(check.params.size ?? check.params.image_size ?? "未指定")}`,
    ]
      .filter(Boolean)
      .join(" · ");
    throw new Error(`${describeNetError(e)}（已发送：${sent}）`);
  }

  if (result.images.length === 0) throw new Error("模型没有返回任何图片");

  // 「改文字」：产物按原图像素重采样回去（模型只能给协议允许的尺寸，比例一致才动，避免拉变形）
  const fitNotes: string[] = [];
  if (followSource && sourceSize) {
    for (const image of result.images) {
      if (await fitImageToSize(image, sourceSize)) {
        fitNotes.push(`产物已按原图尺寸重采样（${sourceSize.width}x${sourceSize.height}）`);
      }
    }
  }

  const outputAssets: string[] = [];
  const mimes: string[] = [];
  for (const image of result.images) {
    const info = await putAsset(image.bytes, image.mime);
    outputAssets.push(info.hash);
    mimes.push(image.mime);
  }
  const mime = mimes[0] ?? "image/png";

  /* 图层框的单位基准：`normalized` 是 [0,1000] 相对坐标，必须按**底图像素**换算。
     底图 = `isBase` 那一张；读它的 PNG 真实宽高，读不到再退回模型给的 size 串。 */
  const baseLayerIndex = result.layers?.findIndex((l) => l.isBase) ?? -1;
  const baseImage = result.images[baseLayerIndex >= 0 ? baseLayerIndex : 0];
  const baseMeta = baseImage ? readPngMeta(baseImage.bytes) : null;
  const baseSizeSpec = parseSize(result.layers?.[baseLayerIndex >= 0 ? baseLayerIndex : 0]?.size);
  const boxWidth = baseMeta?.width ?? baseSizeSpec.width ?? 0;
  const boxHeight = baseMeta?.height ?? baseSizeSpec.height ?? 0;

  // 图层元数据：assetHash 与 outputAssets 按顺序一一对应
  const layers = result.layers?.map((layer, i) => ({
    assetHash: outputAssets[i] ?? "",
    mime: mimes[i] ?? layer.image.mime,
    zIndex: layer.zIndex,
    isBase: layer.isBase,
    name: layer.name,
    description: layer.description,
    // 统一成底图像素（归一化框 / 缺尺寸的情况都在这里收口，画布侧只认像素）
    box: resolveLayerBox(layer.boundingBox, boxWidth, boxHeight),
    size: layer.size,
    textRecognition: absolutizeTextRecognition(layer.textRecognition, boxWidth, boxHeight),
  }));

  /**
   * 预估费用按**一次请求 1 张**算（2026-12-08 用户要求）。
   *
   * 我们永远发 `n: 1` 的请求（多张是并发发多个请求，各自单独计价），所以一次调用就是一张的价。
   * 旧实现乘了 `result.images.length` —— 图层文字分离一次请求会返回「底图 + N 个图层」，
   * 于是张数与预估费用都被放大了 N 倍。`images` 也固定记 1（每次请求都是一张）。
   */
  const costCny = imageCostCny(model);

  // 用量记录（失败不影响出图，但必须留痕：以前这里静默吞错，导致「设置 → 用量」一直没有数据）
  try {
    await ipc.usageAdd({
      kind: "image",
      providerId: provider.id,
      modelId: model.id,
      toolId: input.toolId ?? "",
      images: 1,
      costCny,
      note: result.note ?? "",
      // 记下实际发出去的提示词（preflight 之后的），用量页「详情」里能原样看到
      prompt: check.prompt,
    });
  } catch (e) {
    console.warn("[usage] 图像用量记录写入失败：", e instanceof Error ? e.message : String(e));
  }

  const note =
    [result.note, ...check.notes, ...aligned.notes, ...fitNotes].filter(Boolean).join("；") ||
    undefined;

  return {
    outputAssets,
    mime,
    costCny,
    elapsedMs: Date.now() - started,
    note,
    layers,
  };
}

/* ============================================================
   Provider
   ============================================================ */

export class ImageModelProvider implements ModelProvider {
  readonly id = "image";
  readonly kind = "model" as const;
  readonly version = "0.1.0";
  readonly displayName = "图像模型适配器";
  readonly capabilities = [
    "openai-images",
    "ark-images",
    "gemini-image",
    "openai-compatible-images",
    "rust-fetch-bridge",
    "content-addressed-assets",
  ] as const;

  listImageModels(): ImageModelSpec[] {
    return listCloudImageModels();
  }

  listLlmModels(): LlmModelSpec[] {
    return [];
  }

  isAvailable(): boolean {
    return isDesktop();
  }

  unavailableReason(): string | null {
    return isDesktop() ? null : "非桌面环境：无法通过 Rust 侧出网";
  }

  async invoke(input: ModelInvokeInput): Promise<ModelInvokeOutput> {
    return invokeImage(input);
  }
}

export * from "./types";
export { buildGenerationsBody, buildEditsParts, openaiImagesAdapter } from "./openaiImages";
export { buildArkBody, parseArkLayers, arkImagesAdapter } from "./arkImages";
export { buildGeminiBody, parseGeminiImages, geminiImageAdapter } from "./geminiImage";
export { buildMultipart, readErrorMessage } from "./http";
