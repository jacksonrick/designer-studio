/**
 * 本地改文字面板的开合状态（面板本身吸附在节点右侧，见 `TextReplacePanel.tsx`）。
 *
 * 与「改文字」云端重绘并列：这条轨道完全本地 —— OCR 定位文字 → LaMa 擦除 →
 * 按原框位置 / 字号 / 颜色重渲染，**文字以外的像素一个都不动**。
 *
 * `ownerId` = **会话归哪个节点**（点「编辑文字」的那个节点；结果节点会重开它所属的会话）——
 * 一个原图连多个「本地改文字」任务节点时，各有各的会话与落点，互不串（2026-12-09 用户反馈）。
 * `anchorId` = 面板吸附在哪个节点右侧（默认 = 被点击的节点，点哪个就在哪个旁边）。
 */

import { create } from "zustand";

export interface TextReplaceTarget {
  /** 会话拥有者 */
  ownerId: string;
  /** 面板吸附在哪个节点右侧（缺省 = `ownerId`） */
  anchorId?: string;
}

interface TextReplaceState {
  ownerId: string | null;
  anchorId: string | null;
  openTextReplace: (target: TextReplaceTarget) => void;
  closeTextReplace: () => void;
}

export const useTextReplaceStore = create<TextReplaceState>((set) => ({
  ownerId: null,
  anchorId: null,
  openTextReplace: ({ ownerId, anchorId }) => set({ ownerId, anchorId: anchorId ?? ownerId }),
  closeTextReplace: () => set({ ownerId: null, anchorId: null }),
}));
