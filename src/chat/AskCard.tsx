import { useState } from "react";
import { motion } from "framer-motion";
import { Info } from "lucide-react";
import { Tooltip } from "../components/ui/Tooltip";
import type { Ask, AskField } from "../store/chat";
import type { SkillAnswers } from "../providers/types";

/** 单选 / 多选统一平铺按钮（卡片里也用同一套 chips） */
function ChoiceRow({
  field,
  value,
  onToggle,
}: {
  field: AskField;
  value: string | string[];
  onToggle: (next: string | string[]) => void;
}) {
  const multi = field.type === "multiselect";
  const selected = multi
    ? Array.isArray(value)
      ? value
      : value
        ? [value]
        : []
    : [Array.isArray(value) ? (value[0] ?? "") : String(value ?? "")];
  return (
    <div className="flex flex-wrap gap-1.5" data-role="ask-choices">
      {(field.options ?? []).map((opt) => {
        const active = selected.includes(opt);
        return (
          <button
            key={opt}
            type="button"
            data-role="ask-option"
            data-option-value={opt}
            aria-pressed={active}
            onClick={() => {
              if (!multi) {
                onToggle(active ? "" : opt);
                return;
              }
              const next = active ? selected.filter((v) => v !== opt) : [...selected, opt];
              onToggle(next);
            }}
            className="rounded-[8px] px-2.5 py-1.5 text-[13px] leading-[18px]"
            style={{
              background: active ? "var(--accent)" : "transparent",
              color: active ? "var(--accent-text)" : "var(--text-primary)",
              border: `0.5px solid ${active ? "var(--accent)" : "var(--border-strong)"}`,
            }}
          >
            {opt}
          </button>
        );
      })}
    </div>
  );
}

/**
 * 一张卡问完所有缺项：全部填好点一次「发送」，用户答案只产生**一条**气泡。
 *
 * 2026-12-13：字段由模型理解 SOP 后给出（`ask.fields`），这里只负责渲染与回收，
 * 不再有槽位 / 类型推导。
 */
function AskFields({
  ask,
  onSubmit,
  onSkip,
}: {
  ask: Ask;
  onSubmit: (answers: SkillAnswers) => void;
  onSkip: () => void;
}) {
  const fields = ask.fields ?? [];
  const [values, setValues] = useState<SkillAnswers>({});

  const setValue = (id: string, next: string | string[]) =>
    setValues((prev) => ({ ...prev, [id]: next }));

  return (
    <div className="flex flex-col gap-2.5">
      {fields.map((field) => {
        const value = values[field.id] ?? "";
        const options = field.options ?? [];
        const hasOptions = options.length > 0;
        return (
          <div key={field.id} data-role="ask-field" data-field-id={field.id}>
            <div className="mb-1 flex items-center gap-1 text-[12px] leading-[16px]">
              <span style={{ color: "var(--text-secondary)" }}>{field.label}</span>
              {field.hint && (
                <Tooltip content={field.hint} placement="top">
                  <button
                    type="button"
                    aria-label={`${field.label}的说明`}
                    className="flex h-[16px] w-[16px] items-center justify-center rounded-full"
                    style={{ color: "var(--text-tertiary)" }}
                  >
                    <Info size={12} aria-hidden />
                  </button>
                </Tooltip>
              )}
            </div>

            {field.type === "boolean" ? (
              <div className="flex gap-1.5">
                {["是", "否"].map((opt) => {
                  const active = value === opt;
                  return (
                    <button
                      key={opt}
                      type="button"
                      data-role="ask-option"
                      aria-pressed={active}
                      onClick={() => setValue(field.id, active ? "" : opt)}
                      className="rounded-[8px] px-2.5 py-1.5 text-[13px] leading-[18px]"
                      style={{
                        background: active ? "var(--accent)" : "transparent",
                        color: active ? "var(--accent-text)" : "var(--text-primary)",
                        border: `0.5px solid ${active ? "var(--accent)" : "var(--border-strong)"}`,
                      }}
                    >
                      {opt}
                    </button>
                  );
                })}
              </div>
            ) : hasOptions ? (
              <ChoiceRow field={field} value={value} onToggle={(next) => setValue(field.id, next)} />
            ) : (
              <input
                value={Array.isArray(value) ? value.join("、") : value}
                onChange={(e) => setValue(field.id, e.target.value)}
                placeholder={field.placeholder ?? ""}
                data-role="ask-input"
                data-field-id={field.id}
                className="w-full h-[32px] rounded-[8px] px-2.5 text-[13px]"
                style={{
                  // 输入框比卡片深一档（--surface-app + 描边），否则看不出输入区
                  background: "var(--surface-app)",
                  color: "var(--text-primary)",
                  border: "0.5px solid var(--border-strong)",
                }}
              />
            )}
            {field.type === "color" && (
              <div className="mt-1 flex items-center gap-1.5 text-[11px]" style={{ color: "var(--text-tertiary)" }}>
                <span
                  className="inline-block h-[12px] w-[12px] rounded-full"
                  style={{
                    background: /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(value))
                      ? String(value)
                      : "transparent",
                    border: "0.5px solid var(--border-strong)",
                  }}
                  aria-hidden
                />
                {value}
              </div>
            )}
          </div>
        );
      })}

      <div className="mt-1 flex items-center justify-between">
        <button
          type="button"
          onClick={onSkip}
          className="rounded-[8px] p-1 text-[12px] leading-[16px]"
          style={{ color: "var(--text-tertiary)" }}
        >
          跳过补充
        </button>
        <button
          type="button"
          data-role="ask-submit"
          onClick={() => onSubmit(values)}
          className="rounded-[8px] px-3 py-1.5 text-[13px]"
          style={{ background: "var(--accent)", color: "var(--accent-text)" }}
        >
          发送
        </button>
      </div>
    </div>
  );
}

export function AskCard({
  ask,
  onAnswer,
  onSubmitFields,
  onSkip,
}: {
  ask: Ask;
  onAnswer: (value: string) => void;
  /** 补充信息卡：一次提交所有字段 */
  onSubmitFields: (answers: SkillAnswers) => void;
  onSkip: () => void;
}) {
  const [freeText, setFreeText] = useState("");
  const title =
    ask.kind === "direction" ? "方案确认" : ask.title?.trim() ? ask.title : "补充信息";
  const isForm = (ask.fields?.length ?? 0) > 0;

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
      aria-label={title}
      data-role="ask-card"
      data-ask-kind={ask.kind ?? "ask"}
    >
      <div className="mb-1 text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
        {title}
      </div>
      <p className="mb-2 text-[13px] leading-[18px]">{ask.question}</p>

      {isForm ? (
        <AskFields ask={ask} onSubmit={onSubmitFields} onSkip={onSkip} />
      ) : (
        <>
          <div className="flex flex-wrap gap-1.5">
            {ask.options.map((opt) => (
              <button
                key={opt.value}
                type="button"
                data-role="ask-option"
                onClick={() => onAnswer(opt.value)}
                className="rounded-[8px] px-2.5 py-1.5 text-[13px] leading-[18px] text-left"
                style={{
                  border: "0.5px solid var(--border-strong)",
                  color: "var(--text-primary)",
                  maxWidth: ask.kind === "direction" ? "100%" : undefined,
                }}
              >
                <span className="block">{opt.label}</span>
                {opt.hint && (
                  <span
                    className="mt-0.5 block text-[11px] leading-[15px]"
                    style={{ color: "var(--text-tertiary)" }}
                  >
                    {opt.hint}
                  </span>
                )}
              </button>
            ))}
          </div>

          {ask.allowFreeText && (
            <form
              className="mt-2 flex gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                if (freeText.trim()) onAnswer(freeText.trim());
              }}
            >
              <input
                value={freeText}
                onChange={(e) => setFreeText(e.target.value)}
                placeholder="或者直接输入"
                data-role="ask-input"
                className="min-w-0 flex-1 rounded-[8px] px-2.5 text-[13px]"
                style={{
                  background: "var(--surface-app)",
                  color: "var(--text-primary)",
                  border: "0.5px solid var(--border-strong)",
                }}
              />
              <button
                type="submit"
                disabled={!freeText.trim()}
                className="rounded-[8px] px-2.5 py-1.5 text-[13px] disabled:opacity-40"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
              >
                发送
              </button>
            </form>
          )}

          <button
            type="button"
            onClick={onSkip}
            className="mt-2 rounded-[8px] p-1 text-[12px] leading-[16px]"
            style={{ color: "var(--text-tertiary)" }}
          >
            跳过
          </button>
        </>
      )}
    </motion.section>
  );
}
