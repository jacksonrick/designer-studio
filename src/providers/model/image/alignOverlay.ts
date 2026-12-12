/**
 * 带蒙版 / 标注层编辑的**尺寸对齐**（2026-12-08 修「局部编辑 HTTP 400 invalid_image_size」）。
 *
 * 云端对「带蒙版的编辑」有硬约束：蒙版必须与**第一张参考图**的像素尺寸完全一致，
 * 否则直接 400（`masked edit size must match the first reference image dimensions`）。
 *
 * 踩过的三个坑（按发现顺序）：
 * 1. 画笔画布被异常重置成默认 300×150 —— `MaskPainter` 已修（导出尺寸 = 原图尺寸），这里是第二道防线；
 * 2. 首图带 EXIF 旋转：浏览器按旋转显示、服务端按原始像素解码，宽高互换 —— 把旋转**烘焙进像素**；
 * 3. **请求尺寸 ≠ 首图尺寸**（真正的元凶）：面板上的「比例 / 分辨率」会算出另一个 `size`（如 1:1 + 2K → 2048x2048），
 *    服务端会先把首图归一化到请求尺寸再校验蒙版，于是「原图尺寸的蒙版」对不上「被缩放后的首图」。
 *    所以带蒙版 / 标注层编辑时，**请求尺寸必须跟着首图走**（局部编辑本来就该按原图尺寸出图），
 *    需要凑 16 倍数 / 像素总量范围 / 标准三档时，把首图与蒙版**一起**缩放到同一个目标尺寸。
 *
 * 任何一步失败都原样返回，交给前置校验 / 云端报错。
 */

import type { ImageInput } from "./types";

export interface MaskedAlignOptions {
  /** 协议要求边长是该数的倍数（gpt-image-2.6 像素模式 = 16） */
  roundTo?: number;
  /** 协议允许的像素总量范围（超出就等比缩放回范围内） */
  pixelRange?: [number, number];
  /** 单边上限 */
  maxEdge?: number;
  /** 只支持固定几档尺寸（gpt-image-2.5）：按比例挑最近的一档 */
  standardSizes?: [number, number][];
}

export interface AlignResult {
  inputs: ImageInput[];
  /** 做过哪些修正（拼进结果 note，让用户知道尺寸被对齐过） */
  notes: string[];
  /** 带蒙版 / 标注层编辑时，请求尺寸应对齐到它（首图实际像素） */
  requestSize?: { width: number; height: number };
}

function canDecode(): boolean {
  return (
    typeof createImageBitmap === "function" &&
    typeof document !== "undefined" &&
    typeof HTMLCanvasElement !== "undefined"
  );
}

async function decode(
  input: { bytes: Uint8Array; mime: string },
  ignoreOrientation: boolean,
): Promise<ImageBitmap> {
  const blob = new Blob([input.bytes as BlobPart], { type: input.mime });
  return ignoreOrientation
    ? createImageBitmap(blob, { imageOrientation: "none" })
    : createImageBitmap(blob);
}

function makeCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

async function toBytes(
  canvas: HTMLCanvasElement,
  mime: string,
  quality?: number,
): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, quality));
  if (!blob) throw new Error("画布导出失败");
  return new Uint8Array(await blob.arrayBuffer());
}

/** EXIF 旋转后的首图：把旋转烘焙进像素（PNG 保持无损，JPEG 用 0.95 质量） */
async function bakeOrientation(first: ImageInput): Promise<{ w: number; h: number }> {
  const shown = await decode(first, false);
  const canvas = makeCanvas(shown.width, shown.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 2D 画布上下文");
  ctx.drawImage(shown, 0, 0);
  const jpeg = first.mime === "image/jpeg" || first.mime === "image/jpg";
  first.bytes = await toBytes(canvas, jpeg ? "image/jpeg" : "image/png", jpeg ? 0.95 : undefined);
  first.mime = jpeg ? "image/jpeg" : "image/png";
  const size = { w: shown.width, h: shown.height };
  shown.close?.();
  return size;
}

/** 把一张图重采样到目标尺寸（`smooth=false` 用于蒙版 / 标注层，保持 alpha 边缘干净） */
async function resizeTo(
  item: ImageInput,
  w: number,
  h: number,
  smooth: boolean,
  keepMime: boolean,
): Promise<void> {
  const bitmap = await decode(item, false);
  const canvas = makeCanvas(w, h);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 2D 画布上下文");
  ctx.imageSmoothingEnabled = smooth;
  if (smooth) ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();

  if (!keepMime) {
    item.bytes = await toBytes(canvas, "image/png");
    item.mime = "image/png";
    return;
  }
  const jpeg = item.mime === "image/jpeg" || item.mime === "image/jpg";
  item.bytes = await toBytes(canvas, jpeg ? "image/jpeg" : "image/png", jpeg ? 0.95 : undefined);
  item.mime = jpeg ? "image/jpeg" : "image/png";
}

function roundTo(value: number, step: number | undefined): number {
  if (!step) return Math.max(1, Math.round(value));
  return Math.max(step, Math.round(value / step) * step);
}

/** 按协议约束把首图尺寸收敛成一个合法、且尽量贴近原图的目标尺寸（纯函数） */
export function resolveTarget(
  width: number,
  height: number,
  opts: MaskedAlignOptions,
): { width: number; height: number } {
  /**
   * 尺寸不可用（0 / 负数 / NaN）时返回 0×0：再往下「按像素下限等比放大」会得到
   * `0 × Infinity = NaN`，请求尺寸就变成 `NaNxNaN`（调用方看到非正数必须放弃跟随原图）。
   */
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: 0, height: 0 };
  }
  if (opts.standardSizes && opts.standardSizes.length > 0) {
    const ratio = width / height;
    let best = opts.standardSizes[0]!;
    let bestDiff = Number.POSITIVE_INFINITY;
    for (const [w, h] of opts.standardSizes) {
      const diff = Math.abs(Math.log(ratio / (w / h)));
      if (diff < bestDiff) {
        bestDiff = diff;
        best = [w, h];
      }
    }
    return { width: best[0], height: best[1] };
  }

  let w = width;
  let h = height;

  // 单边上限
  if (opts.maxEdge && Math.max(w, h) > opts.maxEdge) {
    const k = opts.maxEdge / Math.max(w, h);
    w *= k;
    h *= k;
  }

  // 像素总量范围：等比放大 / 缩小
  const range = opts.pixelRange;
  if (range) {
    const [min, max] = range;
    const total = w * h;
    if (total < min) {
      const k = Math.sqrt(min / total);
      w *= k;
      h *= k;
    } else if (total > max) {
      const k = Math.sqrt(max / total);
      w *= k;
      h *= k;
    }
  }

  w = roundTo(w, opts.roundTo);
  h = roundTo(h, opts.roundTo);

  // 取整后可能又掉出范围，再兜一次（只放大 / 缩小长边，保持比例）
  if (range) {
    const [min, max] = range;
    let guard = 0;
    while (w * h < min && guard < 8) {
      const k = Math.sqrt(min / (w * h)) * 1.01;
      w = roundTo(w * k, opts.roundTo);
      h = roundTo(h * k, opts.roundTo);
      guard += 1;
    }
    while (w * h > max && guard < 16) {
      const k = Math.sqrt(max / (w * h)) * 0.99;
      w = roundTo(w * k, opts.roundTo);
      h = roundTo(h * k, opts.roundTo);
      guard += 1;
    }
  }

  return { width: w, height: h };
}

/**
 * 读一张图的**显示尺寸**（含 EXIF 旋转）；带旋转时把旋转烘焙进像素（就地改 `item`），
 * 读不出来返回 null。给「出图尺寸跟着原图走」的任务用（改文字 / 带蒙版 / 标注层的编辑）。
 *
 * ⚠️ 尺寸必须在 `close()` **之前**读出来：`ImageBitmap` 关闭后 `width` / `height` 会变成 0，
 * 0×0 再进 `resolveTarget` 按像素下限等比放大就是 `0 × Infinity = NaN`（曾导致「分辨率 NaNxNaN」报错）。
 *
 * `baked` = 这次有没有把 EXIF 旋转烘焙进像素（调用方拿来写备注）。
 */
export async function readDisplaySize(
  item: ImageInput,
): Promise<{ width: number; height: number; baked: boolean } | null> {
  if (!canDecode()) return null;
  try {
    const shown = await decode(item, false);
    const shownW = shown.width;
    const shownH = shown.height;
    shown.close?.();
    if (!(shownW > 0 && shownH > 0)) return null;

    // 服务端按原始像素解码：再解一次「忽略 EXIF 方向」的图比一下宽高，差了就说明带旋转
    let rawW = shownW;
    let rawH = shownH;
    let rotated = false;
    try {
      const raw = await decode(item, true);
      rawW = raw.width;
      rawH = raw.height;
      raw.close?.();
      rotated = rawW > 0 && rawH > 0 && (rawW !== shownW || rawH !== shownH);
    } catch {
      // 个别 WebView 不支持 `imageOrientation: "none"`：就按显示尺寸当原样处理
      // （旧实现这里一抛异常，整段蒙版对齐就放弃了 → 请求尺寸不跟首图 → 云端 400 invalid_image_size）
    }

    if (!rotated) {
      const width = rawW > 0 && rawH > 0 ? rawW : shownW;
      const height = rawW > 0 && rawH > 0 ? rawH : shownH;
      return { width, height, baked: false };
    }
    const baked = await bakeOrientation(item);
    return baked.w > 0 && baked.h > 0 ? { width: baked.w, height: baked.h, baked: true } : null;
  } catch {
    return null;
  }
}

/** 产物与原图的宽高比是否一致到「可以直接按原图尺寸重采样」（纯函数，默认容忍 2%） */
export function aspectCloseEnough(
  width: number,
  height: number,
  targetWidth: number,
  targetHeight: number,
  tolerance = 0.02,
): boolean {
  if (!(width > 0 && height > 0 && targetWidth > 0 && targetHeight > 0)) return false;
  return Math.abs(Math.log(width / height / (targetWidth / targetHeight))) <= tolerance;
}

/**
 * 把产物图重采样回原图尺寸（就地改 `item.bytes` / `item.mime`），返回是否改过。
 *
 * 只在**宽高比一致**时做 —— 比例对不上说明模型换了画幅，硬拉会把图拉变形，那种情况原样保留。
 */
export async function fitImageToSize(
  item: { bytes: Uint8Array; mime: string },
  target: { width: number; height: number },
  tolerance = 0.02,
): Promise<boolean> {
  if (!canDecode()) return false;
  try {
    const probe = await decode(item, false);
    const same = probe.width === target.width && probe.height === target.height;
    const close = aspectCloseEnough(probe.width, probe.height, target.width, target.height, tolerance);
    probe.close?.();
    if (same || !close) return false;

    const bitmap = await decode(item, false);
    const canvas = makeCanvas(target.width, target.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) return false;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, target.width, target.height);
    bitmap.close?.();

    const jpeg = item.mime === "image/jpeg" || item.mime === "image/jpg";
    const webp = item.mime === "image/webp";
    const mime = jpeg ? "image/jpeg" : webp ? "image/webp" : "image/png";
    item.bytes = await toBytes(canvas, mime, jpeg || webp ? 0.95 : undefined);
    item.mime = mime;
    return true;
  } catch {
    return false;
  }
}

export async function alignOverlaysToFirstImage(
  inputs: ImageInput[],
  opts: MaskedAlignOptions = {},
): Promise<AlignResult> {
  const notes: string[] = [];
  const hasOverlay = inputs.some((i) => i.role === "mask" || i.role === "markup");
  if (!hasOverlay || !canDecode()) return { inputs, notes };

  const sourceIndex = inputs.findIndex((i) => i.role === "source");
  const firstIndex = sourceIndex >= 0 ? sourceIndex : inputs.findIndex((i) => i.role === "reference");
  if (firstIndex < 0) return { inputs, notes };

  const next = inputs.map((i) => ({ ...i }));
  const first = next[firstIndex];
  if (!first) return { inputs, notes };

  try {
    // 1) 首图显示尺寸（EXIF 旋转会让「浏览器显示尺寸」与「服务端解码尺寸」宽高互换，先烘焙进像素）
    //    与改文字共用 `readDisplaySize`：读不到就原样发送，交给前置校验 / 云端给真实报错
    const size = await readDisplaySize(first);
    if (!size) return { inputs: next, notes };
    if (size.baked) notes.push(`首图带 EXIF 旋转，已烘焙进像素（${size.width}x${size.height}）`);

    // 2) 目标尺寸：跟着首图走，只做协议要求的取整 / 范围收敛
    const target = resolveTarget(size.width, size.height, opts);
    // 读不到首图尺寸（0 / NaN）就不动任何字节，交给前置校验 / 云端给真实报错
    if (!(target.width > 0 && target.height > 0)) return { inputs: next, notes };

    // 3) 首图与蒙版 / 标注层**一起**对齐到目标尺寸（蒙版必须与首图完全一致）
    if (target.width !== size.width || target.height !== size.height) {
      await resizeTo(first, target.width, target.height, true, true);
      notes.push(
        `带蒙版编辑按首图尺寸出图：${size.width}x${size.height} → ${target.width}x${target.height}`,
      );
    }

    for (const item of next) {
      if (item.role !== "mask" && item.role !== "markup") continue;
      const bitmap = await decode(item, false);
      const { width, height } = bitmap;
      bitmap.close?.();
      if (width === target.width && height === target.height) continue;
      await resizeTo(item, target.width, target.height, false, false);
      notes.push(
        `${item.role === "mask" ? "蒙版" : "标注层"}尺寸 ${width}x${height} 已按首图 ${target.width}x${target.height} 对齐`,
      );
    }

    return { inputs: next, notes, requestSize: target };
  } catch (e) {
    // 解码 / 编码失败就不动原始字节：让前置校验或云端给出真实报错
    console.warn(
      "[align] 蒙版对齐失败，按原样发送：",
      e instanceof Error ? e.message : String(e),
    );
    return { inputs, notes };
  }
}
