/**
 * 手绘参考图的文档模型与纯函数（与 DOM 无关，便于单测）。
 *
 * 文档是一份**矢量图元列表**（按绘制顺序）：画笔 / 涂鸦笔画、图形、文字，以及「像素擦除」笔画。
 * - 画笔 / 涂鸦 / 橡皮：折线点集；橡皮用 destination-out 擦掉已有像素；
 * - 图形（线 / 箭头 / 矩形 / 圆 / 三角 / 菱形 / 星 / 心）：拖拽出的包围盒 + 描边；
 * - 文字：左上角坐标 + 字号（w / h 在提交时用 measureText 量好存下来，命中与缩放不依赖 canvas）。
 *
 * 图形与文字是「对象」：可点选、移动、缩放、改色、删除；笔画不是对象，只能擦除或撤销。
 * 导出时先在透明画布上按顺序重放（擦除生效），再铺白底合成 PNG。
 */

export interface SketchPoint {
  x: number;
  y: number;
}

export interface SketchBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export type SketchShapeKind =
  | "line"
  | "arrow"
  | "rect"
  | "ellipse"
  | "triangle"
  | "diamond"
  | "star"
  | "heart";

export interface SketchStroke {
  id: string;
  kind: "stroke";
  /** 画笔（raw）与涂鸦（smooth）用同一个结构，区别在渲染时的平滑 */
  smooth: boolean;
  points: SketchPoint[];
  color: string;
  width: number;
}

export interface SketchErase {
  id: string;
  kind: "erase";
  points: SketchPoint[];
  width: number;
}

export interface SketchShape {
  id: string;
  kind: "shape";
  shape: SketchShapeKind;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  width: number;
}

export interface SketchText {
  id: string;
  kind: "text";
  x: number;
  y: number;
  text: string;
  color: string;
  size: number;
  /** 量好的宽高（提交时写入） */
  w: number;
  h: number;
}

export type SketchItem = SketchStroke | SketchErase | SketchShape | SketchText;

export interface SketchDoc {
  /** 画布像素尺寸（长边默认 1024） */
  w: number;
  h: number;
  /** 画布比例（写回节点用），如 "1:1" */
  aspect: string;
  items: SketchItem[];
}

/** 画布长边像素：参考图够用，也不至于让节点数据过大 */
export const SKETCH_LONG_EDGE = 1024;

/** 可选比例（与画布能力表一致） */
export const SKETCH_ASPECTS = ["1:1", "9:16", "16:9", "3:4", "4:3", "3:2", "2:3", "21:9"];

/** 调色板（数据，不是主题色）：彩虹 / 白 / 灰 / 棕 / 红 / 橙 / 黄 / 绿 / 青绿 / 天蓝 / 蓝 / 紫 / 品红 */
export const SKETCH_COLORS = [
  "#000000",
  "#ffffff",
  "#8e8e93",
  "#8b5a2b",
  "#ff3b30",
  "#ff9500",
  "#ffcc00",
  "#34c759",
  "#30b0c7",
  "#32ade6",
  "#0a84ff",
  "#5e5ce6",
  "#bf5af2",
  "#ff2d55",
] as const;

/** 导出 PNG 的底色：白底参考图对模型最稳，不会把深色背景当成画面内容 */
export const SKETCH_EXPORT_BACKGROUND = "#ffffff";

/** 笔触粗细范围（像素，画布坐标系） */
export const SKETCH_WIDTH_MIN = 2;
export const SKETCH_WIDTH_MAX = 40;
export const SKETCH_WIDTH_DEFAULT = 6;

/** 文字字号 = 笔触粗细的倍数 */
export const SKETCH_TEXT_SCALE = 4;

export const SKETCH_FONT =
  '-apple-system, "PingFang SC", "Helvetica Neue", "Noto Sans CJK SC", Arial, sans-serif';

/* ============================================================
   画布尺寸
   ============================================================ */

export function docSizeForAspect(
  aspect: string,
  longEdge: number = SKETCH_LONG_EDGE,
): { w: number; h: number } {
  const [aw, ah] = aspect.split(":").map(Number);
  const ratio = aw && ah ? aw / ah : 1;
  const round = (v: number) => Math.max(16, Math.round(v));
  return ratio >= 1
    ? { w: round(longEdge), h: round(longEdge / ratio) }
    : { w: round(longEdge * ratio), h: round(longEdge) };
}

export function createDoc(aspect: string = "1:1", longEdge: number = SKETCH_LONG_EDGE): SketchDoc {
  const safe = SKETCH_ASPECTS.includes(aspect) ? aspect : "1:1";
  const { w, h } = docSizeForAspect(safe, longEdge);
  return { w, h, aspect: safe, items: [] };
}

export function cloneDoc(doc: SketchDoc): SketchDoc {
  return {
    w: doc.w,
    h: doc.h,
    aspect: doc.aspect,
    items: doc.items.map((item) =>
      item.kind === "stroke" || item.kind === "erase"
        ? { ...item, points: item.points.map((p) => ({ x: p.x, y: p.y })) }
        : { ...item },
    ),
  };
}

export function isDocEmpty(doc: SketchDoc): boolean {
  return doc.items.length === 0;
}

/** 文档是否合法（载入旧项目时兜底，避免坏数据让编辑器崩） */
export function isValidDoc(value: unknown): value is SketchDoc {
  if (!value || typeof value !== "object") return false;
  const doc = value as Partial<SketchDoc>;
  if (typeof doc.w !== "number" || typeof doc.h !== "number") return false;
  if (!Array.isArray(doc.items)) return false;
  return doc.items.every((item) => {
    if (!item || typeof item !== "object") return false;
    if (item.kind === "stroke" || item.kind === "erase") return Array.isArray(item.points);
    if (item.kind === "shape") return typeof item.x1 === "number" && typeof item.x2 === "number";
    if (item.kind === "text") return typeof item.text === "string" && typeof item.x === "number";
    return false;
  });
}

/* ============================================================
   几何
   ============================================================ */

export function normalizeBox(x1: number, y1: number, x2: number, y2: number): SketchBox {
  return { x1: Math.min(x1, x2), y1: Math.min(y1, y2), x2: Math.max(x1, x2), y2: Math.max(y1, y2) };
}

export function boxWidth(box: SketchBox): number {
  return box.x2 - box.x1;
}

export function boxHeight(box: SketchBox): number {
  return box.y2 - box.y1;
}

export function pointInBox(p: SketchPoint, box: SketchBox, pad = 0): boolean {
  return (
    p.x >= box.x1 - pad && p.x <= box.x2 + pad && p.y >= box.y1 - pad && p.y <= box.y2 + pad
  );
}

/** 点到线段的距离 */
export function distanceToSegment(p: SketchPoint, a: SketchPoint, b: SketchPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-9) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function distanceToPolyline(p: SketchPoint, points: SketchPoint[]): number {
  if (points.length === 0) return Infinity;
  if (points.length === 1) return Math.hypot(p.x - points[0]!.x, p.y - points[0]!.y);
  let best = Infinity;
  for (let i = 1; i < points.length; i += 1) {
    best = Math.min(best, distanceToSegment(p, points[i - 1]!, points[i]!));
  }
  return best;
}

/** 图元包围盒（已含笔触粗细的外扩） */
export function itemBounds(item: SketchItem): SketchBox {
  if (item.kind === "text") {
    return { x1: item.x, y1: item.y, x2: item.x + item.w, y2: item.y + item.h };
  }
  if (item.kind === "shape") {
    const box = normalizeBox(item.x1, item.y1, item.x2, item.y2);
    const pad = item.width / 2;
    return { x1: box.x1 - pad, y1: box.y1 - pad, x2: box.x2 + pad, y2: box.y2 + pad };
  }
  if (item.points.length === 0) return { x1: 0, y1: 0, x2: 0, y2: 0 };
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const p of item.points) {
    x1 = Math.min(x1, p.x);
    y1 = Math.min(y1, p.y);
    x2 = Math.max(x2, p.x);
    y2 = Math.max(y2, p.y);
  }
  const pad = item.width / 2;
  return { x1: x1 - pad, y1: y1 - pad, x2: x2 + pad, y2: y2 + pad };
}

/** 可选中的对象（图形 / 文字）；笔画与擦除不是对象 */
export function isSelectable(item: SketchItem): item is SketchShape | SketchText {
  return item.kind === "shape" || item.kind === "text";
}

export function hitItem(item: SketchItem, p: SketchPoint, tolerance = 8): boolean {
  if (item.kind === "erase") return false;
  if (item.kind === "text") return pointInBox(p, itemBounds(item), tolerance / 2);
  if (item.kind === "stroke") {
    return distanceToPolyline(p, item.points) <= Math.max(tolerance, item.width / 2 + 2);
  }
  // 图形：线 / 箭头按线段命中，其余按包围盒命中
  if (item.shape === "line" || item.shape === "arrow") {
    return (
      distanceToSegment(p, { x: item.x1, y: item.y1 }, { x: item.x2, y: item.y2 }) <=
      Math.max(tolerance, item.width / 2 + 2)
    );
  }
  return pointInBox(p, normalizeBox(item.x1, item.y1, item.x2, item.y2), Math.max(tolerance, item.width / 2));
}

/** 命中最上层的可选对象（后画的在上） */
export function hitTest(items: SketchItem[], p: SketchPoint, tolerance = 8): SketchItem | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (isSelectable(item) && hitItem(item, p, tolerance)) return item;
  }
  return null;
}

/* ============================================================
   变换（移动 / 缩放 / 改色）
   ============================================================ */

export function translateItem<T extends SketchItem>(item: T, dx: number, dy: number): T {
  if (item.kind === "text") return { ...item, x: item.x + dx, y: item.y + dy };
  if (item.kind === "shape") {
    return { ...item, x1: item.x1 + dx, y1: item.y1 + dy, x2: item.x2 + dx, y2: item.y2 + dy };
  }
  return { ...item, points: item.points.map((p) => ({ x: p.x + dx, y: p.y + dy })) };
}

/**
 * 把图元从 `from` 包围盒映射到 `to` 包围盒（拖手柄缩放）。
 * 笔触粗细 / 字号按缩放比例的平方根跟随，避免放大后线条显得过细。
 */
export function scaleItem<T extends SketchItem>(item: T, from: SketchBox, to: SketchBox): T {
  const fw = Math.max(boxWidth(from), 1e-6);
  const fh = Math.max(boxHeight(from), 1e-6);
  const sx = boxWidth(to) / fw;
  const sy = boxHeight(to) / fh;
  const mapX = (x: number) => to.x1 + (x - from.x1) * sx;
  const mapY = (y: number) => to.y1 + (y - from.y1) * sy;
  const scale = Math.max(0.2, Math.min(8, Math.sqrt(Math.abs(sx * sy)) || 1));

  if (item.kind === "text") {
    const size = Math.max(8, item.size * scale);
    const w = Math.max(4, item.w * sx);
    const h = Math.max(4, item.h * sy);
    return { ...item, x: mapX(item.x), y: mapY(item.y), size, w, h };
  }
  if (item.kind === "shape") {
    return {
      ...item,
      x1: mapX(item.x1),
      y1: mapY(item.y1),
      x2: mapX(item.x2),
      y2: mapY(item.y2),
      width: Math.max(1, item.width * scale),
    };
  }
  return {
    ...item,
    points: item.points.map((p) => ({ x: mapX(p.x), y: mapY(p.y) })),
    width: Math.max(1, item.width * scale),
  };
}

export function recolorItem<T extends SketchItem>(item: T, color: string): T {
  if (item.kind === "erase") return item;
  return { ...item, color };
}

/** 拖手柄时，按手柄位置把 `from` 变成新的包围盒 */
export type HandleId = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

export const HANDLES: HandleId[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

export function handlePoint(box: SketchBox, handle: HandleId): SketchPoint {
  const cx = (box.x1 + box.x2) / 2;
  const cy = (box.y1 + box.y2) / 2;
  switch (handle) {
    case "nw":
      return { x: box.x1, y: box.y1 };
    case "n":
      return { x: cx, y: box.y1 };
    case "ne":
      return { x: box.x2, y: box.y1 };
    case "e":
      return { x: box.x2, y: cy };
    case "se":
      return { x: box.x2, y: box.y2 };
    case "s":
      return { x: cx, y: box.y2 };
    case "sw":
      return { x: box.x1, y: box.y2 };
    case "w":
      return { x: box.x1, y: cy };
  }
}

/** 拖动某个手柄到 `p`：对侧边保持不动 */
export function resizeBox(box: SketchBox, handle: HandleId, p: SketchPoint): SketchBox {
  let { x1, y1, x2, y2 } = box;
  if (handle.includes("w")) x1 = p.x;
  if (handle.includes("e")) x2 = p.x;
  if (handle.includes("n")) y1 = p.y;
  if (handle.includes("s")) y2 = p.y;
  return normalizeBox(x1, y1, x2, y2);
}

/** 笔画点抽稀：相邻点距离小于 `minDistance` 的丢掉，控制文档体积 */
export function simplifyPoints(points: SketchPoint[], minDistance = 1.5): SketchPoint[] {
  if (points.length <= 2) return points;
  const out: SketchPoint[] = [points[0]!];
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = out[out.length - 1]!;
    const cur = points[i]!;
    if (Math.hypot(cur.x - prev.x, cur.y - prev.y) >= minDistance) out.push(cur);
  }
  out.push(points[points.length - 1]!);
  return out;
}

/* ============================================================
   渲染
   ============================================================ */

function starPoints(box: SketchBox): SketchPoint[] {
  const cx = (box.x1 + box.x2) / 2;
  const cy = (box.y1 + box.y2) / 2;
  const rx = boxWidth(box) / 2;
  const ry = boxHeight(box) / 2;
  const pts: SketchPoint[] = [];
  for (let i = 0; i < 10; i += 1) {
    const r = i % 2 === 0 ? 1 : 0.42;
    const angle = -Math.PI / 2 + (i * Math.PI) / 5;
    pts.push({ x: cx + Math.cos(angle) * rx * r, y: cy + Math.sin(angle) * ry * r });
  }
  return pts;
}

function polygon(ctx: CanvasRenderingContext2D, pts: SketchPoint[]): void {
  if (pts.length === 0) return;
  ctx.moveTo(pts[0]!.x, pts[0]!.y);
  for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i]!.x, pts[i]!.y);
  ctx.closePath();
}

/** 图形路径（只建路径，不描边） */
export function shapePath(ctx: CanvasRenderingContext2D, shape: SketchShape): void {
  const box = normalizeBox(shape.x1, shape.y1, shape.x2, shape.y2);
  const w = boxWidth(box);
  const h = boxHeight(box);
  const cx = (box.x1 + box.x2) / 2;
  const cy = (box.y1 + box.y2) / 2;
  ctx.beginPath();

  switch (shape.shape) {
    case "line":
      ctx.moveTo(shape.x1, shape.y1);
      ctx.lineTo(shape.x2, shape.y2);
      return;
    case "arrow": {
      const from = { x: shape.x1, y: shape.y1 };
      const to = { x: shape.x2, y: shape.y2 };
      const angle = Math.atan2(to.y - from.y, to.x - from.x);
      const head = Math.max(14, shape.width * 3.2);
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.moveTo(to.x - head * Math.cos(angle - Math.PI / 6), to.y - head * Math.sin(angle - Math.PI / 6));
      ctx.lineTo(to.x, to.y);
      ctx.lineTo(to.x - head * Math.cos(angle + Math.PI / 6), to.y - head * Math.sin(angle + Math.PI / 6));
      return;
    }
    case "rect":
      ctx.rect(box.x1, box.y1, w, h);
      return;
    case "ellipse":
      ctx.ellipse(cx, cy, Math.max(w / 2, 0.01), Math.max(h / 2, 0.01), 0, 0, Math.PI * 2);
      return;
    case "triangle":
      polygon(ctx, [
        { x: cx, y: box.y1 },
        { x: box.x2, y: box.y2 },
        { x: box.x1, y: box.y2 },
      ]);
      return;
    case "diamond":
      polygon(ctx, [
        { x: cx, y: box.y1 },
        { x: box.x2, y: cy },
        { x: cx, y: box.y2 },
        { x: box.x1, y: cy },
      ]);
      return;
    case "star":
      polygon(ctx, starPoints(box));
      return;
    case "heart": {
      // 单位方框里的心形贝塞尔，再映射到包围盒
      const px = (u: number) => box.x1 + u * w;
      const py = (v: number) => box.y1 + v * h;
      ctx.moveTo(px(0.5), py(0.28));
      ctx.bezierCurveTo(px(0.5), py(0.1), px(0.18), py(0.0), px(0.08), py(0.24));
      ctx.bezierCurveTo(px(-0.04), py(0.5), px(0.26), py(0.74), px(0.5), py(0.97));
      ctx.bezierCurveTo(px(0.74), py(0.74), px(1.04), py(0.5), px(0.92), py(0.24));
      ctx.bezierCurveTo(px(0.82), py(0.0), px(0.5), py(0.1), px(0.5), py(0.28));
      ctx.closePath();
      return;
    }
  }
}

function strokePath(ctx: CanvasRenderingContext2D, item: SketchStroke | SketchErase): void {
  const pts = item.points;
  if (pts.length === 0) return;
  ctx.beginPath();
  ctx.moveTo(pts[0]!.x, pts[0]!.y);
  if (item.kind === "stroke" && item.smooth && pts.length > 2) {
    // 涂鸦：过中点画二次曲线，线条更顺
    for (let i = 1; i < pts.length - 1; i += 1) {
      const cur = pts[i]!;
      const next = pts[i + 1]!;
      ctx.quadraticCurveTo(cur.x, cur.y, (cur.x + next.x) / 2, (cur.y + next.y) / 2);
    }
    const last = pts[pts.length - 1]!;
    ctx.lineTo(last.x, last.y);
  } else {
    for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i]!.x, pts[i]!.y);
  }
  ctx.stroke();
}

/** 画一个图元（不清理画布） */
export function drawItem(ctx: CanvasRenderingContext2D, item: SketchItem): void {
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (item.kind === "erase") {
    ctx.globalCompositeOperation = "destination-out";
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = item.width;
    strokePath(ctx, item);
    ctx.restore();
    return;
  }

  if (item.kind === "stroke") {
    ctx.strokeStyle = item.color;
    ctx.lineWidth = item.width;
    strokePath(ctx, item);
    ctx.restore();
    return;
  }

  if (item.kind === "shape") {
    ctx.strokeStyle = item.color;
    ctx.lineWidth = item.width;
    shapePath(ctx, item);
    ctx.stroke();
    ctx.restore();
    return;
  }

  ctx.fillStyle = item.color;
  ctx.font = `${item.size}px ${SKETCH_FONT}`;
  ctx.textBaseline = "top";
  ctx.fillText(item.text, item.x, item.y);
  ctx.restore();
}

/** 按顺序重放整份文档（擦除笔画会真的擦掉像素） */
export function renderDoc(ctx: CanvasRenderingContext2D, doc: SketchDoc): void {
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, doc.w, doc.h);
  for (const item of doc.items) drawItem(ctx, item);
  ctx.restore();
}

/** 文字尺寸（画布坐标系） */
export function textSizeForWidth(width: number): number {
  return Math.max(16, Math.round(width * SKETCH_TEXT_SCALE));
}

/** 量文字宽高（提交文字时调用一次，结果存进图元） */
export function measureText(
  ctx: CanvasRenderingContext2D,
  text: string,
  size: number,
): { w: number; h: number } {
  ctx.save();
  ctx.font = `${size}px ${SKETCH_FONT}`;
  const metrics = ctx.measureText(text);
  ctx.restore();
  return { w: Math.max(4, metrics.width), h: Math.max(4, size * 1.2) };
}
