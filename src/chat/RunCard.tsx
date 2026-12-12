/**
 * 一次 Agent 运行的执行状态卡：模型理解结果 + 每个动作的执行状态。
 *
 * 不是「计划审批卡」—— 默认直接生成；只有技能包声明了审批门时才会出现确认按钮。
 */

import { motion } from "framer-motion";
import { Check, Loader2, Play, X } from "lucide-react";
import { useChatStore, type ActionState, type AgentRun } from "../store/chat";
import { formatCny, formatDuration } from "../lib/util";

const STATUS_COLOR: Record<ActionState["status"], string> = {
  pending: "var(--text-tertiary)",
  running: "var(--status-info)",
  done: "var(--status-success)",
  error: "var(--status-danger)",
};

const RUN_LABEL: Record<AgentRun["status"], string> = {
  planning: "理解需求中",
  running: "生成中",
  done: "已完成",
  error: "已中断",
  "awaiting-approval": "待你确认",
};

export function RunCard({ run }: { run: AgentRun }) {
  const busy = useChatStore((s) => s.busy);
  const pending = useChatStore((s) => s.pending);
  const approvePlan = useChatStore((s) => s.approvePlan);
  const cancelPlan = useChatStore((s) => s.cancelPlan);

  const awaiting = run.status === "awaiting-approval" && pending !== null;
  // 什么都不说的卡不该出现（曾出现「只有标题、正文空白」的卡，2026-12-11 用户反馈）
  const empty =
    !run.reply.trim() &&
    !run.thinking &&
    run.actions.length === 0 &&
    run.notes.length === 0 &&
    !awaiting;
  if (empty && run.status !== "planning") return null;

  return (
    <motion.section
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ type: "spring", bounce: 0, duration: 0.4 }}
      className="rounded-[12px] p-3"
      style={{
        background: "var(--surface-raised)",
        border: "0.5px solid var(--border-subtle)",
      }}
      aria-label="Agent 执行状态"
      data-role="run-card"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          {run.planner ?? "Agent"}
        </span>
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          {RUN_LABEL[run.status]}
        </span>
      </div>

      {run.reply.trim() && (
        <p
          className="mb-2 text-[13px] leading-[18px] whitespace-pre-wrap"
          style={{ color: "var(--text-primary)" }}
          data-role="run-reply"
        >
          {run.reply}
        </p>
      )}

      {run.thinking && (
        <p
          className="mb-2 text-[12px] leading-[16px]"
          style={{ color: "var(--text-secondary)" }}
          data-role="run-thinking"
        >
          {run.thinking}
        </p>
      )}

      {run.status === "planning" && run.actions.length === 0 && (
        <div className="flex items-center gap-2 text-[13px] leading-[18px]">
          <Loader2 size={14} className="animate-spin" aria-hidden />
          正在理解需求并写提示词…
        </div>
      )}

      {run.actions.length > 0 && (
        <ol className="flex flex-col gap-2">
          {run.actions.map((action, i) => (
            <li key={action.id} className="flex items-start gap-2" data-role="run-action">
              <span
                className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center"
                style={{ color: STATUS_COLOR[action.status] }}
                aria-hidden
              >
                {action.status === "running" ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : action.status === "done" ? (
                  <Check size={14} />
                ) : (
                  <span className="text-[12px]">{i + 1}</span>
                )}
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[13px] leading-[18px]">
                  {action.title}
                  <span style={{ color: "var(--text-tertiary)" }}> · {action.toolName}</span>
                  {action.modelName && (
                    <span style={{ color: "var(--text-tertiary)" }}> · {action.modelName}</span>
                  )}
                </div>
                <div
                  className="text-[12px] leading-[16px]"
                  style={{ color: "var(--text-tertiary)" }}
                >
                  {formatCny(action.costCny)}
                  {action.durationMs > 0 ? ` · ${formatDuration(action.durationMs)}` : ""}
                </div>
                {action.note && (
                  <div
                    className="mt-0.5 text-[12px] leading-[16px]"
                    style={{
                      color:
                        action.status === "error"
                          ? "var(--status-danger)"
                          : "var(--text-tertiary)",
                    }}
                  >
                    {action.note}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}

      {run.notes.length > 0 && (
        <ul className="mt-2 flex flex-col gap-0.5">
          {run.notes.map((note) => (
            <li
              key={note}
              className="text-[12px] leading-[16px]"
              style={{ color: "var(--text-tertiary)" }}
            >
              · {note}
            </li>
          ))}
        </ul>
      )}

      <div
        className="flex items-center justify-between"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        {awaiting && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={cancelPlan}
              className="flex h-[28px] items-center gap-1 rounded-[8px] px-2 text-[13px]"
              style={{ color: "var(--text-secondary)" }}
            >
              <X size={14} aria-hidden />
              取消
            </button>
            <button
              type="button"
              onClick={() => void approvePlan()}
              disabled={busy}
              data-role="approve-plan"
              className="flex h-[28px] items-center gap-1 rounded-[8px] px-2.5 text-[13px] font-medium disabled:opacity-40"
              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
            >
              <Play size={14} aria-hidden />
              确认生成
            </button>
          </div>
        )}
      </div>
    </motion.section>
  );
}
