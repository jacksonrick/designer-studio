import { useEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";

/**
 * 轻量 toast 提示。
 *
 * - 默认 3 秒自动关闭（`duration: 0` 表示常驻，需手动关闭）；
 * - 四档语义：success / info / error / warn；
 * - 无第三方依赖，用一个模块级外部 store + `useSyncExternalStore` 承载，
 *   任意位置 `import { toast } from ".../Toast"` 调用即可，不需要 Context。
 * - 与 `ConfirmDialog` 同源：主题语义变量、弹簧动效（只动画 transform / opacity）、portal 到 body。
 *
 * 使用：
 *   import { toast } from "@/components/ui/Toast";
 *   toast.success("已保存");
 *   toast.error("导入失败", { description: "文件格式不支持" });
 */

export type ToastType = "success" | "info" | "error" | "warn";

export interface ToastOptions {
  /** 次级说明文字 */
  description?: string;
  /** 自动关闭时长（毫秒），传 0 表示不自动关闭；默认 3000 */
  duration?: number;
}

interface ToastItem extends ToastOptions {
  id: number;
  type: ToastType;
  message: string;
  duration: number;
}

const DEFAULT_DURATION = 3000;
/** 与 ConfirmDialog 同款弹簧：临界阻尼、无回弹、0.3s（AGENTS.md §5.6） */
const SPRING = { type: "spring", bounce: 0, duration: 0.3 } as const;

/* ---------- 外部 store（模块级，供任意模块调用） ---------- */
let list: ToastItem[] = [];
const listeners = new Set<() => void>();
let seq = 0;

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ToastItem[] {
  return list;
}

function push(type: ToastType, message: string, opts: ToastOptions = {}): number {
  const id = ++seq;
  list = [...list, { id, type, message, duration: opts.duration ?? DEFAULT_DURATION, description: opts.description }];
  emit();
  return id;
}

function dismiss(id: number): void {
  list = list.filter((t) => t.id !== id);
  emit();
}

export const toast = {
  success: (message: string, opts?: ToastOptions) => push("success", message, opts),
  info: (message: string, opts?: ToastOptions) => push("info", message, opts),
  error: (message: string, opts?: ToastOptions) => push("error", message, opts),
  warn: (message: string, opts?: ToastOptions) => push("warn", message, opts),
  /** 手动关闭某条；返回的 id 可用于程序化关闭 */
  dismiss,
  clear: () => {
    list = [];
    emit();
  },
};

/* ---------- 展示层 ---------- */
const TYPE_META: Record<
  ToastType,
  { Icon: typeof Info; color: string; surface: string }
> = {
  success: { Icon: CheckCircle2, color: "var(--status-success)", surface: "var(--status-success-surface)" },
  info: { Icon: Info, color: "var(--status-info)", surface: "var(--status-info-surface)" },
  warn: { Icon: AlertTriangle, color: "var(--status-warning)", surface: "var(--status-warning-surface)" },
  error: { Icon: XCircle, color: "var(--status-danger)", surface: "var(--status-danger-surface)" },
};

function ToastRow({ item }: { item: ToastItem }) {
  const { Icon, color, surface } = TYPE_META[item.type];

  useEffect(() => {
    if (item.duration <= 0) return;
    const timer = window.setTimeout(() => dismiss(item.id), item.duration);
    return () => window.clearTimeout(timer);
  }, [item.id, item.duration]);

  return (
    <motion.div
      role={item.type === "error" ? "alert" : "status"}
      layout
      initial={{ opacity: 0, y: -10, scale: 0.96 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: -10, scale: 0.96 }}
      transition={SPRING}
      className="pointer-events-auto flex items-start gap-2.5 rounded-[12px] px-3 py-2.5"
      style={{
        background: "var(--surface-raised)",
        border: "0.5px solid var(--border-subtle)",
        boxShadow: "var(--shadow-modal)",
      }}
    >
      <span
        className="mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
        style={{ background: surface, color }}
        aria-hidden
      >
        <Icon size={13} />
      </span>

      <div className="min-w-0 flex-1">
        <p className="text-[13px] leading-[18px] font-medium" style={{ color: "var(--text-primary)" }}>
          {item.message}
        </p>
        {item.description && (
          <p className="mt-0.5 text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
            {item.description}
          </p>
        )}
      </div>

      <button
        type="button"
        onClick={() => dismiss(item.id)}
        aria-label="关闭提示"
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
        style={{ color: "var(--text-tertiary)" }}
      >
        <X size={13} aria-hidden />
      </button>
    </motion.div>
  );
}

/**
 * toast 容器：全局只挂载一次（在 `AppShell` 里）。
 * 顶部居中、堆叠展示；`z-index: 90` 高于模态（80），保证反馈始终可见。
 */
export function ToastHost() {
  const items = useSyncExternalStore(subscribe, getSnapshot);

  return createPortal(
    <div
      className="pointer-events-none fixed left-1/2 top-[52px] flex w-[min(92vw,380px)] -translate-x-1/2 flex-col items-stretch gap-2"
      style={{ zIndex: 90 }}
      aria-live="polite"
      aria-atomic="false"
    >
      <AnimatePresence initial={false}>
        {items.map((item) => (
          <ToastRow key={item.id} item={item} />
        ))}
      </AnimatePresence>
    </div>,
    document.body,
  );
}
