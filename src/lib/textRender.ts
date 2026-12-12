/**
 * 文字渲染（Canvas 2D）：图层合并导出与本地改文字的原位重渲染共用；
 * DOM 预览在 `LayerGroupNode` 里按同一份布局画。
 *
 * 这里只负责「怎么画」，「画在哪、什么样式」全部来自 `textLayout.ts`（纯函数）。
 */

import {
  cssFont,
  type GlyphHeightMeasurer,
  type TextCaps,
  type TextLayout,
  type TextMeasurer,
} from "./textLayout";

let sharedCtx: CanvasRenderingContext2D | null = null;

function ctx2d(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  if (!sharedCtx) sharedCtx = document.createElement("canvas").getContext("2d");
  return sharedCtx;
}

/** 当前渲染环境的能力（决定字间距能不能真的生效） */
export function textCaps(): TextCaps {
  const ctx = ctx2d();
  return { letterSpacing: !!ctx && "letterSpacing" in (ctx as object) };
}

function setLetterSpacing(ctx: CanvasRenderingContext2D, px: number): void {
  const target = ctx as unknown as { letterSpacing?: string };
  if ("letterSpacing" in target) target.letterSpacing = `${px}px`;
}

/**
 * 宽度测量：DOM 预览与 Canvas 导出共用，保证两边算出来的行宽一致。
 *
 * 旧 WebKit（macOS 15.4 以下）没有 `ctx.letterSpacing`，退回逐字测量 + 手工补字间距
 * （会丢字距调整与连字，中文影响很小）。
 */
export function createCanvasMeasurer(): TextMeasurer {
  const caps = textCaps();
  return (text, font, letterSpacing) => {
    const ctx = ctx2d();
    if (!ctx || !text) return 0;
    ctx.font = font;
    if (caps.letterSpacing) {
      setLetterSpacing(ctx, letterSpacing);
      const width = ctx.measureText(text).width;
      setLetterSpacing(ctx, 0);
      return width;
    }
    const chars = Array.from(text);
    const glyphs = chars.reduce((sum, ch) => sum + ctx.measureText(ch).width, 0);
    return glyphs + letterSpacing * Math.max(0, chars.length - 1);
  };
}

/**
 * 字形墨迹高度（`actualBoundingBoxAscent + Descent`）：给「字号对齐 OCR 框高」用。
 *
 * 旧环境没有 `actualBoundingBox*` 时返回 0，调用方（`fontSizeForBoxHeight`）会退回经验比例。
 */
export function createGlyphHeightMeasurer(): GlyphHeightMeasurer {
  return (text, font) => {
    const ctx = ctx2d();
    if (!ctx || !text) return 0;
    ctx.font = font;
    const metrics = ctx.measureText(text);
    const ascent = metrics.actualBoundingBoxAscent;
    const descent = metrics.actualBoundingBoxDescent;
    if (typeof ascent !== "number" || typeof descent !== "number") return 0;
    const ink = ascent + descent;
    return Number.isFinite(ink) ? ink : 0;
  };
}

/**
 * 把一份布局画到 Canvas 上。
 *
 * `origin` 是图层框左上角在目标画布里的位置（底图像素）。
 */
export function drawTextLayout(
  ctx: CanvasRenderingContext2D,
  layout: TextLayout,
  origin: { x: number; y: number },
): void {
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";

  for (const line of layout.lines) {
    const centerY = origin.y + (line.box[1] + line.box[3]) / 2;
    for (const seg of line.segments) {
      const { style } = seg;
      ctx.font = cssFont(style);
      ctx.fillStyle = style.color;
      setLetterSpacing(ctx, style.letterSpacing);

      if (style.shadow) {
        // 文字阴影是**内容**而不是主题色：取半透明黑（可被前景色覆盖前先画）
        ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
        ctx.shadowBlur = style.fontSize * 0.12;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = style.fontSize * 0.04;
      }

      const x = origin.x + seg.x;
      ctx.fillText(seg.text, x, centerY);

      ctx.shadowColor = "transparent";
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      setLetterSpacing(ctx, 0);

      // 下划线 / 删除线：按测量宽度画一条线（粗细跟着字号走）
      if (style.underline || style.strikethrough) {
        const thickness = Math.max(1, Math.round(style.fontSize / 14));
        if (style.underline) {
          ctx.fillRect(x, centerY + style.fontSize * 0.38, seg.width, thickness);
        }
        if (style.strikethrough) {
          ctx.fillRect(x, centerY - style.fontSize * 0.1, seg.width, thickness);
        }
      }
    }
  }
}
