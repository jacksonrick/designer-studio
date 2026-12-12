import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { Check, Loader2, X } from "lucide-react";
import { ipc, isDesktop, type AssetInfo } from "../../lib/ipc";
import { AssetThumb } from "../../canvas/AssetThumb";
import { assetLabel, formatBytes, formatOf } from "../../lib/format";

/**
 * 弹簧：临界阻尼、无回弹、0.3s（AGENTS.md §5.6）。
 * framer-motion 的 `damping` 是原始阻尼系数而不是阻尼比，写 `damping: 1` 会持续振荡（弹窗一直闪）。
 */
const SPRING = { type: "spring", bounce: 0, duration: 0.3 } as const;

/**
 * 「从素材库选择」模态窗：多选，确认后把选中的素材交给调用方（工具箱选文件、画布导入图片共用）。
 *
 * - 打开时重新拉一次素材列表（库里可能刚有新图）；
 * - 已选中的项在打开时预勾选，方便追加选择；
 * - Esc / 点遮罩 / 右上角关闭 = 取消，不改动已选；
 * - 卡片一律走**缩略图**（`AssetThumb`），不读原图。
 */
export function AssetPickerModal({
  open,
  selected,
  onConfirm,
  onClose,
}: {
  open: boolean;
  /** 打开时已选中的 hash（预勾选） */
  selected: string[];
  onConfirm: (assets: AssetInfo[]) => void;
  onClose: () => void;
}) {
  const [assets, setAssets] = useState<AssetInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);

  // 回调与预选放进 ref：父组件每次渲染都会传新数组 / 新内联函数，
  // 不能让它们进依赖数组，否则弹窗打开期间会反复重新拉列表、反复抢焦点。
  const selectedRef = useRef(selected);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    selectedRef.current = selected;
    onCloseRef.current = onClose;
  }, [selected, onClose]);

  useEffect(() => {
    if (!open) return;
    setPicked(selectedRef.current);
    if (!isDesktop()) {
      setAssets([]);
      return;
    }
    setLoading(true);
    setError(null);
    void ipc
      .assetList(500)
      .then((list) => {
        setAssets(list);
        setLoading(false);
      })
      .catch((e: unknown) => {
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCloseRef.current();
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);

  const pickedSet = useMemo(() => new Set(picked), [picked]);

  function toggle(hash: string) {
    setPicked((prev) =>
      prev.includes(hash) ? prev.filter((h) => h !== hash) : [...prev, hash],
    );
  }

  return createPortal(
    <AnimatePresence>
      {open && (
      <motion.div
        key="asset-picker-backdrop"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={SPRING}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
        className="fixed inset-0 flex items-center justify-center p-6"
        style={{ zIndex: 70, background: "var(--scrim)" }}
      >
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label="从素材库选择"
          initial={{ opacity: 0, scale: 0.96, y: 8 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.96, y: 8 }}
          transition={SPRING}
          className="flex max-h-[80vh] w-full max-w-[760px] flex-col overflow-hidden rounded-[14px]"
          style={{
            background: "var(--surface-raised)",
            border: "0.5px solid var(--border-subtle)",
            boxShadow: "var(--shadow-modal)",
          }}
        >
          <header
            className="flex items-center justify-between gap-3 border-b px-4 py-3"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <div>
              <h2 className="text-[15px] leading-[20px] font-semibold">从素材库选择</h2>
              <p className="mt-0.5 text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                可多选；多选即为批量处理
              </p>
            </div>
            <button
              type="button"
              aria-label="关闭"
              onClick={onClose}
              className="flex h-[28px] w-[28px] items-center justify-center rounded-[8px]"
              style={{ color: "var(--text-tertiary)" }}
            >
              <X size={16} aria-hidden />
            </button>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {error && (
              <p className="mb-3 text-[13px] leading-[18px]" style={{ color: "var(--status-danger)" }}>
                {error}
              </p>
            )}
            {loading && (
              <div
                className="flex items-center gap-2 text-[13px] leading-[18px]"
                style={{ color: "var(--text-tertiary)" }}
              >
                <Loader2 size={15} className="animate-spin" aria-hidden />
                <span>加载中…</span>
              </div>
            )}
            {!loading && assets.length === 0 && (
              <p className="text-[13px] leading-[18px]" style={{ color: "var(--text-tertiary)" }}>
                素材库还是空的。先在画布上生成或导入图片。
              </p>
            )}

            <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-5">
              {assets.map((asset) => {
                const checked = pickedSet.has(asset.hash);
                return (
                  <button
                    key={asset.hash}
                    type="button"
                    aria-pressed={checked}
                    onClick={() => toggle(asset.hash)}
                    className="flex flex-col overflow-hidden rounded-[10px] text-left"
                    style={{
                      background: "var(--surface-control)",
                      border: `1.5px solid ${checked ? "var(--selection)" : "transparent"}`,
                    }}
                  >
                    <div className="relative flex h-[96px] w-full items-center justify-center">
                      <AssetThumb
                        hash={asset.hash}
                        size={96}
                        style={{ width: "100%", height: "100%", borderRadius: 0 }}
                      />
                      {checked && (
                        <span
                          className="absolute top-1.5 right-1.5 flex h-[18px] w-[18px] items-center justify-center rounded-full"
                          style={{ background: "var(--selection)", color: "var(--accent-text)" }}
                        >
                          <Check size={12} aria-hidden />
                        </span>
                      )}
                    </div>
                    <div className="flex flex-col gap-0.5 px-2 py-1.5">
                      <span className="truncate text-[12px] leading-[16px]" title={assetLabel(asset)}>
                        {assetLabel(asset)}
                      </span>
                      <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                        {formatOf(asset.mime)} · {formatBytes(asset.bytes)}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <footer
            className="flex items-center justify-between gap-3 border-t px-4 py-3"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-3">
              <span className="text-[13px] leading-[18px]" style={{ color: "var(--text-secondary)" }}>
                已选 {picked.length} 个
              </span>
              <button
                type="button"
                onClick={() => setPicked(assets.map((a) => a.hash))}
                className="text-[12px] leading-[16px]"
                style={{ color: "var(--accent)" }}
              >
                全选
              </button>
              <button
                type="button"
                onClick={() => setPicked([])}
                className="text-[12px] leading-[16px]"
                style={{ color: "var(--text-tertiary)" }}
              >
                清空
              </button>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="h-[32px] rounded-[8px] px-3 text-[13px] leading-[18px]"
                style={{ border: "0.5px solid var(--border-strong)", color: "var(--text-primary)" }}
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => onConfirm(assets.filter((a) => pickedSet.has(a.hash)))}
                className="h-[32px] rounded-[8px] px-3 text-[13px] leading-[18px] font-medium"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
              >
                添加所选
              </button>
            </div>
          </footer>
        </motion.div>
      </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
