/**
 * 技能（左侧一级模块，排在画布下面）。
 *
 * 上：搜索 + 分类筛选（带数量）+ 导入 / 自定义技能；
 * 下：4 列网格卡片。点卡片看详情，「使用」= 挂到对话并回画布。
 *
 * 数据全走 `skillCatalog()`（用户同 id 覆盖内置）；分类固定五个，不允许自定义。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Plus, Search, Upload } from "lucide-react";
import { toast } from "../components/ui/Toast";
import { useUserSkillsStore } from "../skills/userSkills";
import {
  categoryCounts,
  searchSkills,
  type CatalogSkill,
} from "../skills/skillCatalog";
import { SKILL_CATEGORIES } from "../skills/skillCategories";
import { useSettingsStore } from "../store/settings";
import { useChatStore } from "../store/chat";
import { SkillCard } from "./skills/SkillCard";
import { SkillDetailSheet } from "./skills/SkillDetailSheet";
import { SkillEditor } from "./skills/SkillEditor";

type CategoryFilter = "全部" | (typeof SKILL_CATEGORIES)[number];

export function SkillsView() {
  const load = useUserSkillsStore((s) => s.load);
  const loaded = useUserSkillsStore((s) => s.loaded);
  const importBundle = useUserSkillsStore((s) => s.importBundle);

  const setActiveNav = useSettingsStore((s) => s.setActiveNav);
  const addMention = useChatStore((s) => s.addMention);
  const setChatOpen = useChatStore((s) => s.setOpen);

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<CategoryFilter>("全部");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editorSkill, setEditorSkill] = useState<CatalogSkill | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const items = useUserSkillsStore((s) => s.items);

  // 首屏拉一次用户技能（内置已在启动时进内存）
  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);

  const counts = useMemo(() => {
    const byCategory = categoryCounts();
    const total = Object.values(byCategory).reduce((a, b) => a + b, 0);
    return { total, byCategory };
  }, [items]);

  const list = useMemo(() => {
    const base = searchSkills(query);
    return category === "全部" ? base : base.filter((s) => s.spec.category === category);
  }, [query, category, items]);

  const selected = list.find((s) => s.spec.id === selectedId) ?? null;

  function useSkill(skill: CatalogSkill) {
    addMention({ kind: "skill", id: skill.spec.id, label: skill.spec.name });
    setChatOpen(true);
    setActiveNav("canvas");
    toast.success(`已选中技能「${skill.spec.name}」`, { description: "在对话框里写需求就能开始" });
  }

  async function handleImport(file: File) {
    setBusy(true);
    try {
      const text = await file.text();
      const id = await importBundle(text);
      toast.success(`已导入技能「${id}」`);
    } catch (e) {
      toast.error("导入失败", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex h-full w-full flex-col">
      <header
        className="flex shrink-0 flex-wrap items-center gap-2 px-5 py-3"
        style={{ borderBottom: "0.5px solid var(--border-subtle)" }}
      >
        <div className="mr-2 min-w-[150px]">
          <h1 className="text-[18px] leading-[23px] font-semibold">技能</h1>
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            共 {counts.total} 个技能
          </p>
        </div>

        <div
          className="flex h-[32px] min-w-[180px] flex-1 items-center gap-1.5 rounded-[8px] px-2.5"
          style={{
            background: "var(--surface-control)",
            border: "0.5px solid var(--border-subtle)",
          }}
        >
          <Search size={14} aria-hidden style={{ color: "var(--text-tertiary)" }} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索技能名 / 描述"
            className="min-w-0 flex-1 bg-transparent text-[13px] leading-[18px] outline-none"
            style={{ color: "var(--text-primary)" }}
            aria-label="搜索技能"
          />
        </div>

        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={busy}
          className="flex h-[32px] items-center gap-1.5 rounded-[8px] px-2.5 text-[12px] leading-[16px]"
          style={{ border: "0.5px solid var(--border-subtle)", color: "var(--text-secondary)" }}
        >
          {busy ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} aria-hidden />}
          导入
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void handleImport(file);
          }}
        />
        <button
          type="button"
          onClick={() => {
            setEditorSkill(null);
            setEditorOpen(true);
          }}
          className="flex h-[32px] items-center gap-1.5 rounded-[8px] px-3 text-[12px] leading-[16px] font-medium"
          style={{ background: "var(--accent)", color: "var(--accent-text)" }}
        >
          <Plus size={14} aria-hidden />
          自定义技能
        </button>
      </header>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-5 py-2.5">
        <CategoryChip
          label="全部"
          count={counts.total}
          active={category === "全部"}
          onClick={() => setCategory("全部")}
        />
        {SKILL_CATEGORIES.map((c) => (
          <CategoryChip
            key={c}
            label={c}
            count={counts.byCategory[c] ?? 0}
            active={category === c}
            onClick={() => setCategory(c)}
          />
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-6">
        {list.length === 0 ? (
          <div
            className="flex h-[220px] flex-col items-center justify-center gap-2 rounded-[12px]"
            style={{
              border: "0.5px dashed var(--border-subtle)",
              color: "var(--text-tertiary)",
            }}
          >
            <span className="text-[13px] leading-[18px]">
              {query || category !== "全部" ? "没有匹配的技能" : "还没有技能"}
            </span>
            {(query || category !== "全部") && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setCategory("全部");
                }}
                className="text-[12px] underline"
              >
                清除筛选
              </button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-5 gap-3">
            {list.map((skill) => (
              <SkillCard
                key={skill.spec.id}
                skill={skill}
                onOpen={() => setSelectedId(skill.spec.id)}
                onUse={() => useSkill(skill)}
              />
            ))}
          </div>
        )}
      </div>

      {selected && (
        <SkillDetailSheet
          skill={selected}
          onClose={() => setSelectedId(null)}
          onUse={() => useSkill(selected)}
          onEdit={() => {
            setEditorSkill(selected);
            setEditorOpen(true);
            setSelectedId(null);
          }}
          onDuplicate={() => {
            setEditorSkill(selected);
            setEditorOpen(true);
            setSelectedId(null);
          }}
        />
      )}

      {editorOpen && (
        <SkillEditor
          skill={editorSkill}
          onClose={() => setEditorOpen(false)}
          onSaved={() => {
            setEditorOpen(false);
            void load();
          }}
        />
      )}

    </div>
  );
}

function CategoryChip({
  label,
  count,
  active,
  onClick,
}: {
  label: string;
  count: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className="flex h-[28px] items-center gap-1 rounded-[8px] px-2.5 text-[12px] leading-[16px]"
      style={{
        background: active ? "var(--accent)" : "var(--surface-control)",
        color: active ? "var(--accent-text)" : "var(--text-secondary)",
        border: "0.5px solid var(--border-subtle)",
      }}
    >
      {label}
      <span style={{ opacity: 0.7 }}>{count}</span>
    </button>
  );
}
