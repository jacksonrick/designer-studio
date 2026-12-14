/**
 * 技能详情 Sheet：预览大图 + 声明 + SKILL.md 原文 + 操作（使用 / 编辑 / 复制 / 导出 / 删除）。
 */

import { AnimatePresence, motion } from "framer-motion";
import { Copy, Download, Pencil, Sparkles, Trash2, X } from "lucide-react";
import type { CatalogSkill } from "../../skills/skillCatalog";
import { useUserSkillsStore } from "../../skills/userSkills";
import { toast } from "../../components/ui/Toast";
import { SkillCover } from "./SkillCover";

const SPRING = { type: "spring", bounce: 0, duration: 0.3 } as const;

export function SkillDetailSheet({
  skill,
  onClose,
  onUse,
  onEdit,
  onDuplicate,
}: {
  skill: CatalogSkill;
  onClose: () => void;
  onUse: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
}) {
  const exportBundle = useUserSkillsStore((s) => s.exportBundle);

  async function handleExport() {
    try {
      const bundle = await exportBundle(skill.spec.id);
      const blob = new Blob([bundle], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${skill.spec.id}.skill.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success("已导出技能包");
    } catch (e) {
      toast.error("导出失败", { description: e instanceof Error ? e.message : String(e) });
    }
  }

  return (
    <AnimatePresence>
      <motion.div
        className="fixed inset-0 z-[55] flex justify-end"
        style={{ background: "rgba(0,0,0,0.4)" }}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={SPRING}
        onClick={onClose}
      >
        <motion.aside
          data-role="skill-detail"
          className="flex h-full flex-col"
          style={{
            width: 640,
            maxWidth: "92vw",
            background: "var(--surface-app)",
            borderLeft: "0.5px solid var(--border-subtle)",
          }}
          initial={{ x: 40, opacity: 0 }}
          animate={{ x: 0, opacity: 1 }}
          exit={{ x: 40, opacity: 0 }}
          transition={SPRING}
          onClick={(e) => e.stopPropagation()}
          role="dialog"
          aria-label={`技能 ${skill.spec.name}`}
        >
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2 className="truncate text-[18px] leading-[24px] font-semibold">{skill.spec.name}</h2>
                  <span
                    className="shrink-0 rounded-[6px] px-1.5 py-0.5 text-[11px] leading-[14px]"
                    style={{
                      background: "var(--surface-control)",
                      color: "var(--text-secondary)",
                      border: "0.5px solid var(--border-subtle)",
                    }}
                  >
                    {skill.source === "builtin" ? "内置" : "我的"}
                  </span>
                </div>
                <p className="mt-1 text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                  {skill.spec.category} · {skill.spec.id}
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-[8px]"
                style={{ color: "var(--text-secondary)" }}
                aria-label="关闭"
              >
                <X size={16} aria-hidden />
              </button>
            </div>

            {skill.spec.description && (
              <p className="mt-3 text-[13px] leading-[19px]" style={{ color: "var(--text-secondary)" }}>
                {skill.spec.description}
              </p>
            )}

            {skill.spec.trigger.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {skill.spec.trigger.map((t) => (
                  <span
                    key={t}
                    className="rounded-[6px] px-2 py-1 text-[12px] leading-[16px]"
                    style={{ background: "var(--surface-control)", color: "var(--text-secondary)" }}
                  >
                    {t}
                  </span>
                ))}
              </div>
            )}

            <div className="overflow-hidden rounded-[10px] mt-3" style={{ aspectRatio: "4 / 3", maxHeight: 200 }}>
              <SkillCover skill={skill} />
            </div>

            <h3 className="mt-4 text-[13px] leading-[18px] font-medium">SKILL.md（SOP）</h3>
            <pre
              className="mt-2 whitespace-pre-wrap break-words rounded-[10px] p-3 text-[12px] leading-[18px]"
              style={{
                background: "var(--surface-raised)",
                color: "var(--text-secondary)",
                border: "0.5px solid var(--border-subtle)",
              }}
            >
              {skill.markdown || "（这个技能没有 SKILL.md）"}
            </pre>
          </div>

          <footer
            className="flex shrink-0 flex-wrap items-center gap-2 px-4 py-3"
            style={{ borderTop: "0.5px solid var(--border-subtle)" }}
          >
            <button
              type="button"
              onClick={onUse}
              className="flex h-[32px] items-center gap-1.5 rounded-[8px] px-3 text-[13px] leading-[18px] font-medium"
              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
            >
              <Sparkles size={14} aria-hidden /> 使用
            </button>
            {skill.source === "user" ? (
              <button
                type="button"
                onClick={onEdit}
                className="flex h-[32px] items-center gap-1.5 rounded-[8px] px-3 text-[13px] leading-[18px]"
                style={{ border: "0.5px solid var(--border-subtle)", color: "var(--text-secondary)" }}
              >
                <Pencil size={13} aria-hidden /> 编辑
              </button>
            ) : (
              <button
                type="button"
                onClick={onDuplicate}
                className="flex h-[32px] items-center gap-1.5 rounded-[8px] px-3 text-[13px] leading-[18px]"
                style={{ border: "0.5px solid var(--border-subtle)", color: "var(--text-secondary)" }}
              >
                <Copy size={13} aria-hidden /> 复制为我的
              </button>
            )}
            {skill.source === "user" && (
              <button
                type="button"
                onClick={() => void handleExport()}
                className="flex h-[32px] items-center gap-1.5 rounded-[8px] px-3 text-[13px] leading-[18px]"
                style={{ border: "0.5px solid var(--border-subtle)", color: "var(--text-secondary)" }}
              >
                <Download size={13} aria-hidden /> 导出
              </button>
            )}
            {skill.source === "builtin" && (
              <span
                className="ml-auto flex items-center gap-1 text-[12px] leading-[16px]"
                style={{ color: "var(--text-tertiary)" }}
              >
                <Trash2 size={12} aria-hidden /> 内置技能不可删除
              </span>
            )}
          </footer>
        </motion.aside>
      </motion.div>
    </AnimatePresence>
  );
}
