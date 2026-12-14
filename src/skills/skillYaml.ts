/**
 * 技能包声明（`SkillSpec`）与 `skill.yaml` 之间的转换，以及来自后端的宽松 JSON 归一化。
 *
 * 2026-12-13 精简（用户要求）：yaml **只有 5 个字段** —— id / name / category / description / trigger。
 * 内容（SOP、标准参数、工具用法、追问指引、禁止）全部写在 `SKILL.md`；
 * 老包的 `promptSpec / negative / slots` 只做**读取兜底**（`legacySkillMarkdown`），不再写回。
 *
 * 纯函数，不依赖 DOM / IPC，便于单测。
 */

import type { SkillSpec } from "../providers/types";
import { normalizeCategory } from "./skillCategories";

const DEFAULT_CATEGORY = "其它";

/* ============================================================
   归一化（后端 JSON → SkillSpec）
   ============================================================ */

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function strArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * 把后端解析出来的 JSON 归一化成 `SkillSpec`。
 *
 * 缺 `id` 或 `name` 时返回 null（宁可少一个技能包，也不要半个）。
 * 其它字段（含老包的 slots / promptSpec / negative）一律忽略 —— 内容不在这里。
 */
export function normalizeSkillSpec(raw: unknown): SkillSpec | null {
  const r = asRecord(raw);
  const id = typeof r.id === "string" ? r.id.trim() : "";
  const name = typeof r.name === "string" ? r.name.trim() : "";
  if (!id || !name) return null;

  return {
    id,
    name,
    category: normalizeCategory(typeof r.category === "string" ? r.category : ""),
    description: typeof r.description === "string" ? r.description : "",
    trigger: strArray(r.trigger),
  };
}

/**
 * 老格式（`promptSpec` + `negative` 写在 yaml 里）的读取兜底。
 *
 * 用户老的 `~/.design-studio/skills/<id>/` 不自动改盘：只在内存里把内容合进 SOP，
 * 详情页会提示「老格式，保存后转为 SKILL.md」。
 */
export function legacySkillMarkdown(raw: unknown, markdown: string): string {
  const r = asRecord(raw);
  const promptSpec = typeof r.promptSpec === "string" ? r.promptSpec.trim() : "";
  const negative = strArray(r.negative).concat(strArray(r.never));
  const slots = Array.isArray(r.slots) ? r.slots : [];

  if (!promptSpec && negative.length === 0 && slots.length === 0) return markdown;
  // 已经有 SKILL.md 就信文件：老字段只在「没有正文」时才拼进内存
  if (markdown.trim()) return markdown;

  const parts: string[] = [];
  if (markdown.trim()) parts.push(markdown.trim());

  if (promptSpec) {
    parts.push(
      "## SOP（由旧版 promptSpec 迁移，请审阅后改写为新的五段结构）",
      promptSpec,
    );
  }

  if (negative.length > 0) {
    parts.push("## 绝对不要（旧版 negative 清单）", ...negative.map((n) => `- ${n}`));
  }

  if (slots.length > 0) {
    const lines = slots
      .map((slot) => {
        const s = asRecord(slot);
        const label = typeof s.label === "string" ? s.label : typeof s.id === "string" ? s.id : "";
        if (!label) return "";
        const hint = typeof s.hint === "string" ? `（${s.hint}）` : "";
        const placeholder = typeof s.placeholder === "string" ? `，例如：${s.placeholder}` : "";
        return `- ${label}${hint}${placeholder}`;
      })
      .filter(Boolean);
    if (lines.length > 0) {
      parts.push(
        "## 旧版字段（现在由模型按需求判断要不要问，不再有固定槽位）",
        ...lines,
      );
    }
  }

  return parts.join("\n\n");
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
  if (/^\s|\s$/.test(value)) return true;
  if (/^(true|false|null|yes|no|on|off|~)$/i.test(value)) return true;
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(value)) return true;
  // 冒号：既是键值分隔符，`1:1` 这类还会被 YAML 1.1 当成六十进制数字
  if (value.includes(":")) return true;
  if (/\s#/.test(value)) return true;
  if (/[\n\r\t]/.test(value)) return true;
  if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(value)) return true;
  return false;
}

function scalar(value: string): string {
  if (!needsQuote(value)) return value;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** 生成 `skill.yaml`。只写 5 个字段。 */
export function toSkillYaml(spec: SkillSpec): string {
  const lines: string[] = [
    `id: ${scalar(spec.id)}`,
    `name: ${scalar(spec.name)}`,
    `category: ${scalar(spec.category || DEFAULT_CATEGORY)}`,
    `description: ${scalar(spec.description ?? "")}`,
  ];
  const trigger = (spec.trigger ?? []).map((t) => t.trim()).filter(Boolean);
  if (trigger.length > 0) {
    lines.push("trigger:");
    for (const item of trigger) lines.push(`  - ${scalar(item)}`);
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
    category: DEFAULT_CATEGORY,
    description: "",
    trigger: [],
  };
}

/**
 * 新建 / AI 起草用的 SKILL.md 模板。
 *
 * 五段结构：目标 / SOP / 本品类硬约束 / 缺什么就问 / 出稿自检。
 * **不写像素表与通用禁止**（系统提示里已有，写了只会重复且容易漂）。
 */
export const SKILL_MD_TEMPLATE = `# 技能名

## 一、这个技能解决什么

一句话目标 + 什么场景用。

## 二、SOP（按顺序做，别跳步）

1. 
2. 
3. 

## 三、本品类的硬约束

- 真值 / 色号 / 结构 / 比例等**这个品类特有**、不能改的东西
- 画面里只允许出现给定的文字，逐字照抄

## 四、缺什么就问什么（Ask 建议）

- 什么信息缺失会让出图跑偏，就在这里列出来
- 图片永远不在这里问：用户 @ 的图直接用，没有就走文生图

## 五、出稿自检

- 
- 
`;

/** 由一句需求起草时给语言模型的骨架说明（与上面的模板同构） */
export function skillMarkdownGuide(): string {
  return `SKILL.md 固定五段（Markdown）：
# 技能名
## 一、这个技能解决什么 —— 一句话目标 + 适用场景
## 二、SOP —— 5–7 步，按顺序写清楚先判断什么、再做什么；给 2–3 种可选做法，不要写死版式
## 三、本品类的硬约束 —— 真值（形状/材质/颜色色号/结构/比例）、必须逐字出现的文案、缩略图可读要求
## 四、缺什么就问什么 —— 只写「什么信息缺失会让结果跑偏」，不要写固定字段表
## 五、出稿自检 —— 3–5 条可勾选的自检项

硬规则：
- 不要写像素表（1:1 → 2048×2048 之类由系统统一注入）、不要写通用禁止（水印/错字/脏色已由系统统一注入）
- 不要写 {{占位符}}，也不要写「槽位」
- 不要写「顶部 16% + 中部 64%」这种死版式；只给做法选项，让图像模型自己设计
- 只输出 Markdown 正文，不要输出解释或代码块围栏`;
}
