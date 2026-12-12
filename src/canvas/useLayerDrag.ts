/**
 * 图层拖动 / 缩放 / 旋转的跟手逻辑（画布上的图层组与面板左列预览共用）。
 *
 * 换算口径：
 * - `scale`：底图像素 → 舞台屏幕像素（舞台自己的缩放）；
 * - `zoomOf()`：舞台屏幕像素 → 真实屏幕像素的额外倍数（画布上 = 视口 zoom；面板里 = 1）。
 * 拖动 / 缩放 / 旋转都按「起手时的状态 + 增量」算，旋转过的图层也跟手。
 */

import { useEffect, useRef } from "react";
import { useCanvasStore, type StudioLayer } from "../store/canvas";

export type LayerDragMode = "move" | "resize" | "rotate";

interface DragState {
  layerId: string;
  mode: LayerDragMode;
  startX: number;
  startY: number;
  originDx: number;
  originDy: number;
  originScale: number;
  originRotate: number;
  /** 缩放跟手：拖动开始时图层在**屏幕上**的宽度（屏幕像素） */
  originWidthScreen: number;
  /** 缩放跟手：图层是否水平翻转（手柄在左边，方向要取反） */
  flipX: boolean;
  /** 旋转跟手：图层中心（屏幕像素）+ 起手时指针相对中心的角度（弧度） */
  centerX: number;
  centerY: number;
  startAngle: number;
}

export function useLayerDrag(nodeId: string, scale: number, zoomOf: () => number) {
  const updateLayer = useCanvasStore((s) => s.updateLayer);
  const dragRef = useRef<DragState | null>(null);
  const zoomRef = useRef(zoomOf);
  zoomRef.current = zoomOf;

  useEffect(() => {
    function onMove(e: PointerEvent) {
      const drag = dragRef.current;
      if (!drag) return;
      const zoom = zoomRef.current();
      if (drag.mode === "move") {
        // 1:1 跟手：把屏幕位移换算回底图坐标系
        const dx = (e.clientX - drag.startX) / (zoom * scale);
        const dy = (e.clientY - drag.startY) / (zoom * scale);
        updateLayer(nodeId, drag.layerId, {
          dx: Math.round(drag.originDx + dx),
          dy: Math.round(drag.originDy + dy),
        });
      } else if (drag.mode === "resize") {
        // 缩放跟手：手柄在屏幕上位移多少，图层在屏幕上的宽度就变多少（按图层自身朝向投影）
        const rad = (drag.originRotate * Math.PI) / 180;
        const along =
          ((e.clientX - drag.startX) * Math.cos(rad) + (e.clientY - drag.startY) * Math.sin(rad)) *
          (drag.flipX ? -1 : 1);
        const ratio = (drag.originWidthScreen + along) / drag.originWidthScreen;
        const next = Math.max(0.05, Math.min(20, drag.originScale * ratio));
        updateLayer(nodeId, drag.layerId, { scale: Number(next.toFixed(3)) });
      } else {
        // 旋转跟手：绕**图层自己的中心**转，且按起手角度算增量
        const angle = Math.atan2(e.clientY - drag.centerY, e.clientX - drag.centerX);
        const delta = ((angle - drag.startAngle) * 180) / Math.PI;
        const next = (((drag.originRotate + delta) % 360) + 360) % 360;
        updateLayer(nodeId, drag.layerId, { rotate: Math.round(next) });
      }
    }
    function onUp() {
      dragRef.current = null;
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [nodeId, scale, updateLayer]);

  /** 起手：压一次撤销栈并记下起点（`stage` = 舞台元素的屏幕矩形） */
  function begin(
    layer: StudioLayer,
    mode: LayerDragMode,
    e: React.PointerEvent,
    stage: DOMRect | undefined,
  ) {
    useCanvasStore.getState().pushHistory();
    const zoom = zoomRef.current();
    const box = layer.box ?? [0, 0, layer.width ?? 100, layer.height ?? 100];
    const boxWidth = Math.max(1, box[2] - box[0]);
    const boxHeight = Math.max(1, box[3] - box[1]);
    // 图层中心（屏幕像素）：舞台左上角 + 图层在舞台里的位置（已含缩放）
    const centerX =
      (stage?.left ?? 0) + (box[0] + layer.dx + (boxWidth * layer.scale) / 2) * scale * zoom;
    const centerY =
      (stage?.top ?? 0) + (box[1] + layer.dy + (boxHeight * layer.scale) / 2) * scale * zoom;
    dragRef.current = {
      layerId: layer.id,
      mode,
      startX: e.clientX,
      startY: e.clientY,
      originDx: layer.dx,
      originDy: layer.dy,
      originScale: layer.scale,
      originRotate: layer.rotate,
      originWidthScreen: Math.max(8, boxWidth * scale * layer.scale * zoom),
      flipX: layer.flipX,
      centerX,
      centerY,
      startAngle: Math.atan2(e.clientY - centerY, e.clientX - centerX),
    };
  }

  return { begin };
}
