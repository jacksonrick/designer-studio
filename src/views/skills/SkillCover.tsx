/**
 * 技能卡片预览图。
 *
 * - 内置包：Vite 静态 URL（同步就有）；
 * - 我的技能：按需从磁盘读（objectURL，模块级缓存）——列表里只带 has_preview，
 *   不能把 18 张 base64 一次塞进列表；
 * - 都没有：按分类给一个渐变底 + 首字占位（内置预览图后续批量补）。
 */

import { useEffect, useState } from "react";
import { previewUrlOf, type CatalogSkill } from "../../skills/skillCatalog";

const CATEGORY_TINT: Record<string, [string, string]> = {
  电子商务: ["#E4572E", "#F2A541"],
  品牌视觉: ["#4C6FFF", "#8A5CF6"],
  社交媒体: ["#FF5C8A", "#FF9F68"],
  创意风格: ["#10B981", "#3B82F6"],
  其它: ["#6B7280", "#94A3B8"],
};

export function SkillCover({
  skill,
  className = "",
}: {
  skill: CatalogSkill;
  className?: string;
}) {
  const [url, setUrl] = useState<string | null>(skill.previewUrl ?? null);

  useEffect(() => {
    setUrl(skill.previewUrl ?? null);
    if (skill.previewUrl || !skill.hasPreview || skill.source !== "user") return;
    let alive = true;
    void previewUrlOf(skill).then((next) => {
      if (alive) setUrl(next);
    });
    return () => {
      alive = false;
    };
    // 只跟 id / 预览状态有关；skill 对象每次渲染都是新的，不能进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skill.spec.id, skill.previewUrl, skill.hasPreview, skill.source]);

  if (url) {
    return (
      <img
        src={url}
        alt={`${skill.spec.name} 预览`}
        loading="lazy"
        decoding="async"
        draggable={false}
        className={`h-full w-full object-cover ${className}`}
      />
    );
  }

  const [from, to] = CATEGORY_TINT[skill.spec.category] ?? CATEGORY_TINT["其它"]!;
  return (
    <div
      className={`flex h-full w-full items-center justify-center ${className}`}
      style={{ background: `linear-gradient(135deg, ${from}, ${to})` }}
      aria-hidden
    >
      <span
        className="select-none text-[34px] font-semibold leading-none"
        style={{ color: "rgba(255,255,255,0.86)" }}
      >
        {skill.spec.name.slice(0, 1)}
      </span>
    </div>
  );
}
