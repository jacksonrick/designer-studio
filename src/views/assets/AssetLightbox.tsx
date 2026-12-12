/**
 * 素材预览：点素材卡片上的「预览」后弹出，**显示原图**（不是缩略图）。
 *
 * 支持左右切换（按钮 / 方向键）、Esc / 点遮罩关闭；下载按钮在未设置默认下载目录时置灰。
 */

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Download, X } from "lucide-react";
import { assetDataUrl } from "../../lib/assets";
import { assetLabel, formatBytes } from "../../lib/format";
import type { AssetInfo } from "../../lib/ipc";

function useAssetUrl(hash: string | undefined): { url: string | null; loading: boolean } {
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!hash) {
      setUrl(null);
      return;
    }
    setLoading(true);
    void assetDataUrl(hash)
      .then((value) => {
        if (!cancelled) setUrl(value);
      })
      .catch(() => {
        if (!cancelled) setUrl(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [hash]);

  return { url, loading };
}

export function AssetLightbox({
  assets,
  index,
  onIndexChange,
  onClose,
  onDownload,
  downloadDisabled,
  downloadHint,
}: {
  /** 已加载的素材列表（按显示顺序） */
  assets: AssetInfo[];
  index: number;
  onIndexChange: (next: number) => void;
  onClose: () => void;
  onDownload: (asset: AssetInfo) => void;
  /** 未设置默认下载目录时为 true */
  downloadDisabled: boolean;
  downloadHint: string;
}) {
  const current = assets[index];
  const { url, loading } = useAssetUrl(current?.hash);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft") step(-1);
      if (e.key === "ArrowRight") step(1);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, assets.length]);

  function step(delta: number) {
    const n = assets.length;
    if (n === 0) return;
    onIndexChange(((index + delta) % n + n) % n);
  }

  if (!current) return null;

  return createPortal(
    <div
      data-role="asset-lightbox"
      className="fixed inset-0 z-[90] flex items-center justify-center"
      style={{ background: "color-mix(in srgb, var(--background) 82%, transparent)" }}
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

      {assets.length > 1 && (
        <button
          type="button"
          aria-label="上一张"
          onClick={() => step(-1)}
          className="absolute left-4 flex h-[36px] w-[36px] items-center justify-center rounded-[10px]"
          style={{ background: "var(--surface-raised)", color: "var(--text-primary)" }}
        >
          <ChevronLeft size={18} aria-hidden />
        </button>
      )}

      {url ? (
        <img
          src={url}
          alt={assetLabel(current)}
          draggable={false}
          className="max-h-[86vh] max-w-[86vw] rounded-[12px] select-none"
          style={{ background: "var(--surface-control)" }}
        />
      ) : (
        <span className="text-[13px] leading-[18px]" style={{ color: "var(--text-tertiary)" }}>
          {loading ? "读取原图…" : "原图读取失败"}
        </span>
      )}

      {assets.length > 1 && (
        <button
          type="button"
          aria-label="下一张"
          onClick={() => step(1)}
          className="absolute right-4 flex h-[36px] w-[36px] items-center justify-center rounded-[10px]"
          style={{ background: "var(--surface-raised)", color: "var(--text-primary)" }}
        >
          <ChevronRight size={18} aria-hidden />
        </button>
      )}

      <div
        className="absolute bottom-5 flex items-center gap-2 rounded-[10px] px-2 py-1.5"
        style={{ background: "var(--surface-raised)", color: "var(--text-primary)" }}
      >
        <span className="text-[12px] leading-[16px] tabular-nums" style={{ color: "var(--text-secondary)" }}>
          {assetLabel(current)} · {current.mime} · {formatBytes(current.bytes)}
          {assets.length > 1 ? ` · ${index + 1}/${assets.length}` : ""}
        </span>
        <button
          type="button"
          disabled={downloadDisabled}
          title={downloadDisabled ? downloadHint : "下载到默认下载目录"}
          onClick={() => onDownload(current)}
          className="flex h-[26px] items-center gap-1 rounded-[7px] px-2 text-[12px] leading-[16px] disabled:opacity-40"
          style={{ background: "var(--surface-control)" }}
        >
          <Download size={13} aria-hidden />
          下载
        </button>
      </div>
    </div>,
    document.body,
  );
}
