/**
 * 画笔状态：正在某张图上涂抹蒙版 / 圈注标注层。
 *
 * 只有「需要先画一笔」的能力（局部编辑 / 圈注 / 智能消除）会打开画笔；
 * **画笔只负责画**（2026-12-08 用户要求）：点「完成」把蒙版 / 标注层存成资产写进**任务节点**的
 * `data.paint` 后关窗，提示词 / 模型 / 参数与真正的「生成」都在节点参数面板里。
 */

import { create } from "zustand";

export interface PaintingState {
  /** 在哪张图上画（依赖图） */
  nodeId: string;
  /** 画完写进哪个任务节点（`data.paint`） */
  targetNodeId: string;
  toolId: string;
  kind: "mask" | "markup";
}

export interface PainterState {
  painting: PaintingState | null;
  openPainter: (p: PaintingState) => void;
  closePainter: () => void;
}

export const usePainterStore = create<PainterState>((set) => ({
  painting: null,
  openPainter: (painting) => set({ painting }),
  closePainter: () => set({ painting: null }),
}));
