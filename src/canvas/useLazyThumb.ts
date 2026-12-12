/**
 * 画布节点的**缩略图**加载（显示用，绝不读原图）。
 *
 * - 进入视口附近才请求（IntersectionObserver），画布上几十个节点不会同时解码；
 * - 并发上限与内存 LRU 由 `lib/assets.ts` 的 `assetThumb` 统一管；
 * - 换 hash 时**不清空**上一张（避免闪一下），失败才清空。
 *
 * 原图只用于：放大查看、涂抹 / 圈注、扩图、改文字、图层合并 / 拆分、作为模型输入、下载。
 * 那些场景一律走 `assetDataUrl` / `getAsset`，不要用这个 hook。
 */

import { useEffect, useRef, useState } from "react";
import { assetThumb, type ThumbInfo } from "../lib/assets";

export interface LazyThumb {
  /** 挂在节点卡片上，用来判断是否进入视口 */
  ref: React.RefObject<HTMLDivElement | null>;
  /** 缩略图（未加载 / 失败时为 null） */
  thumb: ThumbInfo | null;
}

export function useLazyThumb(
  hash: string | undefined,
  size = 512,
  enabled = true,
): LazyThumb {
  const ref = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(!enabled);
  const [thumb, setThumb] = useState<ThumbInfo | null>(null);

  useEffect(() => {
    if (!enabled) {
      setVisible(true);
      return;
    }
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
      { rootMargin: "320px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [enabled]);

  useEffect(() => {
    let cancelled = false;
    if (!hash || !visible) return;
    void assetThumb(hash, size)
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

  return { ref, thumb };
}
