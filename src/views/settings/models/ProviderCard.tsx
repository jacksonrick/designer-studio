import { AUTH_STYLE_OPTIONS, type AuthStyle, type ImageModelSpec, type LlmModelSpec, type ProviderSpec } from "../../../models/catalog";
import {
  resetModelOverride,
  resetProviderAuthStyle,
  resetProviderBaseUrl,
  withModelOverride,
  withProviderOverride,
  type UserLayer,
} from "../../../models/userLayer";
import { GhostButton, inputStyle } from "../shared";
import { DraftInput, Tag } from "./DraftInput";
import { KeyEditor } from "./KeyEditor";
import { ModelRow } from "./ModelRow";

interface Props {
  provider: ProviderSpec;
  imageModels: ImageModelSpec[];
  llmModels: LlmModelSpec[];
  layer: UserLayer;
  commit: (next: UserLayer) => void;
}

/**
 * 内置供应商卡片：只允许配置 **baseUrl / 鉴权方式（供应商级 / 模型级）与密钥（供应商级 / 模型级）**。
 * 供应商 / 模型列表、modelCode、协议、启用状态、单价都由内置 catalog 维护，用户不能改。
 */
export function ProviderCard({ provider, imageModels, llmModels, layer, commit }: Props) {
  return (
    <section
      className="rounded-[12px] p-3"
      style={{
        background: "var(--surface-raised)",
        border: "0.5px solid var(--border-subtle)",
      }}
    >
      <header className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3 className="truncate text-[15px] leading-[20px] font-medium">
            {provider.displayName}
          </h3>
          {!provider.enabled && <Tag tone="warn">已停用</Tag>}
        </div>
      </header>

      {provider.description && (
        <p className="mt-1 text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          {provider.description}
        </p>
      )}

      <div className="mt-3 flex flex-col gap-1">
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
          baseUrl（全局地址）
        </span>
        <div className="flex items-center gap-1.5">
          <DraftInput
            value={provider.baseUrlOverridden ? provider.baseUrl : ""}
            placeholder={provider.defaultBaseUrl}
            mono
            ariaLabel={`${provider.displayName} 的 baseUrl`}
            onCommit={(next) =>
              commit(withProviderOverride(layer, provider.id, { baseUrl: next || null }))
            }
          />
          {provider.baseUrlOverridden && (
            <GhostButton onClick={() => commit(resetProviderBaseUrl(layer, provider.id))}>
              恢复默认
            </GhostButton>
          )}
        </div>
        {provider.consoleUrl && (
          <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            获取密钥：{provider.consoleUrl}（复制到浏览器打开）
          </span>
        )}
      </div>

      {/* 鉴权方式：接中转站必改（内置 google 是 x-goog-api-key，中转只认 Bearer） */}
      <div className="mt-3 flex flex-col gap-1">
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
          鉴权方式
        </span>
        <div className="flex items-center gap-1.5">
          <select
            aria-label={`${provider.displayName} 的鉴权方式`}
            value={provider.authStyle}
            onChange={(e) =>
              commit(
                withProviderOverride(layer, provider.id, {
                  authStyle: e.target.value as AuthStyle,
                }),
              )
            }
            className="min-w-0 flex-1 rounded-[8px] px-2.5 text-[13px] leading-[18px]"
            style={inputStyle}
          >
            {AUTH_STYLE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
                {opt.value === provider.defaultAuthStyle ? "（内置默认）" : ""}
              </option>
            ))}
          </select>
          {provider.authStyleOverridden && (
            <GhostButton onClick={() => commit(resetProviderAuthStyle(layer, provider.id))}>
              恢复默认
            </GhostButton>
          )}
        </div>
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          接 new-api / one-api 这类中转站时选 Bearer
        </span>
      </div>

      <div className="mt-3 rounded-[8px] p-2" style={{ background: "var(--surface-control)" }}>
        <KeyEditor
          scope="provider"
          scopeId={provider.id}
          label="全局密钥"
          hint={
            provider.keyHint
              ? `格式：${provider.keyHint}。该供应商下所有模型默认共用此密钥。`
              : "该供应商下所有模型默认共用此密钥。"
          }
        />
      </div>

      {/* 图像模型 */}
      <div className="mt-3 flex flex-col gap-2">
        <span className="text-[13px] leading-[18px] font-medium">
          图像模型（{imageModels.length}）
        </span>

        {imageModels.length === 0 ? (
          <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            该供应商没有内置图像模型。
          </span>
        ) : (
          imageModels.map((m) => (
            <ModelRow
              key={m.id}
              kind="image"
              model={m}
              providerBaseUrl={provider.baseUrl}
              baseUrlOverridden={m.baseUrlOverridden}
              onBaseUrl={(next) => commit(withModelOverride(layer, m.id, { baseUrl: next }))}
              onResetBaseUrl={() => commit(resetModelOverride(layer, m.id, ["baseUrl"]))}
              providerAuthStyle={provider.authStyle}
              onAuthStyle={(next) => commit(withModelOverride(layer, m.id, { authStyle: next }))}
            />
          ))
        )}
      </div>

      {/* 语言模型 */}
      <div className="mt-3 flex flex-col gap-2">
        <span className="text-[13px] leading-[18px] font-medium">
          语言模型（{llmModels.length}）
        </span>

        {llmModels.length === 0 ? (
          <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            该供应商没有内置语言模型。
          </span>
        ) : (
          llmModels.map((m) => (
            <ModelRow
              key={m.id}
              kind="llm"
              model={m}
              providerBaseUrl={provider.baseUrl}
              baseUrlOverridden={m.baseUrlOverridden}
              onBaseUrl={(next) => commit(withModelOverride(layer, m.id, { baseUrl: next }))}
              onResetBaseUrl={() => commit(resetModelOverride(layer, m.id, ["baseUrl"]))}
              providerAuthStyle={provider.authStyle}
              onAuthStyle={(next) => commit(withModelOverride(layer, m.id, { authStyle: next }))}
            />
          ))
        )}
      </div>
    </section>
  );
}
