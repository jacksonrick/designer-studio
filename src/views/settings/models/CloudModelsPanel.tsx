import { useState } from "react";
import { useCatalogStore } from "../../../store/catalog";
import { hasKeyForModel, useCredentialsStore } from "../../../store/credentials";
import type { UserLayer } from "../../../models/userLayer";
import { Notice } from "../shared";
import { ProviderCard } from "./ProviderCard";

/**
 * 在线（云）模型：供应商标签页 → 每个供应商内再分图像 / 语言模型。
 * 供应商与模型列表全部内置，用户只能配置 baseUrl 与密钥（每种模型都需要定制适配，不开放自定义）。
 */
export function CloudModelsPanel() {
  const effective = useCatalogStore((s) => s.effective);
  const layer = useCatalogStore((s) => s.layer);
  const saveLayer = useCatalogStore((s) => s.saveLayer);
  const saving = useCatalogStore((s) => s.saving);
  const keys = useCredentialsStore((s) => s.items);

  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string } | null>(
    null,
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);

  async function commit(next: UserLayer) {
    const errors = await saveLayer(next);
    if (errors.length > 0) {
      setMessage({ tone: "danger", text: errors.join("；") });
    } else {
      setMessage({ tone: "success", text: "已保存！" });
    }
  }

  const active =
    effective.providers.find((p) => p.id === selectedId) ?? effective.providers[0] ?? null;

  function providerHasKey(providerId: string): boolean {
    const models = [
      ...effective.imageModels.filter((m) => m.providerId === providerId),
      ...effective.llmModels.filter((m) => m.providerId === providerId),
    ];
    return models.some((m) => hasKeyForModel(keys, m));
  }

  return (
    <div className="flex flex-col gap-3">
      {message && <Notice tone={message.tone}>{message.text}</Notice>}
      {saving && (
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          保存中…
        </span>
      )}

      {/* 供应商标签页：一次只展开一个厂商，避免页面过长 */}
      <div
        className="flex flex-wrap items-center gap-1.5"
        role="tablist"
        aria-label="云模型供应商"
      >
        {effective.providers.map((provider) => {
          const isActive = active?.id === provider.id;
          const hasKey = providerHasKey(provider.id);
          return (
            <button
              key={provider.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => setSelectedId(provider.id)}
              title={hasKey ? "已配置密钥" : "尚未配置密钥"}
              className="flex h-[32px] items-center gap-1.5 rounded-[8px] px-3 text-[13px] leading-[18px]"
              style={{
                background: isActive ? "var(--surface-selected)" : "transparent",
                border: "0.5px solid var(--border-strong)",
                color: isActive ? "var(--text-primary)" : "var(--text-secondary)",
                fontWeight: isActive ? 500 : 400,
                opacity: provider.enabled ? 1 : 0.55,
              }}
            >
              <span>{provider.displayName}</span>
              <span
                aria-hidden
                className="h-1.5 w-1.5 rounded-full"
                style={{
                  background: hasKey ? "var(--status-success)" : "var(--status-warning)",
                }}
              />
            </button>
          );
        })}
      </div>

      {active && (
        <ProviderCard
          key={active.id}
          provider={active}
          imageModels={effective.imageModels.filter((m) => m.providerId === active.id)}
          llmModels={effective.llmModels.filter((m) => m.providerId === active.id)}
          layer={layer}
          commit={(next) => void commit(next)}
        />
      )}
    </div>
  );
}
