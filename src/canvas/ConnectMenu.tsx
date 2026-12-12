import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "../components/ui/Tooltip";
import { INPUT_ITEMS, PROMPT_ITEMS, pickTask, type TaskMenuItem } from "./taskMenu";
import { taskOf } from "./tasks";

/**
 * 「引用该节点生成」菜单：从节点右侧 `+` 手柄拖线到空白处弹出。
 *
 * 交互样式（标题 + 图标列表 + 分组），**内容是我们自己的任务**——内容与落点逻辑在 `taskMenu.ts`，
 * 与节点工具栏的快捷操作共用一份。点空白处 / 按 Esc 关闭。
 */
export function ConnectMenu({
  x,
  y,
  sourceId,
  sourceType,
  flowPos,
  onClose,
}: {
  x: number;
  y: number;
  sourceId: string;
  /** 来源节点类型：提示词节点没有画面，只能「新节点」 */
  sourceType: "image" | "text";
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

  function pick(item: TaskMenuItem) {
    pickTask({ sourceId, sourceType, toolId: item.toolId, flowPos });
    onClose();
  }

  return createPortal(
    <div
      ref={menuRef}
      className="chrome fixed z-[60] flex max-h-[calc(100vh-32px)] w-[220px] flex-col gap-0.5 overflow-y-auto rounded-[14px] border p-1.5"
      style={{
        left: pos.left,
        top: pos.top,
        borderColor: "var(--border-subtle)",
        // 菜单必须不透明：半透明会把下面的 Agent 面板文字透出来
        background: "var(--surface-raised)",
      }}
      role="menu"
      aria-label="引用该节点生成"
    >
      {sourceType === "text" ? (
        <>
          <div
            style={{ borderColor: "var(--border-subtle)" }}
            role="separator"
          />
          <div className="px-2 py-1 text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            用这段提示词
          </div>

          {PROMPT_ITEMS.map((item) => (
            <MenuRow key={item.key} item={item} onPick={pick} />
          ))}
        </>
      ) : (
        <>
          <div
            style={{ borderColor: "var(--border-subtle)" }}
            role="separator"
          />
          <div className="px-2 py-1 text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            以这张图为输入
          </div>

          {INPUT_ITEMS.map((item) => (
            <MenuRow key={item.key} item={item} onPick={pick} />
          ))}
        </>
      )}
    </div>,
    document.body,
  );
}

function MenuRow({ item, onPick }: { item: TaskMenuItem; onPick: (item: TaskMenuItem) => void }) {
  const Icon = item.icon;
  const local = taskOf(item.toolId)?.local === true;
  return (
    <Tooltip content={item.hint} placement="right" fullWidth>
      <button
        type="button"
        role="menuitem"
        onClick={() => onPick(item)}
        className="flex w-full items-center gap-2.5 rounded-[8px] px-2 py-1.5 text-left text-[13px] leading-[18px] hover:bg-[var(--surface-control)]"
        style={{ color: "var(--text-primary)" }}
      >
        <Icon size={15} aria-hidden style={{ color: "var(--text-secondary)" }} />
        <span className="flex-1">{item.label}</span>
        {local && (
          <span
            className="rounded-[5px] px-1.5 py-0.5 text-[10px] leading-[12px]"
            style={{ background: "var(--surface-control)", color: "var(--text-tertiary)" }}
          >
            本地
          </span>
        )}
      </button>
    </Tooltip>
  );
}
