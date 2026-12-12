/**
 * 手绘编辑器状态：正在哪个节点上手绘参考图。
 *
 * 只有「无图的图片节点」能新建手绘；已经画过草图的节点可以随时回来再编辑。
 * 编辑器是全屏浮层（对标 ChatGPT 手绘），确认后草图变成该节点的图。
 */

import { create } from "zustand";

export interface SketchEditing {
  nodeId: string;
}

export interface SketchState {
  editing: SketchEditing | null;
  openSketch: (nodeId: string) => void;
  closeSketch: () => void;
}

export const useSketchStore = create<SketchState>((set) => ({
  editing: null,
  openSketch: (nodeId) => set({ editing: { nodeId } }),
  closeSketch: () => set({ editing: null }),
}));
