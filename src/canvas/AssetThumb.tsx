import { useEffect, useRef, useState } from "react";
import { assetThumb, type ThumbInfo } from "../lib/assets";

/**
 * 资产缩略图（参考图 chip、项目封面、素材库、工具箱共用）。
 *
 * - 走**缩略图通道**（`asset_thumb`，后端缓存到 `cache/thumbs/`），不再把整张原图读进前端；
 * - 默认**进入视口附近才加载**（IntersectionObserver），一次性渲染很多张也不会同时解码；
 * - 加载失败时显示占位色块，不抛错。
 */
export function AssetThumb({
  hash,
  size = 20,
  className,
  style,
  lazy = true,
}: {
  hash: string | undefined;
  size?: number;
  className?: string;
  style?: React.CSSProperties;
  /** 是否等进入视口附近再加载（默认 true） */
  lazy?: boolean;
}) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [visible, setVisible] = useState(!lazy);
  const [thumb, setThumb] = useState<ThumbInfo | null>(null);

  useEffect(() => {
    if (!lazy) return;
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: "240px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [lazy]);

  useEffect(() => {
    let cancelled = false;
    if (!hash || !visible) {
      setThumb(null);
      return;
    }
    // 按**屏幕像素**取档（Retina 上 132px 的封面实际占 264 个物理像素），否则 2x 屏上缩略图会发虚
    const dpr = typeof window === "undefined" ? 1 : Math.min(2, window.devicePixelRatio || 1);
    void assetThumb(hash, Math.round(size * dpr))
      .then((value) => {
        if (!cancelled) setThumb(value);
      })
      .catch(() => {
        if (!cancelled) setThumb(null);
      });
    return () => {
      cancelled = true;
    };
  }, [hash, size, visible]);

  const base: React.CSSProperties = {
    width: size,
    height: size,
    borderRadius: 4,
    display: "inline-block",
    overflow: "hidden",
    background: "var(--surface-control)",
    ...style,
  };

  return (
    <span ref={ref} className={className} style={base} aria-hidden>
      {thumb && (
        <img
          src={thumb.url}
          alt=""
          aria-hidden
          draggable={false}
          decoding="async"
          style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
        />
      )}
    </span>
  );
}
