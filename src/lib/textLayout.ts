/**
 * 文字排版（纯函数）。
 *
 * **三处共用这一份布局**：图层文字的 DOM 实时预览（`canvas/nodes/LayerGroupNode`）、
 * Canvas 导出（`canvas/layerMerge`）、本地改文字的原位重渲染（`lib/localAi.replaceTextLocally`）——
 * 预览和导出只有渲染方式不同，排版必须同源，否则「预览好看、合并走样」；
 * 本地改文字也必须和图层文字同一套字号 / 字重 / 字间距 / 装饰规则（2026-12-08 AI6-a）。
 *
 * 输入是图层（`textRecognition` 逐行包围盒 + `runs` 样式）与用户编辑（`layer.edited`），
 * 输出是「每一行、每一段的文字 / 样式 / 位置」，全部以**输出底图坐标系**为单位（px）。
 *
 * 约定：
 * - 未编辑（`edited` 为空）→ 返回 `null`：图层保持原位图，像素级保真；
 * - 行框来自 OCR（`lines[].box`，底图绝对坐标）；缺行框时按图层框均分；
 * - 字号默认由行框高度推算（接口不返回字号，`lineHeight × 0.82`）；
 * - 混排：只改样式时保留 `runs` 逐段样式；改了文案则每行拍平成一段（用该行首段样式）。
 */

import type { LayerTextRun, StudioLayer } from "../store/canvas";

export interface TextStyle {
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  color: string;
  /** 字间距（底图像素） */
  letterSpacing: number;
  shadow: boolean;
}

export type TextAlign = "left" | "center" | "right";
/** 文字超出原行框时怎么办：缩字号 / 换行 / 允许溢出 */
export type TextFit = "shrink" | "wrap" | "overflow";

export interface TextSegment {
  text: string;
  style: TextStyle;
  /** 相对图层框左边（底图像素） */
  x: number;
  width: number;
}

export interface TextLine {
  /** 相对图层框的包围盒 `[left, top, right, bottom]` */
  box: [number, number, number, number];
  segments: TextSegment[];
  /** 本行实际文字宽度（含字间距） */
  width: number;
  fontSize: number;
}

export interface TextLayout {
  /** 图层框（底图绝对坐标） */
  box: [number, number, number, number];
  lines: TextLine[];
  align: TextAlign;
}

/** 宽度测量：与渲染端同一种字体度量（DOM 预览与 Canvas 导出都用 Canvas 2D 量） */
export type TextMeasurer = (text: string, cssFont: string, letterSpacing: number) => number;

/** 字形墨迹高度（`actualBoundingBoxAscent + Descent`）测量：给「字号对齐 OCR 框高」用 */
export type GlyphHeightMeasurer = (text: string, cssFont: string) => number;

/** 渲染能力：旧 WebKit 的 Canvas 2D 没有 `letterSpacing` */
export interface TextCaps {
  letterSpacing: boolean;
}

/**
 * 兜底字体栈：先按平台的中文黑体（macOS 苹方 / Windows 微软雅黑 / Linux Noto CJK），
 * 再退到西文与通用 sans-serif（2026-12-09 Windows 适配：原来只有 macOS 的苹方）。
 */
const FALLBACK_STACK =
  '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", "Helvetica Neue", Arial, sans-serif';
/** 字号下限（再小就看不清了） */
export const MIN_FONT_SIZE = 8;
/** 字号上限 */
export const MAX_FONT_SIZE = 2000;
/** 字号与行框高度的经验比例（接口不返回字号） */
const FONT_SIZE_RATIO = 0.82;

/** CSS font 简写：DOM 与 Canvas 都能直接用 */
export function cssFont(style: TextStyle, fontSize = style.fontSize): string {
  const family = style.fontFamily.trim() || "sans-serif";
  const quoted = /[",]/.test(family) ? family : `"${family}"`;
  return `${style.italic ? "italic " : ""}${style.fontWeight} ${fontSize}px ${quoted}, ${FALLBACK_STACK}`;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 字号夹到 [8, 2000]；非有限数按最小字号算（读不到尺寸绝不编一个假字号） */
export function clampFontSize(value: number): number {
  return clampNumber(Number.isFinite(value) ? value : MIN_FONT_SIZE, MIN_FONT_SIZE, MAX_FONT_SIZE);
}

/**
 * 「把族名解析成本机真的能渲染的名字」的解析器（由 `lib/fonts` 注入）。
 *
 * 2026-12-09 用户反馈「选楷体但页面是黑体」：OCR 给的 `similar_font_family` 经常是本机没有的名字
 * （或只有本地化中文名），直接丢给 CSS / Canvas 会**悄悄回退成系统默认字体**。
 * 这里统一过一个解析器：用户编辑 > 本机匹配到的族名 > 默认中文字体，绝不原样用未匹配的名字。
 * `textLayout` 保持纯函数、不依赖 IPC，所以解析器由外部注册。
 */
type FamilyResolver = (name: string | undefined) => string | undefined;
let familyResolver: FamilyResolver | null = null;

export function setFontFamilyResolver(resolver: FamilyResolver | null): void {
  familyResolver = resolver;
}

/** 单段样式：用户编辑 > OCR 段样式 > 默认 */
export function resolveStyle(
  run: LayerTextRun | undefined,
  edited: StudioLayer["edited"] | undefined,
  lineHeight: number,
): TextStyle {
  const ocr = run?.style ?? {};
  const bold =
    edited?.bold !== undefined ? edited.bold : (ocr.bold ?? false);
  return {
    fontFamily:
      familyResolver?.(edited?.fontFamily ?? ocr.similar_font_family) ??
      edited?.fontFamily ??
      ocr.similar_font_family ??
      "sans-serif",
    fontSize: clampNumber(
      Math.round(edited?.fontSize ?? lineHeight * FONT_SIZE_RATIO),
      MIN_FONT_SIZE,
      MAX_FONT_SIZE,
    ),
    fontWeight: clampNumber(
      edited?.fontWeight ?? (bold ? 700 : 400),
      100,
      900,
    ),
    italic: edited?.italic ?? ocr.italic ?? false,
    underline: edited?.underline ?? ocr.underline ?? false,
    strikethrough: edited?.strikethrough ?? ocr.strikethrough ?? false,
    color: edited?.color ?? ocr.foreground_color ?? "#000000",
    letterSpacing: edited?.letterSpacing ?? 0,
    shadow: edited?.shadow ?? ocr.shadow ?? false,
  };
}

/** 这一层是否需要重排（有文字识别 + 用户改过任何一项） */
export function isTextEdited(layer: StudioLayer): boolean {
  const edited = layer.edited;
  if (!layer.textRecognition || !edited) return false;
  return Object.values(edited).some((v) => v !== undefined);
}

/** 按最大宽度把一段文字折行（逐字，兼容中英文混排） */
function wrapText(
  text: string,
  style: TextStyle,
  maxWidth: number,
  measure: TextMeasurer,
): string[] {
  if (!text) return [""];
  const out: string[] = [];
  let current = "";
  for (const ch of Array.from(text)) {
    const next = current + ch;
    if (current && measure(next, cssFont(style), style.letterSpacing) > maxWidth) {
      out.push(current);
      current = ch;
    } else {
      current = next;
    }
  }
  out.push(current);
  return out;
}

function segmentsOf(
  text: string,
  runs: LayerTextRun[],
  edited: StudioLayer["edited"] | undefined,
  lineHeight: number,
  textChanged: boolean,
): { text: string; style: TextStyle }[] {
  if (runs.length === 0) {
    return [{ text, style: resolveStyle(undefined, edited, lineHeight) }];
  }
  if (textChanged) {
    // 文案变了：行内混排失去对应关系 → 拍平成一段，用该行首段样式
    return [{ text, style: resolveStyle(runs[0], edited, lineHeight) }];
  }
  return runs
    .filter((r) => r.text.length > 0)
    .map((r) => ({ text: r.text, style: resolveStyle(r, edited, lineHeight) }));
}

/** 排一行的输入（图层文字的每个视觉行、本地改文字的每一行都用它） */
export interface RowInput {
  /** 这一行的各段（单段也行） */
  segs: { text: string; style: TextStyle }[];
  /** 行框左上角与宽高（与输出同一坐标系） */
  left: number;
  top: number;
  width: number;
  height: number;
  align: TextAlign;
  fit: TextFit;
  measure: TextMeasurer;
}

/**
 * 排一行：量宽 → 溢出处理（缩字号）→ 按对齐算左边界 → 逐段 x。
 *
 * `layoutTextLayer`（图层文字）与 `replaceTextLocally`（本地改文字）共用，保证两处排版行为一致。
 */
export function layoutRow(input: RowInput): TextLine {
  const { segs, align, fit, measure } = input;
  const boxWidth = Math.max(1, input.width);
  const height = Math.max(1, input.height);

  // 行内总宽（各段相加；段内字间距已含在测量里）
  const widths = segs.map((s) => measure(s.text, cssFont(s.style), s.style.letterSpacing));
  let total = widths.reduce((a, b) => a + b, 0);

  // 溢出处理：缩字号（只缩一次，按比例；再小就保底 MIN_FONT_SIZE）
  let scale = 1;
  if (fit === "shrink" && total > boxWidth && total > 0) {
    scale = clampNumber(boxWidth / total, MIN_FONT_SIZE / Math.max(1, segs[0]?.style.fontSize ?? 1), 1);
  }
  const scaled = segs.map((s) => ({
    ...s,
    style: { ...s.style, fontSize: Math.max(MIN_FONT_SIZE, s.style.fontSize * scale) },
  }));
  const scaledWidths = scaled.map((s) => measure(s.text, cssFont(s.style), s.style.letterSpacing));
  total = scaledWidths.reduce((a, b) => a + b, 0);

  const left =
    align === "center"
      ? input.left + (boxWidth - total) / 2
      : align === "right"
        ? input.left + boxWidth - total
        : input.left;

  const segments: TextSegment[] = [];
  let cursor = left;
  scaled.forEach((s, index) => {
    segments.push({ text: s.text, style: s.style, x: cursor, width: scaledWidths[index] ?? 0 });
    cursor += scaledWidths[index] ?? 0;
  });

  return {
    box: [left, input.top, left + total, input.top + height],
    segments,
    width: total,
    fontSize: scaled[0]?.style.fontSize ?? height * FONT_SIZE_RATIO,
  };
}

/**
 * 让**字形墨迹高度**对齐到目标像素高度（OCR 框高 ≠ 字号，换字体后比例还会变）。
 *
 * 先按经验比例估一个字号，再用 `measureText` 的 `actualBoundingBoxAscent + Descent` 迭代修正。
 * `referenceText` 传**原图的识别文字**（而不是用户新写的文案）：OCR 框高反映的是原文的墨迹范围，
 * 用原文在新字体下的墨迹高度去对齐它，换字体后字号才不会忽大忽小。
 *
 * 修正幅度夹在经验值的 0.6–2 倍之间 —— 纯标点 / 极短文案（如「。」）墨迹高度远小于字号，不夹会放大到离谱；
 * 量不到（空文本 / 旧环境没有 `actualBoundingBox*`）时退回经验比例。
 */
export function fontSizeForBoxHeight(
  style: TextStyle,
  referenceText: string,
  boxHeight: number,
  glyphHeight: GlyphHeightMeasurer,
): number {
  const target = Math.max(1, boxHeight);
  const empirical = clampFontSize(target * FONT_SIZE_RATIO);
  if (!referenceText.trim()) return Math.round(empirical);

  const lo = empirical * 0.6;
  const hi = empirical * 2;
  let size = empirical;
  for (let i = 0; i < 4; i += 1) {
    const ink = glyphHeight(referenceText, cssFont(style, size));
    if (!Number.isFinite(ink) || ink <= 0) break;
    const next = clampNumber((size * target) / ink, lo, hi);
    if (Math.abs(next - size) < 0.25) {
      size = next;
      break;
    }
    size = next;
  }
  return Math.round(clampFontSize(size));
}

/**
 * 排版一个文字图层；未编辑 / 不是文字图层时返回 `null`（调用方继续用原位图）。
 */
export function layoutTextLayer(
  layer: StudioLayer,
  base: { width: number; height: number },
  measure: TextMeasurer,
  caps: TextCaps = { letterSpacing: true },
): TextLayout | null {
  if (!isTextEdited(layer)) return null;
  const recognition = layer.textRecognition;
  const edited = layer.edited;
  if (!recognition || !edited) return null;

  /** 旧 WebKit 画不了字间距 → 预览、测量、导出三处一起关掉，保证同源 */
  const withCaps = (style: TextStyle): TextStyle =>
    caps.letterSpacing ? style : { ...style, letterSpacing: 0 };

  const box = layer.box ?? [0, 0, base.width, base.height];
  const boxWidth = Math.max(1, box[2] - box[0]);
  const boxHeight = Math.max(1, box[3] - box[1]);
  const ocrLines = recognition.lines;
  const align: TextAlign = edited.align ?? "left";
  /** 文字超出原框时默认**允许溢出**（2026-12-08 用户要求）：不擅自缩字号 / 换行，改成什么样就是什么样 */
  const fit: TextFit = edited.fit ?? "overflow";

  const textChanged = edited.text !== undefined && edited.text !== recognition.text;
  const lineTexts = textChanged
    ? (edited.text ?? "").split("\n")
    : ocrLines.map((l) => l.runs.map((r) => r.text).join(""));
  const lineCount = Math.max(1, lineTexts.length);

  // 首行行框高度：既用于推字号，也用作「行高」的基准
  const firstBox = ocrLines[0]?.box;
  const firstHeight = firstBox ? Math.max(1, firstBox[3] - firstBox[1]) : boxHeight / lineCount;
  const lineStep =
    edited.lineHeight !== undefined
      ? clampNumber(edited.lineHeight, 0.5, 4) * firstHeight
      : firstHeight;

  const lines: TextLine[] = [];
  /** 视觉行序号（折行会产生额外的行） */
  let globalRow = 0;
  /** 显式设了行高 → 所有视觉行从首行顶部起等距排；没设 → 各行保持 OCR 原框 */
  const uniform = edited.lineHeight !== undefined;
  const firstTop = firstBox ? firstBox[1] - box[1] : 0;

  for (let i = 0; i < lineCount; i += 1) {
    const lineBox = ocrLines[i]?.box;
    const ocrLeft = lineBox ? lineBox[0] - box[0] : 0;
    const ocrTop = lineBox ? lineBox[1] - box[1] : (boxHeight / lineCount) * i;
    const ocrWidth = lineBox ? Math.max(1, lineBox[2] - lineBox[0]) : boxWidth;
    const ocrHeight = lineBox ? Math.max(1, lineBox[3] - lineBox[1]) : boxHeight / lineCount;

    const parts = segmentsOf(
      lineTexts[i] ?? "",
      ocrLines[i]?.runs ?? [],
      edited,
      ocrHeight,
      textChanged,
    ).map((p) => ({ ...p, style: withCaps(p.style) }));

    // 折行：每段各自折，折出来的视觉行按行高顺延
    const visual: { text: string; style: TextStyle }[][] = [[]];
    if (fit === "wrap") {
      for (const part of parts) {
        const pieces = wrapText(part.text, part.style, ocrWidth, measure);
        pieces.forEach((piece, index) => {
          if (index === 0) visual[visual.length - 1]!.push({ text: piece, style: part.style });
          else visual.push([{ text: piece, style: part.style }]);
        });
      }
    } else {
      visual[0] = parts;
    }

    for (let row = 0; row < visual.length; row += 1) {
      const top = uniform ? firstTop + globalRow * lineStep : ocrTop + row * ocrHeight;
      lines.push(
        layoutRow({
          segs: visual[row]!,
          left: ocrLeft,
          top,
          width: ocrWidth,
          height: ocrHeight,
          align,
          fit,
          measure,
        }),
      );
      globalRow += 1;
    }
  }

  return { box, lines, align };
}
