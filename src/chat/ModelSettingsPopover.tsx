/**
 * Agent 模型设置浮窗。
 *
 * 入口是发送按钮左侧的小图标；两栏：
 * - **语言模型**：决定谁理解需求、写提示词；含**思考强度**（极高 / 高 / 中 / 低 / 关，默认中，
 *   按供应商映射成原生参数，见 `models/reasoning.ts`）；
 * - **图片模型**：决定出图用哪个模型。
 *
 * 每一栏的第一项是「默认」：跟随「设置 → 默认模型」里的默认模型（首次使用就勾它）；
 * 第二项是「自动选择」。用户手动选过之后保留其选择。
 */

import { useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";
import { AUTO_MODEL, useChatStore } from "../store/chat";
import { availableLlmModels } from "../agent/intent";
import { mentionableModels } from "../agent/mentions";
import { getImageModel, isLocalModel, providerLabel } from "../models/catalog";
import { EFFORT_LEVELS } from "../models/reasoning";
import { useCredentialsStore } from "../store/credentials";
import { useSettingsStore } from "../store/settings";

type Tab = "llm" | "image";

export function ModelSettingsPopover({
  open,
  tab,
  onTab,
  onClose,
  anchor,
}: {
  open: boolean;
  tab: Tab;
  onTab: (tab: Tab) => void;
  onClose: () => void;
  /** 浮窗定位（屏幕坐标，贴着触发按钮往上弹） */
  anchor: { left: number; bottom: number } | null;
}) {
  const llmModelId = useChatStore((s) => s.llmModelId);
  const setLlmModelId = useChatStore((s) => s.setLlmModelId);
  const imageModelId = useChatStore((s) => s.imageModelId);
  const setImageModelId = useChatStore((s) => s.setImageModelId);
  const effort = useChatStore((s) => s.effort);
  const setEffort = useChatStore((s) => s.setEffort);
  const keys = useCredentialsStore((s) => s.items);
  const defaultLlmModelId = useSettingsStore((s) => s.defaultLlmModelId);
  const defaultImageModelId = useSettingsStore((s) => s.defaultImageModelId);

  const llmModels = useMemo(() => availableLlmModels(), [keys]);
  const imageModels = useMemo(() => mentionableModels(), [keys, imageModelId]);
  const panelRef = useRef<HTMLDivElement>(null);

  const defaultLlm = llmModels.find((m) => m.id === defaultLlmModelId) ?? null;
  // 本地模型（图像处理算法）不能当默认模型：这里不把它显示成「默认 · xxx」
  const defaultImageLabel =
    (defaultImageModelId && !isLocalModel(defaultImageModelId)
      ? imageModels.find((m) => m.id === defaultImageModelId)?.label ??
        getImageModel(defaultImageModelId)?.displayName
      : undefined) ?? null;

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      const target = e.target as Node;
      if (panelRef.current?.contains(target)) return;
      // 点触发按钮本身由按钮自己处理，避免点一下就关再开
      if ((target as HTMLElement)?.closest?.('[data-role="model-settings"]')) return;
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
      data-role="model-settings-popover"
      role="dialog"
      aria-label="选择模型"
      className="fixed z-[1000] flex w-[320px] flex-col gap-2 rounded-[14px] p-3"
      style={{
        left: anchor.left,
        bottom: anchor.bottom,
        transform: "translateX(-100%)",
        background: "var(--surface-raised)",
        border: "0.5px solid var(--border-subtle)",
        boxShadow: "0 16px 40px rgba(0,0,0,0.45)",
      }}
    >
      <span className="text-[13px] leading-[18px] font-medium">选择模型</span>

      {/* 两栏切换 */}
      <div
        className="grid grid-cols-2 gap-1 rounded-[10px] p-1"
        style={{ background: "var(--surface-control)" }}
        role="tablist"
      >
        {(
          [
            ["llm", "语言模型"],
            ["image", "图片模型"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            data-role={`model-tab-${key}`}
            aria-selected={tab === key}
            onClick={() => onTab(key)}
            className="h-[30px] rounded-[8px] text-[13px] leading-[18px]"
            style={{
              background: tab === key ? "var(--surface-raised)" : "transparent",
              color: tab === key ? "var(--text-primary)" : "var(--text-secondary)",
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "llm" ? (
        <div className="flex flex-col gap-1">
          <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            思考强度
          </span>
          <div className="grid grid-cols-5 gap-1" role="group" aria-label="思考强度">
            {EFFORT_LEVELS.map((level) => (
              <button
                key={level.id}
                type="button"
                data-role={`effort-${level.id}`}
                aria-pressed={effort === level.id}
                title={level.hint}
                onClick={() => setEffort(level.id)}
                className="h-[24px] rounded-[8px] text-[12px] leading-[18px]"
                style={{
                  background: "var(--surface-control)",
                  color: effort === level.id ? "var(--text-primary)" : "var(--text-secondary)",
                  border:
                    effort === level.id
                      ? "1px solid var(--text-primary)"
                      : "0.5px solid var(--border-subtle)",
                }}
              >
                {level.label}
              </button>
            ))}
          </div>

          <span
            className="mt-1 text-[12px] leading-[16px]"
            style={{ color: "var(--text-tertiary)" }}
          >
            语言模型
          </span>
          <div className="flex max-h-[240px] flex-col gap-0.5 overflow-y-auto">
            <ModelRow
              label={defaultLlm ? `默认 · ${defaultLlm.displayName}` : "默认"}
              hint={
                defaultLlm
                  ? "跟随「设置 → 默认模型」的 LLM 默认模型"
                  : "还没设默认模型：等同自动选择（设置 → 默认模型）"
              }
              active={llmModelId === null}
              onPick={() => setLlmModelId(null)}
            />
            <ModelRow
              label="自动选择"
              hint="按供应商优先级挑一个已配密钥的模型"
              active={llmModelId === AUTO_MODEL}
              onPick={() => setLlmModelId(AUTO_MODEL)}
            />
            {llmModels.map((m) => (
              <ModelRow
                key={m.id}
                label={m.displayName}
                hint={providerLabel(m.providerId)}
                active={llmModelId === m.id}
                onPick={() => setLlmModelId(m.id)}
              />
            ))}
            {llmModels.length === 0 && (
              <span
                className="px-2 py-1.5 text-[12px] leading-[16px]"
                style={{ color: "var(--text-tertiary)" }}
              >
                还没有可用的语言模型（到「设置 → 密钥」接入）
              </span>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            图片模型
          </span>
          <div className="flex max-h-[280px] flex-col gap-0.5 overflow-y-auto">
            <ModelRow
              label={defaultImageLabel ? `默认 · ${defaultImageLabel}` : "默认"}
              hint={
                defaultImageLabel
                  ? "跟随「设置 → 默认模型」的图像默认模型"
                  : "还没设默认模型：等同自动（设置 → 默认模型）"
              }
              active={imageModelId === null}
              onPick={() => setImageModelId(null)}
            />
            <ModelRow
              label="自动选择"
              hint="由 Agent 按能力自动选"
              active={imageModelId === AUTO_MODEL}
              onPick={() => setImageModelId(AUTO_MODEL)}
            />
            {imageModels.map((m) => (
              <ModelRow
                key={m.id}
                label={m.label}
                hint=""
                active={imageModelId === m.id}
                onPick={() => setImageModelId(m.id)}
              />
            ))}
            {imageModels.length === 0 && (
              <span
                className="px-2 py-1.5 text-[12px] leading-[16px]"
                style={{ color: "var(--text-tertiary)" }}
              >
                还没有可用的图片模型（到「设置 → 密钥」接入）
              </span>
            )}
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}

function ModelRow({
  label,
  hint,
  active,
  onPick,
}: {
  label: string;
  hint: string;
  active: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={active}
      data-role="model-option"
      onClick={onPick}
      className="flex w-full items-center gap-2 rounded-[8px] px-2 py-1.5 text-left hover:bg-[var(--surface-control)]"
      style={{ color: "var(--text-primary)" }}
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] leading-[18px]">{label}</span>
        {hint && (
          <span
            className="block truncate text-[11px] leading-[15px]"
            style={{ color: "var(--text-tertiary)" }}
          >
            {hint}
          </span>
        )}
      </span>
      <span
        aria-hidden
        className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full"
        style={{
          border: active ? "none" : "1px solid var(--border-strong)",
          background: active ? "var(--accent)" : "transparent",
          color: active ? "var(--accent-text)" : "var(--text-tertiary)",
        }}
      >
        <Check size={11} />
      </span>
    </button>
  );
}
