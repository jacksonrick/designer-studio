import { useEffect, useMemo } from "react";
import { isLocalModel, listCloudImageModels, listLlmModels, providerLabel } from "../../models/catalog";
import { useCatalogStore } from "../../store/catalog";
import { useCredentialsStore } from "../../store/credentials";
import { hasKeyForModel } from "../../store/credentials";
import { useSettingsStore } from "../../store/settings";
import { Card, Field, Notice, inputStyle } from "./shared";

/**
 * 「默认模型」：只有两项 —— **图像默认模型** 与 **LLM 默认模型**。
 *
 * 所有用到模型的地方（节点参数面板的模型下拉、Agent 模型设置浮窗、提示词节点生成、
 * runJob 兜底）**首次都先勾默认模型**；用户手动选过之后保留其选择。
 * 这里只管默认值，模型本身的接入 / 启停在「在线模型」页。
 */
export function ModelDefaultsSection() {
  const defaultImageModelId = useSettingsStore((s) => s.defaultImageModelId);
  const setDefaultImageModelId = useSettingsStore((s) => s.setDefaultImageModelId);
  const defaultLlmModelId = useSettingsStore((s) => s.defaultLlmModelId);
  const setDefaultLlmModelId = useSettingsStore((s) => s.setDefaultLlmModelId);

  // catalog / 密钥变化时重算可选列表
  const effective = useCatalogStore((s) => s.effective);
  const keys = useCredentialsStore((s) => s.items);
  const loadKeys = useCredentialsStore((s) => s.load);
  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  // 只列**云**图像模型：本地模型（消除 / 抠图 / 超分 / OCR）是图像处理算法，不是生成模型
  const imageGroups = useMemo(() => {
    const groups = new Map<string, { id: string; label: string; noKey: boolean }[]>();
    for (const m of listCloudImageModels()) {
      const label = providerLabel(m.providerId);
      const list = groups.get(label) ?? [];
      list.push({
        id: m.id,
        label: m.displayName,
        noKey: !hasKeyForModel(keys, m),
      });
      groups.set(label, list);
    }
    return [...groups.entries()];
  }, [effective, keys]);

  const llmGroups = useMemo(() => {
    const groups = new Map<string, { id: string; label: string; noKey: boolean; tool: boolean }[]>();
    for (const m of listLlmModels()) {
      const label = providerLabel(m.providerId);
      const list = groups.get(label) ?? [];
      list.push({
        id: m.id,
        label: m.displayName,
        noKey: !hasKeyForModel(keys, m),
        tool: m.supportsToolCalling,
      });
      groups.set(label, list);
    }
    return [...groups.entries()];
  }, [effective, keys]);

  const imageIsLocal = !!defaultImageModelId && isLocalModel(defaultImageModelId);
  const imageMissing =
    !!defaultImageModelId &&
    !imageIsLocal &&
    !imageGroups.some(([, list]) => list.some((m) => m.id === defaultImageModelId));
  const llmMissing =
    !!defaultLlmModelId && !llmGroups.some(([, list]) => list.some((m) => m.id === defaultLlmModelId));

  return (
    <div className="flex flex-col gap-3">
      <Card
        title="默认模型"
        desc="只有两项：图像默认模型与 LLM 默认模型。所有用到模型的地方首次都先勾默认模型；手动选过之后保留你的选择。"
      >
        <div className="flex flex-col gap-4">
          <Field
            label="图像默认模型"
            hint="只列云模型（本地模型是图像处理算法，不能当默认模型）。节点参数面板、Agent 出图、拖线菜单等首次都用它；节点自己选过模型时以节点的为准。"
          >
            <select
              data-role="default-image-model"
              aria-label="图像默认模型"
              value={defaultImageModelId ?? ""}
              onChange={(e) => setDefaultImageModelId(e.target.value || null)}
              className="px-2 text-[13px] leading-[18px]"
              style={inputStyle}
            >
              <option value="">自动（按能力选第一个可用的）</option>
              {imageGroups.map(([label, list]) => (
                <optgroup key={label} label={label}>
                  {list.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                      {m.noKey ? "（未配置密钥）" : ""}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </Field>

          <Field
            label="LLM 默认模型"
            hint="Agent 理解需求与提示词节点写提示词首次都用它；Agent 浮窗里可以临时换。"
          >
            <select
              data-role="default-llm-model"
              aria-label="LLM 默认模型"
              value={defaultLlmModelId ?? ""}
              onChange={(e) => setDefaultLlmModelId(e.target.value || null)}
              className="px-2 text-[13px] leading-[18px]"
              style={inputStyle}
            >
              <option value="">自动（按供应商优先级挑已配密钥的）</option>
              {llmGroups.map(([label, list]) => (
                <optgroup key={label} label={label}>
                  {list.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                      {!m.tool ? "（不支持工具调用）" : ""}
                      {m.noKey ? "（未配置密钥）" : ""}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </Field>
        </div>
      </Card>

      {imageIsLocal && (
        <Notice tone="warning">
          之前选的图像默认模型是本地模型（图像处理算法），不能当默认模型，已按「自动」处理；请重新选一个云模型。
        </Notice>
      )}
      {imageMissing && (
        <Notice tone="warning">
          之前选的图像默认模型已不在可用列表里（被停用或删除），已按「自动」处理；请重新选一个。
        </Notice>
      )}
      {llmMissing && (
        <Notice tone="warning">
          之前选的 LLM 默认模型已不在可用列表里（被停用或删除），已按「自动」处理；请重新选一个。
        </Notice>
      )}
    </div>
  );
}
