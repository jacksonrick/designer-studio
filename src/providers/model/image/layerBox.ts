/**
 * 图层边界框的坐标归一化。
 *
 * Seedream 的 `bounding_box` 有两种形态（见 `types.ts`）：
 * - `absolute`：**底图像素**坐标 —— 下游（图层组定位 / 合并 / 文字排版）全部按这个用；
 * - `normalized`：`[0,1000]` 的相对坐标。
 *
 * 原来的 `box: absolute ?? normalized` 把归一化值直接当像素写进画布：
 * 1000 被当成 1000px，一张 2048 宽的图上整组图层会挤到左上角一小块、大小也全错。
 * 这里在**进画布之前**统一换成像素，下游一行都不用改。
 *
 * 纯函数，不依赖 store / DOM，方便单测。
 */

import type { LayerBoundingBox, TextRecognition } from "./types";

export type Box4 = [number, number, number, number];

function isBox4(value: unknown): value is Box4 {
  if (!Array.isArray(value) || value.length !== 4) return false;
  return value.every((n) => typeof n === "number" && Number.isFinite(n));
}

/** 框要「有面积」：右下必须大于左上（反了 / 零面积都当没有） */
function hasArea(box: Box4): boolean {
  return box[2] > box[0] && box[3] > box[1];
}

/** 归一化 `[0,1000]` → 底图像素 */
export function normalizedToPixels(box: Box4, width: number, height: number): Box4 {
  return [
    (box[0] / 1000) * width,
    (box[1] / 1000) * height,
    (box[2] / 1000) * width,
    (box[3] / 1000) * height,
  ];
}

/**
 * 统一成「底图像素坐标」。
 *
 * - 有 `absolute` 就用它（模型声明的语义就是像素，不再猜）；
 * - 只有 `normalized` 时按底图宽高换算；**读不到尺寸就返回 undefined**，
 *   让下游退回图层自身的 width/height —— 绝不把 0–1000 的相对值当像素用。
 */
export function resolveLayerBox(
  box: LayerBoundingBox | undefined,
  width: number,
  height: number,
): Box4 | undefined {
  if (!box) return undefined;

  if (isBox4(box.absolute) && hasArea(box.absolute)) return box.absolute;

  if (isBox4(box.normalized) && hasArea(box.normalized) && width > 0 && height > 0) {
    const scaled = normalizedToPixels(box.normalized, width, height);
    return hasArea(scaled) ? scaled : undefined;
  }

  return undefined;
}

/**
 * 富文本 OCR 的行框同样可能是归一化的：一起换成像素，
 * 否则「双击图层改字」的初始位置会全跑到左上角。
 */
export function absolutizeTextRecognition(
  recognition: TextRecognition | undefined,
  width: number,
  height: number,
): TextRecognition | undefined {
  if (!recognition) return recognition;
  return {
    ...recognition,
    lines: recognition.lines.map((line) => {
      const box = resolveLayerBox(line.bounding_box, width, height);
      return box ? { ...line, bounding_box: { absolute: box } } : line;
    }),
  };
}
