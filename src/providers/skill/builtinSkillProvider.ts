/**
 * 内置技能包 Provider。
 *
 * validateSlots 只做「结构校验」（必填 / 类型 / 范围 / 选项 / 长度 / 数量）。
 * 「所选模型是否满足能力要求」属于跨 Provider 的能力解析，由 registry 统一负责，
 * Provider 之间不得互相依赖。
 */

import { builtinSkillSpecs } from "../../skills/builtinSkills";
import { userSkillSpecs } from "../../skills/userSkills";
import type {
  SkillProvider,
  SkillSlot,
  SkillSpec,
  SlotIssue,
  SlotValidationResult,
  SlotValue,
} from "../types";

function isEmpty(v: SlotValue | undefined): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  return false;
}

function coerce(slot: SkillSlot, raw: SlotValue | undefined): SlotValue {
  if (raw !== undefined && raw !== null) {
    switch (slot.type) {
      case "number":
      case "slider":
        return typeof raw === "number" ? raw : Number(raw);
      case "multiselect":
      case "images":
        return Array.isArray(raw) ? raw : [String(raw)];
      case "boolean":
        return typeof raw === "boolean" ? raw : raw === "true";
      default:
        return raw;
    }
  }
  const fallback = slot.default ?? undefined;
  if (fallback === undefined) return null;
  return fallback as SlotValue;
}

export class BuiltinSkillProvider implements SkillProvider {
  readonly id = "builtin";
  readonly kind = "skill" as const;
  readonly version = "0.1.0";
  readonly displayName = "内置技能包";
  readonly capabilities = ["slots", "self-check", "ask-when", "never-list"] as const;

  /** 内置 + 用户自建（用户同 id 时覆盖内置，便于就地改内置技能包） */
  listSkills(): SkillSpec[] {
    const user = userSkillSpecs();
    const overridden = new Set(user.map((s) => s.id));
    const builtin = builtinSkillSpecs();
    return [...builtin.filter((s) => !overridden.has(s.id)), ...user];
  }

  async loadSkill(id: string): Promise<SkillSpec | null> {
    return this.listSkills().find((s) => s.id === id) ?? null;
  }

  validateSlots(
    skill: SkillSpec,
    values: Record<string, SlotValue>,
  ): SlotValidationResult {
    const issues: SlotIssue[] = [];
    const out: Record<string, SlotValue> = {};

    for (const slot of skill.slots) {
      const value = coerce(slot, values[slot.id]);
      out[slot.id] = value;

      // 图片槽允许留空（不上传 / 不选节点 → Agent 直接文生图，2026-12-11 用户要求）
      const optionalImage = slot.type === "image" || slot.type === "images";
      if (slot.required && !optionalImage && isEmpty(value)) {
        issues.push({ slotId: slot.id, message: `「${slot.label}」为必填项` });
        continue;
      }
      if (isEmpty(value)) continue;

      switch (slot.type) {
        case "text":
        case "longtext":
          // 不再限字长（表单已删，访谈里裁字长只会莫名其妙地报错）
          break;
        case "number":
        case "slider": {
          const n = Number(value);
          if (!Number.isFinite(n)) {
            issues.push({ slotId: slot.id, message: `「${slot.label}」必须是数字` });
            break;
          }
          if (slot.min !== undefined && n < slot.min) {
            issues.push({ slotId: slot.id, message: `「${slot.label}」不得小于 ${slot.min}` });
          }
          if (slot.max !== undefined && n > slot.max) {
            issues.push({ slotId: slot.id, message: `「${slot.label}」不得大于 ${slot.max}` });
          }
          break;
        }
        case "select": {
          const allowed = (slot.options ?? []).map((o) => o.value);
          if (allowed.length && !allowed.includes(String(value))) {
            issues.push({ slotId: slot.id, message: `「${slot.label}」的取值不在可选项内` });
          }
          break;
        }
        case "multiselect": {
          const allowed = new Set((slot.options ?? []).map((o) => o.value));
          const arr = Array.isArray(value) ? value : [String(value)];
          const bad = arr.filter((v) => !allowed.has(v));
          if (allowed.size && bad.length) {
            issues.push({
              slotId: slot.id,
              message: `「${slot.label}」含无效选项：${bad.join("、")}`,
            });
          }
          break;
        }
        case "images": {
          const arr = Array.isArray(value) ? value : [String(value)];
          if (slot.maxCount && arr.length > slot.maxCount) {
            issues.push({
              slotId: slot.id,
              message: `「${slot.label}」最多 ${slot.maxCount} 张（当前 ${arr.length}）`,
            });
          }
          break;
        }
        default:
          break;
      }
    }

    return { ok: issues.length === 0, issues, values: out };
  }
}
