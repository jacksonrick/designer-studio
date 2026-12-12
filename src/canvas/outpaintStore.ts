/**
 * 扩图调整状态：正在弹窗里拖某张图的扩图画框。
 *
 * 和画笔一样**只负责调整**（2026-12-08 用户要求）：面板上点「调整」打开弹窗 → 拖边框 →
 * 点「完成」把画框与目标画幅写进**任务节点**后关窗 → 回面板点「生成」。
 */

import { create } from "zustand";

export interface AdjustingState {
  /** 在哪张图上拖画框（依赖图） */
  sourceNodeId: string;
  /** 画框与 `target_size` 写进哪个任务节点 */
  targetNodeId: string;
}

export interface OutpaintState {
  adjusting: AdjustingState | null;
  openOutpaint: (a: AdjustingState) => void;
  closeOutpaint: () => void;
}

export const useOutpaintStore = create<OutpaintState>((set) => ({
  adjusting: null,
  openOutpaint: (adjusting) => set({ adjusting }),
  closeOutpaint: () => set({ adjusting: null }),
}));
