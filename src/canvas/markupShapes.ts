/**
 * 标注图元的纯几何（画笔 / 矩形 / 箭头），与 DOM 无关，便于单测。
 */

export interface Point {
  x: number;
  y: number;
}

export interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** 拖拽矩形 → 规范化包围盒（左上 / 右下） */
export function rectBox(from: Point, to: Point): Box {
  return {
    x1: Math.min(from.x, to.x),
    y1: Math.min(from.y, to.y),
    x2: Math.max(from.x, to.x),
    y2: Math.max(from.y, to.y),
  };
}

/** 包围盒是否大到算一次有效框选（太小的当作误触） */
export function isMeaningfulBox(box: Box, min = 6): boolean {
  return box.x2 - box.x1 > min && box.y2 - box.y1 > min;
}

/** 箭头头部两个翼尖的坐标（箭头尖端在 `to`） */
export function arrowHead(from: Point, to: Point, lineWidth: number): [Point, Point] {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const head = Math.max(18, lineWidth * 4);
  return [
    {
      x: to.x - head * Math.cos(angle - Math.PI / 6),
      y: to.y - head * Math.sin(angle - Math.PI / 6),
    },
    {
      x: to.x - head * Math.cos(angle + Math.PI / 6),
      y: to.y - head * Math.sin(angle + Math.PI / 6),
    },
  ];
}

/** `<bbox>l t r b</bbox>`：Seedream 交互编辑的像素坐标写法 */
export function bboxTag(box: Box): string {
  return `<bbox>${Math.round(box.x1)} ${Math.round(box.y1)} ${Math.round(box.x2)} ${Math.round(box.y2)}</bbox>`;
}
