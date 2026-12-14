/**
 * Agent 的**全局标准**：画幅像素、分辨率规则、文字可读性门槛、通用禁止、可用工具说明。
 *
 * 2026-12-13 用户要求：这些「每个技能都一样」的内容不再抄进 18 份 SKILL.md，
 * 由系统提示统一注入；SKILL.md 只写这个品类特有的 SOP 与真值。
 *
 * 纯函数，不依赖 DOM / IPC，`pnpm verify:agent` 直接覆盖。
 */

import type { SkillAnswers } from "../providers/types";

/** 比例 → 设计像素（宽高都是 16 的倍数，避免服务端校验失败） */
export const ASPECT_PIXELS: Record<string, [number, number]> = {
  "1:1": [2048, 2048],
  "3:4": [1536, 2048],
  "4:3": [2048, 1536],
  "9:16": [1152, 2048],
  "16:9": [2048, 1152],
  "2:3": [1365, 2048],
  "3:2": [2048, 1365],
  "21:9": [2048, 880],
  "1:2": [1024, 2048],
  "1:3": [688, 2064],
  "1:4": [512, 2048],
};

/** 某个比例的推荐像素（未知比例返回 null） */
export function pixelOf(aspect: string): [number, number] | null {
  return ASPECT_PIXELS[aspect.trim()] ?? null;
}

/** 系统提示里的「标准参数与硬门槛」段 */
export function standardsBlock(): string {
  const rows = Object.entries(ASPECT_PIXELS)
    .map(([aspect, [w, h]]) => `${aspect} → ${w}×${h}`)
    .join("；");
  return [
    "### 画幅与像素",
    `- 比例只能取：${Object.keys(ASPECT_PIXELS).join(" / ")}。推荐像素：${rows}。`,
    "- 用 `params.size`（如 \"3:4\"）表达比例；只有确实需要精确像素时才写 `params.resolution`（形如 \"1536x2048\"，宽高都必须是 16 的倍数）。",
    "- 不确定分辨率就不要写，系统会按比例与模型能力推断；不要写「竖版 / 方图 / 高清」这类无法执行的描述。",
    "",
    "### 画面文字（硬门槛）",
    "- 用户给定 / Ask 里回答的任何文案都必须**逐字渲染**，不得增删、改写、翻译；没给的文字一律不出现。",
    "- 文字与背景对比 ≥ 4.5:1；缩略图（200×200）下主标题与价格仍清晰；笔画完整、字距均匀、无重影、无错字。",
    "- 文字块必须有设计化处理（缎带 / 描边艺术字 / 渐变色条 / 色块衬底之一），不许裸字飘在背景上；文字不得贴边、被裁切、压住主体关键结构。",
    "",
    "### 通用禁止",
    "- 多余文字、英文、数字、水印、二维码、边框、赠品角标（除非用户明确要求）。",
    "- 错字、乱码、AI 涂抹、重复平铺纹理、脏色、塑料感、低分辨率糊图。",
    "- 改写商品 / 角色的真值：形状、比例、颜色、材质、结构、包装文字与 logo。",
    "",
    "### 可用工具",
    "- `generate`：文生图，`inputs` 为空数组。",
    "- `reference-generate`：参考图生图，`inputs` 里放 1–10 张 `role: \"reference\"`（可多张融合）。",
    "- 其余能力（扩图 / 改字 / 抠图 / 高清化 / 智能消除 / 图层分离 / GIF / SVG）不在 Agent 里：需要时在 reply 里告诉用户到画布节点上操作。",
  ].join("\n");
}

/** 是否为空答案（空串 / 空数组都算没填） */
export function isEmptyAnswer(value: string | string[] | undefined): boolean {
  if (value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0;
  return value.trim() === "";
}

/**
 * 把 Ask 回收的答案拼成「本次输入」块。
 *
 * 标签从 `labels` 里取（Ask 字段定义随上下文带回来），没有标签就用 id
 * —— 答案必须让模型看得懂，不能只给 `{"main_text":"xxx"}` 这种键值。
 */
export function answersBlock(
  answers: SkillAnswers,
  labels: Record<string, string> = {},
  mentions: string[] = [],
): string {
  const lines: string[] = [];
  for (const [id, value] of Object.entries(answers)) {
    if (isEmptyAnswer(value)) continue;
    const text = Array.isArray(value) ? value.join("、") : value.trim();
    if (!text) continue;
    lines.push(`- ${labels[id] ?? id}：${text}`);
  }
  if (mentions.length > 0) lines.push(`- 参考图：${mentions.join("、")}`);
  return lines.join("\n");
}
