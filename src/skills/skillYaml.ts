/**
 * 技能包声明（`SkillSpec`）与 `skill.yaml` 之间的转换，以及来自后端的宽松 JSON 归一化。
 *
 * 纯函数，不依赖 DOM / IPC，便于单测。
 */

import type { SkillSlot, SkillSpec } from "../providers/types";

/* ============================================================
   归一化（后端 JSON → SkillSpec）
   ============================================================ */

function strArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeSlots(value: unknown): SkillSlot[] {
  if (!Array.isArray(value)) return [];
  const out: SkillSlot[] = [];
  for (const raw of value) {
    const r = asRecord(raw);
    const id = typeof r.id === "string" ? r.id.trim() : "";
    const label = typeof r.label === "string" ? r.label : id;
    const type = typeof r.type === "string" ? r.type : "text";
    if (!id) continue;
    out.push({ ...(r as unknown as SkillSlot), id, label, type: type as SkillSlot["type"] });
  }
  return out;
}

/**
 * 把后端解析出来的 JSON 归一化成 `SkillSpec`。
 *
 * 缺 `id` 或 `name` 时返回 null（宁可少一个技能包，也不要半个）。
 */
export function normalizeSkillSpec(raw: unknown): SkillSpec | null {
  const r = asRecord(raw);
  const id = typeof r.id === "string" ? r.id.trim() : "";
  const name = typeof r.name === "string" ? r.name.trim() : "";
  if (!id || !name) return null;

  // 老包里的 `never` 与 `negative` 是同一件事，合并成一份（新包只写 negative）
  const negative = [...strArray(r.negative), ...strArray(r.never)];
  return {
    id,
    name,
    category: typeof r.category === "string" ? r.category : "自定义",
    description: typeof r.description === "string" ? r.description : "",
    trigger: strArray(r.trigger),
    promptSpec: typeof r.promptSpec === "string" ? r.promptSpec : "",
    negative,
    slots: normalizeSlots(r.slots),
  };
}

/* ============================================================
   序列化（SkillSpec → skill.yaml）
   ============================================================ */

/**
 * 是否必须加引号。
 *
 * 只在 YAML 真的会误读时才加，避免把 `my-skill`、`1:1` 这类常见值包成带引号的怪样子。
 */
function needsQuote(value: string): boolean {
  if (value === "") return true;
  // 首尾空白会被丢掉
  if (/^\s|\s$/.test(value)) return true;
  // 保留字会被当成布尔 / 空值
  if (/^(true|false|null|yes|no|on|off|~)$/i.test(value)) return true;
  // 以 YAML 指示符开头
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(value)) return true;
  // 冒号：既是键值分隔符，`1:1` / `9:16` 这类还会被 YAML 1.1 当成**六十进制数字**（61 / 556），
  // 所以只要含冒号就一律加引号
  if (value.includes(":")) return true;
  // 「空白+井号」会被当成注释
  if (/\s#/.test(value)) return true;
  if (/[\n\r\t]/.test(value)) return true;
  // 纯数字会被当成数字类型（我们要的是字符串）
  if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(value)) return true;
  return false;
}

function scalar(value: string | number | boolean): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (!needsQuote(value)) return value;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** 生成 `skill.yaml`。只写有值的字段，避免生成一堆空数组。 */
export function toSkillYaml(spec: SkillSpec): string {
  const lines: string[] = [];
  lines.push(`id: ${scalar(spec.id)}`);
  lines.push(`name: ${scalar(spec.name)}`);
  lines.push(`category: ${scalar(spec.category || "自定义")}`);
  lines.push(`description: ${scalar(spec.description ?? "")}`);

  if (spec.trigger && spec.trigger.length > 0) {
    lines.push("trigger:");
    for (const item of spec.trigger) lines.push(`  - ${scalar(item)}`);
  }

  // 提示词规范用 YAML 块标量：多行原样保留（缩进两格，空行留空行）
  if (spec.promptSpec && spec.promptSpec.trim()) {
    lines.push("promptSpec: |");
    for (const line of spec.promptSpec.replace(/\r\n/g, "\n").replace(/\s+$/, "").split("\n")) {
      lines.push(line ? `  ${line}` : "");
    }
  }

  if (spec.slots.length > 0) {
    lines.push("slots:");
    for (const slot of spec.slots) {
      lines.push(`  - id: ${scalar(slot.id)}`);
      lines.push(`    label: ${scalar(slot.label)}`);
      lines.push(`    type: ${scalar(String(slot.type))}`);
      lines.push(`    required: ${slot.required ? "true" : "false"}`);
      if (slot.placeholder) lines.push(`    placeholder: ${scalar(slot.placeholder)}`);
      if (slot.hint) lines.push(`    hint: ${scalar(slot.hint)}`);
      if (typeof slot.min === "number") lines.push(`    min: ${slot.min}`);
      if (typeof slot.max === "number") lines.push(`    max: ${slot.max}`);
      if (typeof slot.step === "number") lines.push(`    step: ${slot.step}`);
      if (slot.options && slot.options.length > 0) {
        lines.push("    options:");
        for (const opt of slot.options) {
          lines.push(`      - label: ${scalar(opt.label)}`);
          lines.push(`        value: ${scalar(opt.value)}`);
        }
      }
      if (slot.default !== undefined && slot.default !== null) {
        if (Array.isArray(slot.default)) {
          lines.push(`    default: [${slot.default.map((v) => scalar(String(v))).join(", ")}]`);
        } else {
          lines.push(`    default: ${scalar(slot.default as string | number | boolean)}`);
        }
      }
    }
  }

  if (spec.negative && spec.negative.length > 0) {
    lines.push("negative:");
    for (const v of spec.negative) lines.push(`  - ${scalar(v)}`);
  }

  return `${lines.join("\n")}\n`;
}

/* ============================================================
   新建模板
   ============================================================ */

/** 合法 id：小写字母、数字、连字符、下划线 */
export function isValidSkillId(id: string): boolean {
  return /^[a-z0-9_-]{1,64}$/.test(id.trim());
}

/** 由中文名生成一个可用的 id（汉字会被丢掉，只留 ASCII；全丢时给个时间戳兜底） */
export function suggestSkillId(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (ascii.length >= 2) return ascii;
  return `skill-${Date.now().toString(36)}`;
}

/** 新建技能包的默认声明（用户在此基础上改） */
export function emptySkill(id: string, name: string): SkillSpec {
  return {
    id,
    name,
    category: "自定义",
    description: "",
    trigger: [],
    promptSpec: "",
    negative: [],
    slots: [],
  };
}

/** 新建技能包的 SKILL.md 模板 */
export const SKILL_MD_TEMPLATE = `# 技能包说明

写给 Agent 看的补充说明：什么时候用这个技能包、按什么步骤做、有哪些坑。

## 适用场景

-

## 步骤

1.
2.

## 注意事项

-
`;
