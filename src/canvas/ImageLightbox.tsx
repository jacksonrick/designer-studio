/**
 * 放大查看：点节点工具栏的「查看」后弹出的大图浮层。
 *
 * 只看节点当前这张（主图）；历史回看 / 左右切换 / 设为主图在「历史」模态框（`HistoryModal`）。
 * Esc / 点遮罩关闭。
 */

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { assetDataUrl } from "../lib/assets";
import { findNode, useCanvasStore } from "../store/canvas";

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

export function ImageLightbox({
  nodeId,
  title,
  onClose,
}: {
  nodeId: string;
  title: string;
  onClose: () => void;
}) {
  const hash = useCanvasStore((s) => findNode(s.nodes, nodeId)?.data.assetHash);
  const url = useAssetUrl(hash);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  if (!hash) return null;

  return createPortal(
    <div
      data-role="image-lightbox"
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

      {url && (
        <img
          src={url}
          alt={title}
          draggable={false}
          className="max-h-[86vh] max-w-[86vw] rounded-[12px] select-none"
          style={{ background: "var(--surface-control)" }}
        />
      )}
    </div>,
    document.body,
  );
}
