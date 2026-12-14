import { useEffect, useMemo, useRef, useState } from "react";
import { History, MessageSquarePlus, PanelRightClose } from "lucide-react";
import { AskCard } from "./AskCard";
import { MentionInput } from "./MentionInput";
import { RunCard } from "./RunCard";
import { ConversationList } from "./ConversationList";
import { Loader2 } from "lucide-react";
import { useChatStore } from "../store/chat";

/**
 * Agent 浮窗：悬浮在画布上方，不挤占画布宽度。
 *
 * - 右上角：新建对话（清空记录，模型设置保留）、隐藏浮窗（画布右上角的「Agent」按钮可再打开）；
 * - 显隐状态跟项目画布走（存进项目 chat JSON）；
 * - 对话只在被 `@` 的资源范围内工作（见 `src/agent/`）。
 */
export function ChatPanel() {
  const messages = useChatStore((s) => s.messages);
  const runs = useChatStore((s) => s.runs);
  const ask = useChatStore((s) => s.ask);
  const busy = useChatStore((s) => s.busy);
  const busyLabel = useChatStore((s) => s.busyLabel);
  const answerAsk = useChatStore((s) => s.answerAsk);
  const skipAsk = useChatStore((s) => s.skipAsk);
  const answerFields = useChatStore((s) => s.answerFields);
  const newConversation = useChatStore((s) => s.newConversation);
  const setOpen = useChatStore((s) => s.setOpen);

  const endRef = useRef<HTMLDivElement>(null);
  /**
   * 消息与执行卡**合并成一条时间线**（2026-12-11 用户反馈「二次追问跑到上一次模型回复上面」）。
   *
   * 以前是「先渲染全部 messages，再渲染全部 runs」，两条时间线各自排序，
   * 后发的追问气泡自然排到了上一张执行卡上面。现在两边都带 `ts`，按时间戳合并；
   * 同一毫秒时 message 在前（用户先说话，执行卡是它的结果）。
   */
  const timeline = useMemo(() => {
    const items: (
      | { kind: "msg"; ts: number; message: (typeof messages)[number] }
      | { kind: "run"; ts: number; run: (typeof runs)[number] }
    )[] = [
      ...messages.map((message) => ({ kind: "msg" as const, ts: message.ts || 0, message })),
      ...runs.map((run) => ({ kind: "run" as const, ts: run.ts || 0, run })),
    ];
    return items.sort((a, b) => a.ts - b.ts);
  }, [messages, runs]);
  /** 消息列表滚动容器（流式追加时要贴底跟随） */
  const listRef = useRef<HTMLDivElement>(null);
  /** 用户是否还停在底部：手动往上翻看历史时不要把他拽回来 */
  const stickRef = useRef(true);
  /** 历史对话浮层（右上角按钮开关） */
  const [historyOpen, setHistoryOpen] = useState(false);

  const onListScroll = () => {
    const el = listRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };

  // 新气泡 / 新卡片出现 = 用户想看新内容，重新贴底（手动往上翻之后又发一句也回到最新）
  useEffect(() => {
    stickRef.current = true;
  }, [messages.length, runs.length, ask?.id]);

  // 内容一变（含流式回复逐段追加、思考行出现）就贴底；只在用户本来就在底部时才跟随
  useEffect(() => {
    const el = listRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, runs, ask?.id, busy, busyLabel]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length, runs.length, ask?.id]);

  return (
    <aside
      data-role="chat-panel"
      aria-label="Agent 对话"
      className="chrome absolute top-3 right-3 bottom-3 z-30 flex w-[360px] flex-col overflow-hidden rounded-[16px] border"
      style={{
        borderColor: "var(--border-subtle)",
        boxShadow: "0 16px 48px rgba(0,0,0,0.45)",
      }}
    >
      <header
        className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <span className="text-[13px] leading-[18px] font-medium">Agent</span>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            data-role="chat-history"
            onClick={() => setHistoryOpen((open) => !open)}
            title="历史对话"
            aria-label="历史对话"
            aria-expanded={historyOpen}
            className="flex h-[28px] w-[28px] items-center justify-center rounded-[8px] hover:bg-[var(--surface-control)]"
            style={{ color: historyOpen ? "var(--text-primary)" : "var(--text-secondary)" }}
          >
            <History size={15} aria-hidden />
          </button>
          <button
            type="button"
            data-role="chat-new"
            onClick={() => {
              setHistoryOpen(false);
              newConversation();
            }}
            title="新建对话"
            aria-label="新建对话"
            className="flex h-[28px] w-[28px] items-center justify-center rounded-[8px] hover:bg-[var(--surface-control)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <MessageSquarePlus size={15} aria-hidden />
          </button>
          <button
            type="button"
            data-role="chat-hide"
            onClick={() => setOpen(false)}
            title="隐藏 Agent 浮窗"
            aria-label="隐藏浮窗"
            className="flex h-[28px] w-[28px] items-center justify-center rounded-[8px] hover:bg-[var(--surface-control)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <PanelRightClose size={15} aria-hidden />
          </button>
        </div>
      </header>

      {historyOpen && <ConversationList onClose={() => setHistoryOpen(false)} />}

      <div
        ref={listRef}
        onScroll={onListScroll}
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 py-3"
      >
        {timeline.map((item) =>
          item.kind === "run" ? (
            <RunCard key={item.run.id} run={item.run} />
          ) : (
          <div
            key={item.message.id}
            className={item.message.role === "user" ? "flex justify-end" : "flex justify-start"}
          >
            <div
              data-role="chat-message"
              className="max-w-[86%] rounded-[12px] px-3 py-2 text-[13px] leading-[18px] whitespace-pre-wrap"
              style={{
                background: item.message.role === "user" ? "var(--accent)" : "var(--surface-raised)",
                color: item.message.role === "user" ? "var(--accent-text)" : "var(--text-primary)",
                border: item.message.role === "user" ? "none" : "0.5px solid var(--border-subtle)",
              }}
            >
              {item.message.mentions && item.message.mentions.length > 0 && (
                <div className="mb-1 flex flex-wrap gap-1">
                  {item.message.mentions.map((mention) => (
                    <span
                      key={`${mention.kind}:${mention.id}`}
                      className="rounded-[6px] px-1.5 py-0.5 text-[11px] leading-[15px]"
                      style={{ background: "rgba(255,255,255,0.16)", color: "inherit" }}
                    >
                      @{mention.label}
                    </span>
                  ))}
                </div>
              )}
              {item.message.text}
            </div>
          </div>
          ),
        )}

        {busy && (
          <div
            data-role="chat-busy"
            className="flex items-center gap-1.5 px-1 text-[12px] leading-[16px]"
            style={{ color: "var(--text-tertiary)" }}
          >
            <Loader2 size={12} className="animate-spin" aria-hidden />
            {busyLabel ?? "思考中…"}
          </div>
        )}

        {ask && (
          <AskCard
            ask={ask}
            onAnswer={(v) => void answerAsk(v)}
            onSubmitFields={(values) => void answerFields(values)}
            onSkip={() => void skipAsk()}
          />
        )}

        <div ref={endRef} />
      </div>

      <MentionInput />
    </aside>
  );
}
