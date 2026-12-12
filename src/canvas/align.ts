/**
 * 节点自动对齐（拖动时吸附到其它节点的边 / 中心）。
 *
 * 纯函数：给定被拖节点的矩形、其它节点的矩形、吸附阈值（画布坐标），
 * 返回吸附后的位置与要画的参考线。不依赖 React Flow，便于单测。
 */

export interface AlignRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 参考线：orientation=v 是竖线（固定 x），h 是横线（固定 y） */
export interface AlignGuide {
  orientation: "v" | "h";
  /** 线的位置（画布坐标） */
  pos: number;
  /** 线覆盖的范围（画布坐标），用于画线的起止 */
  from: number;
  to: number;
}

export interface SnapResult {
  x: number;
  y: number;
  guides: AlignGuide[];
}

const EMPTY: SnapResult = { x: 0, y: 0, guides: [] };

interface AxisSnap {
  delta: number;
  guide: AlignGuide;
}

/** 一条轴上的三个对齐点：起点 / 中心 / 终点 */
function anchors(rect: AlignRect, axis: "x" | "y"): number[] {
  const start = axis === "x" ? rect.x : rect.y;
  const size = axis === "x" ? rect.w : rect.h;
  return [start, start + size / 2, start + size];
}

function snapAxis(
  moving: AlignRect,
  others: AlignRect[],
  axis: "x" | "y",
  threshold: number,
): AxisSnap | null {
  const mine = anchors(moving, axis);
  let best: AxisSnap | null = null;

  for (const other of others) {
    const theirs = anchors(other, axis);
    for (const m of mine) {
      for (const t of theirs) {
        const delta = t - m;
        if (Math.abs(delta) > threshold) continue;
        if (best && Math.abs(best.delta) <= Math.abs(delta)) continue;

        // 参考线覆盖两个节点在这一轴上的并集
        const from =
          axis === "x"
            ? Math.min(moving.y, other.y)
            : Math.min(moving.x, other.x);
        const to =
          axis === "x"
            ? Math.max(moving.y + moving.h, other.y + other.h)
            : Math.max(moving.x + moving.w, other.x + other.w);

        best = {
          delta,
          guide: { orientation: axis === "x" ? "v" : "h", pos: t, from, to },
        };
      }
    }
  }
  return best;
}

/**
 * 计算吸附后的位置。
 *
 * x / y 两个轴各自独立吸附；某个轴没有命中就保持原值、不画线。
 */
export function snapPosition(
  moving: AlignRect,
  others: AlignRect[],
  threshold: number,
): SnapResult {
  if (others.length === 0 || !(threshold > 0)) {
    return { ...EMPTY, x: moving.x, y: moving.y };
  }

  const guides: AlignGuide[] = [];
  let x = moving.x;
  let y = moving.y;

  const sx = snapAxis(moving, others, "x", threshold);
  if (sx) {
    x += sx.delta;
    guides.push(sx.guide);
  }
  const sy = snapAxis(moving, others, "y", threshold);
  if (sy) {
    y += sy.delta;
    guides.push(sy.guide);
  }

  return { x, y, guides };
}
