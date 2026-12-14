/**
 * 技能目录：内置 + 用户的**唯一读取入口**（选择器、技能页、Agent 都走这里）。
 *
 * - 同 id 用户包覆盖内置包（便于就地改内置技能包）；
 * - 复制内置为「我的」时用 `<id>-copy`，不会覆盖原包；
 * - 预览图：内置是 Vite 静态 URL（同步就有），用户包按需从磁盘读（别把 17 张 base64 塞进列表）。
 */

import type { SkillSpec } from "../providers/types";
import { builtinPacks } from "./builtinSkills";
import { loadUserSkillPreview, useUserSkillsStore } from "./userSkills";
import { categoryRank, normalizeCategory } from "./skillCategories";

export type SkillSource = "builtin" | "user";

export interface CatalogSkill {
  spec: SkillSpec;
  markdown: string;
  source: SkillSource;
  /** 内置预览地址（用户包不在这里，走 `previewUrlOf` 按需拿） */
  previewUrl?: string;
  hasPreview: boolean;
  /** 用户包覆盖了同 id 的内置包 */
  overridesBuiltin?: boolean;
}

/** 全部技能：内置在前、同类按名字；用户包同 id 覆盖内置 */
export function catalogSkills(): CatalogSkill[] {
  const userItems = useUserSkillsStore.getState().items;
  const builtin = builtinPacks();
  const builtinIds = new Set(builtin.map((p) => p.spec.id));
  const userIds = new Set(userItems.map((i) => i.spec.id));

  const merged: CatalogSkill[] = userItems.map((item) => ({
    spec: { ...item.spec, category: normalizeCategory(item.spec.category) },
    markdown: item.markdown,
    source: "user",
    hasPreview: item.hasPreview,
    overridesBuiltin: builtinIds.has(item.spec.id),
  }));

  for (const pack of builtin) {
    if (userIds.has(pack.spec.id)) continue;
    merged.push({
      spec: { ...pack.spec, category: normalizeCategory(pack.spec.category) },
      markdown: pack.markdown,
      source: "builtin",
      previewUrl: pack.previewUrl,
      hasPreview: !!pack.previewUrl,
    });
  }

  merged.sort(
    (a, b) =>
      categoryRank(a.spec.category) - categoryRank(b.spec.category) ||
      a.spec.name.localeCompare(b.spec.name, "zh"),
  );
  return merged;
}

export function catalogSkill(id: string): CatalogSkill | undefined {
  return catalogSkills().find((s) => s.spec.id === id);
}

/** 某个分类下的技能（`全部` / `我的` 由调用方筛） */
export function catalogByCategory(category: string): CatalogSkill[] {
  if (!category || category === "全部") return catalogSkills();
  if (category === "我的") return catalogSkills().filter((s) => s.source === "user");
  return catalogSkills().filter((s) => s.spec.category === category);
}

/** 搜索：名称 / 描述 / 触发词 / 分类，空格分词全部命中 */
export function searchSkills(query: string): CatalogSkill[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const all = catalogSkills();
  if (terms.length === 0) return all;
  return all.filter((s) => {
    const hay = `${s.spec.name} ${s.spec.description} ${s.spec.category} ${s.spec.trigger.join(" ")}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

/** 某分类里有几个技能（筛选 chips 上的数字） */
export function categoryCounts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const skill of catalogSkills()) {
    out[skill.spec.category] = (out[skill.spec.category] ?? 0) + 1;
  }
  return out;
}

/** 预览图地址：内置直接返回；用户包第一次调用时从磁盘读并缓存 */
export async function previewUrlOf(skill: CatalogSkill): Promise<string | null> {
  if (skill.previewUrl) return skill.previewUrl;
  if (skill.source === "builtin") return null;
  return loadUserSkillPreview(skill.spec.id);
}
