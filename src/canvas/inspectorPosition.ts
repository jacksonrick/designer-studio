/**
 * 参数面板的挂载图层与落点（图片节点与提示词节点共用）。
 *
 * 三条硬规则（用户明确）：
 * 1. 面板**始终在节点正下方**，不做「放不下就翻到上方」的自适应 —— 高度一变就会上下跳；
 * 2. 面板**不跟随画布缩放**（不做反向放大），保持 1:1 的控件尺寸；
 * 3. 面板**不做高度自适应、也不出滚动条**（2026-12-07）：按内容自然全高展开。
 *
 * 图层：渲染在 `.canvas-surface` 里、React Flow 之外（`z-index: 20`），
 * 高于 React Flow 的控件 / 小地图（`.react-flow__panel`，`z-index: 5`），低于 Agent 浮窗（30）。
 */

import { useLayoutEffect, useRef, useState } from "react";
import { useViewport } from "@xyflow/react";

/** 面板与节点之间的间距 */
export const PANEL_GAP = 8;
/** 面板默认宽度（测量前兜底） */
export const PANEL_WIDTH = 440;

export function inspectorLayer(): HTMLElement | null {
  const surface = document.querySelector(".canvas-surface");
  if (!surface) return null;
  let layer = surface.querySelector<HTMLElement>('[data-role="inspector-layer"]');
  if (!layer) {
    layer = document.createElement("div");
    layer.dataset.role = "inspector-layer";
    layer.style.position = "absolute";
    layer.style.inset = "0";
    layer.style.pointerEvents = "none";
    layer.style.zIndex = "20";
    surface.appendChild(layer);
  }
  return layer;
}

export interface InspectorPos {
  /** 相对 `.canvas-surface` 的像素（left 是面板中心线） */
  left: number;
  top: number;
}

/**
 * 计算面板落点。
 *
 * @param nodeId 节点 id（用它的 `[data-role="node-card"]` 量位置）
 * @param layoutKey 影响落点的因素拼成的字符串（面板展开态 / 能力 / 节点位置 / 浮窗显隐…），变了就重新量
 */
export function useInspectorPosition(
  nodeId: string,
  layoutKey: string,
): { pos: InspectorPos | null; panelRef: React.RefObject<HTMLDivElement | null> } {
  const [pos, setPos] = useState<InspectorPos | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  /** 实时视口：平移 / 缩放时面板要跟着节点走 */
  const live = useViewport();

  useLayoutEffect(() => {
    const surface = document.querySelector(".canvas-surface");
    const card = surface?.querySelector(
      `.react-flow__node[data-id="${CSS.escape(nodeId)}"] [data-role="node-card"]`,
    );
    const el = panelRef.current;
    if (!surface || !(card instanceof HTMLElement) || !el) return;

    const measure = () => {
      const sr = surface.getBoundingClientRect();
      const cr = card.getBoundingClientRect();

      // 水平：居中于节点，但不被右侧 Agent 浮窗挡住
      const half = (el.getBoundingClientRect().width || PANEL_WIDTH) / 2;
      const chat = surface.querySelector('[data-role="chat-panel"]');
      const right = chat instanceof HTMLElement ? chat.getBoundingClientRect().left - 8 : sr.right - 8;
      const centerX = cr.left + cr.width / 2;
      const minCenter = sr.left + half + 8;
      const maxCenter = Math.max(minCenter, right - half);
      const clamped = Math.min(Math.max(centerX, minCenter), maxCenter);

      const left = clamped - sr.left;
      const top = cr.bottom - sr.top + PANEL_GAP;
      // 位置没变就别重渲染（ResizeObserver 回调里反复 setState 会抖）
      setPos((prev) =>
        prev && Math.abs(prev.left - left) < 0.5 && Math.abs(prev.top - top) < 0.5
          ? prev
          : { left, top },
      );
    };

    measure();

    // 节点卡片尺寸变了（切比例、换图后按真实比例定高）面板要跟着挪；
    // 面板自身宽度变了也要重算水平避让。原来只靠 layoutKey + 视口，切比例后要拖一下画布才跟上。
    const observer = new ResizeObserver(() => measure());
    observer.observe(card);
    observer.observe(el);
    return () => observer.disconnect();
  }, [nodeId, layoutKey, live.x, live.y, live.zoom]);

  return { pos, panelRef };
}

/** 侧边面板与节点的间距 */
export const SIDE_PANEL_GAP = 12;
/** 侧边面板宽度（测量前兜底） */
export const SIDE_PANEL_WIDTH = 320;
/** 图层面板宽度（2026-12-12 起与「本地改文字」一致：左列 340 实时预览 + 右列图层清单 / 文字属性） */
export const LAYER_PANEL_WIDTH = 760;
/**
 * 侧边面板的最小 / 最大高度（2026-12-09 用户要求：**不做自适应**）。
 * 矮了控件挤成一团、高了挡住画布，所以统一夹在这两个值之间；面板内容超出时内容区自己滚。
 */
export const SIDE_PANEL_MIN_HEIGHT = 280;
export const SIDE_PANEL_MAX_HEIGHT = 640;

export interface SidePanelPos {
  /** 相对 `.canvas-surface` 的像素 */
  left: number;
  top: number;
}

/**
 * 侧边面板落点：**永远贴在被编辑节点的右侧、顶部与节点齐平**，跟随节点移动 / 画布缩放。
 *
 * 2026-12-09 用户要求：**不做自适应** —— 不检测遮挡（不避让 Agent 浮窗）、右侧放不下也**不翻到左侧**、
 * 上下**不夹**；面板宽度由功能自己定（`LAYER_PANEL_WIDTH` / 面板自己的常量），
 * 高度由面板用 `SIDE_PANEL_MIN_HEIGHT` / `SIDE_PANEL_MAX_HEIGHT` 夹住。
 */
export function useSideInspectorPosition(
  nodeId: string,
  layoutKey: string,
): { pos: SidePanelPos | null; panelRef: React.RefObject<HTMLDivElement | null> } {
  const [pos, setPos] = useState<SidePanelPos | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  /** 实时视口：平移 / 缩放时面板要跟着节点走 */
  const live = useViewport();

  useLayoutEffect(() => {
    const surface = document.querySelector(".canvas-surface");
    const card = surface?.querySelector(
      `.react-flow__node[data-id="${CSS.escape(nodeId)}"] [data-role="node-card"]`,
    );
    if (!surface || !(card instanceof HTMLElement)) return;

    const measure = () => {
      const sr = surface.getBoundingClientRect();
      const cr = card.getBoundingClientRect();
      // 贴节点右侧、顶部齐平；不做任何避让 / 翻转 / 夹取
      const left = cr.right - sr.left + SIDE_PANEL_GAP;
      const top = cr.top - sr.top;
      // 位置没变就别重渲染（ResizeObserver 回调里反复 setState 会抖）
      setPos((prev) =>
        prev && Math.abs(prev.left - left) < 0.5 && Math.abs(prev.top - top) < 0.5
          ? prev
          : { left, top },
      );
    };

    measure();
    // 节点卡片尺寸变了（切比例 / 换图后按真实比例定高）面板要跟着挪
    const observer = new ResizeObserver(() => measure());
    observer.observe(card);
    return () => observer.disconnect();
  }, [nodeId, layoutKey, live.x, live.y, live.zoom]);

  return { pos, panelRef };
}
