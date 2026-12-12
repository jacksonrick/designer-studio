/**
 * Agent 浮窗的「历史对话」列表（2026-12-11 用户要求：右上角能看所有历史对话并切换）。
 *
 * - 当前对话不在列表里（它就是窗口里正在显示的那条），标题行单独展示；
 * - 点一条历史 → 当前对话归档、目标对话变当前（`switchConversation`）；
 * - 行尾垃圾桶可删单条，不影响画布（对话只是记录，画布节点不会被动）；
 * - 点击浮层之外的任意位置关闭（右上角的历史按钮除外，它自己负责开关）。
 */

import { useEffect, useRef } from "react";
import { Trash2 } from "lucide-react";
import { useChatStore } from "../store/chat";

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ConversationList({ onClose }: { onClose: () => void }) {
  const conversations = useChatStore((s) => s.conversations);
  const messages = useChatStore((s) => s.messages);
  const switchConversation = useChatStore((s) => s.switchConversation);
  const deleteConversation = useChatStore((s) => s.deleteConversation);

  const firstUser = messages.find((m) => m.role === "user" && m.text.trim())?.text ?? "";
  const currentTitle = firstUser.replace(/\s+/g, " ").trim().slice(0, 24) || "新对话";

  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (rootRef.current?.contains(target)) return;
      // 历史按钮自己负责开关（toggle），交给它处理，避免点一下又被这里关掉。
      if (target.closest('[data-role="chat-history"]')) return;
      onClose();
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [onClose]);

  return (
    <div
      ref={rootRef}
      data-role="chat-history-panel"
      className="absolute top-[35px] right-18 z-10 flex max-h-[280px] w-[240px] flex-col overflow-hidden rounded-[10px]"
      style={{
        background: "var(--surface-raised)",
        border: "0.5px solid var(--border-subtle)",
        boxShadow: "var(--shadow-modal)",
      }}
      role="dialog"
      aria-label="历史对话"
    >
      <div
        className="flex shrink-0 items-center gap-2 border-b px-2.5 py-1.5"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          历史对话
        </span>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        <div className="mx-1 flex items-center gap-2 rounded-[6px] px-2 py-1.5">
          <span className="min-w-0 flex-1 truncate text-[12px] leading-[16px]">{currentTitle}</span>
          <span className="shrink-0 text-[11px]" style={{ color: "var(--text-tertiary)" }}>
            当前
          </span>
        </div>

        {conversations.length === 0 ? (
          <p
            className="px-2.5 py-2 text-[12px] leading-[18px]"
            style={{ color: "var(--text-tertiary)" }}
          >
            还没有历史对话。
          </p>
        ) : (
          conversations.map((conversation) => (
            <div
              key={conversation.id}
              className="group mx-1 flex items-center gap-1 rounded-[6px] hover:bg-[var(--surface-control)]"
            >
              <div
                data-role="chat-history-item"
                onClick={() => switchConversation(conversation.id)}
                className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left"
                title={`${conversation.title} · ${formatTime(conversation.updatedAt)}`}
              >
                <span className="min-w-0 flex-1 truncate text-[12px] leading-[16px]">
                  {conversation.title}
                </span>
                <span
                  className="shrink-0 text-[11px]"
                  style={{ color: "var(--text-tertiary)" }}
                >
                  {formatTime(conversation.updatedAt)}
                </span>
              </div>
              <button
                type="button"
                data-role="chat-history-delete"
                aria-label={`删除对话「${conversation.title}」`}
                title="删除这条对话"
                onClick={() => deleteConversation(conversation.id)}
                className="mr-1 flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[6px] hover:bg-[var(--surface-raised)]"
                style={{ color: "var(--text-danger)" }}
              >
                <Trash2 size={12} aria-hidden />
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
