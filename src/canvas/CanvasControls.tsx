import { Panel, useReactFlow, useViewport } from "@xyflow/react";
import { Hand, LayoutGrid, Maximize2, MousePointer, ZoomIn, ZoomOut } from "lucide-react";
import { useCanvasStore } from "../store/canvas";
import { useSettingsStore } from "../store/settings";
import { tidyLayout } from "./tidy";
import { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";

const BUTTON =
  "flex h-[28px] w-[28px] items-center justify-center rounded-[8px] hover:bg-[var(--surface-control)]";

function ZoomSelect() {
  const { zoomTo } = useReactFlow();
  const { zoom } = useViewport();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<{ bottom: number; left: number } | null>(null);

  useEffect(() => {
    if (open && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      setAnchor({ bottom: window.innerHeight - rect.top + 4, left: rect.left + rect.width / 2 });
    } else {
      setAnchor(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      if ((e.target as HTMLElement).closest('[data-role="zoom-popover"]')) return;
      if (buttonRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    }
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [open]);

  const percentage = Math.round(zoom * 100);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen(!open)}
        className="flex h-[28px] items-center justify-center rounded-[8px] px-1.5 text-[12px] font-medium leading-none hover:bg-[var(--surface-control)]"
        style={{ color: "var(--text-secondary)", minWidth: "48px" }}
      >
        {percentage}%
      </button>

      {open && anchor && createPortal(
        <div
          data-role="zoom-popover"
          className="fixed z-[1000] flex flex-col rounded-[10px] p-1 shadow-lg"
          style={{
            bottom: anchor.bottom,
            left: anchor.left,
            transform: "translateX(-50%)",
            background: "var(--surface-raised)",
            border: "0.5px solid var(--border-subtle)",
          }}
        >
          {[200, 150, 100, 50].map((level) => (
            <button
              key={level}
              type="button"
              onClick={() => {
                void zoomTo(level / 100, { duration: 200 });
                setOpen(false);
              }}
              className="flex items-center justify-between gap-4 rounded-[6px] px-2 py-1.5 text-[12px] hover:bg-[var(--surface-hover)]"
              style={{ color: percentage === level ? "var(--text-primary)" : "var(--text-secondary)" }}
            >
              <span>{level}%</span>
            </button>
          ))}
        </div>,
        document.body
      )}
    </>
  );
}

/**
 * 左下角画布控件：放大 / 缩小 / 居中 / 整理画布 / 移动↔抓手。
 *
 * - 移动（默认）：左键拖节点、左键框选，中键 / 右键 / 空格+左键 平移；
 * - 抓手：左键直接平移画布（节点多、只想看图时用）。
 */
export function CanvasControls() {
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const panMode = useSettingsStore((s) => s.panMode);
  const setPanMode = useSettingsStore((s) => s.setPanMode);
  const nodes = useCanvasStore((s) => s.nodes);
  const edges = useCanvasStore((s) => s.edges);
  const setNodes = useCanvasStore((s) => s.setNodes);
  const pushHistory = useCanvasStore((s) => s.pushHistory);

  function tidy() {
    if (nodes.length === 0) return;
    const { positions } = tidyLayout(nodes, edges);
    pushHistory();
    setNodes(
      nodes.map((n) => {
        const pos = positions[n.id];
        return pos ? { ...n, position: { x: pos.x, y: pos.y } } : n;
      }),
    );
    void fitView({ padding: 0.2, duration: 240 });
  }

  const color = { color: "var(--text-secondary)" };

  return (
    <Panel position="bottom-left" style={{left: 10, bottom: 10}}>
      <div
        data-role="canvas-controls"
        className="chrome flex items-center gap-0.5 rounded-[10px] p-1"
        role="toolbar"
        aria-label="画布视图"
      >
        <button
          type="button"
          data-role="zoom-out"
          onClick={() => void zoomOut({ duration: 160 })}
          title="缩小"
          aria-label="缩小"
          className={BUTTON}
          style={color}
        >
          <ZoomOut size={15} aria-hidden />
        </button>

        <ZoomSelect />

        <button
          type="button"
          data-role="zoom-in"
          onClick={() => void zoomIn({ duration: 160 })}
          title="放大"
          aria-label="放大"
          className={BUTTON}
          style={color}
        >
          <ZoomIn size={15} aria-hidden />
        </button>
        
        <button
          type="button"
          data-role="fit-view"
          onClick={() => void fitView({ padding: 0.2, duration: 240 })}
          title="居中显示全部节点"
          aria-label="居中"
          className={BUTTON}
          style={color}
        >
          <Maximize2 size={15} aria-hidden />
        </button>

        <span className="mx-0.5 h-4 w-px" style={{ background: "var(--border-subtle)" }} aria-hidden />

        <button
          type="button"
          data-role="tidy"
          onClick={tidy}
          disabled={nodes.length === 0}
          title="整理画布：按连线关系自动排成从左到右的列"
          aria-label="整理画布"
          className={`${BUTTON} disabled:opacity-40`}
          style={color}
        >
          <LayoutGrid size={15} aria-hidden />
        </button>
        <button
          type="button"
          data-role="pan-mode"
          onClick={() => setPanMode(panMode === "hand" ? "move" : "hand")}
          aria-pressed={panMode === "hand"}
          title={panMode === "hand" ? "当前：抓手（左键平移画布）" : "当前：移动（左键拖节点 / 框选）"}
          aria-label={panMode === "hand" ? "切换到移动模式" : "切换到抓手模式"}
          className={BUTTON}
          style={{
            color: panMode === "hand" ? "var(--text-primary)" : "var(--text-secondary)",
            background: panMode === "hand" ? "var(--surface-selected)" : "transparent",
          }}
        >
          {panMode === "hand" ? <Hand size={15} aria-hidden /> : <MousePointer size={15} aria-hidden />}
        </button>
      </div>
    </Panel>
  );
}
