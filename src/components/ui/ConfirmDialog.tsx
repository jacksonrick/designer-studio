import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { Loader2 } from "lucide-react";

/**
 * 弹簧：临界阻尼、无回弹、0.3s（AGENTS.md §5.6）。
 *
 * 注意：framer-motion 的 `damping` 是**原始阻尼系数**，不是阻尼比；
 * 写 `damping: 1` 会得到阻尼比 ≈ 0.03 的近无阻尼弹簧，弹窗会持续振荡（看起来像一直闪）。
 * 要「临界阻尼」必须用 `bounce: 0` + `duration`。
 */
const SPRING = { type: "spring", bounce: 0, duration: 0.3 } as const;

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  /** 正文说明；需要结构化内容时用 children */
  description?: string;
  children?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** 危险操作：确认按钮用警示色 */
  danger?: boolean;
  /** 确认中（按钮禁用并显示加载态） */
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * 统一的二次确认弹窗（破坏性操作必须走这里，不用 `window.confirm`）。
 *
 * - Esc / 点遮罩 = 取消；打开时焦点落在「取消」上，避免误触回车直接删；
 * - 只动画 transform / opacity；弹簧可打断；
 * - 关闭走退出动画（`AnimatePresence` 必须一直挂载，用 `open &&` 控制子节点）。
 */
export function ConfirmDialog({
  open,
  title,
  description,
  children,
  confirmLabel = "确认",
  cancelLabel = "取消",
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  // 回调放进 ref：父组件每次渲染都会传新的内联函数，不能让它进依赖数组，
  // 否则每次重渲染都会重新抢焦点、重新挂键盘监听。
  const onCancelRef = useRef(onCancel);
  useEffect(() => {
    onCancelRef.current = onCancel;
  }, [onCancel]);

  useEffect(() => {
    if (!open) return;
    cancelRef.current?.focus();
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !busy) {
        e.stopPropagation();
        onCancelRef.current();
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, busy]);

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          key="confirm-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={SPRING}
          onPointerDown={(e) => {
            if (e.target === e.currentTarget && !busy) onCancel();
          }}
          className="fixed inset-0 flex items-center justify-center p-6"
          style={{ zIndex: 80, background: "var(--scrim)" }}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label={title}
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            transition={SPRING}
            className="flex w-full max-w-[420px] flex-col gap-3 rounded-[14px] p-4"
            style={{
              background: "var(--surface-raised)",
              border: "0.5px solid var(--border-subtle)",
              boxShadow: "var(--shadow-modal)",
            }}
          >
            <h2 className="text-[15px] leading-[20px] font-semibold">{title}</h2>

            {description && (
              <p className="text-[13px] leading-[18px]" style={{ color: "var(--text-secondary)" }}>
                {description}
              </p>
            )}

            {children}

            <div className="mt-1 flex items-center justify-end gap-2">
              <button
                ref={cancelRef}
                type="button"
                disabled={busy}
                onClick={onCancel}
                className="h-[32px] rounded-[8px] px-3 text-[13px] leading-[18px] disabled:opacity-40"
                style={{ border: "0.5px solid var(--border-strong)", color: "var(--text-primary)" }}
              >
                {cancelLabel}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={onConfirm}
                className="flex h-[32px] items-center gap-1.5 rounded-[8px] px-3 text-[13px] leading-[18px] font-medium disabled:opacity-40"
                style={{
                  background: danger ? "var(--status-danger)" : "var(--accent)",
                  color: danger ? "var(--status-danger-text)" : "var(--accent-text)",
                }}
              >
                {busy && <Loader2 size={14} className="animate-spin" aria-hidden />}
                <span>{confirmLabel}</span>
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
