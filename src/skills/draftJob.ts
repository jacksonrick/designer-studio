/**
 * 「自定义技能」的两条 AI 起草能力（2026-12-13）。
 *
 * - `draftSkill`：用**默认语言模型**把一句需求写成技能声明 + SKILL.md（五段 SOP）；
 * - `generateSkillPreview`：用**默认图像模型**生成 4:3 的卡片预览图（画面不带文字，
 *   缩略图尺寸下文字必糊）。
 *
 * 两者都不改变既定流程：失败就如实报错，用户仍可手写 / 上传。
 */

import { registry } from "../providers";
import { invokeImage } from "../providers/model/image";
import { listCloudImageModels } from "../models/catalog";
import { cloudDefaultImageModelId, useSettingsStore } from "./../store/settings";
import { pickLlmModel } from "../agent/intent";
import { standardsBlock } from "../agent/standards";
import { skillMarkdownGuide } from "./skillYaml";
import { ipc, isDesktop } from "../lib/ipc";
import { normalizeCategory } from "./skillCategories";

export interface DraftedSkill {
  name: string;
  category: string;
  description: string;
  trigger: string[];
  markdown: string;
}

const DRAFT_SYSTEM = `你是资深设计技能策划，负责把设计师的一句话需求写成一份可执行的「技能包」。

技能包只有两层：
1) 声明：name（≤8 字）、category（只能是 电子商务 / 品牌视觉 / 社交媒体 / 创意风格 / 其它）、
   description（一句话，写清输入 → 产出与关键约束）、trigger（3–6 个用户会说的词）；
2) SKILL.md：给 Agent 看的 SOP（Markdown），结构见下。

${skillMarkdownGuide()}

${standardsBlock()}

只输出一个 JSON 对象，不要代码块围栏：
{"name":"商品主图","category":"电子商务","description":"...","trigger":["商品主图","电商主图"],"markdown":"# 商品主图\\n\\n## 一、..."}`;

function extractJson(raw: string): unknown {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
}

function cleanName(raw: unknown): string {
  return typeof raw === "string" ? raw.replace(/^[「"'“*\s]+|[」"'”*\s]+$/g, "").trim().slice(0, 16) : "";
}

/**
 * 起草技能：返回的四段基本信息和 markdown 都只是草稿，用户可以逐字改。
 *
 * 失败抛错（带可读原因），调用方在编辑器里展示，不阻塞手写。
 */
export async function draftSkill(input: {
  brief: string;
  category?: string;
}): Promise<DraftedSkill> {
  const brief = input.brief.trim();
  if (!brief) throw new Error("先写一句「这个技能要做什么」再让 AI 起草");

  const pi = registry.getModelProvider("pi");
  const model = pickLlmModel(useSettingsStore.getState().defaultLlmModelId);
  if (!pi?.complete) throw new Error("没有可用的语言模型通道");
  if (!model) throw new Error("还没有可用的语言模型：到「设置 → 默认模型」选一个，并配好密钥");

  const out = await pi.complete({
    modelId: model.id,
    system: DRAFT_SYSTEM,
    prompt: [
      {
        type: "text",
        text: `需求：${brief}${input.category ? `\n分类偏好：${input.category}` : ""}\n请起草技能声明与 SKILL.md。`,
      },
    ],
    toolId: "skill-draft",
    effort: "medium",
  });

  const obj = extractJson(out.text);
  if (!obj || typeof obj !== "object") {
    throw new Error(`${out.modelName} 这次没按格式返回（只拿到一段没法用的文本），可以手写或再试一次`);
  }
  const rec = obj as Record<string, unknown>;
  const markdown = typeof rec.markdown === "string" ? rec.markdown.trim() : "";
  if (!markdown) throw new Error(`${out.modelName} 的返回里没有 SKILL.md 正文`);

  return {
    name: cleanName(rec.name) || brief.slice(0, 10),
    category: normalizeCategory(typeof rec.category === "string" ? rec.category : input.category),
    description: typeof rec.description === "string" ? rec.description.trim().slice(0, 160) : brief.slice(0, 120),
    trigger: Array.isArray(rec.trigger)
      ? rec.trigger
          .filter((x): x is string => typeof x === "string")
          .map((x) => x.trim())
          .filter(Boolean)
          .slice(0, 6)
      : [],
    markdown,
  };
}

/* ============================================================
   预览图
   ============================================================ */

export interface GeneratedPreview {
  bytesBase64: string;
  mime: string;
  note?: string;
}

/** 取 SOP 里最有用的前半段（去掉代码围栏与多余空行，避免塞太长） */
function sopExcerpt(markdown: string, limit = 1400): string {
  return markdown
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, limit);
}

/** 画面描述：4:3 的成品缩略图，禁止文字 / logo（小尺寸下必糊） */
function previewPrompt(input: {
  name: string;
  category: string;
  description: string;
  markdown: string;
}): string {
  const sop = sopExcerpt(input.markdown);
  return [
    `为设计技能「${input.name}」（${input.category}）生成一张 4:3 的封面预览图，作为技能卡片的缩略图。`,
    input.description ? `技能说明：${input.description}` : "",
    sop ? `该技能的 SOP（据此判断它最典型的成品长什么样）：\n${sop}` : "",
    "画面要求：严格按 SOP 里描述的代表性成品来构图 —— 主体、场景、光线、材质、配色都对得上；",
    "只挑一个最有记忆点的画面，不要拼贴、不要九宫格；主体明确、构图干净、光线通透、色彩有品质感；",
    "缩略图尺寸下仍要有清晰的主体轮廓与层次对比。",
    "SOP 里提到的文案不要真的渲染成文字：用画面与氛围表达卖点。",
    "画面里不要出现任何文字、字母、数字、logo、水印、边框、界面元素。",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * 生成预览图：默认图像模型 → 4:3（1024×768）→ 压到长边 640 的 webp。
 *
 * 之所以统一压一次：卡片只有 ~232px 宽，原图存 2K 会让安装包 / 数据目录无谓变大。
 */
export async function generateSkillPreview(input: {
  name: string;
  category: string;
    description: string;
    /** 当前编辑器里的 SKILL.md：模型要按它判断「代表性成品」长什么样 */
    markdown?: string;
}): Promise<GeneratedPreview> {
  if (!isDesktop()) throw new Error("非桌面环境：无法调用图像模型");

  const preferred = cloudDefaultImageModelId();
  const modelId =
    preferred ?? listCloudImageModels().find((m) => m.enabled)?.id ?? null;
  if (!modelId) throw new Error("没有可用的图像模型：到「设置 → 默认模型」选一个云端图像模型");

  const result = await invokeImage({
    modelId,
    prompt: previewPrompt({
      name: input.name,
      category: input.category,
      description: input.description,
      markdown: input.markdown ?? "",
    }),
    // 4:3 且跨模型都合法：像素型模型里门槛最高的是 GPT-Image 2.6（最小 1,048,576 像素），
    // Seedream 5.5 是 921600；1216×912 = 1,108,992 像素，宽高均为 16 的倍数，两边都过。
    params: { size: "4:3", resolution: "1216x912" },
    toolId: "skill-preview",
  });
  const hash = result.outputAssets[0];
  if (!hash) throw new Error("图像模型没有返回图片");

  const asset = await ipc.assetGet(hash);
  try {
    // 卡片只需要小图：长边 640、webp（无损），失败就原样用原图
    const shrunk = await ipc.imageOp("resize", asset.bytes_base64, {
      mode: "longest",
      value: 640,
      format: "webp",
    });
    return { bytesBase64: shrunk.bytes_base64, mime: shrunk.mime, note: "预览图已压到长边 640" };
  } catch {
    return { bytesBase64: asset.bytes_base64, mime: asset.mime };
  }
}
