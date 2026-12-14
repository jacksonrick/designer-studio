/**
 * 自定义技能编辑器（右侧 Sheet）。
 *
 * 左列 = 基本信息 + 预览图（上传 / 默认图像模型生成）；右列 = 一句话需求 → 默认语言模型起草 SOP。
 * 保存时只写 `id / name / category / description / trigger` 五个字段的 YAML（`toSkillYaml`），
 * 正文写 `SKILL.md`，预览图交给 Rust 落 `preview.webp`。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { ImagePlus, Loader2, Sparkles, Trash2, X } from "lucide-react";
import type { SkillSpec } from "../../providers/types";
import { SKILL_CATEGORIES, normalizeCategory } from "../../skills/skillCategories";
import { catalogSkill, previewUrlOf, type CatalogSkill } from "../../skills/skillCatalog";
import { SKILL_MD_TEMPLATE, toSkillYaml } from "../../skills/skillYaml";
import { useUserSkillsStore, type PreviewInput } from "../../skills/userSkills";
import { draftSkill, generateSkillPreview } from "../../skills/draftJob";
import { ipc, isDesktop } from "../../lib/ipc";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import { toast } from "../../components/ui/Toast";

const SPRING = { type: "spring", bounce: 0, duration: 0.3 } as const;

const inputClass =
  "w-full rounded-[8px] px-2.5 text-[13px] leading-[18px] outline-none focus-visible:ring-1";
const inputStyle: React.CSSProperties = {
  background: "var(--surface-control)",
  color: "var(--text-primary)",
  border: "0.5px solid var(--border-subtle)",
  height: "var(--control-h)",
};

function dataUrl(base64: string, mime: string): string {
  return `data:${mime};base64,${base64}`;
}

function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读不到这个文件"));
    reader.onload = () => {
      const text = String(reader.result ?? "");
      const comma = text.indexOf(",");
      resolve(comma >= 0 ? text.slice(comma + 1) : "");
    };
    reader.readAsDataURL(file);
  });
}

function autoId(): string {
  return `custom-${Date.now().toString(36)}`;
}

export function SkillEditor({
  skill,
  onClose,
  onSaved,
}: {
  /** 传 null = 新建；传内置 = 复制为我的；传我的 = 编辑 */
  skill: CatalogSkill | null;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const save = useUserSkillsStore((s) => s.save);
  const remove = useUserSkillsStore((s) => s.remove);
  const editingUser = skill?.source === "user";

  const [id, setId] = useState(editingUser ? skill!.spec.id : "");
  const [name, setName] = useState(skill?.spec.name ?? "");
  const [category, setCategory] = useState<string>(normalizeCategory(skill?.spec.category));
  const [description, setDescription] = useState(skill?.spec.description ?? "");
  const [triggerText, setTriggerText] = useState((skill?.spec.trigger ?? []).join("、"));
  const [markdown, setMarkdown] = useState(
    skill?.markdown || (editingUser ? "" : SKILL_MD_TEMPLATE),
  );
  const [brief, setBrief] = useState("");

  const [preview, setPreview] = useState<PreviewInput>(undefined);
  const [previewUrl, setPreviewUrl] = useState<string | null>(skill?.previewUrl ?? null);
  const [saving, setSaving] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [painting, setPainting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  // 已有预览：内置是静态 URL，我的要按需读盘
  useEffect(() => {
    if (previewUrl || !skill?.hasPreview) return;
    let alive = true;
    void previewUrlOf(skill).then((url) => {
      if (alive) setPreviewUrl(url);
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const duplicateId = useMemo(() => {
    if (!id) return null;
    const exists = catalogSkill(id);
    if (!exists) return null;
    if (editingUser && exists.spec.id === skill?.spec.id) return null;
    return exists.spec.name;
  }, [id, editingUser, skill]);

  async function handleFile(file: File) {
    try {
      const raw = await readFileBase64(file);
      const out = await ipc.imageOp("resize", raw, {
        mode: "longest",
        value: 640,
        format: "webp",
      });
      setPreview({ bytesBase64: out.bytes_base64, mime: out.mime });
      setPreviewUrl(dataUrl(out.bytes_base64, out.mime));
      if (out.note) toast.info(out.note);
    } catch (e) {
      toast.error("预览图处理失败", { description: e instanceof Error ? e.message : String(e) });
    }
  }

  async function aiPreview() {
    if (!name.trim()) {
      toast.error("先填技能名称，生成出来的预览才对得上");
      return;
    }
    setPainting(true);
    try {
      const out = await generateSkillPreview({ name, category, description, markdown });
      setPreview({ bytesBase64: out.bytesBase64, mime: out.mime });
      setPreviewUrl(dataUrl(out.bytesBase64, out.mime));
      toast.success("预览图已生成", { description: out.note });
    } catch (e) {
      toast.error("生成预览图失败", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setPainting(false);
    }
  }

  async function aiDraft() {
    if (!brief.trim()) {
      toast.error("先写一句「这个技能要做什么」");
      return;
    }
    setDrafting(true);
    try {
      const out = await draftSkill({ brief, category });
      setName(out.name);
      setCategory(out.category);
      setDescription(out.description);
      setTriggerText(out.trigger.join("、"));
      if (!id) setId(autoId());
      setMarkdown(out.markdown);
      toast.success("已起草技能");
    } catch (e) {
      toast.error("起草失败", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setDrafting(false);
    }
  }

  async function handleSave() {
    const specId = (id.trim() || autoId()).slice(0, 64);
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(specId)) {
      toast.error("标识只能用英文字母 / 数字 / . _ -");
      return;
    }
    if (duplicateId) {
      toast.error(`标识「${specId}」已被「${duplicateId}」占用，换一个`);
      return;
    }
    if (!name.trim()) {
      toast.error("技能名称不能为空");
      return;
    }
    if (!markdown.trim()) {
      toast.error("SKILL.md 不能为空 —— 它是这个技能的全部 SOP");
      return;
    }

    const spec: SkillSpec = {
      id: specId,
      name: name.trim(),
      category: normalizeCategory(category),
      description: description.trim(),
      trigger: triggerText
        .split(/[、,，;；\s]+/)
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 8),
    };

    setSaving(true);
    try {
      await save(specId, toSkillYaml(spec), markdown, preview);
      toast.success(editingUser ? "已保存" : "技能已创建");
      onSaved?.();
      onClose();
    } catch (e) {
      toast.error("保存失败", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!editingUser) return;
    setConfirmDelete(false);
    setSaving(true);
    try {
      await remove(skill!.spec.id);
      toast.success("已删除");
      onSaved?.();
      onClose();
    } catch (e) {
      toast.error("删除失败", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  }

  return (
    <AnimatePresence>
      <motion.div
        className="fixed inset-0 z-[60] flex justify-end"
        style={{ background: "rgba(0,0,0,0.4)" }}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={SPRING}
        onClick={onClose}
      >
        <motion.aside
          data-role="skill-editor"
          className="flex h-full flex-col"
          style={{
            width: 900,
            maxWidth: "94vw",
            background: "var(--surface-app)",
            borderLeft: "0.5px solid var(--border-subtle)",
          }}
          initial={{ x: 40, opacity: 0 }}
          animate={{ x: 0, opacity: 1 }}
          exit={{ x: 40, opacity: 0 }}
          transition={SPRING}
          onClick={(e) => e.stopPropagation()}
          role="dialog"
          aria-label={editingUser ? "编辑技能" : "新建技能"}
        >
          <header
            className="flex h-[52px] shrink-0 items-center justify-between gap-3 px-4"
            style={{ borderBottom: "0.5px solid var(--border-subtle)" }}
          >
            <div className="min-w-0">
              <h2 className="truncate text-[15px] leading-[20px] font-semibold">
                {editingUser ? `编辑技能 · ${skill!.spec.name}` : skill ? "复制为我的技能" : "自定义技能"}
              </h2>
              <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                声明只写五个字段，其余全部交给 SKILL.md
              </p>
            </div>
            <div className="flex items-center gap-2">
              {editingUser && (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  disabled={saving}
                  className="flex h-[32px] items-center gap-1 rounded-[8px] px-2.5 text-[12px] leading-[16px]"
                  style={{ color: "var(--status-danger)", border: "0.5px solid var(--border-subtle)" }}
                >
                  <Trash2 size={13} aria-hidden /> 删除
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className="flex h-[32px] w-[32px] items-center justify-center rounded-[8px]"
                style={{ color: "var(--text-secondary)" }}
                aria-label="关闭"
              >
                <X size={16} aria-hidden />
              </button>
            </div>
          </header>

          <div className="flex min-h-0 flex-1">
            {/* 左列：声明 + 预览 */}
            <div
              className="flex w-[340px] shrink-0 flex-col gap-3 overflow-y-auto p-4"
              style={{ borderRight: "0.5px solid var(--border-subtle)" }}
            >
              <label className="flex flex-col gap-1">
                <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
                  预览图
                </span>
                <div
                  className="relative overflow-hidden rounded-[10px]"
                  style={{
                    aspectRatio: "4 / 3",
                    background: "var(--surface-control)",
                    border: "0.5px solid var(--border-subtle)",
                  }}
                >
                  {previewUrl ? (
                    <img src={previewUrl} alt="技能预览" className="h-full w-full object-cover" />
                  ) : (
                    <div
                      className="flex h-full w-full flex-col items-center justify-center gap-1.5 text-center"
                      style={{ color: "var(--text-tertiary)" }}
                    >
                      <ImagePlus size={22} aria-hidden />
                      <span className="px-4 text-[12px] leading-[16px]">
                        还没有预览图：上传，或用默认图像模型生成
                      </span>
                    </div>
                  )}
                  {(painting || saving) && (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/45">
                      <Loader2 size={20} className="animate-spin" aria-hidden />
                    </div>
                  )}
                </div>
                <div className="mt-1 flex gap-2">
                  <button
                    type="button"
                    onClick={() => fileRef.current?.click()}
                    className="flex h-[30px] flex-1 items-center justify-center gap-1 rounded-[8px] text-[12px] leading-[16px]"
                    style={{ border: "0.5px solid var(--border-subtle)", color: "var(--text-secondary)" }}
                  >
                    <ImagePlus size={13} aria-hidden /> 上传
                  </button>
                  <button
                    type="button"
                    onClick={() => void aiPreview()}
                    disabled={painting}
                    className="flex h-[30px] flex-1 items-center justify-center gap-1 rounded-[8px] text-[12px] leading-[16px]"
                    style={{ border: "0.5px solid var(--border-subtle)", color: "var(--text-secondary)" }}
                  >
                    {painting ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} aria-hidden />}
                    生成
                  </button>
                  {(previewUrl || preview) && (
                    <button
                      type="button"
                      onClick={() => {
                        setPreview(null);
                        setPreviewUrl(null);
                      }}
                      className="flex h-[30px] w-[30px] items-center justify-center rounded-[8px]"
                      style={{ border: "0.5px solid var(--border-subtle)", color: "var(--text-tertiary)" }}
                      aria-label="移除预览图"
                    >
                      <Trash2 size={13} aria-hidden />
                    </button>
                  )}
                </div>
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void handleFile(file);
                  }}
                />
                <span className="text-[11px] leading-[15px]" style={{ color: "var(--text-tertiary)" }}>
                  {isDesktop()
                    ? "建议 4:3；上传会自动压到长边 640 的 webp"
                    : "非桌面环境无法上传 / 生成预览图"}
                </span>
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
                  名称
                </span>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="如：商品主图"
                  className={inputClass}
                  style={inputStyle}
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
                  标识（英文，唯一）
                </span>
                <input
                  value={id}
                  onChange={(e) => setId(e.target.value)}
                  disabled={editingUser}
                  placeholder="如：product-selling-point"
                  className={inputClass}
                  style={{ ...inputStyle, opacity: editingUser ? 0.6 : 1 }}
                />
                {duplicateId && (
                  <span className="text-[11px] leading-[15px]" style={{ color: "var(--status-danger)" }}>
                    已被「{duplicateId}」占用
                  </span>
                )}
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
                  分类
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {SKILL_CATEGORIES.map((c) => {
                    const active = c === category;
                    return (
                      <button
                        key={c}
                        type="button"
                        onClick={() => setCategory(c)}
                        aria-pressed={active}
                        className="h-[30px] rounded-[8px] px-2.5 text-[12px] leading-[16px]"
                        style={{
                          background: active ? "var(--accent)" : "var(--surface-control)",
                          color: active ? "var(--accent-text)" : "var(--text-secondary)",
                          border: "0.5px solid var(--border-subtle)",
                        }}
                      >
                        {c}
                      </button>
                    );
                  })}
                </div>
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
                  一句话描述
                </span>
                <textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={3}
                  placeholder="写清输入 → 产出与关键约束"
                  className="w-full resize-none rounded-[8px] px-2.5 py-2 text-[13px] leading-[18px] outline-none"
                  style={{ ...inputStyle, height: "auto" }}
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
                  触发词（顿号 / 逗号分隔）
                </span>
                <input
                  value={triggerText}
                  onChange={(e) => setTriggerText(e.target.value)}
                  placeholder="商品主图、电商主图、白底图"
                  className={inputClass}
                  style={inputStyle}
                />
              </label>
            </div>

            {/* 右列：SOP */}
            <div className="flex min-w-0 flex-1 flex-col">
              <div
                className="flex shrink-0 flex-col gap-2 p-4"
                style={{ borderBottom: "0.5px solid var(--border-subtle)" }}
              >
                <div className="flex items-center gap-2">
                  <input
                    value={brief}
                    onChange={(e) => setBrief(e.target.value)}
                    placeholder="一句话说明这个技能要做什么（用于 AI 起草）"
                    className={`${inputClass} flex-1`}
                    style={inputStyle}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void aiDraft();
                      }
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => void aiDraft()}
                    disabled={drafting}
                    className="flex h-[32px] shrink-0 items-center gap-1 rounded-[8px] px-3 text-[12px] leading-[16px] font-medium"
                    style={{ background: "var(--accent-soft, var(--surface-selected))", color: "var(--text-primary)" }}
                  >
                    {drafting ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} aria-hidden />}
                    AI 起草
                  </button>
                </div>
                <p className="text-[11px] leading-[15px]" style={{ color: "var(--text-tertiary)" }}>
                  起草会覆盖下方 SKILL.md（声明四段只在空着时补全）
                </p>
              </div>

              <div className="flex min-h-0 flex-1 flex-col gap-1 p-4">
                <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
                  SKILL.md（目标 / SOP / 硬约束 / 缺什么就问 / 出稿自检）
                </span>
                <textarea
                  value={markdown}
                  onChange={(e) => setMarkdown(e.target.value)}
                  spellCheck={false}
                  className="min-h-0 flex-1 resize-none rounded-[8px] p-3 text-[12px] leading-[18px] outline-none"
                  style={{
                    background: "var(--surface-control)",
                    color: "var(--text-primary)",
                    border: "0.5px solid var(--border-subtle)",
                    fontFamily:
                      "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
                  }}
                />
                <span className="text-[11px] leading-[15px]" style={{ color: "var(--text-tertiary)" }}>
                  不要写像素表与通用禁止（由系统统一注入）
                </span>
              </div>
            </div>
          </div>

          <footer
            className="flex h-[60px] shrink-0 items-center justify-end gap-2 px-4"
            style={{ borderTop: "0.5px solid var(--border-subtle)" }}
          >
            <button
              type="button"
              onClick={onClose}
              className="h-[32px] rounded-[8px] px-3 text-[13px] leading-[18px]"
              style={{ color: "var(--text-secondary)" }}
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={saving}
              className="flex h-[32px] items-center gap-1.5 rounded-[8px] px-4 text-[13px] leading-[18px] font-medium"
              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
            >
              {saving && <Loader2 size={13} className="animate-spin" aria-hidden />}
              保存
            </button>
            <ConfirmDialog
              open={confirmDelete}
              title="删除这个技能？"
              description={`「${skill?.spec.name ?? ""}」会被永久删除（包括预览图与 SKILL.md）。`}
              confirmLabel="删除"
              danger
              busy={saving}
              onConfirm={() => void handleDelete()}
              onCancel={() => setConfirmDelete(false)}
            />
          </footer>
        </motion.aside>
      </motion.div>
    </AnimatePresence>
  );
}
