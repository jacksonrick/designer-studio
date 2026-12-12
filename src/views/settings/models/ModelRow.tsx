import { useState } from "react";
import { Settings2 } from "lucide-react";
import {
  AUTH_STYLE_OPTIONS,
  type AuthStyle,
  type ImageModelSpec,
  type LlmModelSpec,
} from "../../../models/catalog";
import { hasPrice } from "../../../models/pricing";
import { featureLabel } from "../../../models/features";
import { GhostButton, inputStyle } from "../shared";
import { DraftInput, Tag } from "./DraftInput";
import { KeyEditor } from "./KeyEditor";

export interface ModelRowProps {
  kind: "image" | "llm";
  model: ImageModelSpec | LlmModelSpec;
  providerBaseUrl: string;
  /** 该模型的 baseUrl 是否被用户覆盖了（用于显示「恢复默认」） */
  baseUrlOverridden: boolean;
  /** 提交模型级 baseUrl 覆盖（空串 = 清除覆盖） */
  onBaseUrl: (next: string | null) => void;
  onResetBaseUrl: () => void;
  /** 供应商当前生效的鉴权方式（「跟随供应商」时显示的实际值） */
  providerAuthStyle: AuthStyle;
  /** 提交模型级鉴权方式覆盖（空串 = 跟随供应商） */
  onAuthStyle: (next: AuthStyle | null) => void;
}

/**
 * 内置模型行：**只读展示 + 三个可配项**（模型级 baseUrl、模型级鉴权方式、模型级密钥）。
 * 供应商 / 模型列表、modelCode、协议、启用状态、单价都由内置 catalog 维护，用户不能改。
 */
export function ModelRow({
  kind,
  model,
  providerBaseUrl,
  baseUrlOverridden,
  onBaseUrl,
  onResetBaseUrl,
  providerAuthStyle,
  onAuthStyle,
}: ModelRowProps) {
  const [showCustom, setShowCustom] = useState(false);

  const llm = kind === "llm" ? (model as LlmModelSpec) : null;
  const image = kind === "image" ? (model as ImageModelSpec) : null;

  return (
    <div
      className="rounded-[8px] p-2"
      style={{
        background: "var(--surface-control)",
        border: "0.5px solid var(--border-subtle)",
        opacity: model.enabled ? 1 : 0.6,
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[13px] leading-[18px] font-medium">
            {model.displayName}
            <span
              className="text-[12px] leading-[16px] ml-2"
              style={{ color: "var(--text-secondary)", fontFamily: "var(--font-mono)" }}
            >
              {model.modelCode}
            </span>
          </span>
          {!model.enabled && <Tag tone="warn">已停用</Tag>}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <GhostButton onClick={() => setShowCustom((v) => !v)}>
            <span className="flex items-center gap-1">
              <Settings2 size={13} aria-hidden />
              自定义
            </span>
          </GhostButton>
        </div>
      </div>

      {model.description && (
        <p className="mt-0.5 text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          {model.description}
        </p>
      )}

      {/* 以下都是内置信息，只读 */}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Tag>{llm ? llm.api : (image?.imageApi ?? "—")}</Tag>

        {llm && (
          <>
            <Tag>{llm.supportsToolCalling ? "支持工具调用" : "不支持工具调用"}</Tag>
            {llm.supportsVision && <Tag>视觉输入</Tag>}
            {llm.contextWindow ? <Tag>{Math.round(llm.contextWindow / 1000)}K 上下文</Tag> : null}
            {hasPrice(llm.pricing?.input) ? <Tag>输入 ¥{llm.pricing?.input} / 百万</Tag> : null}
            {hasPrice(llm.pricing?.output) ? <Tag>输出 ¥{llm.pricing?.output} / 百万</Tag> : null}
          </>
        )}

        {image && (
          <>
            {image.kind === "local" ? (
              <Tag>免费</Tag>
            ) : hasPrice(image.pricing.estimateUsd) ? (
              <Tag>¥{image.pricing.estimateUsd} / 张</Tag>
            ) : (
              <Tag tone="warn">未内置单价</Tag>
            )}
            {image.limits.maxReferences ? <Tag>参考图 ≤{image.limits.maxReferences}</Tag> : null}
          </>
        )}
      </div>

      {image && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {image.features.map((f) => (
            <span
              key={f}
              className="rounded-[6px] px-1.5 py-0.5 text-[12px] leading-[16px]"
              style={{ background: "var(--surface-raised)", color: "var(--text-secondary)" }}
            >
              {featureLabel(f)}
            </span>
          ))}
        </div>
      )}

      {showCustom && (
        <div className="mt-2 flex flex-col gap-3 rounded-[8px] p-2" style={{ background: "var(--surface-raised)" }}>
          <div className="flex flex-col gap-1">
            <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
              baseUrl（留空则用全局地址）
            </span>
            <div className="flex items-center gap-1.5">
              <DraftInput
                value={model.baseUrlOverridden ? model.baseUrl : ""}
                mono
                placeholder={providerBaseUrl || "https://..."}
                ariaLabel={`${model.displayName} 的 baseUrl`}
                onCommit={(next) => onBaseUrl(next || null)}
              />
              {baseUrlOverridden && <GhostButton onClick={onResetBaseUrl}>恢复默认</GhostButton>}
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
              鉴权方式（留空则跟随供应商）
            </span>
            <select
              aria-label={`${model.displayName} 的鉴权方式`}
              value={model.authStyleOverridden ? (model.authStyle ?? "") : ""}
              onChange={(e) => onAuthStyle(e.target.value ? (e.target.value as AuthStyle) : null)}
              className="min-w-0 rounded-[8px] px-2.5 text-[13px] leading-[18px]"
              style={inputStyle}
            >
              <option value="">跟随供应商（{providerAuthStyle}）</option>
              {AUTH_STYLE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-col gap-1">
            <KeyEditor
              scope="model"
              scopeId={model.id}
              label="模型级密钥（覆盖供应商密钥）"
              hint="不填则继承供应商密钥；接中转时常用「同一个 baseUrl + 另一个密钥」。"
            />
          </div>
        </div>
      )}
    </div>
  );
}
