/**
 * 工具箱预览的纯函数（尺寸计算 / 裁剪框几何 / 色彩调整）。
 *
 * 规则与 Rust `src-tauri/src/imageops/mod.rs` 保持一致：
 * - resize：`longest` 最长边、`scale` 百分比（1–800）、`pixel` 精确宽高（会拉伸）；
 * - crop：像素框 `x/y/width/height`（比例锁定时在前端把框算成对应比例，提交时仍按像素框）；
 * - color-adjust：亮度乘性偏移 → 对比围绕中灰拉伸 → 饱和度与灰度混合 → 色温加红减蓝。
 */

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type CropHandle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

export type ResizeMode = "longest" | "scale" | "pixel";

export const CROP_FREE = "free";

/** 8 个方向手柄（自由裁剪） / 4 个角手柄（比例锁定） */
export const CROP_HANDLES_FREE: readonly CropHandle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
export const CROP_HANDLES_LOCKED: readonly CropHandle[] = ["nw", "ne", "se", "sw"];

export function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function clampInt(value: number, min: number, max: number): number {
  return clampNumber(Math.round(value), min, max);
}

function toFinite(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/* ============================================================
   调整大小
   ============================================================ */

export interface ResizeBounds {
  /** 按最长边时的滑块上限（随第一张原图尺寸给一个合理范围） */
  longestMax: number;
  /** 按像素时的宽 / 高滑块上限 */
  widthMax: number;
  heightMax: number;
}

export function resizeBounds(srcW: number, srcH: number): ResizeBounds {
  const w = Math.max(1, srcW || 1024);
  const h = Math.max(1, srcH || 1024);
  return {
    longestMax: clampInt(Math.max(2048, Math.max(w, h) * 2), 2048, 16384),
    widthMax: clampInt(Math.max(1024, w * 2), 1024, 16384),
    heightMax: clampInt(Math.max(1024, h * 2), 1024, 16384),
  };
}

/** 与 Rust `op_resize` 同一套目标尺寸计算 */
export function computeResizeTarget(
  srcW: number,
  srcH: number,
  mode: string,
  value: unknown,
  width?: unknown,
  height?: unknown,
): { width: number; height: number } {
  const w = Math.max(1, Math.round(srcW));
  const h = Math.max(1, Math.round(srcH));

  if (mode === "pixel") {
    const tw = clampInt(toFinite(width, w), 1, 16384);
    const th = clampInt(toFinite(height, h), 1, 16384);
    return { width: tw, height: th };
  }

  if (mode === "scale") {
    const percent = clampInt(toFinite(value, 100), 1, 800);
    const factor = percent / 100;
    return {
      width: Math.max(1, Math.round(w * factor)),
      height: Math.max(1, Math.round(h * factor)),
    };
  }

  const longest = clampInt(toFinite(value, Math.max(w, h)), 1, 16384);
  if (w >= h) {
    const ratio = longest / w;
    return { width: longest, height: Math.max(1, Math.round(h * ratio)) };
  }
  const ratio = longest / h;
  return { width: Math.max(1, Math.round(w * ratio)), height: longest };
}

/* ============================================================
   裁剪框
   ============================================================ */

/** 解析 `"16:9"` 这类比例；`free` / 非法值返回 null */
export function parseRatio(ratio: string | null | undefined): number | null {
  if (!ratio || ratio === CROP_FREE) return null;
  const [a, b] = ratio.split(":");
  const rw = Number(a);
  const rh = Number(b);
  if (!Number.isFinite(rw) || !Number.isFinite(rh) || rw <= 0 || rh <= 0) return null;
  return rw / rh;
}

export function fullCropRect(srcW: number, srcH: number): CropRect {
  const w = Math.max(1, Math.round(srcW));
  const h = Math.max(1, Math.round(srcH));
  return { x: 0, y: 0, width: w, height: h };
}

/** 居中裁到指定比例的最大框（与 Rust `op_crop` 的比例分支一致） */
export function cropRectForAspect(srcW: number, srcH: number, ratio: string): CropRect {
  const w = Math.max(1, Math.round(srcW));
  const h = Math.max(1, Math.round(srcH));
  const target = parseRatio(ratio);
  if (target === null) return fullCropRect(w, h);
  const current = w / h;
  let cw: number;
  let ch: number;
  if (current > target) {
    cw = Math.max(1, Math.round(h * target));
    ch = h;
  } else {
    cw = w;
    ch = Math.max(1, Math.round(w / target));
  }
  return {
    x: Math.max(0, Math.floor((w - cw) / 2)),
    y: Math.max(0, Math.floor((h - ch) / 2)),
    width: cw,
    height: ch,
  };
}

/** 把框夹回图片范围内（宽高至少 1px，位置不越界） */
export function clampCropRect(rect: CropRect, srcW: number, srcH: number): CropRect {
  const w = Math.max(1, Math.round(srcW));
  const h = Math.max(1, Math.round(srcH));
  const width = clampInt(rect.width, 1, w);
  const height = clampInt(rect.height, 1, h);
  const x = clampInt(rect.x, 0, w - width);
  const y = clampInt(rect.y, 0, h - height);
  return { x, y, width, height };
}

/** 从工具输入里读出裁剪框（缺省按整张图） */
export function readCropRect(
  input: Record<string, unknown>,
  srcW: number,
  srcH: number,
): CropRect {
  const w = Math.max(1, Math.round(srcW));
  const h = Math.max(1, Math.round(srcH));
  return clampCropRect(
    {
      x: toFinite(input.x, 0),
      y: toFinite(input.y, 0),
      width: toFinite(input.width, w),
      height: toFinite(input.height, h),
    },
    w,
    h,
  );
}

/** 平移整个裁剪框（不越界） */
export function moveCropRect(
  rect: CropRect,
  dx: number,
  dy: number,
  srcW: number,
  srcH: number,
): CropRect {
  const w = Math.max(1, Math.round(srcW));
  const h = Math.max(1, Math.round(srcH));
  const width = clampInt(rect.width, 1, w);
  const height = clampInt(rect.height, 1, h);
  const x = clampInt(rect.x + dx, 0, w - width);
  const y = clampInt(rect.y + dy, 0, h - height);
  return { x, y, width, height };
}

/** 自由缩放手柄（任意宽高 / 任意朝向：横向、纵向、方形都可以） */
function resizeCropFree(
  rect: CropRect,
  handle: CropHandle,
  dx: number,
  dy: number,
  srcW: number,
  srcH: number,
): CropRect {
  let l = rect.x;
  let t = rect.y;
  let r = rect.x + rect.width;
  let b = rect.y + rect.height;
  const ddx = Math.round(dx);
  const ddy = Math.round(dy);

  if (handle.includes("w")) l = clampNumber(l + ddx, 0, r - 1);
  if (handle.includes("e")) r = clampNumber(r + ddx, l + 1, srcW);
  if (handle.includes("n")) t = clampNumber(t + ddy, 0, b - 1);
  if (handle.includes("s")) b = clampNumber(b + ddy, t + 1, srcH);

  l = Math.round(l);
  t = Math.round(t);
  r = Math.round(r);
  b = Math.round(b);
  return { x: l, y: t, width: r - l, height: b - t };
}

/** 比例锁定的角手柄：对角固定，等比缩放并夹在图片内 */
function resizeCropLocked(
  rect: CropRect,
  handle: CropHandle,
  dx: number,
  dy: number,
  srcW: number,
  srcH: number,
  aspect: number,
): CropRect {
  // 非角手柄不参与比例锁定（UI 也只渲染 4 个角）
  if (!handle.includes("n") && !handle.includes("s")) return rect;
  if (!handle.includes("w") && !handle.includes("e")) return rect;

  const west = handle.includes("w");
  const north = handle.includes("n");
  const anchorX = west ? rect.x + rect.width : rect.x;
  const anchorY = north ? rect.y + rect.height : rect.y;
  // 被拖动的那个角
  const cornerX = (west ? rect.x : rect.x + rect.width) + dx;
  const cornerY = (north ? rect.y : rect.y + rect.height) + dy;
  // 往锚点方向为正
  const wantW = Math.max(1, (cornerX - anchorX) * (west ? -1 : 1));
  const wantH = Math.max(1, (cornerY - anchorY) * (north ? -1 : 1));

  const maxW = Math.max(1, west ? anchorX : srcW - anchorX);
  const maxH = Math.max(1, north ? anchorY : srcH - anchorY);

  // 取「拖得更远」的那条边作为主导，保证手感跟手又不破坏比例
  let size = Math.max(wantW, wantH * aspect);
  const limitByW = maxW;
  const limitByH = maxH * aspect;
  size = Math.min(size, limitByW, limitByH);

  let width = Math.max(1, Math.round(size));
  let height = Math.max(1, Math.round(width / aspect));

  if (height > maxH) {
    height = Math.max(1, Math.floor(maxH));
    width = Math.max(1, Math.round(height * aspect));
  }
  if (width > maxW) {
    width = Math.max(1, Math.floor(maxW));
    height = Math.max(1, Math.round(width / aspect));
  }

  const x = west ? anchorX - width : anchorX;
  const y = north ? anchorY - height : anchorY;
  return clampCropRect({ x, y, width, height }, srcW, srcH);
}

/**
 * 拖动手柄后的裁剪框。
 * `ratio` 为 null / "free" 时自由缩放（任意大小与方向），否则等比例缩放。
 */
export function resizeCropRect(
  rect: CropRect,
  handle: CropHandle,
  dx: number,
  dy: number,
  srcW: number,
  srcH: number,
  ratio?: string | null,
): CropRect {
  const bounded = clampCropRect(rect, srcW, srcH);
  const aspect = parseRatio(ratio);
  if (aspect === null) return resizeCropFree(bounded, handle, dx, dy, srcW, srcH);
  return resizeCropLocked(bounded, handle, dx, dy, srcW, srcH, aspect);
}

/* ============================================================
   色彩调整（与 Rust `op_color_adjust` 同公式，直接改 RGBA 像素）
   ============================================================ */

export interface ColorAdjustParams {
  brightness: number;
  contrast: number;
  saturation: number;
  temperature: number;
}

export function colorAdjustParamsOf(input: Record<string, unknown>): ColorAdjustParams {
  return {
    brightness: clampInt(toFinite(input.brightness, 0), -100, 100),
    contrast: clampInt(toFinite(input.contrast, 0), -100, 100),
    saturation: clampInt(toFinite(input.saturation, 0), -100, 100),
    temperature: clampInt(toFinite(input.temperature, 0), -100, 100),
  };
}

/** 原地修改 RGBA 像素；四个参数全为 0 时直接返回（等同不变） */
export function applyColorAdjust(data: Uint8ClampedArray, params: ColorAdjustParams): void {
  const brightness = clampNumber(params.brightness, -100, 100) / 100;
  const contrast = clampNumber(params.contrast, -100, 100) / 100;
  const saturation = clampNumber(params.saturation, -100, 100) / 100;
  const temperature = clampNumber(params.temperature, -100, 100) / 100;

  if (brightness === 0 && contrast === 0 && saturation === 0 && temperature === 0) return;

  const bFactor = 1 + brightness;
  const cFactor = 1 + contrast;
  const sFactor = 1 + saturation;
  const tempShift = temperature * 40;

  for (let i = 0; i < data.length; i += 4) {
    let rf = data[i]!;
    let gf = data[i + 1]!;
    let bf = data[i + 2]!;

    if (brightness !== 0) {
      rf *= bFactor;
      gf *= bFactor;
      bf *= bFactor;
    }
    if (contrast !== 0) {
      rf = (rf - 128) * cFactor + 128;
      gf = (gf - 128) * cFactor + 128;
      bf = (bf - 128) * cFactor + 128;
    }
    if (saturation !== 0) {
      const gray = 0.299 * rf + 0.587 * gf + 0.114 * bf;
      rf = gray + (rf - gray) * sFactor;
      gf = gray + (gf - gray) * sFactor;
      bf = gray + (bf - gray) * sFactor;
    }
    if (temperature !== 0) {
      rf += tempShift;
      bf -= tempShift;
    }

    data[i] = rf < 0 ? 0 : rf > 255 ? 255 : Math.round(rf);
    data[i + 1] = gf < 0 ? 0 : gf > 255 ? 255 : Math.round(gf);
    data[i + 2] = bf < 0 ? 0 : bf > 255 ? 255 : Math.round(bf);
  }
}
