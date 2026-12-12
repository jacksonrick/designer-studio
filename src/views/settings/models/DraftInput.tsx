import { useEffect, useState } from "react";
import { inputStyle } from "../shared";

/** 失焦即提交的输入框；onCommit 返回 false 时回滚草稿 */
export function DraftInput({
  value,
  placeholder,
  mono,
  ariaLabel,
  onCommit,
}: {
  value: string;
  placeholder?: string;
  mono?: boolean;
  ariaLabel: string;
  onCommit: (next: string) => boolean | void;
}) {
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  function commit() {
    const next = draft.trim();
    if (next === value.trim()) return;
    const ok = onCommit(next);
    if (ok === false) setDraft(value);
  }

  return (
    <input
      type="text"
      value={draft}
      aria-label={ariaLabel}
      placeholder={placeholder}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") setDraft(value);
      }}
      className="min-w-0 flex-1 rounded-[8px] px-2.5 text-[13px] leading-[18px]"
      style={mono ? { ...inputStyle, fontFamily: "var(--font-mono)" } : inputStyle}
    />
  );
}

export function Tag({ children, tone }: { children: React.ReactNode; tone?: "warn" }) {
  return (
    <span
      className="shrink-0 rounded-[6px] px-1.5 py-0.5 text-[12px] leading-[16px]"
      style={{
        background: "var(--surface-raised)",
        color: tone === "warn" ? "var(--status-warning)" : "var(--text-tertiary)",
      }}
    >
      {children}
    </span>
  );
}
