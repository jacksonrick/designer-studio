import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "../components/ui/Tooltip";
import { createFreshNode, FRESH_ITEMS, type TaskMenuItem } from "./taskMenu";
import { SKETCH_TASK_ID } from "./tasks";

/** 右键菜单的顺序：生图在前，提示词放最后 */
const ORDER = ["generate", "gif", "svg", SKETCH_TASK_ID, "text"] as const;

/**
 * 画布右键菜单：在**鼠标位置**新建节点（2026-12-08 用户要求）。
 *
 * 新节点只能「生图」（文生图 / GIF / SVG）或「手绘参考图」，外加提示词节点；
 * 要以某张图为输入，从那个节点右侧的 + 拖线出去（`ConnectMenu`）。
 */
export function CanvasContextMenu({
  x,
  y,
  flowPos,
  onClose,
}: {
  x: number;
  y: number;
  /** 画布坐标：节点落在鼠标位置 */
  flowPos: { x: number; y: number };
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  // 落点修正：菜单贴着光标右下角，但不超出视口
  const [pos, setPos] = useState({ left: x, top: y });

  useEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const left = Math.min(Math.max(margin, x), window.innerWidth - rect.width - margin);
    const top = Math.min(Math.max(margin, y), window.innerHeight - rect.height - margin);
    setPos({ left, top });
  }, [x, y]);

  // Esc 关闭 + 点菜单外关闭（点空白处收起）
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    function onPointerDown(e: PointerEvent) {
      if (menuRef.current?.contains(e.target as Node)) return;
      onClose();
    }
    window.addEventListener("keydown", onKey);
    // 捕获阶段：React Flow 的 pane 会 stopPropagation，这里要更早拿到
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [onClose]);

  const items = ORDER.map((toolId) => FRESH_ITEMS.find((i) => i.toolId === toolId)).filter(
    (i): i is TaskMenuItem => !!i,
  );

  return createPortal(
    <div
      ref={menuRef}
      data-role="canvas-context-menu"
      className="chrome fixed z-[60] flex max-h-[calc(100vh-32px)] w-[200px] flex-col gap-0.5 overflow-y-auto rounded-[14px] border p-1.5"
      style={{
        left: pos.left,
        top: pos.top,
        borderColor: "var(--border-subtle)",
        // 菜单必须不透明：半透明会把下面的画布内容透出来
        background: "var(--surface-raised)",
      }}
      role="menu"
      aria-label="新建节点"
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="px-2 py-1 text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
        新建节点
      </div>

      {items.map((item) => {
        const Icon = item.icon;
        return (
          <Tooltip key={item.key} content={item.hint} placement="right" fullWidth>
            <button
              type="button"
              role="menuitem"
              data-role={`ctx-${item.key}`}
              onClick={() => {
                createFreshNode(item.toolId, flowPos);
                onClose();
              }}
              className="flex w-full items-center gap-2.5 rounded-[8px] px-2 py-1.5 text-left text-[13px] leading-[18px] hover:bg-[var(--surface-control)]"
              style={{ color: "var(--text-primary)" }}
            >
              <Icon size={15} aria-hidden style={{ color: "var(--text-secondary)" }} />
              <span className="flex-1">{item.label}</span>
            </button>
          </Tooltip>
        );
      })}
    </div>,
    document.body,
  );
}
