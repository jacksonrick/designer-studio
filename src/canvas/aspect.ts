/**
 * 画幅比例的纯函数（不依赖 React / 画布运行时，便于单测）。
 */

import { ASPECT_OPTIONS } from "./tasks";

/**
 * 把任意宽高比吸附到最接近的常用比例。
 * 用对数距离，避免 16:9 与 3:2 这类相近比例互相误判。
 */
export function snapAspect(width: number, height: number): string {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return "1:1";
  }
  const target = width / height;
  let best = ASPECT_OPTIONS[0] ?? "1:1";
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const option of ASPECT_OPTIONS) {
    const [w, h] = option.split(":").map(Number);
    if (!w || !h) continue;
    const distance = Math.abs(Math.log(w / h / target));
    if (distance < bestDistance) {
      bestDistance = distance;
      best = option;
    }
  }
  return best;
}
