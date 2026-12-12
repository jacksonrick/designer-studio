/**
 * 「历史」模态框（2026-12-09 用户要求）：节点工具栏点「历史」打开。
 *
 * - 大图展示 + 左右切换（按钮 / ← → 键），Esc 或点遮罩关闭；
 * - 底部显示**文件名 / 格式 / 生成时间** + 「设为主图」（主图 = 节点上显示、对外提供的那张 `data.assetHash`）。
 */

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Star, X } from "lucide-react";
import { assetDataUrl } from "../lib/assets";
import { findNode, useCanvasStore } from "../store/canvas";
import { formatHistoryTime, formatLabelOfMime, historyOf } from "./history";

function useAssetUrl(hash: string | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (!hash) {
      setUrl(null);
      return;
    }
    void assetDataUrl(hash)
      .then((value) => {
        if (!cancelled) setUrl(value);
      })
      .catch(() => {
        if (!cancelled) setUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [hash]);
  return url;
}

export function HistoryModal({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const data = useCanvasStore((s) => findNode(s.nodes, nodeId)?.data);
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  const entries = useMemo(() => historyOf(data, data?.title ?? "图片"), [data]);
  /** 打开时默认停在主图那张 */
  const [index, setIndex] = useState(() =>
    Math.max(entries.findIndex((e) => e.hash === data?.assetHash), 0),
  );
  const safeIndex = Math.min(Math.max(index, 0), Math.max(entries.length - 1, 0));
  const current = entries[safeIndex];
  const url = useAssetUrl(current?.hash);
  const isMain = !!current && current.hash === data?.assetHash;
  const time = current ? formatHistoryTime(current.ts) : null;

  function step(delta: number) {
    const n = entries.length;
    if (n === 0) return;
    setIndex(((safeIndex + delta) % n + n) % n);
  }

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft") step(-1);
      if (e.key === "ArrowRight") step(1);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [safeIndex, entries.length]);

  if (!data || !current) return null;

  return createPortal(
    <div
      data-role="history-modal"
      className="fixed inset-0 z-[90] flex items-center justify-center"
      style={{ background: "color-mix(in srgb, var(--background) 80%, transparent)" }}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <button
        type="button"
        aria-label="关闭"
        onClick={onClose}
        className="absolute top-14 right-4 flex h-[32px] w-[32px] items-center justify-center rounded-[10px]"
        style={{ background: "var(--surface-raised)", color: "var(--text-primary)" }}
      >
        <X size={16} aria-hidden />
      </button>

      {entries.length > 1 && (
        <button
          type="button"
          data-role="history-prev"
          aria-label="上一张"
          onClick={() => step(-1)}
          className="absolute left-4 flex h-[36px] w-[36px] items-center justify-center rounded-[10px]"
          style={{ background: "var(--surface-raised)", color: "var(--text-primary)" }}
        >
          <ChevronLeft size={18} aria-hidden />
        </button>
      )}

      {url && (
        <img
          src={url}
          alt={current.name}
          draggable={false}
          className="max-h-[80vh] max-w-[86vw] select-none"
          style={{ background: "var(--surface-control)" }}
        />
      )}

      {entries.length > 1 && (
        <button
          type="button"
          data-role="history-next"
          aria-label="下一张"
          onClick={() => step(1)}
          className="absolute right-4 flex h-[36px] w-[36px] items-center justify-center rounded-[10px]"
          style={{ background: "var(--surface-raised)", color: "var(--text-primary)" }}
        >
          <ChevronRight size={18} aria-hidden />
        </button>
      )}

      {/* 底栏：文件名 · 格式 · 生成时间 + 设为主图 */}
      <div
        data-role="history-footer"
        className="absolute bottom-5 flex max-w-[86vw] items-center gap-3 rounded-[10px] px-3 py-2"
        style={{ background: "var(--surface-raised)", color: "var(--text-primary)" }}
      >
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-[13px] leading-[18px]" title={current.name}>
            {current.name || "未命名"}
          </span>
          <span
            className="text-[12px] leading-[16px] tabular-nums"
            style={{ color: "var(--text-secondary)" }}
          >
            {formatLabelOfMime(current.mime)} · {time ?? "时间未知"} · {safeIndex + 1}/{entries.length}
          </span>
        </div>

        <button
          type="button"
          data-role="history-set-main"
          disabled={isMain}
          onClick={() => updateNodeData(nodeId, { assetHash: current.hash, mime: current.mime })}
          className="flex h-[28px] shrink-0 items-center gap-1 rounded-[8px] px-2.5 text-[12px] leading-[16px] disabled:opacity-40"
          style={{ background: "var(--surface-control)" }}
        >
          <Star size={13} aria-hidden />
          {isMain ? "已是主图" : "设为主图"}
        </button>
      </div>
    </div>,
    document.body,
  );
}
