/**
 * 技能包选择弹层。
 *
 * 入口是输入框**左下角**的技能按钮（2026-12-11 用户要求：技能不再走 `@`，`@` 只列画布节点）。
 * 行为与 Lovart 一致：一次只能挂一个技能包，选第二个即替换前一个；
 * 顶部有搜索框（名称 / 分类 / 说明都能搜），列表里当前生效的那个打勾。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Search } from "lucide-react";
import { useChatStore } from "../store/chat";
import { skillCandidates } from "../agent/mentions";

export function SkillPicker({
  open,
  onClose,
  anchor,
}: {
  open: boolean;
  onClose: () => void;
  /** 弹层定位（屏幕坐标，贴着触发按钮往上弹） */
  anchor: { left: number; bottom: number } | null;
}) {
  const mentions = useChatStore((s) => s.mentions);
  const addMention = useChatStore((s) => s.addMention);
  const [query, setQuery] = useState("");
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const items = useMemo(() => skillCandidates(query), [query]);
  const activeSkillId = mentions.find((m) => m.kind === "skill")?.id ?? null;

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    // 打开即聚焦搜索框，可以直接打字筛
    const timer = setTimeout(() => inputRef.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      const target = e.target as Node;
      if (panelRef.current?.contains(target)) return;
      if ((target as HTMLElement)?.closest?.('[data-role="chat-skill-picker"]')) return;
      onClose();
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  if (!open || !anchor) return null;

  return createPortal(
    <div
      ref={panelRef}
      data-role="skill-picker"
      className="fixed z-[1000] flex w-[300px] flex-col overflow-hidden rounded-[12px]"
      style={{
        left: anchor.left,
        bottom: anchor.bottom,
        maxHeight: 380,
        background: "var(--surface-raised)",
        border: "0.5px solid var(--border-subtle)",
        boxShadow: "0 16px 40px rgba(0,0,0,0.45)",
      }}
    >
      <div className="flex items-center gap-1.5 px-2 pb-1 pt-2">
        <span
          className="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-[7px]"
          style={{ background: "var(--surface-control)", color: "var(--text-tertiary)" }}
        >
          <Search size={13} aria-hidden />
        </span>
        <input
          ref={inputRef}
          data-role="skill-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索技能包…"
          className="h-[26px] w-full rounded-[7px] bg-transparent px-1 text-[12px] leading-[16px]"
          style={{ color: "var(--text-primary)", outline: "none", border: "none" }}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        {items.length === 0 && (
          <div className="px-2 py-3 text-[12px]" style={{ color: "var(--text-tertiary)" }}>
            没有匹配的技能包
          </div>
        )}
        {items.map((c) => {
          const selected = c.id === activeSkillId;
          return (
            <button
              key={c.id}
              type="button"
              data-role="skill-option"
              data-skill-id={c.id}
              aria-pressed={selected}
              onClick={() => {
                addMention({ kind: "skill", id: c.id, label: c.label });
                onClose();
              }}
              className="flex w-full flex-col gap-0.5 rounded-[8px] px-2 py-1.5 text-left hover:bg-[var(--surface-control)]"
              style={{ background: selected ? "var(--surface-control)" : "transparent" }}
            >
              <span className="flex items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate text-[13px] leading-[18px]">
                  {c.label}
                </span>
                <span
                  className="shrink-0 text-[11px] leading-[15px]"
                  style={{ color: "var(--text-tertiary)" }}
                >
                  {c.hint.replace("技能包 · ", "")}
                </span>
                {selected && <Check size={13} style={{ color: "var(--accent)" }} aria-hidden />}
              </span>
            </button>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}
