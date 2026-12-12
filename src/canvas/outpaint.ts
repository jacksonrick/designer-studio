/**
 * 扩图画框的纯函数（不依赖 React / 画布运行时，便于单测）。
 *
 * 画框用**原图像素**表示：四边各自向外扩出多少像素（>= 0）。
 * 目标画幅 = 吸附到最接近的常用比例（原图尺寸 + 四边外扩）。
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
