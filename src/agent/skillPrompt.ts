/**
 * 技能包的「提示词规范」拼装（纯函数）。
 *
 * 设计目标（2026-12-10 用户要求）：技能包不是一堆元数据，而是一份**可填空的提示词规范**。
 * - `promptSpec` 写死六段：交付物与尺寸 / 场景 / 道具 / 配色 / 字体 / 细节与禁止；
 * - 槽位只负责「填空」：`{{slotId}}` 出现在规范里就地替换，没出现的统一列在「本次输入」；
 * - 结果交给模型时**不许改写**（色号、像素、字体规则、负面清单都是硬约束），
 *   模型只补用户特有信息，所以同一技能的产出能稳定到「稍微改下就能用」。
 *
 * 纯函数、不依赖 DOM / IPC，`pnpm verify:agent` 直接覆盖。
 */

import type { SkillSlot, SkillSpec, SlotValue } from "../providers/types";

export function isEmptySlot(value: SlotValue | undefined): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/**
 * 表单初始值：槽位默认值 + 把已被 `@` 的节点按顺序填进图片槽。
 *
 * 图片槽的值就是**画布节点 id 数组**（`@` 引用或上传后落成的节点），
 * 所以「@ 了图片就直接引用、没有就等用户上传」不需要额外的数据结构。
 */
export function defaultSlotValues(
  skill: SkillSpec,
  imageNodeIds: string[],
  current: Record<string, SlotValue> = {},
  opts: { replaceImages?: boolean } = {},
): Record<string, SlotValue> {
  const out: Record<string, SlotValue> = { ...current };
  const pool = [...imageNodeIds];

  // 这一轮新 @ 了图：图片槽以新图为准（文字槽仍沿用上次填的）
  if (opts.replaceImages) {
    for (const slot of skill.slots) {
      if (slot.type === "image" || slot.type === "images") out[slot.id] = null;
    }
  }

  for (const slot of skill.slots) {
    // 「模型」槽位已废弃（2026-12-11：直接用对话左下角设置的模型），不再参与表单
    if (slot.type === "model") continue;
    const existing = out[slot.id];
    if (!isEmptySlot(existing)) {
      // 已经填过的不动；但图片槽要把已占用的节点从池子里去掉，避免重复分配
      if (slot.type === "image" || slot.type === "images") {
        const used = Array.isArray(existing) ? existing : [String(existing)];
        for (const id of used) {
          const at = pool.indexOf(String(id));
          if (at >= 0) pool.splice(at, 1);
        }
      }
      continue;
    }
    if (slot.type === "image") {
      out[slot.id] = pool.length > 0 ? String(pool.shift()) : null;
      continue;
    }
    if (slot.type === "images") {
      const max = slot.maxCount ?? pool.length;
      out[slot.id] = pool.splice(0, Math.max(0, max));
      continue;
    }
    if (slot.default !== undefined && slot.default !== null) {
      const def = slot.default as SlotValue;
      // 单选 / 尺寸只认一个值：技能包把默认写成数组时取第一个（否则按钮组一个都不亮）
      out[slot.id] =
        (slot.type === "select" || slot.type === "size") && Array.isArray(def)
          ? ((def[0] as SlotValue) ?? null)
          : def;
      continue;
    }
    out[slot.id] = slot.type === "multiselect" ? [] : null;
  }
  return out;
}

/** 还差哪些必填槽位（表单上「开始生成」置灰的依据） */
export function missingRequiredSlots(
  skill: SkillSpec,
  values: Record<string, SlotValue>,
): SkillSlot[] {
  // 「模型」槽位不算必填（表单里已不渲染，统一跟对话左下角的设置）；
  // **图片槽也不算必填**（2026-12-11 用户要求：不上传 / 不选节点时直接走文生图）
  return skill.slots.filter(
    (slot) =>
      slot.type !== "model" &&
      slot.type !== "image" &&
      slot.type !== "images" &&
      slot.required &&
      isEmptySlot(values[slot.id]),
  );
}

function nodeLabel(id: string, nodeTitles?: Record<string, string>): string {
  const title = nodeTitles?.[id];
  return title ? `@${title}` : `@${id}`;
}

function describeValue(
  slot: SkillSlot,
  value: SlotValue,
  nodeTitles?: Record<string, string>,
): string {
  if (Array.isArray(value)) {
    if (slot.type === "image" || slot.type === "images") {
      return value.length > 0
        ? `${value.map((id) => nodeLabel(String(id), nodeTitles)).join("、")}（${value.length} 张）`
        : "（未提供）";
    }
    const labels = value.map((v) => {
      const opt = slot.options?.find((o) => o.value === String(v));
      return opt?.label ?? String(v);
    });
    return labels.length > 0 ? labels.join("、") : "（未选）";
  }
  if (typeof value === "boolean") return value ? "是" : "否";
  if (value === null || value === undefined || String(value).trim() === "") return "（未提供）";
  if (slot.type === "image") return nodeLabel(String(value), nodeTitles);
  if (slot.type === "select" || slot.type === "size") {
    const opt = slot.options?.find((o) => o.value === String(value));
    return opt?.label ?? String(value);
  }
  return String(value);
}

/** 把规范里的 `{{slotId}}` 换成槽位值（没值的占位符替换成「（未提供）」） */
export function fillSlotPlaceholders(
  spec: string,
  skill: SkillSpec,
  values: Record<string, SlotValue>,
  nodeTitles?: Record<string, string>,
): string {
  return spec.replace(/\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/g, (whole, id: string) => {
    const slot = skill.slots.find((s) => s.id === id);
    if (!slot) return whole;
    const value = values[id];
    if (isEmptySlot(value)) return "（未提供）";
    return String(describeValue(slot, value as SlotValue, nodeTitles)).replace(/\s*\n\s*/g, " ");
  });
}

/**
 * 拼出「交给模型照着写」的提示词基底。
 *
 * 没有 `promptSpec` 的老技能包返回空串 —— 调用方据此走原来「模型自由发挥」的路径，
 * 不要用空规范去误导模型。
 */
export function composeSkillPrompt(
  skill: SkillSpec,
  values: Record<string, SlotValue>,
  userText: string,
  nodeTitles?: Record<string, string>,
): string {
  const spec = (skill.promptSpec ?? "").trim();
  if (!spec) return "";

  const filled = fillSlotPlaceholders(spec, skill, values, nodeTitles);
  const lines: string[] = [
    `【技能包：${skill.name}（${skill.id}）】`,
    filled,
  ];

  const inputLines = skill.slots
    .filter((slot) => slot.type !== "model" && !isEmptySlot(values[slot.id]))
    .map((slot) => `- ${slot.label}：${describeValue(slot, values[slot.id] as SlotValue, nodeTitles)}`);
  if (inputLines.length > 0) {
    lines.push("", "【本次输入】", ...inputLines);
  }

/** 技能包声明了图片槽、但这次一张都没给 → 明确让模型走文生图（别写成「与原图一致」） */
  const imageSlots = skill.slots.filter((slot) => slot.type === "image" || slot.type === "images");
  const hasImage = imageSlots.some((slot) => !isEmptySlot(values[slot.id]));
  if (imageSlots.length > 0 && !hasImage) {
    lines.push(
      "",
      "【本次没有提供图片】",
      "用户没有上传 / 选择任何产品图或参考图：请直接用文生图（generate）生成，",
      "产品外观、包装与摆放按需求与规范合理设定；不要写「与原图一致」「不要改写原图上的文字」这类依赖原图的句子。",
    );
  }

  const extra = userText.trim();
  if (extra) lines.push("", "【用户补充】", extra);

  if (skill.negative && skill.negative.length > 0) {
    lines.push("", "【绝对不要】", ...skill.negative.map((n) => `- ${n}`));
  }

  lines.push(
    "",
    "【执行要求】",
    "1. 你的产物是**给图像模型的画面描述**，不是规则清单：用具体、可拍的摄影 / 渲染语言写（主体与道具、镜头与景深、光位与材质高光、色彩关系、文字块的做法与位置）；",
    "2. **不要把本规范的段名、编号、「不许 / 必须 / 先判断」这类条文抄进提示词** —— 图像模型读不懂说明书，抄进去只会把画面写僵；",
    "3. 规范里写死的真值（形状 / 色号 / 像素 / 文案）不得改动；规范给的视觉手法（缎带 / 立体字 / 渐变色条 / 道具层数 / 视觉钩子）**要选一种并写具体**，不要降级成「裸字 + 素背景」；",
    "4. 输入里给了的信息不要改写（品牌名、文案、价格一字不改）；没给的不要编；",
    "5. 提示词必须自包含：图像模型看不到这份规范，也看不到任何对话上下文；",
    "6. 长度按画面复杂度写（通常 200–400 字），宁可写具体细节，也不要写「高级感」「电影感」这类空话；",
    "7. 动笔前先用一两句写清：商业力度选哪一档、视觉钩子是哪个、文字块用哪种做法；再写画面。",
  );
  return lines.join("\n");
}

/**
 * 把「规范说明书」压成一句能喂给图像模型的画面描述（模型没写提示词时的兜底）。
 *
 * 规范里有大量给 LLM 看的条文（`## 一、交付物`、`- 先判断…`、「【执行要求】」），
 * 直接塞给图像模型会把画面写僵 —— 这里只留内容、去掉标题 / 编号 / 后半段的执行要求与禁止清单。
 */
export function specToPrompt(spec: string): string {
  if (!spec.trim()) return "";
  const lines = spec.split("\n");
  const kept: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    // 后半段是给 Agent 的执行要求 / 负面清单，不进画面描述
    if (/^【(执行要求|绝对不要|本次没有提供图片)】/.test(line)) break;
    if (/^【.*】$/.test(line)) continue;
    if (/^#{1,6}\s/.test(line)) continue;
    if (/^\d+\.\s/.test(line)) continue;
    kept.push(line.replace(/^[-*]\s*/, ""));
  }
  // 兜底描述要保住后半段（文案 / 禁止项常在最末），上限放宽但仍要可控
  return kept.join("；").replace(/；{2,}/g, "；").slice(0, 2600);
}

/**
 * 文字逐字锁：模型写的画面描述里漏了槽位要求出现的文案时，补一行「画面文字（逐字）」。
 *
 * 为什么需要：规范不再整段拼进图像提示词（那段是说明书），改由模型自己写画面描述；
 * 模型偶尔会把「主标题」概括成一句形容而不是逐字，出图就少字 —— 这里只补**缺的**那几个，不改写。
 */
export function appendTextLock(
  prompt: string,
  skill: SkillSpec,
  values: Record<string, SlotValue>,
): string {
  const missing: string[] = [];
  for (const slot of skill.slots) {
    if (slot.type !== "text" && slot.type !== "longtext") continue;
    const value = values[slot.id];
    if (isEmptySlot(value)) continue;
    const text = String(value).trim();
    if (!text || prompt.includes(text)) continue;
    missing.push(`${slot.label}「${text}」`);
  }
  if (missing.length === 0) return prompt;
  return `${prompt}\n\n画面文字（逐字渲染，不得增删改写）：${missing.join("；")}`;
}

/** 把技能包的默认参数（尺寸 / 数量 / 背景）补进 action.params（模型给了就不覆盖） */
export function applySkillParams(
  _skill: SkillSpec,
  params: Record<string, string | number>,
  values: Record<string, SlotValue>,
): Record<string, string | number> {
  const out: Record<string, string | number> = { ...params };

  // 用户选的尺寸槽位优先于技能包的静态默认（表单里改了比例就该按改的来）
  const sizes = values.sizes;
  if (out.size === undefined) {
    if (Array.isArray(sizes) && sizes.length > 0) out.size = String(sizes[0]);
    else if (typeof sizes === "string" && sizes) out.size = sizes;
  }
  // 静态默认由槽位自己的 `default` 承担（技能级 defaults 已删，避免两处打架）
  return out;
}

/**
 * 把用户选定的视觉方向接在规范基底后面。
 *
 * 顺序很关键：**先规范（硬约束）后方向（这次怎么做）** —— 反过来模型会用方向盖掉
 * 画幅、文字规则、商品真值这些不能动的部分。
 */
export function appendDirection(base: string, direction?: string | null): string {
  const dir = (direction ?? "").trim();
  if (!dir) return base;
  const head = base.trim() ? `${base.trim()}\n\n` : "";
  return `${head}【选定的视觉方向】\n${dir}`;
}

/** 技能包是否具备「可落地」的规范（设置页提示与表单提示都用它） */
export function hasPromptSpec(skill: SkillSpec): boolean {
  return (skill.promptSpec ?? "").trim().length >= 40;
}
