/**
 * 屏幕坐标 ↔ 画布坐标（不依赖 `useReactFlow`）。
 *
 * 顶栏的工具按钮在 ReactFlowProvider 之外，所以这里直接读：
 * - 画布容器的屏幕矩形（`.react-flow__pane`）
 * - 当前视口变换（store 里的 viewport：translate(x, y) scale(zoom)）
 *
 * 与 React Flow 的 `screenToFlowPosition` 等价：
 * `flow = (screen - paneTopLeft - viewport.xy) / zoom`
 */

import { useCanvasStore, type Viewport } from "../store/canvas";

function paneRect(): DOMRect | null {
  const pane = document.querySelector(".react-flow__pane");
  return pane?.getBoundingClientRect() ?? null;
}

export function screenToFlow(clientX: number, clientY: number): { x: number; y: number } {
  const rect = paneRect();
  const { x, y, zoom } = useCanvasStore.getState().viewport;
  const safeZoom = zoom > 0 ? zoom : 1;
  return {
    x: (clientX - (rect?.left ?? 0) - x) / safeZoom,
    y: (clientY - (rect?.top ?? 0) - y) / safeZoom,
  };
}

/** 当前视口中心（画布坐标）；画布还没挂载时回落到原点 */
export function viewportCenterFlow(): { x: number; y: number } {
  const rect = paneRect();
  if (!rect) return { x: 0, y: 0 };
  return screenToFlow(rect.left + rect.width / 2, rect.top + rect.height / 2);
}

/** 画布坐标 → 屏幕坐标（画对齐参考线、定位浮层用） */
export function flowToScreen(flowX: number, flowY: number): { x: number; y: number } {
  const rect = paneRect();
  const { x, y, zoom } = useCanvasStore.getState().viewport;
  return {
    x: (rect?.left ?? 0) + x + flowX * zoom,
    y: (rect?.top ?? 0) + y + flowY * zoom,
  };
}

export function currentZoom(): number {
  const { zoom } = useCanvasStore.getState().viewport;
  return zoom > 0 ? zoom : 1;
}

/** 视口是否可用（画布已挂载） */
export function isCanvasMounted(): boolean {
  return paneRect() !== null;
}

export type { Viewport };
