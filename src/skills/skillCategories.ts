/**
 * 技能分类（2026-12-13 用户拍板：**固定 5 个**，暂不允许自定义）。
 *
 * 新增分类要改这里（内置分类只读，`其它` 兜底；空分类在筛选栏里隐藏）。
 */

export const SKILL_CATEGORIES = ["电子商务", "品牌视觉", "社交媒体", "创意风格", "其它"] as const;

export type SkillCategory = (typeof SKILL_CATEGORIES)[number];

export const FALLBACK_CATEGORY: SkillCategory = "其它";

/** 已知分类按固定顺序；未知（老包 / 外部导入）归到「其它」 */
export function normalizeCategory(raw: string | null | undefined): SkillCategory {
  const value = (raw ?? "").trim();
  const hit = SKILL_CATEGORIES.find((c) => c === value);
  return hit ?? FALLBACK_CATEGORY;
}

export function categoryRank(category: string): number {
  const at = SKILL_CATEGORIES.indexOf(normalizeCategory(category));
  return at < 0 ? SKILL_CATEGORIES.length : at;
}
