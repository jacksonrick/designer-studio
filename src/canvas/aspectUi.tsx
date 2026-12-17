/**
 * 比例按钮的共享外观：生图参数面板（NodeInspector）与扩图弹窗（OutpaintDialog）共用，
 * 保证两处「快捷比例」长得一模一样。
 */

import type { CSSProperties } from "react";

/** 按钮组：选中项白描边 */
export function groupButtonStyle(active: boolean, disabled = false): CSSProperties {
  return {
    background: "var(--surface-control)",
    color: disabled
      ? "var(--text-tertiary)"
      : active
        ? "var(--text-primary)"
        : "var(--text-secondary)",
    border: active ? "1px solid var(--text-primary)" : "0.5px solid var(--border-subtle)",
    opacity: disabled ? 0.45 : 1,
  };
}

/** 比例小图标：按比例画一个小圆角矩形 */
export function AspectGlyph({ aspect }: { aspect: string }) {
  const [w, h] = aspect.split(":").map(Number);
  const ratio = w && h ? w / h : 1;
  const max = 12;
  const width = ratio >= 1 ? max : Math.max(5, Math.round(max * ratio));
  const height = ratio >= 1 ? Math.max(5, Math.round(max / ratio)) : max;
  return (
    <span
      aria-hidden
      style={{
        width,
        height,
        borderRadius: 3,
        border: "1.2px solid currentColor",
        display: "inline-block",
      }}
    />
  );
}
