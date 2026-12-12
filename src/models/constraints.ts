/**
 * 模型侧硬约束的本地前置校验。
 *
 * 原则：能在本地拦掉的错误，绝不发请求（超限在提交阶段会被拒绝且不计费，
 * 但会浪费调试时间与用户等待）。
 *
 * 来源：docs/PRD.md §5.2、AGENTS.md §6
 */

/* ============================================================
   GIF（仅 gpt-image-2.6；提示词或提示词 + 参考图）
   ============================================================ */

export const GIF_LIMITS = {
  frameCount: { min: 2, max: 16, default: 9 },
  frameDurationMs: { min: 20, default: 200, step: 10 },
  frameSize: { default: "512x512", multipleOf: 16 },
  /** 768×768 最多 12 帧 */
  maxFramesAt768: 12,
  /** 13~16 帧时 frame_size 需 ≤ 512×512 */
  maxFrameSizeForHighFrameCount: 512,
  maxSide: 3840,
  maxTotalPixels: 8_294_400,
  maxAspectRatio: 3,
} as const;

export interface GifParams {
  frame_count: number;
  frame_duration_ms: number;
  /** 形如 "512x512" 的像素值；GIF 模式下禁用 aspect_ratio */
  frame_size: string;
}

export interface GifValidation {
  ok: boolean;
  errors: string[];
  /** 规整后的参数（帧时长按 10ms 取整等） */
  normalized: GifParams;
}

export function parseFrameSize(input: string): { width: number; height: number } | null {
  const m = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(input.trim());
  if (!m) return null;
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

export function formatFrameSize(width: number, height: number): string {
  return `${width}x${height}`;
}

/** 规整 + 校验 GIF 参数。返回的 errors 非空时不得发请求。 */
export function validateGifParams(params: Partial<GifParams>): GifValidation {
  const errors: string[] = [];

  const frameCount = Math.round(params.frame_count ?? GIF_LIMITS.frameCount.default);
  const rawDuration = params.frame_duration_ms ?? GIF_LIMITS.frameDurationMs.default;
  const frameDurationMs = Math.max(
    GIF_LIMITS.frameDurationMs.min,
    Math.round(rawDuration / GIF_LIMITS.frameDurationMs.step) *
      GIF_LIMITS.frameDurationMs.step,
  );
  const frameSizeInput = params.frame_size ?? GIF_LIMITS.frameSize.default;

  // 帧数
  if (frameCount < GIF_LIMITS.frameCount.min || frameCount > GIF_LIMITS.frameCount.max) {
    errors.push(
      `帧数需在 ${GIF_LIMITS.frameCount.min}~${GIF_LIMITS.frameCount.max} 之间（当前 ${frameCount}）`,
    );
  }

  // 帧时长
  if (rawDuration < GIF_LIMITS.frameDurationMs.min) {
    errors.push(`每帧时长不得小于 ${GIF_LIMITS.frameDurationMs.min}ms（当前 ${rawDuration}）`);
  }

  // 帧尺寸
  const size = parseFrameSize(frameSizeInput);
  if (!size) {
    errors.push(`帧尺寸必须是「宽x高」像素值，例如 512x512（当前 "${frameSizeInput}"）`);
  } else {
    const { width, height } = size;
    const k = GIF_LIMITS.frameSize.multipleOf;

    if (width % k !== 0 || height % k !== 0) {
      errors.push(`帧尺寸两侧必须是 ${k} 的倍数（当前 ${width}x${height}）`);
    }
    if (width > GIF_LIMITS.maxSide || height > GIF_LIMITS.maxSide) {
      errors.push(`单边不得超过 ${GIF_LIMITS.maxSide}px（当前 ${width}x${height}）`);
    }
    if (width * height > GIF_LIMITS.maxTotalPixels) {
      errors.push(
        `总像素不得超过 ${GIF_LIMITS.maxTotalPixels.toLocaleString()}（当前 ${(width * height).toLocaleString()}）`,
      );
    }
    const ratio = Math.max(width, height) / Math.min(width, height);
    if (ratio > GIF_LIMITS.maxAspectRatio) {
      errors.push(`长宽比不得超过 ${GIF_LIMITS.maxAspectRatio}:1（当前 ${ratio.toFixed(2)}:1）`);
    }

    // 帧数 × 尺寸组合
    if (
      width >= 768 &&
      height >= 768 &&
      frameCount > GIF_LIMITS.maxFramesAt768
    ) {
      errors.push(
        `768×768 及以上尺寸最多 ${GIF_LIMITS.maxFramesAt768} 帧（当前 ${frameCount} 帧）；13~16 帧请用 512×512 或更小`,
      );
    }
    if (
      frameCount > GIF_LIMITS.maxFramesAt768 &&
      (width > GIF_LIMITS.maxFrameSizeForHighFrameCount ||
        height > GIF_LIMITS.maxFrameSizeForHighFrameCount)
    ) {
      errors.push(
        `${GIF_LIMITS.maxFramesAt768 + 1}~${GIF_LIMITS.frameCount.max} 帧时帧尺寸需 ≤ ${GIF_LIMITS.maxFrameSizeForHighFrameCount}×${GIF_LIMITS.maxFrameSizeForHighFrameCount}`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    normalized: {
      frame_count: frameCount,
      frame_duration_ms: frameDurationMs,
      frame_size: size ? formatFrameSize(size.width, size.height) : frameSizeInput,
    },
  };
}

/** GIF 能力边界说明，用于 UI 提示。 */
export const GIF_BOUNDARY_NOTE =
  "GIF 仅支持 GPT-Image 2.6：可纯提示词生成，也可用参考图 / 原图引导（参考图走编辑端点）；不支持局部重绘（蒙版 / 标注层）与单帧编辑。";

/* ============================================================
   标注层（markup）—— 局部编辑
   ============================================================ */

export interface MarkupLayerMeta {
  width: number;
  height: number;
  /** 是否含透明像素 */
  hasAlpha: boolean;
  /** 是否已与原图合并（flatten 后不可用） */
  flattened: boolean;
  byteSize: number;
}

export const MARKUP_LIMITS = {
  maxPixels: 16_777_216,
  maxBytes: 50 * 1024 * 1024,
} as const;

export interface MarkupValidation {
  ok: boolean;
  errors: string[];
}

export function validateMarkupLayer(
  base: { width: number; height: number },
  layer: MarkupLayerMeta,
): MarkupValidation {
  const errors: string[] = [];

  if (layer.width !== base.width || layer.height !== base.height) {
    errors.push(
      `标注层尺寸必须与首图完全一致（首图 ${base.width}×${base.height}，标注层 ${layer.width}×${layer.height}）`,
    );
  }
  if (!layer.hasAlpha) {
    errors.push("标注层必须包含透明像素");
  }
  if (layer.flattened) {
    errors.push("标注层不可与原图合并（flatten），必须独立成层");
  }
  if (layer.width * layer.height > MARKUP_LIMITS.maxPixels) {
    errors.push(`标注层像素不得超过 ${MARKUP_LIMITS.maxPixels.toLocaleString()}`);
  }
  if (layer.byteSize > MARKUP_LIMITS.maxBytes) {
    errors.push(`标注层文件不得超过 ${MARKUP_LIMITS.maxBytes / 1024 / 1024}MB`);
  }

  return { ok: errors.length === 0, errors };
}

/** 局部编辑提示词必须自动追加，避免标注圈残留在成品中。 */
export const MARKUP_PROMPT_SUFFIX = "去除标注圈。";

export function withMarkupPromptSuffix(prompt: string): string {
  const trimmed = prompt.trim();
  if (!trimmed) return trimmed;
  if (trimmed.includes("去除标注圈")) return trimmed;
  return `${trimmed}${trimmed.endsWith("。") ? "" : "。"}${MARKUP_PROMPT_SUFFIX}`;
}

/* ============================================================
   复杂度默认值
   ============================================================ */

export type Complexity = "low" | "medium" | "high";

/** 局部编辑类默认 low（快、便宜、越界改动概率小）；生图类默认 medium。 */
export function defaultComplexityFor(toolId: string): Complexity {
  const localEdit = ["inpaint", "markup", "outpaint", "text-replace", "instruction-edit"];
  return localEdit.some((k) => toolId.includes(k)) ? "low" : "medium";
}
