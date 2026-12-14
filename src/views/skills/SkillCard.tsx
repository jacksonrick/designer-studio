/**
 * 技能卡片：4:3 预览 + 名称 + 两行描述 + 分类 / 来源徽标。
 *
 * 交互：点卡片打开详情；hover 右下角「使用」直接挂到对话（比进详情再点是两步更快）。
 */

import { ArrowUpRight, Sparkles } from "lucide-react";
import type { CatalogSkill } from "../../skills/skillCatalog";
import { SkillCover } from "./SkillCover";

export function SkillCard({
  skill,
  onOpen,
  onUse,
}: {
  skill: CatalogSkill;
  onOpen: () => void;
  onUse: () => void;
}) {
  const sourceLabel = skill.source === "builtin" ? "内置" : "我的";

  return (
    <article
      data-role="skill-card"
      data-skill-id={skill.spec.id}
      data-skill-source={skill.source}
      className="group flex cursor-pointer flex-col overflow-hidden rounded-[12px] transition-transform duration-150 hover:-translate-y-0.5"
      style={{
        background: "var(--surface-raised)",
        border: "0.5px solid var(--border-subtle)",
      }}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      role="button"
      tabIndex={0}
      aria-label={`查看技能 ${skill.spec.name}`}
    >
      <div className="relative overflow-hidden" style={{ aspectRatio: "4 / 3" }}>
        <SkillCover skill={skill} />

        <span
          className="absolute left-2 top-2 rounded-[6px] px-1.5 py-0.5 text-[11px] leading-[14px]"
          style={{
            background: "rgba(0,0,0,0.42)",
            color: "rgba(255,255,255,0.9)",
            backdropFilter: "blur(4px)",
          }}
        >
          {skill.spec.category}
        </span>
        <span
          className="absolute right-2 top-2 rounded-[6px] px-1.5 py-0.5 text-[11px] leading-[14px]"
          style={{
            background: skill.source === "builtin" ? "rgba(255,255,255,0.16)" : "var(--accent)",
            color: skill.source === "builtin" ? "rgba(255,255,255,0.9)" : "var(--accent-text)",
            backdropFilter: "blur(4px)",
          }}
        >
          {sourceLabel}
          {skill.overridesBuiltin ? " · 覆盖内置" : ""}
        </span>

        <button
          type="button"
          data-role="skill-card-use"
          onClick={(e) => {
            e.stopPropagation();
            onUse();
          }}
          className="absolute bottom-2 right-2 flex items-center gap-1 rounded-[8px] px-2.5 py-1.5 text-[12px] leading-[16px] font-medium opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
          style={{ background: "var(--accent)", color: "var(--accent-text)" }}
        >
          <Sparkles size={13} aria-hidden />
          使用
        </button>
      </div>

      <div className="flex flex-1 flex-col gap-1 p-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="truncate text-[14px] leading-[19px] font-medium">{skill.spec.name}</h3>
          <ArrowUpRight
            size={14}
            aria-hidden
            className="shrink-0 opacity-0 transition-opacity group-hover:opacity-70"
            style={{ color: "var(--text-tertiary)" }}
          />
        </div>
        <p
          className="line-clamp-2 min-h-[32px] text-[12px] leading-[16px]"
          style={{ color: "var(--text-tertiary)" }}
        >
          {skill.spec.description || "（没有写说明）"}
        </p>
      </div>
    </article>
  );
}
