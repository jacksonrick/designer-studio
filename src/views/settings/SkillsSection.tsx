import { useEffect, useMemo, useRef, useState } from "react";
import { isDesktop } from "../../lib/ipc";
import { builtinSkillSpecs } from "../../skills/builtinSkills";
import {
  SKILL_MD_TEMPLATE,
  emptySkill,
  isValidSkillId,
  suggestSkillId,
  toSkillYaml,
} from "../../skills/skillYaml";
import { loadSkillMarkdown, useUserSkillsStore } from "../../skills/userSkills";
import type { SkillSpec } from "../../providers/types";
import { Card, GhostButton, Notice, PrimaryButton, inputStyle } from "./shared";

/** 多行文本 ↔ 字符串数组（每行一条，空行忽略） */
function linesToArray(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

function arrayToLines(values: string[]): string {
  return values.join("\n");
}

interface Draft {
  id: string;
  name: string;
  category: string;
  description: string;
  /** 触发词（每行一条） */
  trigger: string;
  /** 提示词规范（六段式 Markdown，技能包的核心） */
  promptSpec: string;
  /** 负面清单（每行一条） */
  negative: string;
  markdown: string;
  /** 高级模式：直接编辑 yaml */
  yamlMode: boolean;
  yaml: string;
}

function draftFrom(spec: SkillSpec, markdown: string): Draft {
  return {
    id: spec.id,
    name: spec.name,
    category: spec.category,
    description: spec.description,
    trigger: arrayToLines(spec.trigger ?? []),
    promptSpec: spec.promptSpec ?? "",
    negative: arrayToLines(spec.negative ?? []),
    markdown,
    yamlMode: false,
    yaml: toSkillYaml(spec),
  };
}

function specFromDraft(draft: Draft): SkillSpec {
  return {
    ...emptySkill(draft.id, draft.name),
    category: draft.category.trim() || "自定义",
    description: draft.description,
    trigger: linesToArray(draft.trigger),
    promptSpec: draft.promptSpec,
    negative: linesToArray(draft.negative),
  };
}

export function SkillsSection() {
  const items = useUserSkillsStore((s) => s.items);
  const loading = useUserSkillsStore((s) => s.loading);
  const storeError = useUserSkillsStore((s) => s.error);
  const load = useUserSkillsStore((s) => s.load);
  const save = useUserSkillsStore((s) => s.save);
  const remove = useUserSkillsStore((s) => s.remove);
  const exportBundle = useUserSkillsStore((s) => s.exportBundle);
  const importBundle = useUserSkillsStore((s) => s.importBundle);

  const [desktop, setDesktop] = useState(isDesktop());
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editingExisting, setEditingExisting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDesktop(isDesktop());
    void load();
  }, [load]);

  const builtinList = useMemo(() => builtinSkillSpecs(), []);
  const builtinIds = useMemo(() => new Set(builtinList.map((s) => s.id)), [builtinList]);
  const overridden = useMemo(
    () => new Set(items.map((i) => i.spec.id)),
    [items],
  );

  const startNew = () => {
    const spec = emptySkill("", "");
    setEditingExisting(false);
    setError(null);
    setMessage(null);
    setDraft({ ...draftFrom(spec, SKILL_MD_TEMPLATE), id: "", name: "" });
  };

  const startEdit = async (spec: SkillSpec) => {
    setError(null);
    setMessage(null);
    setEditingExisting(true);
    let markdown = "";
    try {
      markdown = await loadSkillMarkdown(spec.id);
    } catch {
      markdown = "";
    }
    setDraft(draftFrom(spec, markdown || SKILL_MD_TEMPLATE));
  };

  const submit = async () => {
    if (!draft) return;
    const id = draft.id.trim();
    if (!isValidSkillId(id)) {
      setError("id 只能包含小写字母、数字、连字符和下划线（1–64 位）");
      return;
    }
    if (!draft.name.trim()) {
      setError("名称不能为空");
      return;
    }
    const yaml = draft.yamlMode ? draft.yaml : toSkillYaml(specFromDraft(draft));
    setBusy(true);
    setError(null);
    try {
      await save(id, yaml, draft.markdown);
      setMessage(`已保存「${draft.name.trim()}」`);
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const doExport = async (id: string) => {
    setError(null);
    try {
      const bundle = await exportBundle(id);
      const blob = new Blob([bundle], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${id}.skill.json`;
      a.click();
      URL.revokeObjectURL(url);
      setMessage(`已导出 ${id}.skill.json`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const doImport = async (file: File) => {
    setError(null);
    setBusy(true);
    try {
      const text = await file.text();
      const id = await importBundle(text);
      setMessage(`已导入「${id}」`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!desktop) {
    return (
      <Card title="技能包" desc="用户自建 / 导入的技能包保存在数据目录的 skills/ 下。">
        <Notice tone="warning">非桌面环境：无法读写本地技能包。</Notice>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <Card
        title="技能包"
        desc="技能包是一份声明（skill.yaml）+ Agent 说明（SKILL.md）。Agent 按它的流程、追问规则与反面清单产出结果。"
      >
        <div className="flex flex-col gap-2">
          {storeError && <Notice tone="warning">{storeError}</Notice>}

          <div className="flex items-center gap-2">
            <PrimaryButton onClick={startNew}>新建技能包</PrimaryButton>
            <GhostButton onClick={() => fileInput.current?.click()}>导入…</GhostButton>
            <input
              ref={fileInput}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void doImport(file);
                e.target.value = "";
              }}
            />
            {loading && (
              <span className="text-[12px]" style={{ color: "var(--text-tertiary)" }}>
                读取中…
              </span>
            )}
          </div>

          {/* 用户技能包 */}
          <div className="flex flex-col gap-1.5">
            <span className="text-[12px] leading-[16px]">
              我的技能包（{items.length}）
            </span>
            {items.length === 0 && (
              <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                还没有自建技能包。点「新建技能包」或导入一份。
              </span>
            )}
            {items.map(({ spec }) => (
              <div
                key={spec.id}
                className="flex items-center justify-between gap-2 rounded-[8px] p-2"
                data-role={`skill-${spec.id}`}
                style={{
                  background: "var(--surface-control)",
                  border: "0.5px solid var(--border-subtle)",
                }}
              >
                <div className="min-w-0">
                  <div className="truncate text-[13px] leading-[18px]">
                    {spec.name}
                    {builtinIds.has(spec.id) && (
                      <span
                        className="ml-1 text-[11px]"
                        style={{ color: "var(--text-tertiary)" }}
                      >
                        （覆盖内置）
                      </span>
                    )}
                  </div>
                  <div
                    className="truncate text-[12px] leading-[16px]"
                    style={{ color: "var(--text-tertiary)" }}
                  >
                    {spec.id} · {spec.category} · {spec.slots.length} 个槽位 · {spec.negative?.length ?? 0} 条禁止
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <GhostButton onClick={() => void startEdit(spec)}>编辑</GhostButton>
                  <GhostButton onClick={() => void doExport(spec.id)}>导出</GhostButton>
                  <GhostButton
                    onClick={() => {
                      setError(null);
                      void remove(spec.id).catch((e) =>
                        setError(e instanceof Error ? e.message : String(e)),
                      );
                    }}
                  >
                    删除
                  </GhostButton>
                </div>
              </div>
            ))}
          </div>

          {/* 内置技能包（只读） */}
          <div className="flex flex-col gap-1.5">
            <span className="text-[12px] leading-[16px]">
              内置技能包（{builtinList.length}）
            </span>
            {builtinList.filter((s) => !overridden.has(s.id)).map((spec) => (
              <div
                key={spec.id}
                className="flex items-center justify-between gap-2 rounded-[8px] p-2"
                style={{
                  background: "var(--surface-control)",
                  border: "0.5px solid var(--border-subtle)",
                  opacity: 0.75,
                }}
              >
                <div className="min-w-0">
                  <div className="truncate text-[13px] leading-[18px]">{spec.name}</div>
                  <div
                    className="truncate text-[12px] leading-[16px]"
                    style={{ color: "var(--text-tertiary)" }}
                  >
                    {spec.id} · {spec.category}
                  </div>
                </div>
                <GhostButton
                  onClick={() =>
                    setDraft({ ...draftFrom(spec, SKILL_MD_TEMPLATE), id: `${spec.id}-copy` })
                  }
                >
                  复制一份
                </GhostButton>
              </div>
            ))}
          </div>

          {message && (
            <span className="text-[12px]" style={{ color: "var(--status-success)" }}>
              {message}
            </span>
          )}
          {error && (
            <span className="text-[12px]" style={{ color: "var(--status-error)" }}>
              {error}
            </span>
          )}
        </div>
      </Card>

      {draft && (
        <Card
          title={editingExisting ? `编辑「${draft.name || draft.id}」` : "新建技能包"}
          desc="表单里的多行文本每行一条。切到「直接编辑 YAML」可以写完整声明（含 slots）。"
        >
          <div className="flex flex-col gap-2">
            <label className="flex items-center gap-2 text-[12px]" style={{ color: "var(--text-secondary)" }}>
              <input
                type="checkbox"
                checked={draft.yamlMode}
                onChange={(e) => setDraft({ ...draft, yamlMode: e.target.checked })}
              />
              直接编辑 YAML
            </label>

            {draft.yamlMode ? (
              <textarea
                value={draft.yaml}
                onChange={(e) => setDraft({ ...draft, yaml: e.target.value })}
                rows={18}
                spellCheck={false}
                className="w-full resize-y rounded-[8px] px-2 py-1.5 font-mono text-[12px] leading-[18px] outline-none"
                style={inputStyle}
              />
            ) : (
              <>
                <div className="flex gap-2">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="text-[12px]">名称</span>
                    <input
                      type="text"
                      value={draft.name}
                      onChange={(e) => {
                        const name = e.target.value;
                        setDraft({
                          ...draft,
                          name,
                          id: draft.id || suggestSkillId(name),
                        });
                      }}
                      placeholder="例如：电商主图改价"
                    />
                  </div>
                  <div className="flex w-[180px] shrink-0 flex-col gap-1">
                    <span className="text-[12px]">id</span>
                    <input
                      type="text"
                      value={draft.id}
                      disabled={editingExisting}
                      onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                      placeholder="my-skill"
                    />
                  </div>
                  <div className="flex w-[120px] shrink-0 flex-col gap-1">
                    <span className="text-[12px]">分类</span>
                    <input
                      type="text"
                      value={draft.category}
                      onChange={(e) => setDraft({ ...draft, category: e.target.value })}
                    />
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-[12px]">说明</span>
                  <input
                    type="text"
                    value={draft.description}
                    onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                    placeholder="一句话说明这个技能包解决什么问题"
                  />
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-[12px]">触发词（每行一条，用户说到这些词就用这个技能包）</span>
                  <textarea
                    value={draft.trigger}
                    onChange={(e) => setDraft({ ...draft, trigger: e.target.value })}
                    rows={2}
                    className="w-full resize-y rounded-[8px] px-2 py-1.5 text-[12px] leading-[18px] outline-none"
                    style={inputStyle}
                    placeholder={"电商主图\n商品主图\n淘宝主图"}
                  />
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-[12px]">
                    提示词规范（**技能包的核心**，六段：交付物与尺寸 / 场景 / 道具 / 配色 / 字体 / 细节与禁止）
                  </span>
                  <textarea
                    value={draft.promptSpec}
                    onChange={(e) => setDraft({ ...draft, promptSpec: e.target.value })}
                    rows={14}
                    className="w-full resize-y rounded-[8px] px-2 py-1.5 text-[12px] leading-[18px] outline-none"
                    style={inputStyle}
                    placeholder={"## 一、交付物与尺寸\n- 1080×1440 竖版，文字区占下 1/3\n\n## 二、场景\n- 浅灰背景，左上 45° 柔光\n\n## 三、道具\n- 恰好 3 件：木托盘、干花、亚麻布\n\n## 四、配色\n- 主色 #E23B2E 占 15%，底色 #FFFFFF 占 60%\n\n## 五、字体\n- 思源黑体 Heavy，中文每行 ≤ 6 字\n\n## 六、细节与禁止\n- 产品边缘干净；不要真人、不要水印"}
                  />
                  <span className="text-[11px]" style={{ color: "var(--text-tertiary)" }}>
                    写死像素、色号、字体规则与「不许出现什么」——模型听得懂动作，听不懂「高级感」。
                    规范里的 {"{{槽位id}}"} 会被表单填的值替换。
                  </span>
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-[12px]">负面清单（每行一条，会在提示词末尾重复一遍）</span>
                  <textarea
                    value={draft.negative}
                    onChange={(e) => setDraft({ ...draft, negative: e.target.value })}
                    rows={4}
                    className="w-full resize-y rounded-[8px] px-2 py-1.5 text-[12px] leading-[18px] outline-none"
                    style={inputStyle}
                    placeholder={"真人模特、手部、动物\n水印、二维码\n品牌名被改写\n乱码字、错别字"}
                  />
                </div>

              </>
            )}

            <div className="flex flex-col gap-1">
              <span className="text-[12px]">SKILL.md（给 Agent 的补充说明）</span>
              <textarea
                value={draft.markdown}
                onChange={(e) => setDraft({ ...draft, markdown: e.target.value })}
                rows={8}
                className="w-full resize-y rounded-[8px] px-2 py-1.5 text-[12px] leading-[18px] outline-none"
                style={inputStyle}
              />
            </div>

            <div className="flex items-center justify-end gap-2">
              <GhostButton onClick={() => setDraft(null)}>取消</GhostButton>
              <PrimaryButton onClick={() => void submit()} disabled={busy}>
                {busy ? "保存中…" : "保存"}
              </PrimaryButton>
            </div>
          </div>
        </Card>
      )}

      <Card title="存放位置">
        <div className="flex flex-col gap-1">
          <code className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
            {`~/.design-studio/skills/<id>/skill.yaml`}
          </code>
          <code className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
            {`~/.design-studio/skills/<id>/SKILL.md`}
          </code>
        </div>
      </Card>
    </div>
  );
}
