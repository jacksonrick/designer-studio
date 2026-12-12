import { useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";

/**
 * 轻量 tooltip：hover / 键盘聚焦时显示，支持 top / bottom / left / right 四个方向。
 *
 * - 用 portal 渲染到 body，避免被面板 / 卡片的 `overflow` 裁掉；
 * - 位置由触发元素的 `getBoundingClientRect()` 计算，并夹在视口内；滚动 / 缩放时实时跟随；
 * - 与 `ConfirmDialog` / `Toast` 同源：主题语义变量、弹簧动效（只动画 transform / opacity）。
 *
 * 使用：
 *   <Tooltip content="把字体文件放到 ~/.design-studio/fonts 下" placement="left">
 *     <button type="button">…</button>
 *   </Tooltip>
 */

export type TooltipPlacement = "top" | "bottom" | "left" | "right";

/** 提示与触发元素的间距 */
const GAP = 8;
/** 距视口边缘的最小间距（夹取用） */
const VIEWPORT_PAD = 8;
const SPRING = { type: "spring", bounce: 0, duration: 0.2 } as const;

export interface TooltipProps {
  content: ReactNode;
  placement?: TooltipPlacement;
  /** 显示延迟（毫秒），默认 150 */
  delay?: number;
  /** 为 true 时只渲染触发元素，不显示提示 */
  disabled?: boolean;
  /** 外层 span 是否撑满宽度 */
  fullWidth?: boolean;
  children: ReactElement;
}

function computePosition(
  trigger: DOMRect,
  tip: { width: number; height: number },
  placement: TooltipPlacement,
): { x: number; y: number } {
  let x = 0;
  let y = 0;
  switch (placement) {
    case "top":
      x = trigger.left + trigger.width / 2 - tip.width / 2;
      y = trigger.top - tip.height - GAP;
      break;
    case "bottom":
      x = trigger.left + trigger.width / 2 - tip.width / 2;
      y = trigger.bottom + GAP;
      break;
    case "left":
      x = trigger.left - tip.width - GAP;
      y = trigger.top + trigger.height / 2 - tip.height / 2;
      break;
    case "right":
      x = trigger.right + GAP;
      y = trigger.top + trigger.height / 2 - tip.height / 2;
      break;
  }
  x = Math.max(VIEWPORT_PAD, Math.min(x, window.innerWidth - tip.width - VIEWPORT_PAD));
  y = Math.max(VIEWPORT_PAD, Math.min(y, window.innerHeight - tip.height - VIEWPORT_PAD));
  return { x, y };
}

export function Tooltip({ content, placement = "top", delay = 150, disabled = false, fullWidth, children }: TooltipProps) {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);

  const hasContent = content !== null && content !== undefined && content !== "";

  function show(): void {
    if (disabled || !hasContent) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setOpen(true), delay);
  }

  function hide(): void {
    window.clearTimeout(timerRef.current);
    setOpen(false);
  }

  // 位置在布局阶段算好（paint 前），避免先出现在原点再跳
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const trigger = triggerRef.current;
    const tip = tipRef.current;
    if (!trigger || !tip) return;
    const update = () => {
      setPos(computePosition(trigger.getBoundingClientRect(), tip.getBoundingClientRect(), placement));
    };
    update();
    // capture 阶段监听滚动，内层滚动容器也能跟随
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open, placement]);

  return (
    <>
      <span
        ref={triggerRef}
        className={fullWidth ? "flex w-full" : "inline-flex"}
        onPointerEnter={show}
        onPointerLeave={hide}
        onFocus={show}
        onBlur={hide}
      >
        {children}
      </span>
      {createPortal(
        <AnimatePresence>
          {open && (
            <motion.div
              ref={tipRef}
              role="tooltip"
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: pos ? 1 : 0, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={SPRING}
              className="pointer-events-none fixed max-w-[280px] rounded-[6px] px-2 py-1 text-[12px] leading-[16px]"
              style={{
                left: pos?.x ?? 0,
                top: pos?.y ?? 0,
                zIndex: 100,
                background: "var(--surface-control)",
                color: "var(--text-primary)",
                border: "0.5px solid var(--border-subtle)",
                boxShadow: "var(--shadow-modal)",
              }}
            >
              {content}
            </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </>
  );
}
