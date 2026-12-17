import type { CSSProperties } from "react";

export interface ButtonGroupOption<T extends string = string> {
  label: string;
  value: T;
  disabled?: boolean;
  title?: string;
}

export interface ButtonGroupProps<T extends string = string> {
  options: readonly ButtonGroupOption<T>[];
  value: string;
  onChange: (value: T) => void;
  /** 无障碍名称（读屏播报用） */
  ariaLabel: string;
  className?: string;
  /** 便于自动化断言的数据角色（默认 button-group） */
  dataRole?: string;
}

function optionStyle(active: boolean, disabled: boolean): CSSProperties {
  return {
    background: active ? "var(--surface-selected)" : "var(--surface-control)",
    color: disabled
      ? "var(--text-tertiary)"
      : active
        ? "var(--text-primary)"
        : "var(--text-secondary)",
    border: "0.5px solid var(--border-subtle)",
    // 选中描边用 inset shadow，不改变盒子尺寸，避免切换时抖动
    boxShadow: active ? "inset 0 0 0 1px var(--accent)" : undefined,
    fontWeight: active ? 500 : 400,
    opacity: disabled ? 0.45 : 1,
  };
}

/**
 * 单选按钮组（Button 样式的单选，不是 Radio 圆点）。
 *
 * 语义是 radiogroup / radio，外观是分段按钮：所有选项等宽铺满一行、放不下自动换行。
 * 工具箱的「格式 / 方式 / 操作 / 比例 / 位置」等原本的下拉全部统一走这里。
 */
export function ButtonGroup<T extends string = string>({
  options,
  value,
  onChange,
  ariaLabel,
  className,
  dataRole = "button-group",
}: ButtonGroupProps<T>) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      data-role={dataRole}
      className={`flex flex-wrap gap-1.5 ${className ?? ""}`}
    >
      {options.map((o) => {
        const active = o.value === value;
        const disabled = !!o.disabled;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={o.label}
            data-value={o.value}
            disabled={disabled}
            title={o.title}
            onClick={() => {
              if (!disabled && !active) onChange(o.value);
            }}
            className="h-[32px] min-w-0 shrink-0 grow basis-auto rounded-[8px] px-3 text-[12px] leading-[16px] whitespace-nowrap"
            style={optionStyle(active, disabled)}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
