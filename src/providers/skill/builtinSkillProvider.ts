/**
 * 内置技能包 Provider。
 *
 * 2026-12-13：技能包只提供声明与 SOP（`SKILL.md`），不再有槽位与结构校验 ——
 * 缺什么信息由模型读 SOP 后自己判断并输出结构化表单（AskCard），Provider 不再参与。
 */

import { catalogSkills } from "../../skills/skillCatalog";
import type { SkillProvider, SkillSpec } from "../types";

export class BuiltinSkillProvider implements SkillProvider {
  readonly id = "builtin";
  readonly kind = "skill" as const;
  readonly version = "0.2.0";
  readonly displayName = "技能目录";
  readonly capabilities = ["sop", "ask-by-model", "catalog"] as const;

  /** 内置 + 用户自建（用户同 id 时覆盖内置） */
  listSkills(): SkillSpec[] {
    return catalogSkills().map((s) => s.spec);
  }

  async loadSkill(id: string): Promise<SkillSpec | null> {
    return this.listSkills().find((s) => s.id === id) ?? null;
  }
}
