import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  ViewportPortal,
  type OnConnectEnd,
} from "@xyflow/react";
import { ConnectMenu } from "./ConnectMenu";
import { CanvasContextMenu } from "./CanvasContextMenu";
import { CanvasControls } from "./CanvasControls";
import { LayerPanel } from "./LayerPanel";
import { MaskPainter } from "./MaskPainter";
import { OutpaintDialog } from "./OutpaintDialog";
import { SketchEditor } from "./sketch/SketchEditor";
import { ChatPanel } from "../chat/ChatPanel";
import { TextReplacePanel } from "./TextReplacePanel";
import { nodeTypes } from "./nodeTypes";
import { importImageFiles } from "./importFiles";
import { NO_IMAGE_REASON, nextTaskTitle, nodeHasImage } from "./tasks";
import { readLocalImages, useNativeFileDrop, type NativeDropPoint } from "../lib/nativeFileDrop";
import { contentKeyOf, useCanvasStore } from "../store/canvas";
import { useChatStore } from "../store/chat";
import { useLayerEditorStore } from "./layerStore";
import { useProjectStore } from "../store/projects";
import { useSettingsStore } from "../store/settings";

interface MenuState {
  x: number;
  y: number;
  sourceId: string;
  sourceType: "image" | "text";
  flowPos: { x: number; y: number };
}

/** 右键菜单：屏幕坐标 + 画布坐标（节点落在鼠标位置） */
interface ContextMenuState {
  x: number;
  y: number;
  flowPos: { x: number; y: number };
}

function CanvasInner() {
  const nodes = useCanvasStore((s) => s.nodes);
  const edges = useCanvasStore((s) => s.edges);
  const onNodesChange = useCanvasStore((s) => s.onNodesChange);
  const onEdgesChange = useCanvasStore((s) => s.onEdgesChange);
  const onConnect = useCanvasStore((s) => s.onConnect);
  const pushHistory = useCanvasStore((s) => s.pushHistory);
  const setViewport = useCanvasStore((s) => s.setViewport);
  const viewport = useCanvasStore((s) => s.viewport);
  const projectId = useProjectStore((s) => s.currentId);
  const scheduleSave = useProjectStore((s) => s.scheduleSave);
  const panMode = useSettingsStore((s) => s.panMode);
  /** Agent 浮窗显隐跟项目画布走（存项目 chat JSON） */
  const chatOpen = useChatStore((s) => s.open);

  const { screenToFlowPosition } = useReactFlow();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  /** 右键按下位置：右键拖动是平移画布，拖过了就不弹菜单 */
  const rightDown = useRef<{ x: number; y: number } | null>(null);
  const guides = useCanvasStore((s) => s.guides);

  // 撤销 / 重做快捷键（⌘Z / ⌘⇧Z）；Esc 退出图层分离沉浸模式
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        const editor = useLayerEditorStore.getState();
        if (editor.nodeId) {
          e.preventDefault();
          editor.exit();
        }
        return;
      }
      if (!e.metaKey && !e.ctrlKey) return;
      if (e.key.toLowerCase() !== "z") return;
      e.preventDefault();
      if (e.shiftKey) useCanvasStore.getState().redo();
      else useCanvasStore.getState().undo();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // 沉浸模式期间：画布只操作当前节点（「图层分离模式」）
  const layerNodeId = useLayerEditorStore((s) => s.nodeId);

  /**
   * 画布有改动 → 防抖保存到当前项目。
   *
   * 只看**会落库的内容**（位置 / 增删 / 数据 / 连线），并且要真的变了才存：
   * - 打开关闭节点面板（选中态变化）、平移缩放画布（视口变化）都不该触发保存；
   * - 拖动节点途中不存，松手后再存。
   */
  const contentKey = useMemo(() => contentKeyOf(nodes, edges), [nodes, edges]);
  const dragging = useCanvasStore((s) => s.dragging);
  const savedBaseline = useRef<{ projectId: string | null; key: string } | null>(null);
  useEffect(() => {
    const base = savedBaseline.current;
    // 刚打开 / 切项目：把当前内容当基线，不算改动
    if (!base || base.projectId !== projectId) {
      savedBaseline.current = { projectId, key: contentKey };
      return;
    }
    if (base.key === contentKey) return;
    if (dragging) return; // 拖动中先不存，等松手
    savedBaseline.current = { projectId, key: contentKey };
    scheduleSave();
  }, [contentKey, projectId, dragging, scheduleSave]);

  // 双击空白处：放一个空图片节点并选中它（参数面板随即出现在它下方）。
  // 注意：不能用 React Flow 的 onPaneClick —— v13 里它是从 pointerup 触发的，event.detail 恒为 0，
  // 靠 detail >= 2 判断双击永远不成立；这里直接听画布容器的 dblclick，并只认点在空白 pane 上的双击。
  const handleSurfaceDoubleClick = useCallback(
    (event: React.MouseEvent) => {
      if (useLayerEditorStore.getState().nodeId) return;
      const target = event.target as HTMLElement | null;
      // 节点 / 节点标签（双击改名）/ 参数面板上的双击都不算
      if (!target?.classList.contains("react-flow__pane")) return;
      const pos = screenToFlowPosition({ x: event.clientX, y: event.clientY });
      const store = useCanvasStore.getState();
      // 新节点只做一件事：默认是「文生图」（GIF / SVG / 手绘在工具栏的下拉里）
      const id = store.addImageNode({
        title: nextTaskTitle("generate", store.nodes),
        x: pos.x - 120,
        y: pos.y - 100,
        status: "idle",
        toolId: "generate",
      });
      store.selectOnly(id);
    },
    [screenToFlowPosition],
  );

  /** 右键画布空白处：弹出「新建节点」菜单（点在节点 / 面板上不弹） */
  const handleContextMenu = useCallback(
    (event: React.MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.classList.contains("react-flow__pane")) return;
      event.preventDefault();
      // 图层分离沉浸模式期间画布只操作当前节点
      if (useLayerEditorStore.getState().nodeId) return;
      // 右键拖动 = 平移画布：拖过了就别弹菜单
      const down = rightDown.current;
      rightDown.current = null;
      if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4) return;
      setMenu(null);
      setContextMenu({
        x: event.clientX,
        y: event.clientY,
        flowPos: screenToFlowPosition({ x: event.clientX, y: event.clientY }),
      });
    },
    [screenToFlowPosition],
  );

  const handlePointerDown = useCallback((event: React.PointerEvent) => {
    if (event.button === 2) rightDown.current = { x: event.clientX, y: event.clientY };
  }, []);

  const handleConnectEnd: OnConnectEnd = useCallback(
    (event, connectionState) => {
      const state = connectionState as unknown as {
        isValid?: boolean;
        fromNode?: { id: string };
        fromHandle?: { type?: string };
      };
      if (state.isValid) return;
      /**
       * 只有「从右侧 source 手柄拖出去」才代表「以这张图为输入」。
       * 左侧 target 手柄拖到空白是「我要一张图喂给这个节点」，弹同一个菜单会让人以为
       * 又建了一个下游节点（方向正好反了）。
       */
      if (state.fromHandle?.type === "target") return;
      const sourceId = state.fromNode?.id;
      if (!sourceId) return;

      // 图片节点与提示词节点都能拖出菜单（提示词节点只有「生成」组）
      const source = useCanvasStore.getState().nodes.find((n) => n.id === sourceId);
      if (!source || (source.type !== "image" && source.type !== "text")) return;
      // 没有图片的节点不能连出（2026-12-09 用户要求）：不弹菜单，只给一句提示
      if (source.type === "image" && !nodeHasImage(source)) {
        useCanvasStore.getState().showNotice(NO_IMAGE_REASON);
        return;
      }

      const point = "changedTouches" in event ? event.changedTouches[0] : event;
      if (!point) return;
      const x = point.clientX;
      const y = point.clientY;
      setMenu({
        x,
        y,
        sourceId,
        sourceType: source.type,
        flowPos: screenToFlowPosition({ x, y }),
      });
    },
    [screenToFlowPosition],
  );

  /* ---------- 拖动：拖动期间节点不渲染参数面板（跟手）；吸附在 store 里做 ---------- */

  const handleNodeDragStart = useCallback(() => {
    pushHistory();
    useCanvasStore.getState().setDragging(true);
  }, [pushHistory]);

  const handleNodeDragStop = useCallback(() => {
    useCanvasStore.getState().setDragging(false);
    useCanvasStore.getState().clearGuides();
  }, []);

  const zoom = viewport.zoom > 0 ? viewport.zoom : 1;

  /* ---------- 从文件管理器拖入图片文件 → 直接变成图片节点 ---------- */

  const [fileDragging, setFileDragging] = useState(false);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const dragDepth = useRef(0);

  /** 只有拖着「文件」时才接管；画布内部与文本选择拖放一律不拦截 */
  const isFileDrag = (event: React.DragEvent) =>
    Array.from(event.dataTransfer?.types ?? []).includes("Files");

  const handleDragEnter = useCallback((event: React.DragEvent) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth.current += 1;
    setFileDragging(true);
  }, []);

  const handleDragOver = useCallback((event: React.DragEvent) => {
    if (!isFileDrag(event)) return;
    // 必须 preventDefault，否则浏览器 / WebView 会直接把文件当页面打开
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, []);

  const handleDragLeave = useCallback((event: React.DragEvent) => {
    if (!isFileDrag(event)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setFileDragging(false);
  }, []);

  const handleFileDrop = useCallback(
    async (event: React.DragEvent) => {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      dragDepth.current = 0;
      setFileDragging(false);
      // 图层分离沉浸模式期间画布只操作当前节点，不接收导入
      if (useLayerEditorStore.getState().nodeId) return;

      const files = Array.from(event.dataTransfer.files ?? []);
      if (files.length === 0) return;

      const origin = screenToFlowPosition({ x: event.clientX, y: event.clientY });
      const result = await importImageFiles(files, origin);
      if (result.error) {
        setImportNotice(
          result.imported > 0
            ? `已导入 ${result.imported} 张，另有失败：${result.error}`
            : `导入失败：${result.error}`,
        );
      } else if (result.imported > 0) {
        setImportNotice(
          result.skipped > 0
            ? `已导入 ${result.imported} 张图片（忽略 ${result.skipped} 个非图片文件）`
            : `已导入 ${result.imported} 张图片`,
        );
      }
    },
    [screenToFlowPosition],
  );

  /** 画布容器：原生拖放没有 DOM 事件，用它判断落点是否在画布内 */
  const surfaceRef = useRef<HTMLDivElement>(null);

  const pointInCanvas = useCallback((point: NativeDropPoint) => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect) return false;
    return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
  }, []);

  /** 桌面端：原生拖放事件 → 按路径读图片 → 落到鼠标位置 */
  useNativeFileDrop({
    onEnter: () => setFileDragging(true),
    onOver: (point) => setFileDragging(pointInCanvas(point)),
    onLeave: () => setFileDragging(false),
    onDrop: (paths, point) => {
      setFileDragging(false);
      if (useLayerEditorStore.getState().nodeId) return;
      if (!pointInCanvas(point)) return;
      void (async () => {
        try {
          const local = await readLocalImages(paths);
          if (local.files.length === 0) {
            setImportNotice(
              local.errors.length > 0
                ? `导入失败：${local.errors.join("；")}`
                : "只支持图片文件（PNG / JPG / WebP / GIF / SVG 等）",
            );
            return;
          }
          const origin = screenToFlowPosition({ x: point.x, y: point.y });
          const result = await importImageFiles(local.files, origin);
          const tail = [
            result.error ? `失败：${result.error}` : "",
            local.errors.length > 0 ? local.errors.join("；") : "",
          ]
            .filter(Boolean)
            .join("；");
          setImportNotice(
            `已导入 ${result.imported} 张图片${local.skipped > 0 ? `（跳过 ${local.skipped} 个非图片 / 无法读取的条目）` : ""}${tail ? ` · ${tail}` : ""}`,
          );
        } catch (e) {
          setImportNotice(`导入失败：${e instanceof Error ? e.message : String(e)}`);
        }
      })();
    },
  });

  useEffect(() => {
    if (!importNotice) return;
    const timer = window.setTimeout(() => setImportNotice(null), 3200);
    return () => window.clearTimeout(timer);
  }, [importNotice]);

  // 连线被规则拒绝时的提示（只有「参考生图」可以多对一等）
  const notice = useCanvasStore((s) => s.notice);
  const clearNotice = useCanvasStore((s) => s.clearNotice);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => clearNotice(), 3600);
    return () => window.clearTimeout(timer);
  }, [notice, clearNotice]);

  return (
    <div
      ref={surfaceRef}
      className="canvas-surface relative h-full w-full rounded-[16px]"
      data-role="canvas-surface"
      onDoubleClick={handleSurfaceDoubleClick}
      onContextMenu={handleContextMenu}
      onPointerDown={handlePointerDown}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={(e) => void handleFileDrop(e)}
    >
      <ReactFlow
        key={projectId ?? "empty"}
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onConnectEnd={handleConnectEnd}
        onNodeDragStart={handleNodeDragStart}
        onNodeDragStop={handleNodeDragStop}
        onMoveEnd={(_, v) => setViewport({ x: v.x, y: v.y, zoom: v.zoom })}
        defaultViewport={viewport}
        minZoom={0.1}
        maxZoom={4}
        /* 触控板（设计师主力设备）：双指滑动 = 平移画布，双指捏合 = 缩放。
           React Flow 无法从 wheel 事件区分「触控板双指」与「鼠标滚轮」，
           所以用官方推荐的触控板方案：panOnScroll + zoomOnPinch + 关闭 zoomOnScroll。
           鼠标用户：按住 Control 滚轮缩放，或用左下角的 +/-。 */
        panOnScroll
        zoomOnPinch
        zoomOnScroll={false}
        zoomActivationKeyCode="Control"
        /* 双击空白处是「放一个空图片节点」（handleSurfaceDoubleClick），不能再顺带放大画布 */
        zoomOnDoubleClick={false}
        /* 移动模式：左键框选，中键/右键平移，按住空格左键平移；
           抓手模式：左键直接平移画布 */
        selectionOnDrag={panMode === "move"}
        panOnDrag={panMode === "hand" ? true : [1, 2]}
        panActivationKeyCode="Space"
        deleteKeyCode={layerNodeId ? null : ["Backspace", "Delete"]}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="var(--canvas-grid)" />
        <CanvasControls />
        {nodes.length > 0 && (
          <MiniMap
            pannable
            zoomable
            position="bottom-left"
            // 放左下角、控件上方：右下角被 Agent 浮窗占着
            style={{ width: 166, height: 112, marginBottom: 52, left: 10, borderRadius: 8, overflow: "hidden" }}
            maskColor="color-mix(in srgb, var(--background) 60%, transparent)"
          />
        )}

        {/* 对齐参考线：画在视口坐标系里，跟着画布一起缩放平移 */}
        {guides.length > 0 && (
          <ViewportPortal>
            {guides.map((g, i) =>
              g.orientation === "v" ? (
                <div
                  key={`v-${i}`}
                  data-role="align-guide"
                  style={{
                    position: "absolute",
                    left: g.pos,
                    top: g.from,
                    width: 1 / zoom,
                    height: Math.max(1, g.to - g.from),
                    background: "var(--canvas-selection)",
                    pointerEvents: "none",
                  }}
                />
              ) : (
                <div
                  key={`h-${i}`}
                  data-role="align-guide"
                  style={{
                    position: "absolute",
                    left: g.from,
                    top: g.pos,
                    width: Math.max(1, g.to - g.from),
                    height: 1 / zoom,
                    background: "var(--canvas-selection)",
                    pointerEvents: "none",
                  }}
                />
              ),
            )}
          </ViewportPortal>
        )}
      </ReactFlow>

      {/* 拖着文件进入画布时的落点提示 */}
      {fileDragging && (
        <div
          data-role="canvas-drop-overlay"
          className="pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-[14px]"
          style={{
            border: "1.5px dashed var(--accent)",
            background: "color-mix(in srgb, var(--accent) 12%, transparent)",
          }}
        >
          <span
            className="rounded-[10px] px-3 py-1.5 text-[13px] leading-[18px]"
            style={{ background: "var(--surface-control)", color: "var(--text-primary)" }}
          >
            松开鼠标，导入为图片节点
          </span>
        </div>
      )}

      {importNotice && (
        <div
          data-role="canvas-import-notice"
          role="status"
          className="pointer-events-none absolute top-3 left-1/2 z-40 -translate-x-1/2 rounded-[10px] px-3 py-1.5 text-[12px] leading-[16px]"
          style={{
            background: "var(--surface-control)",
            border: "0.5px solid var(--border-strong)",
            color: "var(--text-primary)",
            boxShadow: "var(--shadow-modal)",
          }}
        >
          {importNotice}
        </div>
      )}

      {notice && (
        <div
          data-role="canvas-notice"
          role="status"
          className="pointer-events-none absolute bottom-4 left-1/2 z-40 -translate-x-1/2 rounded-[10px] px-3 py-1.5 text-[12px] leading-[16px]"
          style={{
            background: "var(--surface-control)",
            border: "0.5px solid var(--border-strong)",
            color: "var(--text-primary)",
            boxShadow: "var(--shadow-modal)",
          }}
        >
          {notice}
        </div>
      )}

      {nodes.length === 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="flex max-w-[420px] flex-col items-center gap-1 text-center">
            <span className="text-[15px] leading-[20px] font-medium">空白画布</span>
            <span className="text-[13px] leading-[18px]" style={{ color: "var(--text-tertiary)" }}>
              点右上角「图片节点」、双击空白处或右键空白处新建节点；想改图，从节点右侧的 + 拖出去选任务。
            </span>
          </div>
        </div>
      )}

      {menu && (
        <ConnectMenu
          x={menu.x}
          y={menu.y}
          sourceId={menu.sourceId}
          sourceType={menu.sourceType}
          flowPos={menu.flowPos}
          onClose={() => setMenu(null)}
        />
      )}

      {contextMenu && (
        <CanvasContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          flowPos={contextMenu.flowPos}
          onClose={() => setContextMenu(null)}
        />
      )}

      <MaskPainter />
      <OutpaintDialog />
      <SketchEditor />
      <TextReplacePanel />
      <LayerPanel />

      {/* Agent 浮窗：悬浮在画布上（节点参数面板会主动避开它）；隐藏时在画布右上角留入口按钮 */}
      {chatOpen && <ChatPanel />}
    </div>
  );
}

export function CanvasView() {
  return (
    <ReactFlowProvider>
      <CanvasInner />
    </ReactFlowProvider>
  );
}
