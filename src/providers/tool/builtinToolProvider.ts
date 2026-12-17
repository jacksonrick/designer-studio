/**
 * 内置工具 Provider。
 *
 * 覆盖三类工具：
 * - ai        ：走云模型，受 features 门控，消耗额度
 * - local-ai  ：本地模型（按需下载），零成本、断网可用
 * - image-ops ：纯本地图像处理，不依赖任何模型
 *
 * 骨架阶段 execute 为模拟实现：只验证门控与参数，不真正处理像素、不发网络请求。
 */

import { getImageModel } from "../../models/catalog";
import { evaluate, describeMissing } from "../../models/gating";
import { GIF_BOUNDARY_NOTE, defaultComplexityFor } from "../../models/constraints";
import { bytesToBase64, getAsset, putAsset } from "../../lib/assets";
import { probeImage, renderWatermarkOverlay, runImageOp } from "../../lib/imageops";
import {
  adjustMattingAlpha,
  paintMaskToLamaMask,
  runInpaint,
  runMatting,
  runUpscale,
} from "../../lib/localAi";
import { registry } from "../registry";
import type { AssetRole } from "../model/image/types";
import type {
  ToolExecutionContext,
  ToolInputField,
  ToolProvider,
  ToolResult,
  ToolSpec,
} from "../types";

const PROMPT_FIELD: ToolInputField = {
  key: "prompt",
  label: "提示词",
  type: "longtext",
  required: true,
  placeholder: "描述你想要的画面或改动",
};

const SOURCE_IMAGE_FIELD: ToolInputField = {
  key: "source",
  label: "原图",
  type: "asset",
  required: true,
  hint: "从画布选择或拖入",
};

const SIZE_FIELD: ToolInputField = {
  key: "size",
  label: "比例",
  type: "size",
  default: "1:1",
};

/**
 * 输出分辨率：像素值「宽x高」（如 2048x1152）。
 * Seedream / gpt-image-2.6 必须走像素（官方方式 2），档位只是让模型自己判断尺寸；
 * 只能传档位的协议（Gemini）由调度层按长边折算。
 */
const RESOLUTION_FIELD: ToolInputField = {
  key: "resolution",
  label: "分辨率",
  type: "text",
  placeholder: "2048x1152",
};

/** 背景（只有 OpenAI 图像协议支持保留 / 透明） */
const BACKGROUND_FIELD: ToolInputField = {
  key: "background",
  label: "背景",
  type: "select",
  options: [
    { label: "自动", value: "auto" },
    { label: "保留背景", value: "opaque" },
    { label: "透明背景", value: "transparent" },
  ],
  default: "auto",
};

export const BUILTIN_TOOLS: ToolSpec[] = [
  /* ---------------- AI 工具 ---------------- */
  {
    id: "generate",
    displayName: "AI 生图",
    category: "ai",
    description: "由提示词生成图片，支持一次多张",
    requires: { allOf: ["text_to_image"] },
    inputs: [
      PROMPT_FIELD,
      SIZE_FIELD,
      RESOLUTION_FIELD,
      BACKGROUND_FIELD,
      { key: "count", label: "生成数量", type: "number", min: 1, max: 4, step: 1, default: 1 },
    ],
    needsModel: true,
    billable: true,
  },
  {
    id: "reference-generate",
    displayName: "参考图生图",
    category: "ai",
    description: "以一张或多张参考图为基础生成",
    requires: { allOf: ["image_to_image"] },
    inputs: [
      { key: "references", label: "参考图", type: "assets", required: true, hint: "数量上限由模型 limits.maxReferences 决定" },
      PROMPT_FIELD,
      SIZE_FIELD,
      RESOLUTION_FIELD,
      BACKGROUND_FIELD,
      { key: "count", label: "生成数量", type: "number", min: 1, max: 4, step: 1, default: 1 },
    ],
    needsModel: true,
    billable: true,
  },
  {
    id: "inpaint",
    displayName: "局部编辑（涂抹）",
    category: "ai",
    description: "涂抹区域后按提示词重绘；只有涂抹到的地方会被重绘，其余像素保持不变",
    requires: { anyOf: ["inpaint_mask", "markup_edit"] },
    inputs: [SOURCE_IMAGE_FIELD, { key: "mask", label: "涂抹区域", type: "asset", required: true }, PROMPT_FIELD],
    needsModel: true,
    billable: true,
  },
  {
    id: "markup-edit",
    displayName: "局部编辑（圈注）",
    category: "ai",
    description: "上传与原图同尺寸的透明标注层，圈选区域后按提示词修改",
    requires: { allOf: ["markup_edit"] },
    inputs: [
      SOURCE_IMAGE_FIELD,
      { key: "markup", label: "标注层", type: "asset", required: true, hint: "须与首图同尺寸、含透明像素、不可 flatten" },
      PROMPT_FIELD,
    ],
    needsModel: true,
    billable: true,
  },
  {
    id: "instruction-edit",
    displayName: "指令改图",
    category: "ai",
    description: "用自然语言直接修改原图，支持对话式连续改图",
    requires: { allOf: ["instruction_edit"] },
    inputs: [SOURCE_IMAGE_FIELD, PROMPT_FIELD],
    needsModel: true,
    billable: true,
  },
  {
    id: "sticker",
    displayName: "贴纸提取",
    category: "ai",
    description: "把图里的主体提取成透明背景贴纸（云端重绘；要求精确边缘请用本地「抠图」）",
    requires: { allOf: ["transparent_bg", "instruction_edit"] },
    inputs: [
      SOURCE_IMAGE_FIELD,
      {
        key: "prompt",
        label: "说明",
        type: "longtext",
        required: false,
        placeholder: "可选：例如 只要那只猫，边缘加白色描边",
      },
    ],
    needsModel: true,
    billable: true,
  },
  {
    id: "outpaint",
    displayName: "扩图",
    category: "ai",
    description: "向外扩展画幅；可直接拖节点边框",
    requires: { anyOf: ["outpaint", "inpaint_mask"] },
    inputs: [SOURCE_IMAGE_FIELD, { key: "target_size", label: "目标画幅", type: "size", required: true }, PROMPT_FIELD],
    needsModel: true,
    billable: true,
  },
  {
    id: "text-replace",
    displayName: "改文字",
    category: "ai",
    description: "替换图内文字；成品图走本地轨道，AI 图走云模型重绘",
    requires: { anyOfGroups: [["text_replace"], ["instruction_edit", "text_render"]] },
    inputs: [
      SOURCE_IMAGE_FIELD,
      { key: "region", label: "文字区域", type: "asset", hint: "留空则自动 OCR 检测" },
      { key: "old_text", label: "旧文字", type: "text", required: true },
      { key: "new_text", label: "新文字", type: "text", required: true },
    ],
    needsModel: true,
    billable: true,
  },
  {
    id: "gif",
    displayName: "GIF 动图",
    category: "ai",
    description: "原生输出循环动图；可用参考图 / 原图引导",
    requires: { allOf: ["gif"] },
    inputs: [
      PROMPT_FIELD,
      { key: "references", label: "参考图", type: "assets", hint: "可选；数量上限由模型 limits.maxReferences 决定" },
      { key: "frame_count", label: "帧数", type: "number", min: 2, max: 16, step: 1, default: 9 },
      { key: "frame_duration_ms", label: "每帧时长 (ms)", type: "number", min: 20, max: 2000, step: 10, default: 200 },
      { key: "frame_size", label: "帧尺寸（16 的倍数）", type: "text", default: "512x512" },
    ],
    needsModel: true,
    billable: true,
    boundaryNote: GIF_BOUNDARY_NOTE,
  },
  {
    id: "layer-text-split",
    displayName: "图层文字分离",
    category: "ai",
    description: "把一张图拆成 1 张底图 + 多个透明图层；默认带富文本 OCR（文字图层可重新排版）",
    requires: { allOf: ["layer_decomposition"] },
    inputs: [
      SOURCE_IMAGE_FIELD,
      {
        key: "prompt",
        label: "拆分说明",
        type: "longtext",
        placeholder: "描述要拆出哪些元素；留空则自动识别并拆分",
        hint: "留空时模型会自动识别主要元素",
      },
      {
        key: "layer_max_images",
        label: "最多输出图片数",
        type: "number",
        min: 2,
        max: 100,
        step: 1,
        default: 30,
        hint: "含底图；数值越大拆得越细",
      },
      {
        key: "layer_size",
        label: "输出分辨率",
        type: "select",
        options: [
          { label: "自动（按原图）", value: "auto" },
          { label: "1K", value: "1K" },
          { label: "1.5K", value: "1.5K" },
          { label: "2K", value: "2K" },
        ],
        default: "auto",
      },
      {
        key: "layer_text_recognition",
        label: "识别文字图层",
        type: "boolean",
        default: true,
        hint: "返回文字内容、逐行坐标与字体 / 颜色 / 粗斜体（仅 Seedream 5.5）；关掉就只是拆图层，文字不能改",
      },
    ],
    needsModel: true,
    billable: true,
    boundaryNote:
      "图层拆分只能输入一张图（Seedream：PNG / JPEG；Nano Banana 3：PNG / JPEG / WebP）；图层始终输出透明 PNG。产物是图层组节点（文字图层可双击改字，仅 Seedream 5.5）。",
  },
  {
    id: "svg",
    displayName: "SVG 矢量",
    category: "ai",
    description: "直出静态矢量，适合图标与插画；一次一张，仅生成端点",
    requires: { allOf: ["svg"] },
    inputs: [PROMPT_FIELD],
    needsModel: true,
    billable: true,
  },

  /* ---------------- 本地 AI 工具（ONNX，不需要云模型 / 密钥） ---------------- */
  {
    id: "remove",
    displayName: "智能消除",
    category: "local-ai",
    description: "涂抹即消，本地 LaMa 推理；语义替换请用「局部编辑」",
    inputs: [
      SOURCE_IMAGE_FIELD,
      { key: "mask", label: "涂抹区域", type: "asset", required: true },
      {
        key: "expand",
        label: "涂抹外扩",
        type: "number",
        min: 0,
        max: 48,
        step: 1,
        default: 0,
        hint: "把涂抹区域向外扩 N 像素，去除没涂干净的边缘",
      },
      {
        key: "feather",
        label: "边缘羽化",
        type: "number",
        min: 0,
        max: 16,
        step: 1,
        default: 0,
        hint: "让消除边界过渡更自然（像素）",
      },
    ],
    needsModel: false,
    billable: false,
    boundaryNote: "本地模型「LaMa 消除」",
  },
  {
    id: "matting",
    displayName: "抠图",
    category: "local-ai",
    description: "本地主体分割，产物带透明通道，可继续做背景替换",
    inputs: [
      SOURCE_IMAGE_FIELD,
      {
        key: "shrink",
        label: "边缘收缩",
        type: "number",
        min: 0,
        max: 24,
        step: 1,
        default: 0,
        hint: "去掉主体边缘残留的背景（像素）",
      },
      {
        key: "feather",
        label: "边缘羽化",
        type: "number",
        min: 0,
        max: 16,
        step: 1,
        default: 0,
        hint: "让抠图边缘过渡更自然（像素）",
      },
    ],
    needsModel: false,
    billable: false,
    boundaryNote: "本地模型「BiRefNet 抠图」",
  },
  {
    id: "upscale",
    displayName: "高清化",
    category: "local-ai",
    description: "本地 Real-ESRGAN 超分，不走云模型",
    inputs: [
      SOURCE_IMAGE_FIELD,
      { key: "scale", label: "放大倍数", type: "select", options: [{ label: "2×", value: "2" }, { label: "4×", value: "4" }], default: "2" },
    ],
    needsModel: false,
    billable: false,
    boundaryNote: "本地模型「Real-ESRGAN 高清化」",
  },
  {
    id: "text-replace-local",
    displayName: "本地改文字",
    category: "local-ai",
    description: "OCR 定位文字 → 擦除 → 原位重渲染；文字以外的像素保持不变",
    inputs: [SOURCE_IMAGE_FIELD],
    needsModel: false,
    billable: false,
    boundaryNote:
      "本地模型「LaMa 消除」+「PP-OCRv5 文字检测 + 识别」",
  },

  /* ---------------- 图像处理工具集（纯本地，不依赖模型） ---------------- */
  {
    id: "convert",
    displayName: "格式转换",
    category: "image-ops",
    description: "PNG / JPG / WebP / GIF 互转",
    inputs: [
      { key: "files", label: "文件", type: "assets", required: true },
      { key: "target_format", label: "目标格式", type: "select", required: true, options: [
        { label: "PNG", value: "png" }, { label: "JPG", value: "jpg" }, { label: "WebP", value: "webp" }, { label: "GIF", value: "gif" },
      ], default: "webp" },
      { key: "quality", label: "质量（JPG 生效）", type: "number", min: 1, max: 100, step: 1, default: 85 },
    ],
    needsModel: false,
    billable: false,
  },
  {
    id: "compress",
    displayName: "压缩",
    category: "image-ops",
    description: "按质量重新编码；PNG / GIF / WebP 为无损格式，质量参数不生效",
    inputs: [
      { key: "files", label: "文件", type: "assets", required: true },
      { key: "target_format", label: "输出格式", type: "select", options: [
        { label: "JPG", value: "jpg" }, { label: "WebP", value: "webp" }, { label: "PNG", value: "png" },
      ], default: "jpg" },
      { key: "quality", label: "质量", type: "number", min: 1, max: 100, step: 1, default: 70 },
    ],
    needsModel: false,
    billable: false,
  },
  {
    id: "resize",
    displayName: "调整大小",
    category: "image-ops",
    description: "按像素 / 比例 / 最长边缩放，支持批量",
    inputs: [
      { key: "files", label: "文件", type: "assets", required: true },
      { key: "mode", label: "方式", type: "select", options: [
        { label: "按最长边", value: "longest" }, { label: "按比例（%）", value: "scale" }, { label: "按像素（会拉伸）", value: "pixel" },
      ], default: "longest" },
      { key: "value", label: "数值（最长边 px / 百分比）", type: "number", min: 1, max: 16384, step: 1, default: 1920 },
      { key: "width", label: "宽（按像素时必填）", type: "number", min: 1, max: 16384, step: 1 },
      { key: "height", label: "高（按像素时必填）", type: "number", min: 1, max: 16384, step: 1 },
    ],
    needsModel: false,
    billable: false,
  },
  {
    id: "crop",
    displayName: "裁剪",
    category: "image-ops",
    description: "在预览中拖动手柄自由裁剪，或按比例锁定裁剪区域",
    inputs: [
      { key: "files", label: "文件", type: "assets", required: true },
      { key: "ratio", label: "比例", type: "select", options: [
        { label: "自由", value: "free" }, { label: "1:1", value: "1:1" }, { label: "3:4", value: "3:4" }, { label: "9:16", value: "9:16" }, { label: "16:9", value: "16:9" },
      ], default: "free" },
      { key: "x", label: "左上角 X（按像素框）", type: "number", min: 0, step: 1, default: 0 },
      { key: "y", label: "左上角 Y（按像素框）", type: "number", min: 0, step: 1, default: 0 },
      { key: "width", label: "宽（按像素框）", type: "number", min: 1, step: 1 },
      { key: "height", label: "高（按像素框）", type: "number", min: 1, step: 1 },
    ],
    needsModel: false,
    billable: false,
  },
  {
    id: "rotate",
    displayName: "旋转翻转",
    category: "image-ops",
    description: "90° 步进旋转 / 水平翻转 / 垂直翻转",
    inputs: [
      { key: "files", label: "文件", type: "assets", required: true },
      { key: "action", label: "操作", type: "select", options: [
        { label: "右转 90°", value: "cw90" }, { label: "左转 90°", value: "ccw90" }, { label: "旋转 180°", value: "rotate180" }, { label: "水平翻转", value: "flipH" }, { label: "垂直翻转", value: "flipV" },
      ], default: "cw90" },
    ],
    needsModel: false,
    billable: false,
  },
  {
    id: "color-adjust",
    displayName: "色彩调整",
    category: "image-ops",
    description: "亮度 / 对比 / 饱和 / 色温（-100 ~ 100）",
    inputs: [
      { key: "files", label: "文件", type: "assets", required: true },
      { key: "brightness", label: "亮度", type: "number", min: -100, max: 100, step: 1, default: 0 },
      { key: "contrast", label: "对比", type: "number", min: -100, max: 100, step: 1, default: 0 },
      { key: "saturation", label: "饱和", type: "number", min: -100, max: 100, step: 1, default: 0 },
      { key: "temperature", label: "色温", type: "number", min: -100, max: 100, step: 1, default: 0 },
    ],
    needsModel: false,
    billable: false,
  },
  {
    id: "watermark",
    displayName: "水印",
    category: "image-ops",
    description: "文字水印，可设位置与不透明度",
    inputs: [
      { key: "files", label: "文件", type: "assets", required: true },
      { key: "text", label: "水印文字", type: "text", required: true, placeholder: "输入水印文字" },
      { key: "opacity", label: "不透明度 (%)", type: "number", min: 0, max: 100, step: 1, default: 40 },
      { key: "position", label: "位置", type: "select", options: [
        { label: "右下", value: "br" }, { label: "左下", value: "bl" }, { label: "右上", value: "tr" }, { label: "左上", value: "tl" }, { label: "底部居中", value: "bc" },
      ], default: "br" },
    ],
    needsModel: false,
    billable: false,
  },
];

/* ============================================================
   工具 → 图像请求映射（纯函数）
   ============================================================ */

export interface ImageToolRequest {
  prompt: string;
  params: Record<string, string | number>;
  inputAssets: string[];
  roles: AssetRole[];
}

function assetsOf(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) {
    return value
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
}

/** 生成数量：面板只给 1 / 2 / 4，工具声明的上下限再夹一次 */
function clampCount(value: unknown): number {
  const n = Math.round(Number(value ?? 1) || 1);
  return Math.max(1, Math.min(4, n));
}

/** 把工具输入翻译成图像模型的统一请求 */
export function buildImageRequest(
  toolId: string,
  input: Record<string, unknown>,
): ImageToolRequest {
  const prompt = textOf(input.prompt);
  const size = textOf(input.size);
  const complexity = defaultComplexityFor(toolId);
  const params: Record<string, string | number> = { complexity };
  if (size) params.size = size;

  const resolution = textOf(input.resolution);
  if (resolution) params.resolution = resolution;
  const background = textOf(input.background);
  if (background) params.background = background;
  // 输出格式（png / jpeg）：**透明背景必须走 PNG**（图层重绘会用到）；gif / svg 由各自分支覆盖
  const outputFormat = textOf(input.output_format);
  if (outputFormat) params.output_format = outputFormat;

  const inputAssets: string[] = [];
  const roles: AssetRole[] = [];
  const push = (value: unknown, role: AssetRole) => {
    for (const hash of assetsOf(value)) {
      inputAssets.push(hash);
      roles.push(role);
    }
  };

  switch (toolId) {
    case "generate":
    case "reference-generate":
      // 生成数量：面板只给 1 / 2 / 4，工具声明的上下限再夹一次。
      // 注意：执行层不再依赖协议的 `n`（模型 / 中转站会忽略它），而是**并发发 N 个 n=1 的请求**
      // （见 `BuiltinToolProvider.execute`），这里只是把「要几张」带进工具请求里
      params.n = clampCount(input.count);
      if (toolId === "reference-generate") push(input.references, "reference");
      break;

    case "sticker": {
      push(input.source, "source");
      params.background = "transparent";
      // 出图尺寸跟着原图走（贴纸只是抠掉背景，画幅不该变）——见 providers/model/image/index.ts
      params.size_follows_source = "true";
      return {
        prompt: `把图中的主体提取出来做成贴纸：${
          prompt || "保留主体，去掉背景"
        }；背景必须完全透明，主体边缘干净利落，不要添加阴影、地面或任何背景元素`,
        params,
        inputAssets,
        roles,
      };
    }

    case "inpaint":
      push(input.source, "source");
      push(input.mask, "mask");
      break;

    case "markup-edit":
      push(input.source, "source");
      push(input.markup, "markup");
      break;

    case "instruction-edit":
      push(input.source, "source");
      // 出图尺寸跟着原图走：指令改图只改内容、不换画幅（否则 9:16 的图会被改成 1:1）
      params.size_follows_source = "true";
      break;

    case "outpaint": {
      push(input.source, "source");
      const target = textOf(input.target_size);
      if (target) params.size = target;
      return {
        prompt: `${prompt}；将画面向外扩展到 ${target || "目标画幅"}，保持主体与风格不变`,
        params,
        inputAssets,
        roles,
      };
    }

    case "text-replace": {
      push(input.source, "source");
      push(input.region, "reference");
      const oldText = textOf(input.old_text);
      const newText = textOf(input.new_text);
      // 出图尺寸跟着原图走（改文字只换字，画幅必须和原图一致）——见 providers/model/image/index.ts
      params.size_follows_source = "true";
      return {
        prompt: `把图中的「${oldText}」改为「${newText}」，保持原有字体、字号、颜色与透视，其余画面不变`,
        params,
        inputAssets,
        roles,
      };
    }

    case "gif":
      params.output_format = "gif";
      params.n = 1;
      push(input.references, "reference");
      push(input.source, "source");
      if (input.frame_count !== undefined) params.frame_count = Number(input.frame_count);
      if (input.frame_duration_ms !== undefined) {
        params.frame_duration_ms = Number(input.frame_duration_ms);
      }
      if (textOf(input.frame_size)) params.frame_size = textOf(input.frame_size);
      break;

    case "layer-text-split":
      // 与图层拆分同一条链路；「识别文字图层」由参数决定（默认开）—— 关掉就只是拆图层
      params.layer_decomposition = "true";
      params.layer_max_images = Math.max(2, Math.min(100, Number(input.layer_max_images ?? 30) || 30));
      params.layer_size = textOf(input.layer_size) || "auto";
      if (
        input.layer_text_recognition === undefined ||
        input.layer_text_recognition === true ||
        input.layer_text_recognition === "true"
      ) {
        params.layer_text_recognition = "true";
      }
      delete params.size;
      delete params.resolution;
      delete params.background;
      push(input.source, "source");
      break;

    case "svg":
      params.output_format = "svg";
      params.n = 1;
      break;

    default:
      break;
  }

  return { prompt, params, inputAssets, roles };
}

export class BuiltinToolProvider implements ToolProvider {
  readonly id = "builtin";
  readonly kind = "tool" as const;
  readonly version = "0.2.0";
  readonly displayName = "内置工具";
  readonly capabilities = ["ai", "local-ai", "image-ops"] as const;

  private readonly tools = new Map<string, ToolSpec>(
    BUILTIN_TOOLS.map((t) => [t.id, t]),
  );

  listTools(): ToolSpec[] {
    return BUILTIN_TOOLS;
  }

  getTool(id: string): ToolSpec | undefined {
    return this.tools.get(id);
  }

  async execute(
    toolId: string,
    input: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolResult> {
    const tool = this.getTool(toolId);
    if (!tool) {
      return { ok: false, outputAssets: [], message: `未知工具：${toolId}`, costCny: 0, elapsedMs: 0 };
    }

    const started = Date.now();

    // 1) 必填校验
    for (const field of tool.inputs) {
      if (!field.required) continue;
      const v = input[field.key];
      const empty =
        v === undefined ||
        v === null ||
        (typeof v === "string" && v.trim() === "") ||
        (Array.isArray(v) && v.length === 0);
      if (empty) {
        return {
          ok: false,
          outputAssets: [],
          message: `缺少必填输入：${field.label}`,
          costCny: 0,
          elapsedMs: Date.now() - started,
        };
      }
    }

    // 2) 能力门控（Provider 不得绕过）
    let model: ReturnType<typeof getImageModel>;
    if (tool.needsModel) {
      if (!ctx.modelId) {
        return { ok: false, outputAssets: [], message: "该工具需要先选择模型", costCny: 0, elapsedMs: Date.now() - started };
      }
      model = getImageModel(ctx.modelId);
      if (!model) {
        return { ok: false, outputAssets: [], message: `未知模型：${ctx.modelId}`, costCny: 0, elapsedMs: Date.now() - started };
      }
      const gate = evaluate(model, tool.requires ?? {});
      if (!gate.ok) {
        return {
          ok: false,
          outputAssets: [],
          message: `模型「${model.displayName}」无法用于「${tool.displayName}」——${describeMissing(gate.missing)}`,
          costCny: 0,
          elapsedMs: Date.now() - started,
        };
      }
    }

    // 3) AI 工具：真实调用图像适配器
    if (tool.category === "ai" && model) {
      const imageProvider = registry.getModelProvider("image");
      if (!imageProvider) {
        return {
          ok: false,
          outputAssets: [],
          message: "图像模型 Provider 未注册",
          costCny: 0,
          elapsedMs: Date.now() - started,
        };
      }

      const request = buildImageRequest(toolId, input);
      /**
       * 生成数量怎么落地（2026-12-08 用户要求：**统一发 N 个请求、并发、全部返回**）：
       * - 要几张就**同时**发几个请求，每次 1 张（`n: 1`），`Promise.allSettled` 等全部返回；
       *   不再依赖 OpenAI 协议的 `n` —— 实测模型 / 中转站会忽略 `n` 只回 1 张，串行补发又慢；
       * - 失败的请求**并发补一次**，仍失败就如实少几张并在结果里说明；
       * - 没声明 `count` 的工具（图层拆分 / GIF / SVG / 各类编辑）永远 1 个请求。
       */
      const declaresCount = tool.inputs.some((f) => f.key === "count");
      const wanted = declaresCount ? clampCount(input.count) : 1;
      const params: Record<string, string | number> = { ...request.params, n: 1 };

      const outputAssets: string[] = [];
      const notes = new Set<string>();
      let costCny = 0;
      let mime: string | undefined;
      let layers: ToolResult["layers"];
      let finished = 0;

      const runOne = async () => {
        const out = await imageProvider.invoke({
          modelId: model.id,
          prompt: request.prompt,
          params,
          inputAssets: request.inputAssets,
          roles: request.roles,
          toolId,
          signal: ctx.signal,
        });
        finished += 1;
        ctx.onProgress?.({
          step: wanted > 1 ? `生成中…（${finished}/${wanted} 张）` : "生成中…",
          percent: Math.round(10 + (finished / wanted) * 80),
        });
        return out;
      };

      try {
        ctx.onProgress?.({
          step: wanted > 1 ? `生成中…（${wanted} 张）` : "生成中…",
          percent: 10,
        });

        // 一次并发发出全部请求，等所有结果回来
        let results = await Promise.allSettled(
          Array.from({ length: wanted }, () => runOne()),
        );

        // 失败的并发补一次（网络抖动 / 限流常见），仍失败就如实少几张
        const failedIndexes = results
          .map((r, i) => (r.status === "rejected" ? i : -1))
          .filter((i) => i >= 0);
        if (failedIndexes.length > 0) {
          const retried = await Promise.allSettled(failedIndexes.map(() => runOne()));
          retried.forEach((r, k) => {
            results[failedIndexes[k]!] = r;
          });
        }

        const errors: string[] = [];
        for (const r of results) {
          if (r.status === "rejected") {
            errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason));
            continue;
          }
          outputAssets.push(...r.value.outputAssets);
          costCny += r.value.costCny;
          mime = r.value.mime ?? mime;
          layers = r.value.layers ?? layers;
          if (r.value.note) notes.add(r.value.note);
        }

        if (outputAssets.length === 0) {
          throw new Error(errors[0] ?? "模型没有返回任何图片");
        }
        if (errors.length > 0) {
          notes.add(`${errors.length} 个请求失败：${errors[0]}`);
        }
        if (outputAssets.length > wanted) outputAssets.length = wanted;

        ctx.onProgress?.({ step: "写入资产库", percent: 95 });
        const note = notes.size > 0 ? `（${[...notes].join("；")}）` : "";
        return {
          ok: true,
          outputAssets,
          message: `${tool.displayName} 完成：生成 ${outputAssets.length} 张${note}`,
          costCny,
          elapsedMs: Date.now() - started,
          mime,
          layers,
        };
      } catch (e) {
        return {
          ok: false,
          outputAssets: [],
          message: e instanceof Error ? e.message : String(e),
          costCny: 0,
          elapsedMs: Date.now() - started,
        };
      }
    }

    // 4) 纯本地图像处理：真实调用 Rust `image` crate（不依赖任何模型）
    if (tool.category === "image-ops") {
      return await executeImageOps(toolId, tool, input, ctx, started);
    }

    // 5) 本地 AI（ONNX：消除 / 抠图 / 超分）：真实调用 Rust 侧推理
    if (tool.category === "local-ai") {
      return await executeLocalAi(toolId, tool, input, ctx, started);
    }

    return {
      ok: false,
      outputAssets: [],
      message: `「${tool.displayName}」没有可用的执行路径`,
      costCny: 0,
      elapsedMs: Date.now() - started,
    };
  }
}

/* ============================================================
   本地 AI 执行（Rust 侧 ONNX 推理，产物写回资产库）
   ============================================================ */

async function executeLocalAi(
  toolId: string,
  tool: ToolSpec,
  input: Record<string, unknown>,
  ctx: ToolExecutionContext,
  started: number,
): Promise<ToolResult> {
  const fail = (message: string): ToolResult => ({
    ok: false,
    outputAssets: [],
    message,
    costCny: 0,
    elapsedMs: Date.now() - started,
  });

  const source = textOf(input.source);
  if (!source) return fail(`「${tool.displayName}」需要先选一张原图`);

  const { bytes } = await getAsset(source);
  ctx.onProgress?.({ step: "读取原图", percent: 10 });

  try {
    let out: { bytes: Uint8Array; mime: string; width: number; height: number; note?: string };
    let summary: string;

    if (toolId === "remove") {
      const maskHash = textOf(input.mask);
      if (!maskHash) return fail("需要先涂抹要消除的区域");
      const paintMask = (await getAsset(maskHash)).bytes;
      const expand = numberOf(input.expand) ?? 0;
      const feather = numberOf(input.feather) ?? 0;
      // 画笔蒙版（透明 = 涂过）→ LaMa 蒙版（白 = 要消除），极性相反，必须翻转
      const mask = await paintMaskToLamaMask(paintMask, { expand, feather });
      ctx.onProgress?.({ step: "LaMa 消除", percent: 35 });
      out = await runInpaint(bytes, mask);
      const extra = [
        expand > 0 ? `外扩 ${expand}px` : null,
        feather > 0 ? `羽化 ${feather}px` : null,
      ].filter(Boolean);
      summary = `已消除涂抹区域（${out.width}×${out.height}${extra.length ? `，${extra.join(" / ")}` : ""}）`;
    } else if (toolId === "matting") {
      ctx.onProgress?.({ step: "BiRefNet 抠图", percent: 35 });
      out = await runMatting(bytes);
      const shrink = numberOf(input.shrink) ?? 0;
      const feather = numberOf(input.feather) ?? 0;
      if (shrink > 0 || feather > 0) {
        out = { ...out, bytes: await adjustMattingAlpha(out.bytes, { shrink, feather }) };
      }
      const extra = [
        shrink > 0 ? `收缩 ${shrink}px` : null,
        feather > 0 ? `羽化 ${feather}px` : null,
      ].filter(Boolean);
      summary = `已抠出主体（${out.width}×${out.height}，带透明通道${extra.length ? `，${extra.join(" / ")}` : ""}）`;
    } else if (toolId === "upscale") {
      const scale = numberOf(input.scale) === 4 ? 4 : 2;
      ctx.onProgress?.({ step: `Real-ESRGAN ${scale}×`, percent: 35 });
      out = await runUpscale(bytes, scale);
      summary = `已放大到 ${out.width}×${out.height}`;
    } else if (toolId === "text-replace-local") {
      // 这条能力必须先看到 OCR 结果才能决定每行改成什么，所以只能在画布面板里完成
      return fail(
        "本地改文字需要在画布上打开面板：先识别图里的文字，再逐行改文案（拖线菜单 → 本地改文字）",
      );
    } else {
      return fail(`「${tool.displayName}」没有对应的本地推理实现`);
    }

    ctx.onProgress?.({ step: "写入资产库", percent: 95 });
    const info = await putAsset(out.bytes, out.mime);
    return {
      ok: true,
      outputAssets: [info.hash],
      message: `${tool.displayName} 完成：${summary}${out.note ? `（${out.note}）` : ""}`,
      costCny: 0,
      elapsedMs: Date.now() - started,
      mime: out.mime,
    };
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

/* ============================================================
   图像处理执行（每个资产一次 `image_op`，产物写回资产库）
   ============================================================ */

function numberOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** 工具输入 → 单步 `image_op` 参数（只保留该操作真正用到的字段） */
function paramsFor(op: string, input: Record<string, unknown>): Record<string, string | number> {
  const params: Record<string, string | number> = {};
  const put = (key: string) => {
    const n = numberOf(input[key]);
    if (n !== undefined) params[key] = n;
  };
  const putText = (key: string) => {
    const t = textOf(input[key]);
    if (t) params[key] = t;
  };

  switch (op) {
    case "convert":
      putText("target_format");
      put("quality");
      break;
    case "compress":
      putText("target_format");
      put("quality");
      break;
    case "resize":
      putText("mode");
      put("value");
      put("width");
      put("height");
      break;
    case "crop":
      putText("ratio");
      put("x");
      put("y");
      put("width");
      put("height");
      break;
    case "rotate":
      putText("action");
      break;
    case "color-adjust":
      put("brightness");
      put("contrast");
      put("saturation");
      put("temperature");
      break;
    case "watermark":
      put("opacity");
      putText("position");
      break;
    default:
      break;
  }
  return params;
}

/** mime → 文件扩展名（产物命名用；后端导出时也会按 mime 兜底） */
function extOfMime(mime: string): string {
  const sub = (mime.split("/")[1] ?? "").toLowerCase();
  if (!sub) return "png";
  if (sub.startsWith("svg")) return "svg";
  return sub === "jpeg" ? "jpg" : sub;
}

/**
 * 产物文件名：`原文件名-工具名.扩展名`（扩展名跟**产物**的 mime 走，格式转换后不会留错后缀）。
 * 没有原始文件名时返回 undefined，交给后端用哈希前缀命名。
 */
function outputName(rawName: string | undefined, toolName: string, mime: string): string | undefined {
  const name = rawName?.trim();
  if (!name) return undefined;
  const stem = name.replace(/\.[^./\\]{1,8}$/, "").replace(/[\\/:*?"<>|]/g, "-").trim();
  const suffix = toolName.replace(/[\\/:*?"<>|]/g, "-").trim();
  const base = stem && suffix ? `${stem}-${suffix}` : stem || suffix;
  return base ? `${base}.${extOfMime(mime)}` : undefined;
}

async function executeImageOps(
  toolId: string,
  tool: ToolSpec,
  input: Record<string, unknown>,
  ctx: ToolExecutionContext,
  started: number,
): Promise<ToolResult> {
  const files = assetsOf(input.files);
  if (files.length === 0) {
    return {
      ok: false,
      outputAssets: [],
      message: `「${tool.displayName}」需要先选文件`,
      costCny: 0,
      elapsedMs: Date.now() - started,
    };
  }

  // 多选即批处理：每个文件按同一个操作跑一遍（不再有独立的步骤链工具）
  const steps = [{ op: toolId, params: paramsFor(toolId, input) }];

  const watermarkText = textOf(input.text);
  const watermarkOpacity = numberOf(input.opacity) ?? 40;
  /** 调用方带进来的原始文件名（工具箱知道用户选的是什么），用来给产物起可读的名字 */
  const fileNames = Array.isArray(input.fileNames) ? input.fileNames : [];

  const outputs: string[] = [];
  let mime = "image/png";
  const notes = new Set<string>();

  for (let i = 0; i < files.length; i += 1) {
    const hash = files[i]!;
    ctx.onProgress?.({
      step: `处理第 ${i + 1}/${files.length} 个文件`,
      percent: Math.round((i / files.length) * 100),
    });

    let { bytes } = await getAsset(hash);
    let lastWidth = 0;
    let lastHeight = 0;

    for (const step of steps) {
      const params: Record<string, string | number> = { ...step.params };

      if (step.op === "watermark") {
        if (!watermarkText) {
          return {
            ok: false,
            outputAssets: [],
            message: "步骤包含 watermark，但没有填写水印文字",
            costCny: 0,
            elapsedMs: Date.now() - started,
          };
        }
        // 文字层由前端渲染：需要当前这一步输入图的尺寸（只读探测，不解码像素）
        const probe = await probeImage(bytes);
        lastWidth = probe.width;
        lastHeight = probe.height;
        params.overlay_base64 = bytesToBase64(
          renderWatermarkOverlay(probe.width, probe.height, { text: watermarkText }),
        );
        params.opacity = watermarkOpacity;
      }

      const out = await runImageOp(step.op, bytes, params);
      bytes = out.bytes;
      mime = out.mime;
      lastWidth = out.width;
      lastHeight = out.height;
      if (out.note) notes.add(out.note);
    }

    const info = await putAsset(bytes, mime, outputName(fileNames[i], tool.displayName, mime));
    outputs.push(info.hash);
    ctx.onProgress?.({
      step: `完成第 ${i + 1}/${files.length} 个（${lastWidth}×${lastHeight}）`,
      percent: Math.round(((i + 1) / files.length) * 100),
    });
  }

  const noteText = notes.size > 0 ? `（${[...notes].join("；")}）` : "";
  return {
    ok: true,
    outputAssets: outputs,
    message: `${tool.displayName} 完成：处理 ${outputs.length} 个文件${noteText}`,
    costCny: 0,
    elapsedMs: Date.now() - started,
    mime,
  };
}
