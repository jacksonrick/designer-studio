/**
 * Agent 输入框。
 *
 * - 打 `@` 弹出**画布节点**（只有节点，2026-12-11 起技能包不走 `@`），继续输入按节点名搜索，↑↓ 选择、Enter 确认、Esc 关闭；
 * - 左下角「技能」按钮 → 技能包选择弹层（搜索 + 单选，选中替换）；
 * - 已选对象作为**回显标签渲染在输入框内**（和正文同一行，自动换行），可单独移除；每次最多 10 个；
 * - 底栏右侧：模型设置小图标（弹出「语言模型 + 思考强度 / 图片模型」浮窗）+ 发送。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp, ImagePlus, Loader2, SlidersHorizontal, Sparkles, X } from "lucide-react";
import { useChatStore } from "../store/chat";
import { useCanvasStore } from "../store/canvas";
import {
  detectMentionTrigger,
  mentionCandidates,
  type MentionCandidate,
} from "../agent/mentions";
import { ModelSettingsPopover } from "./ModelSettingsPopover";
import { SkillPicker } from "./SkillPicker";
import { importChatImages } from "./uploadImages";

interface Trigger {
  start: number;
  query: string;
}

export function MentionInput() {
  const mentions = useChatStore((s) => s.mentions);
  const busy = useChatStore((s) => s.busy);
  const mentionHint = useChatStore((s) => s.mentionHint);
  const addMention = useChatStore((s) => s.addMention);
  const removeMention = useChatStore((s) => s.removeMention);
  const send = useChatStore((s) => s.send);
  const nodes = useCanvasStore((s) => s.nodes);

  const [draft, setDraft] = useState("");
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [active, setActive] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<"llm" | "image">("llm");
  const [settingsAnchor, setSettingsAnchor] = useState<{ left: number; bottom: number } | null>(
    null,
  );
  const [skillOpen, setSkillOpen] = useState(false);
  const [skillAnchor, setSkillAnchor] = useState<{ left: number; bottom: number } | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const settingsBtnRef = useRef<HTMLButtonElement>(null);
  const skillBtnRef = useRef<HTMLButtonElement>(null);
  const uploadRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [anchor, setAnchor] = useState<{ left: number; top: number; width: number } | null>(
    null,
  );

  const candidates = useMemo(
    () => (trigger ? mentionCandidates(nodes, trigger.query) : []),
    [nodes, trigger],
  );

  // 提及弹层定位：贴着输入框上沿
  useEffect(() => {
    if (!trigger || !textareaRef.current) {
      setAnchor(null);
      return;
    }
    const rect = textareaRef.current.getBoundingClientRect();
    setAnchor({ left: rect.left, top: rect.top - 8, width: rect.width });
  }, [trigger, draft]);

  useEffect(() => {
    setActive(0);
  }, [trigger?.query]);

  // 点空白关闭提及弹层
  useEffect(() => {
    if (!trigger) return;
    function onPointerDown(e: PointerEvent) {
      const target = e.target as Node;
      if (popupRef.current?.contains(target)) return;
      if (textareaRef.current?.contains(target)) return;
      setTrigger(null);
    }
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [trigger]);

  function pick(candidate: MentionCandidate) {
    const el = textareaRef.current;
    const caret = el?.selectionStart ?? draft.length;
    const start = trigger?.start ?? caret;
    // 把「@过滤词」从文本里去掉，改为输入框内的标签
    const next = `${draft.slice(0, start)}${draft.slice(caret)}`;
    setDraft(next);
    setTrigger(null);
    addMention({ kind: candidate.kind, id: candidate.id, label: candidate.label });
    requestAnimationFrame(() => el?.focus());
  }

  function submit() {
    const text = draft.trim();
    // 只 @ 了技能包、没写需求也允许发送（2026-12-11 用户要求）
    const hasSkill = mentions.some((m) => m.kind === "skill");
    if ((!text && !hasSkill) || busy) return;
    void send(text);
    setDraft("");
    setTrigger(null);
  }

  /**
   * 中文输入法下按回车是「选词」，不是「发送」（2026-12-12 用户反馈）。
   *
   * WebKit 的时序不统一：有时 keydown 里 `isComposing` 还是 true，有时 compositionend 已经先跑完、
   * 紧接着才来一个干净的 Enter。所以两条都拦：`composingRef` 记输入法是否在组词，`composedAtRef`
   * 记组词结束的时刻，30ms 内的 Enter 一律当作「刚提交候选词」，不发送。
   */
  function isComposingEnter(e: React.KeyboardEvent<HTMLTextAreaElement>): boolean {
    const native = e.nativeEvent as KeyboardEvent & { keyCode?: number };
    if (native.isComposing || native.keyCode === 229) return true;
    if (composingRef.current) return true;
    return Date.now() - composedAtRef.current < 30;
  }

  const composingRef = useRef(false);
  const composedAtRef = useRef(0);

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (trigger && candidates.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActive((i) => (i + 1) % candidates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActive((i) => (i - 1 + candidates.length) % candidates.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        // 输入法选词时回车不能拿去「确认候选节点」
        if (e.key === "Enter" && isComposingEnter(e)) return;
        e.preventDefault();
        const chosen = candidates[active];
        if (chosen) pick(chosen);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setTrigger(null);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      // 输入法正在选词 / 刚选完词 → 交给输入法，别当发送
      if (isComposingEnter(e)) return;
      e.preventDefault();
      submit();
    }
  }

  function onChange(value: string, caret: number) {
    setDraft(value);
    setTrigger(detectMentionTrigger(value, caret));
  }

  function openSettings() {
    const rect = settingsBtnRef.current?.getBoundingClientRect();
    if (rect) {
      setSettingsAnchor({
        left: rect.right,
        bottom: window.innerHeight - rect.top + 8,
      });
    }
    setSettingsOpen((v) => !v);
  }

  function openSkill() {
    const rect = skillBtnRef.current?.getBoundingClientRect();
    if (rect) setSkillAnchor({ left: rect.left, bottom: window.innerHeight - rect.top + 8 });
    setTrigger(null);
    setSkillOpen((v) => !v);
  }

  const popup =
    trigger && anchor
      ? createPortal(
          <div
            ref={popupRef}
            data-role="mention-popup"
            role="listbox"
            aria-label="可提及的对象"
            className="fixed z-[1000] max-h-[260px] overflow-y-auto rounded-[12px] p-1"
            style={{
              left: anchor.left,
              top: anchor.top,
              width: anchor.width,
              transform: "translateY(-100%)",
              background: "var(--surface-raised)",
              border: "0.5px solid var(--border-subtle)",
              boxShadow: "0 16px 40px rgba(0,0,0,0.45)",
            }}
          >
            {candidates.length === 0 && (
              <div className="px-2 py-2 text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                画布上还没有可引用的节点：先生成或导入一张图
              </div>
            )}
            {candidates.map((c, i) => (
              <button
                key={`${c.kind}:${c.id}`}
                type="button"
                role="option"
                aria-selected={i === active}
                data-role="mention-option"
                onMouseEnter={() => setActive(i)}
                onClick={() => pick(c)}
                className="flex w-full items-center gap-2 rounded-[8px] px-2 py-1.5 text-left"
                style={{
                  background: i === active ? "var(--surface-control)" : "transparent",
                }}
              >
                <span
                  className="shrink-0 rounded-[5px] px-1 text-[11px] leading-[15px]"
                  style={{
                    background: "var(--surface-control)",
                    color: "var(--text-tertiary)",
                  }}
                >
                  {c.kind === "node" ? "节点" : "技能"}
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] leading-[18px]">
                  {c.label}
                </span>
                <span
                  className="shrink-0 truncate text-[11px] leading-[15px]"
                  style={{ color: "var(--text-tertiary)" }}
                >
                  {c.hint}
                </span>
              </button>
            ))}
          </div>,
          document.body,
        )
      : null;

  const onFiles = async (files: File[]) => {
    if (files.length === 0) return;
    setUploading(true);
    try {
      await importChatImages(files);
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="p-3">
      {mentionHint && (
        <div
          className="mb-1.5 text-[12px] leading-[16px]"
          style={{ color: "var(--status-warning)" }}
        >
          {mentionHint}
        </div>
      )}

      {/* 输入框：标签在正文上方一行；聚焦时不要蓝色焦点环，只做中性描边 */}
      <div
        data-role="chat-input-box"
        className="flex flex-col gap-1.5 rounded-[14px] p-2"
        style={{
          background: "var(--surface-control)",
          border: dragging ? "1px dashed var(--accent)" : "0.5px solid var(--border-subtle)",
        }}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setDragging(false);
          void onFiles(Array.from(e.dataTransfer.files ?? []));
        }}
      >
        {mentions.length > 0 && (
          <div className="flex flex-wrap items-center gap-1">
            {mentions.map((m) => (
              <span
                key={`${m.kind}:${m.id}`}
                data-role="mention-chip"
                className="flex max-w-full items-center gap-1 rounded-[8px] px-1.5 py-1 text-[12px] leading-[16px]"
                style={{
                  background: "var(--surface-raised)",
                  color: "var(--text-primary)",
                  border: "0.5px solid var(--border-subtle)",
                }}
              >
                <span className="shrink-0" style={{ color: "var(--text-tertiary)" }}>
                  {m.kind === "node" ? "节点" : m.kind === "skill" ? "技能" : "模型"}
                </span>
                <span className="min-w-0 truncate">{m.label}</span>
                <button
                  type="button"
                  aria-label={`移除 ${m.label}`}
                  onClick={() => removeMention(m.kind, m.id)}
                  className="shrink-0 opacity-60 hover:opacity-100"
                >
                  <X size={12} aria-hidden />
                </button>
              </span>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          data-role="chat-input"
          value={draft}
          rows={2}
          placeholder={
            mentions.length > 0 ? "输入需求…" : "输入需求，或使用 @ 引用画布上的节点（最多 10 个）"
          }
          onChange={(e) => onChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
          onKeyDown={onKeyDown}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            composedAtRef.current = Date.now();
          }}
          onClick={(e) => {
            const el = e.currentTarget;
            setTrigger(detectMentionTrigger(el.value, el.selectionStart ?? el.value.length));
          }}
          className="w-full resize-none bg-transparent px-1 py-1 text-[13px] leading-[18px]"
          style={{
            color: "var(--text-primary)",
            outline: "none",
            boxShadow: "none",
            border: "none",
          }}
        />

        <div className="flex items-center justify-between gap-1">
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              data-role="chat-upload"
              aria-label="上传图片"
              title="上传图片作为参考图（也可以直接把图拖进输入框）"
              disabled={uploading}
              onClick={() => uploadRef.current?.click()}
              className="flex h-[28px] w-[28px] items-center justify-center rounded-[8px] hover:bg-[var(--surface-raised)] disabled:opacity-50"
              style={{ color: "var(--text-secondary)" }}
            >
              {uploading ? (
                <Loader2 size={14} className="animate-spin" aria-hidden />
              ) : (
                <ImagePlus size={14} aria-hidden />
              )}
            </button>

            <button
              ref={skillBtnRef}
              type="button"
              data-role="chat-skill-picker"
              aria-label="选择技能包"
              aria-expanded={skillOpen}
              title="选择技能包"
              onClick={openSkill}
              className="flex h-[28px] w-[28px] items-center justify-center rounded-[8px] hover:bg-[var(--surface-raised)]"
              style={{ color: mentions.some((m) => m.kind === "skill") ? "var(--accent)" : "var(--text-secondary)" }}
            >
              <Sparkles size={14} aria-hidden />
            </button>

            <button
              ref={settingsBtnRef}
              type="button"
              data-role="model-settings"
              aria-label="模型设置"
              aria-expanded={settingsOpen}
              title="模型设置：语言模型与图片模型"
              onClick={openSettings}
              className="flex h-[28px] w-[28px] items-center justify-center rounded-[8px] hover:bg-[var(--surface-raised)]"
              style={{ color: "var(--text-secondary)" }}
            >
              <SlidersHorizontal size={14} aria-hidden />
            </button>
          </div>

          <input
            ref={uploadRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              void onFiles(files);
            }}
          />

          <button
            type="button"
            data-role="chat-send"
            aria-label="发送"
            disabled={(!draft.trim() && !mentions.some((m) => m.kind === "skill")) || busy}
            onClick={submit}
            className="flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-full disabled:opacity-40"
            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
          >
            <ArrowUp size={15} aria-hidden />
          </button>
        </div>
      </div>

      {popup}

      <SkillPicker open={skillOpen} onClose={() => setSkillOpen(false)} anchor={skillAnchor} />

      <ModelSettingsPopover
        open={settingsOpen}
        tab={settingsTab}
        onTab={setSettingsTab}
        onClose={() => setSettingsOpen(false)}
        anchor={settingsAnchor}
      />
    </div>
  );
}
