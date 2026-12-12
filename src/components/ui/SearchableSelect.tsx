/**
 * 可搜索下拉：**列表最上面就是一个输入框**，输入即实时过滤（2026-12-08 用户要求）。
 *
 * 原生 `<select>` 没法在列表里放输入框，几百个字体根本翻不到；这里自己画一个：
 * - 触发器与全局表单控件同高（`--control-h: 32px`）、同圆角、同字号；
 * - 列表用 portal 挂在 body 上（`z-index` 高于画布控件），按触发器位置自动翻转，不超出视口；
 * - 键盘：↑ / ↓ 移动高亮、Enter 选中、Esc 关闭；点外部关闭；
 * - 无业务逻辑：只管「从一组字符串里选一个」。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown } from "lucide-react";

export interface SearchableSelectProps {
  value: string;
  options: string[];
  onChange: (next: string) => void;
  ariaLabel: string;
  searchPlaceholder?: string;
  emptyText?: string;
  /** 列表最大高度（px） */
  maxListHeight?: number;
  /** 选项的显示文案（缺省 = 选项本身）；值仍然是选项本身 */
  labelOf?: (option: string) => string;
  /** 搜索用的文本（缺省 = 选项本身）—— 比如字体要按「中文名 + 英文名」都能搜 */
  searchOf?: (option: string) => string;
  /** 选项右侧的小字标注（比如字体「不可用」）；返回 `undefined` 就不显示 */
  hintOf?: (option: string) => string | undefined;
}

const TRIGGER = "h-[32px] w-full rounded-[8px] px-2 text-[12px] leading-[16px]";
const LIST_WIDTH_MIN = 220;

export function SearchableSelect({
  value,
  options,
  onChange,
  ariaLabel,
  searchPlaceholder = "搜索",
  emptyText = "没有匹配项",
  maxListHeight = 260,
  labelOf,
  searchOf,
  hintOf,
}: SearchableSelectProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return options;
    return options.filter((name) => (searchOf ? searchOf(name) : name.toLowerCase()).includes(keyword));
  }, [options, query, searchOf]);

  /** 打开时把高亮落在当前值上，搜索词清空 */
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(Math.max(0, options.indexOf(value)));
    const id = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, [open, options, value]);

  /** 过滤结果变了，高亮回到第一项 */
  useEffect(() => {
    setActive(0);
  }, [query]);

  /** 落点：贴着触发器下方；下方放不下就翻到上方；左右夹在视口里 */
  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.max(rect.width, LIST_WIDTH_MIN);
      const height = Math.min(maxListHeight + 44, window.innerHeight - 24);
      const below = rect.bottom + 4;
      const top = below + height > window.innerHeight - 8 ? Math.max(8, rect.top - 4 - height) : below;
      const left = Math.min(Math.max(8, rect.left), window.innerWidth - width - 8);
      setPos({ left, top, width });
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open, maxListHeight, filtered.length]);

  /** 点外部 / Esc 关闭 */
  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      const target = e.target as Node | null;
      if (triggerRef.current?.contains(target) || listRef.current?.contains(target)) return;
      setOpen(false);
    }
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [open]);

  function pick(next: string) {
    onChange(next);
    setOpen(false);
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={`flex items-center gap-1 text-left ${TRIGGER}`}
        style={{
          background: "var(--surface-raised)",
          border: "0.5px solid var(--border-subtle)",
          color: "var(--text-primary)",
        }}
      >
        <span className="min-w-0 flex-1 truncate">{labelOf ? labelOf(value) : value}</span>
        <ChevronDown size={13} aria-hidden style={{ color: "var(--text-tertiary)" }} />
      </button>

      {open && pos
        ? createPortal(
            <div
              ref={listRef}
              className="chrome fixed z-[70] flex flex-col overflow-hidden rounded-[12px] border p-1.5"
              style={{
                left: pos.left,
                top: pos.top,
                width: pos.width,
                borderColor: "var(--border-subtle)",
                background: "var(--surface-raised)",
              }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={searchPlaceholder}
                aria-label={`${ariaLabel}搜索`}
                className={`mb-1 shrink-0 outline-none ${TRIGGER}`}
                style={{
                  background: "var(--surface-control)",
                  border: "0.5px solid var(--border-strong)",
                  color: "var(--text-primary)",
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setOpen(false);
                  } else if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setActive((prev) => Math.min(filtered.length - 1, prev + 1));
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setActive((prev) => Math.max(0, prev - 1));
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    const picked = filtered[active];
                    if (picked) pick(picked);
                  }
                }}
              />

              <div role="listbox" aria-label={ariaLabel} className="flex flex-col overflow-auto" style={{ maxHeight: maxListHeight }}>
                {filtered.length === 0 ? (
                  <span className="px-2 py-2 text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                    {emptyText}
                  </span>
                ) : (
                  filtered.map((name, index) => (
                    <button
                      key={name}
                      type="button"
                      role="option"
                      aria-selected={name === value}
                      onMouseEnter={() => setActive(index)}
                      onClick={() => pick(name)}
                      className="flex h-[30px] shrink-0 items-center gap-2 rounded-[6px] px-2 text-left text-[12px] leading-[16px]"
                      style={{
                        background: index === active ? "var(--surface-control)" : "transparent",
                        color: name === value ? "var(--text-primary)" : "var(--text-secondary)",
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">{labelOf ? labelOf(name) : name}</span>
                      {hintOf?.(name) && (
                        <span
                          className="shrink-0 text-[11px] leading-[14px]"
                          style={{ color: "var(--text-tertiary)" }}
                        >
                          {hintOf(name)}
                        </span>
                      )}
                    </button>
                  ))
                )}
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
