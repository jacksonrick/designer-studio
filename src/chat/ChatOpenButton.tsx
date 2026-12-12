import { useChatStore } from "../store/chat";

/**
 * 「Agent」入口：放在**顶栏工具条**里（撤销 / 重做之后）。
 *
 * 2026-12-08 用户要求：从画布右上角挪到工具栏，并用**多色图标 + 渐变描边**做得显眼一些。
 * 点击 = 打开 / 收起 Agent 浮窗；显隐状态按项目各自记住（`store/chat.ts` 的 `open`）。
 */
export function ChatOpenButton() {
  const open = useChatStore((s) => s.open);
  const setOpen = useChatStore((s) => s.setOpen);

  return (
    <button
      type="button"
      data-role="chat-open"
      aria-pressed={open}
      onClick={() => setOpen(!open)}
      title={open ? "收起 Agent 浮窗" : "打开 Agent 浮窗"}
      aria-label={open ? "收起 Agent 浮窗" : "打开 Agent 浮窗"}
      className="flex h-[28px] items-center gap-1.5 rounded-[8px] border px-2 text-[13px] leading-[18px] font-medium"
      style={{
        borderColor: "var(--agent-border)",
        background: open ? "var(--surface-selected)" : "var(--agent-surface)",
        color: "var(--text-primary)",
      }}
    >
      <AgentIcon />
      <span>智能助手</span>
    </button>
  );
}

/** 多色图标：对话气泡 + 星芒，紫 → 粉 → 琥珀渐变（颜色全部走主题变量） */
function AgentIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
      <defs>
        <linearGradient id="agent-grad" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" style={{ stopColor: "var(--agent-grad-1)" }} />
          <stop offset="55%" style={{ stopColor: "var(--agent-grad-2)" }} />
          <stop offset="100%" style={{ stopColor: "var(--agent-grad-3)" }} />
        </linearGradient>
      </defs>
      <path
        d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4.2 3.4c-.5.4-1.3.05-1.3-.6V16A2.5 2.5 0 0 1 4 13.5z"
        fill="url(#agent-grad)"
        fillOpacity="0.2"
        stroke="url(#agent-grad)"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <path
        d="M12 7.2l1.1 2.5 2.5 1.1-2.5 1.1L12 14.4l-1.1-2.5-2.5-1.1 2.5-1.1z"
        fill="url(#agent-grad)"
      />
    </svg>
  );
}
