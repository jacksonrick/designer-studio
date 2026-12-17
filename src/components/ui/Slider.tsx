import { useState, type CSSProperties } from "react";

export interface SliderProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
  /** 无障碍名称（读屏播报用） */
  ariaLabel: string;
  disabled?: boolean;
  /** 数值输入框右侧的单位（如 % / px） */
  unit?: string;
  /** 是否显示可输入的数值框（默认显示；关掉则只显示只读文本） */
  showInput?: boolean;
  className?: string;
  dataRole?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * 滑块（原生 range 的自绘封装）。
 *
 * - 左侧滑杆 + 右侧数值框（可直接输入精确值，失焦时回退 / 夹紧）；
 * - 进度用 `--pct` 驱动 CSS 渐变，主题在 `styles/theme.css` 的 `.ds-slider` 里；
 * - 键盘可达：← / → 由原生 range 处理。
 */
export function Slider({
  value,
  min,
  max,
  step = 1,
  onChange,
  ariaLabel,
  disabled = false,
  unit,
  showInput = true,
  className,
  dataRole = "slider",
}: SliderProps) {
  const safeMax = max > min ? max : min + 1;
  const safeValue = Number.isFinite(value) ? clamp(value, min, safeMax) : min;
  const pct = ((safeValue - min) / (safeMax - min)) * 100;
  /** 输入框里的草稿：允许中途出现 "" / "-" 之类的未完成状态 */
  const [draft, setDraft] = useState<string | null>(null);

  function emit(raw: number) {
    if (!Number.isFinite(raw)) return;
    const next = clamp(raw, min, safeMax);
    if (next !== safeValue) onChange(next);
  }

  return (
    <div
      className={`flex h-[32px] items-center gap-2.5 ${className ?? ""}`}
      data-role={dataRole}
    >
      <input
        type="range"
        className="ds-slider min-w-0 flex-1"
        min={min}
        max={safeMax}
        step={step}
        value={safeValue}
        disabled={disabled}
        aria-label={ariaLabel}
        style={{ "--pct": `${pct}%` } as CSSProperties}
        onChange={(e) => {
          setDraft(null);
          emit(Number(e.target.value));
        }}
      />
      {showInput ? (
        <span className="flex shrink-0 items-center gap-1">
          <input
            type="number"
            min={min}
            max={safeMax}
            step={step}
            value={draft ?? String(safeValue)}
            disabled={disabled}
            aria-label={`${ariaLabel}数值`}
            onChange={(e) => {
              const raw = e.target.value;
              setDraft(raw);
              if (raw.trim() === "") return;
              const n = Number(raw);
              if (Number.isFinite(n)) emit(n);
            }}
            onBlur={() => setDraft(null)}
            className="w-[58px] rounded-[8px] px-1.5 text-center text-[12px] leading-[16px]"
            style={{
              background: "var(--surface-control)",
              color: "var(--text-primary)",
              border: "0.5px solid var(--border-subtle)",
            }}
          />
          {unit && (
            <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
              {unit}
            </span>
          )}
        </span>
      ) : (
        <span
          className="w-[52px] shrink-0 text-right text-[12px] leading-[16px] tabular-nums"
          style={{ color: "var(--text-secondary)" }}
        >
          {safeValue}
          {unit ?? ""}
        </span>
      )}
    </div>
  );
}
