/**
 * 图层编辑状态（图层组的沉浸编辑）。
 *
 * 「图层分离」入口已移除（2026-12-08 用户要求）：拆分只能从「图层文字分离」任务节点发起，
 * 拆分成功后自动进入这里；面板（`LayerPanel`）贴在被编辑节点右侧。
 * 编辑期间画布只操作当前图层组（Esc 退出）。
 */

import { create } from "zustand";

interface LayerEditorState {
  /** 正在编辑的图层组节点 id */
  nodeId: string | null;
  error: string | null;
  /** 进入图层编辑（拆分完成 / 点「编辑图层」/ 双击图层组卡片） */
  toEditing: (groupNodeId: string) => void;
  exit: () => void;
  setError: (message: string | null) => void;
}

export const useLayerEditorStore = create<LayerEditorState>((set) => ({
  nodeId: null,
  error: null,
  toEditing: (nodeId) => set({ nodeId, error: null }),
  exit: () => set({ nodeId: null, error: null }),
  setError: (error) => set({ error }),
}));
