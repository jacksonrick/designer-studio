/**
 * 本地改文字（轨道 B）的会话数据。
 *
 * **识别只跑一次**：OCR 行框 + 每行的编辑状态存在**会话拥有者**（点「编辑文字」的那个节点）的 `data.textReplace` 里，
 * 随项目持久化 —— 下次打开面板直接用，不再重新识别；已经应用的效果也留在结果节点上，不会「关掉面板就没了」。
 *
 * **一个任务节点一套会话**（2026-12-09 用户反馈「一个原图连了多个本地改文字节点，点一个却在另一个节点打开面板」）：
 * 会话归**被点击的节点**所有，各改各的、互不串；原图节点只提供像素（OCR / 擦除都读它）。
 *
 * 这里只有类型与纯函数；真正跑 OCR / LaMa 的逻辑在 `textReplaceJob.ts`，面板在 `TextReplacePanel.tsx`。
 */

import type { OcrLine } from "../lib/ipc";
import type { TextReplacement } from "../lib/localAi";

/** 一行文字「已应用」的那一版（应用那一刻拍快照；之后再改文案 / 样式就不算已应用，要重新应用） */
export interface TextReplaceApplied {
  text: string;
  color: string;
  fontFamily: string;
  fontSize: number | null;
  fontWeight: number;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  shadow: boolean;
  letterSpacing: number;
}

/** 面板里的一行：OCR 原文 + 用户改的文案 / 样式 + 已应用快照 */
export interface TextReplaceRow {
  /** OCR 行（含框与角度；擦除蒙版与重渲染定位都靠它，用户编辑不会改它） */
  line: OcrLine;
  /** 识别时顺手猜出的文字颜色（只用于显示默认值，不写进 `color`） */
  autoColor?: string;
  text: string;
  /** `""` = 自动识别 */
  color: string;
  /** `""` = 默认字体 */
  fontFamily: string;
  /** `null` = 自动（字形高度对齐 OCR 框高） */
  fontSize: number | null;
  fontWeight: number;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  shadow: boolean;
  /** 字间距（底图像素） */
  letterSpacing: number;
  applied: TextReplaceApplied | null;
}

export interface TextReplaceSession {
  /** 识别时间（毫秒） */
  recognizedAt: number;
  /** 原图节点（OCR / 擦除读它的像素；拥有者是任务节点时指向连线过来的那张原图） */
  sourceId?: string;
  rows: TextReplaceRow[];
  /** 结果落在哪个节点（任务节点 = 它自己；原图节点 = 首次应用时新建的结果节点） */
  targetNodeId?: string;
}

/**
 * 点「编辑文字」时，会话归哪个节点所有。
 *
 * 1. 这个节点是**某个会话的落点**（结果节点）→ 重开那个会话，继续改；
 * 2. 否则会话归**被点击的节点自己**（任务节点 / 原图节点各有一份，互不串）。
 */
export function resolveTextReplaceOwnerId(
  nodes: ReadonlyArray<{ id: string; data: { textReplace?: TextReplaceSession } }>,
  clickedId: string,
): string {
  const owner = nodes.find((n) => n.id !== clickedId && n.data.textReplace?.targetNodeId === clickedId);
  return owner?.id ?? clickedId;
}

/** 每行的初始样式（与「没改过」等价） */
export const DEFAULT_ROW_STYLE = {
  color: "",
  fontFamily: "",
  fontSize: null,
  fontWeight: 400,
  italic: false,
  underline: false,
  strikethrough: false,
  shadow: false,
  letterSpacing: 0,
} as const;

/** 拍一份「当前值」快照（点「应用」时写进 `row.applied`） */
export function snapshotOf(row: TextReplaceRow): TextReplaceApplied {
  return {
    text: row.text,
    color: row.color,
    fontFamily: row.fontFamily,
    fontSize: row.fontSize,
    fontWeight: row.fontWeight,
    italic: row.italic,
    underline: row.underline,
    strikethrough: row.strikethrough,
    shadow: row.shadow,
    letterSpacing: row.letterSpacing,
  };
}

/** 结果节点上是不是就是这一行当前的样子（已应用且之后没再改） */
export function isRowApplied(row: TextReplaceRow): boolean {
  const a = row.applied;
  if (!a) return false;
  return (
    a.text.trim() === row.text.trim() &&
    a.color === row.color &&
    a.fontFamily === row.fontFamily &&
    a.fontSize === row.fontSize &&
    a.fontWeight === row.fontWeight &&
    a.italic === row.italic &&
    a.underline === row.underline &&
    a.strikethrough === row.strikethrough &&
    a.shadow === row.shadow &&
    a.letterSpacing === row.letterSpacing
  );
}

/** 这一行相对原图有没有改动（文案或任一样式）—— 没改动就不该擦除重画 */
export function isRowEdited(row: TextReplaceRow): boolean {
  if (row.text.trim() !== row.line.text.trim()) return true;
  return (
    row.color !== DEFAULT_ROW_STYLE.color ||
    row.fontFamily !== DEFAULT_ROW_STYLE.fontFamily ||
    row.fontSize !== DEFAULT_ROW_STYLE.fontSize ||
    row.fontWeight !== DEFAULT_ROW_STYLE.fontWeight ||
    row.italic ||
    row.underline ||
    row.strikethrough ||
    row.shadow ||
    row.letterSpacing !== DEFAULT_ROW_STYLE.letterSpacing
  );
}

/**
 * **当前值** → 预览请求（面板实时预览用；与 `toReplacement` 的区别：它用现在的值，不是已应用快照）。
 * 没改动 / 文案为空的行返回 `null`。
 */
export function previewReplacement(row: TextReplaceRow): TextReplacement | null {
  const text = row.text.trim();
  if (!text || !isRowEdited(row)) return null;
  return {
    line: row.line,
    text,
    color: row.color.trim() || undefined,
    fontFamily: row.fontFamily || undefined,
    fontSize: row.fontSize ?? undefined,
    fontWeight: row.fontWeight,
    italic: row.italic,
    underline: row.underline,
    strikethrough: row.strikethrough,
    shadow: row.shadow,
    letterSpacing: row.letterSpacing,
  };
}

/**
 * 已应用的行 → 重渲染请求（用**应用时的快照**，所以没点「应用」的改动不会混进结果）。
 * 未应用 / 文案为空的行返回 `null`。
 */
export function toReplacement(row: TextReplaceRow): TextReplacement | null {
  const a = row.applied;
  const text = a?.text.trim() ?? "";
  if (!a || !text) return null;
  return {
    line: row.line,
    text,
    color: a.color.trim() || undefined,
    fontFamily: a.fontFamily || undefined,
    fontSize: a.fontSize ?? undefined,
    fontWeight: a.fontWeight,
    italic: a.italic,
    underline: a.underline,
    strikethrough: a.strikethrough,
    shadow: a.shadow,
    letterSpacing: a.letterSpacing,
  };
}

/** 整个会话里已应用的那些行（结果节点 = 原图 + 这些行的擦除与重渲染） */
export function appliedReplacements(session: TextReplaceSession): TextReplacement[] {
  return session.rows
    .map(toReplacement)
    .filter((r): r is TextReplacement => r !== null);
}
