import type { ReactNode } from "react";

export const inputStyle: React.CSSProperties = {
  background: "var(--surface-control)",
  color: "var(--text-primary)",
  border: "0.5px solid var(--border-subtle)",
};

export function Card({
  title,
  desc,
  children,
}: {
  title: string;
  desc?: string;
  children: ReactNode;
}) {
  return (
    <section
      className="rounded-[12px] p-3"
      style={{
        background: "var(--surface-raised)",
        border: "0.5px solid var(--border-subtle)",
      }}
    >
      <h3 className="text-[13px] leading-[18px] font-medium">{title}</h3>
      {desc && (
        <p
          className="mt-1 text-[12px] leading-[16px]"
          style={{ color: "var(--text-tertiary)" }}
        >
          {desc}
        </p>
      )}
      <div className="mt-3">{children}</div>
    </section>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[13px] leading-[18px]">{label}</span>
      {children}
      {hint && (
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          {hint}
        </span>
      )}
    </div>
  );
}

export function Notice({
  tone,
  children,
}: {
  tone: "info" | "warning" | "danger" | "success";
  children: ReactNode;
}) {
  const surface = {
    info: "var(--status-info-surface)",
    warning: "var(--status-warning-surface)",
    danger: "var(--status-danger-surface)",
    success: "var(--status-success-surface)",
  }[tone];
  const color = {
    info: "var(--status-info)",
    warning: "var(--status-warning)",
    danger: "var(--status-danger)",
    success: "var(--status-success)",
  }[tone];

  return (
    <div
      className="rounded-[8px] p-2 text-[12px] leading-[16px]"
      style={{ background: surface, color }}
    >
      {children}
    </div>
  );
}

export function PrimaryButton({
  children,
  onClick,
  disabled,
  type = "button",
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  type?: "button" | "submit";
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      className="h-[32px] rounded-[8px] px-3 text-[13px] font-medium disabled:opacity-40"
      style={{ background: "var(--accent)", color: "var(--accent-text)" }}
    >
      {children}
    </button>
  );
}

export function GhostButton({
  children,
  onClick,
  disabled,
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="h-[32px] rounded-[8px] px-3 text-[13px] disabled:opacity-40"
      style={{ border: "0.5px solid var(--border-strong)", color: "var(--text-primary)" }}
    >
      {children}
    </button>
  );
}
