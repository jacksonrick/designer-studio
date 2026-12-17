/**
 * 扩图画框的纯函数（不依赖 React / 画布运行时，便于单测）。
 *
 * 画框用**原图像素**表示：四边各自向外扩出多少像素（>= 0）。
 * 目标画幅 = 吸附到最接近的常用比例（原图尺寸 + 四边外扩）。
 * 快捷比例模式下比例恒定（只允许常用比例），拖角等比缩放、拖框整体平移。
 */

import { snapAspect } from "./aspect";

export interface OutpaintFrameValue {
  /** 相对原图向外扩出的像素（四边，>= 0） */
  l: number;
  t: number;
  r: number;
  b: number;
}

export const EMPTY_FRAME: OutpaintFrameValue = { l: 0, t: 0, r: 0, b: 0 };

/** 外扩上限（原图像素）：防止把画框拖到看不见 */
export function clampOutpaint(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(max, Math.round(value)));
}

/** 画框是否真的扩出去了 */
export function isExpanded(frame: OutpaintFrameValue): boolean {
  return frame.l + frame.t + frame.r + frame.b > 0;
}

/** 目标画幅：原图 + 四边外扩 → 吸附到常用比例（写进任务节点的 `params.target_size`） */
export function outpaintTargetSize(
  imageWidth: number,
  imageHeight: number,
  frame: OutpaintFrameValue,
): string {
  return snapAspect(imageWidth + frame.l + frame.r, imageHeight + frame.t + frame.b);
}

/** 比例字符串（"9:16"）→ 宽高比数值；非法值返回 null */
export function parseAspectRatio(aspect: string): number | null {
  const [w, h] = aspect.split(":").map(Number);
  if (!w || !h || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  return w / h;
}

/** 可拖动的角（四边手柄已取消：非比例的自由拖边不允许） */
export type OutpaintCorner = "tl" | "tr" | "bl" | "br";

/**
 * 快捷比例 → 居中的扩图画框（原图像素）。
 *
 * 取「包住原图的最小比例框」：`fh = max(h, w / r)`、`fw = r * fh`，再把外扩量均分到两边。
 * 原图本来就是该比例时最小框 = 原图（没扩出去、无法完成），此时按可用范围放大一圈
 * （每边留 15% 余量给拖动）。
 *
 * `boundsX / boundsY` = 左右 / 上下每边最多能外扩多少原图像素。
 * 框放不下（bounds 太小）返回 null —— 调用方负责先缩小原图显示比例。
 */
export function fitAspectFrame(
  imageWidth: number,
  imageHeight: number,
  aspect: string,
  boundsX: number,
  boundsY: number,
): OutpaintFrameValue | null {
  const ratio = parseAspectRatio(aspect);
  if (!ratio || !(imageWidth > 0) || !(imageHeight > 0)) return null;
  const bx = Math.max(0, Math.floor(boundsX));
  const by = Math.max(0, Math.floor(boundsY));

  // 包住原图的最小比例框
  let fh = Math.max(imageHeight, imageWidth / ratio);
  let fw = ratio * fh;
  if (fw > imageWidth + 2 * bx + 1e-6 || fh > imageHeight + 2 * by + 1e-6) return null;

  const sameRatio = Math.abs(fw - imageWidth) < 1e-6 && Math.abs(fh - imageHeight) < 1e-6;
  if (sameRatio) {
    // 同比例：在可用范围内放大一圈（每边只用 85%，留拖动余量）
    const innerW = imageWidth + 2 * bx * 0.85;
    const innerH = imageHeight + 2 * by * 0.85;
    fh = Math.min(innerH, innerW / ratio);
    fw = ratio * fh;
    if (fh <= imageHeight + 0.5) return null;
  }

  const ex = Math.max(0, Math.round(fw - imageWidth));
  const ey = Math.max(0, Math.round(fh - imageHeight));
  const l = Math.floor(ex / 2);
  const r = ex - l;
  const t = Math.floor(ey / 2);
  const b = ey - t;
  if (l > bx || r > bx || t > by || b > by) return null;
  return { l, t, r, b };
}

/**
 * 整框平移（拖动画框）：只重新分配左右 / 上下外扩量，框的尺寸与比例不变。
 * `dx > 0`（鼠标往右拖）→ 画框往右移 → 左边少扩、右边多扩（l 减、r 加），方向与鼠标一致；
 * 四边始终在 [0, bounds] 内（画框必须包住原图）。
 */
export function moveOutpaintFrame(
  frame: OutpaintFrameValue,
  dx: number,
  dy: number,
  boundsX: number,
  boundsY: number,
): OutpaintFrameValue {
  const clampSide = (side: number, total: number, bound: number): number => {
    const b = Math.max(0, Math.floor(bound));
    const lo = Math.max(0, total - b);
    const hi = Math.min(b, total);
    if (lo > hi) return Math.round(total / 2);
    return Math.max(lo, Math.min(hi, Math.round(side)));
  };
  const totalX = frame.l + frame.r;
  const totalY = frame.t + frame.b;
  const l = clampSide(frame.l - (Number.isFinite(dx) ? dx : 0), totalX, boundsX);
  const t = clampSide(frame.t - (Number.isFinite(dy) ? dy : 0), totalY, boundsY);
  return { l, t, r: totalX - l, b: totalY - t };
}

/**
 * 拖角等比缩放：对角固定，被拖的角跟随鼠标，**比例恒定**（始终是给定比例 `aspect`）。
 *
 * - 鼠标往右/下拖 `dx, dy > 0` → 右下角往外 → 框变大（左上角不动）；左上角镜像同理。
 * - 尺寸下限 = 仍能包住原图的最小比例框（把被拖的角往里推最多缩到贴着原图）；
 * - 尺寸上限 = 四边都不超过 bounds；比例始终锁定，不会被拖成任意比例。
 */
export function resizeOutpaintFrame(
  frame: OutpaintFrameValue,
  corner: OutpaintCorner,
  dx: number,
  dy: number,
  imageWidth: number,
  imageHeight: number,
  aspect: string,
  boundsX: number,
  boundsY: number,
): OutpaintFrameValue {
  const ratio = parseAspectRatio(aspect);
  if (!ratio || !(imageWidth > 0) || !(imageHeight > 0)) return frame;
  const bx = Math.max(0, Math.floor(boundsX));
  const by = Math.max(0, Math.floor(boundsY));
  const right = corner.includes("r");
  const bottom = corner.includes("b");

  // 对角（固定侧）的外扩量：拖动只改另一侧
  const fixedX = right ? frame.l : frame.r;
  const fixedY = bottom ? frame.t : frame.b;
  const fw0 = imageWidth + frame.l + frame.r;
  const fh0 = imageHeight + frame.t + frame.b;

  // 换算成「往外变大为正」的增量（左上角拖鼠标往左上才是变大）
  const gx = (Number.isFinite(dx) ? dx : 0) * (right ? 1 : -1);
  const gy = (Number.isFinite(dy) ? dy : 0) * (bottom ? 1 : -1);

  // 以位移更大的轴为主，另一条边按比例推出来
  let fh = Math.abs(gx) >= Math.abs(gy) ? (fw0 + gx) / ratio : fh0 + gy;

  // 下限：包住原图；上限：四边不超出 bounds
  const minFh = Math.max(imageHeight + fixedY, (imageWidth + fixedX) / ratio);
  const maxFh = Math.min(imageHeight + fixedY + by, (imageWidth + fixedX + bx) / ratio);
  if (maxFh < minFh) return frame;
  fh = Math.max(minFh, Math.min(maxFh, fh));
  const fw = ratio * fh;

  const next: OutpaintFrameValue = { ...frame };
  if (right) next.r = Math.max(0, Math.round(fw - imageWidth - frame.l));
  else next.l = Math.max(0, Math.round(fw - imageWidth - frame.r));
  if (bottom) next.b = Math.max(0, Math.round(fh - imageHeight - frame.t));
  else next.t = Math.max(0, Math.round(fh - imageHeight - frame.b));

  // 取整后的防御性收紧（浮点边界）
  next.l = Math.min(next.l, bx);
  next.r = Math.min(next.r, bx);
  next.t = Math.min(next.t, by);
  next.b = Math.min(next.b, by);
  return next;
}
