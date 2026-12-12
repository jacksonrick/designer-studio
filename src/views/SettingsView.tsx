import { useState } from "react";
import { UsageSection } from "./settings/UsageSection";
import { CredentialsSection } from "./settings/CredentialsSection";
import { GeneralSection } from "./settings/GeneralSection";
import { OnlineModelsSection } from "./settings/OnlineModelsSection";
import { LocalModelsSection } from "./settings/LocalModelsSection";
import { ModelDefaultsSection } from "./settings/ModelDefaultsSection";
import { SkillsSection } from "./settings/SkillsSection";

type TabKey =
  | "online"
  | "defaults"
  | "credentials"
  | "skills"
  | "local"
  | "usage"
  | "general";

const TABS: { key: TabKey; label: string }[] = [
  { key: "online", label: "在线模型" },
  { key: "defaults", label: "默认模型" },
  { key: "credentials", label: "密钥" },
  { key: "skills", label: "技能包" },
  { key: "local", label: "本地模型" },
  { key: "usage", label: "用量" },
  { key: "general", label: "通用" },
];

export function SettingsView() {
  const [tab, setTab] = useState<TabKey>("online");

  return (
    <div className="flex h-full w-full">
      <div
        className="w-[168px] shrink-0 overflow-y-auto border-r p-3"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div
          className="mb-2 px-2 text-[12px] leading-[16px]"
          style={{ color: "var(--text-tertiary)" }}
        >
          设置
        </div>
        <nav className="flex flex-col gap-0.5">
          {TABS.map((t) => {
            const active = t.key === tab;
            return (
              <button
                key={t.key}
                type="button"
                onClick={() => setTab(t.key)}
                aria-current={active ? "page" : undefined}
                className="rounded-[8px] px-2 py-2 text-left text-[13px] leading-[18px]"
                style={{
                  background: active ? "var(--surface-selected)" : "transparent",
                  color: active ? "var(--text-primary)" : "var(--text-secondary)",
                  fontWeight: active ? 500 : 400,
                }}
              >
                {t.label}
              </button>
            );
          })}
        </nav>
      </div>

      <div className="min-w-0 flex-1 overflow-y-auto p-4">
        <div
          className={`flex flex-col gap-4 ${
            // 用量是宽表格，给它更宽的版心；其余标签保持阅读宽度
            tab === "usage" ? "max-w-[1080px]" : "max-w-[680px]"
          }`}
        >
          <header>
            <h2 className="text-[22px] leading-[28px] font-semibold">设置</h2>
            <p
              className="mt-1 text-[13px] leading-[18px]"
              style={{ color: "var(--text-secondary)" }}
            >
              模型与密钥统一在此管理。
            </p>
          </header>

          {tab === "online" && <OnlineModelsSection />}
          {tab === "defaults" && <ModelDefaultsSection />}
          {tab === "credentials" && <CredentialsSection />}
          {tab === "skills" && <SkillsSection />}
          {tab === "local" && <LocalModelsSection />}
          {tab === "usage" && <UsageSection />}
          {tab === "general" && <GeneralSection />}
        </div>
      </div>
    </div>
  );
}
