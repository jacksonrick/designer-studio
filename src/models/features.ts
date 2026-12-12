/**
 * 图像模型能力（features）定义。
 *
 * 设计要点：
 * - features 是「开放枚举」：已知值给出类型提示，未知值仍可传入。
 * - 未知 feature 一律视为「不支持」，走保守降级，绝不静默放行。
 * - 工具 / 技能包通过 FeatureRequirement 声明依赖，由 gating.ts 统一解析。
 */

export const KNOWN_FEATURES = [
  // 生成
  "text_to_image",
  "image_to_image",
  "multi_reference",
  "sequential",
  // 编辑
  "inpaint_mask",
  "markup_edit",
  "interactive_edit",
  "instruction_edit",
  "outpaint",
  "text_replace",
  "layer_decomposition",
  "rich_text_ocr",
  // 输出
  "gif",
  "svg",
  "transparent_bg",
  "high_res_output",
  // 质量
  "text_render",
  "character_consistency",
  // 本地
  "local",
  "upscale",
  "matting",
  "ocr",
] as const;

export type KnownFeatureId = (typeof KNOWN_FEATURES)[number];

/** 开放枚举：保留已知值的自动补全，同时允许 catalog 先行声明新能力。 */
export type FeatureId = KnownFeatureId | (string & {});

export type FeatureGroup = "generate" | "edit" | "output" | "quality" | "local";

export interface FeatureMeta {
  id: KnownFeatureId;
  label: string;
  group: FeatureGroup;
  desc: string;
}

export const FEATURE_META: FeatureMeta[] = [
  { id: "text_to_image", label: "文生图", group: "generate", desc: "纯提示词生成图片" },
  { id: "image_to_image", label: "图生图", group: "generate", desc: "以参考图为基础生成" },
  { id: "multi_reference", label: "多参考图", group: "generate", desc: "一次接收多张参考图" },
  { id: "sequential", label: "序列图", group: "generate", desc: "一次生成一组连贯画面" },

  { id: "inpaint_mask", label: "蒙版重绘", group: "edit", desc: "按蒙版局部重绘" },
  { id: "markup_edit", label: "标注层编辑", group: "edit", desc: "透明标注层圈选区域后修改" },
  { id: "interactive_edit", label: "交互编辑", group: "edit", desc: "用坐标 / 框选 / 箭头精确指定编辑位置" },
  { id: "instruction_edit", label: "指令改图", group: "edit", desc: "纯自然语言修改" },
  { id: "outpaint", label: "扩图", group: "edit", desc: "向外扩展画幅" },
  { id: "text_replace", label: "改文字", group: "edit", desc: "替换图内文字" },
  { id: "layer_decomposition", label: "图层拆分", group: "edit", desc: "把一张图拆成 1 张底图 + 多个透明图层" },
  { id: "rich_text_ocr", label: "富文本 OCR", group: "edit", desc: "文字图层返回内容、逐行坐标与近似样式" },

  { id: "gif", label: "GIF 动图", group: "output", desc: "原生输出循环动图" },
  { id: "svg", label: "SVG 矢量", group: "output", desc: "原生输出静态矢量" },
  { id: "transparent_bg", label: "透明背景", group: "output", desc: "可输出透明背景" },
  { id: "high_res_output", label: "原生高分辨率", group: "output", desc: "模型原生高分辨率输出（非超分）" },

  { id: "text_render", label: "图内文字渲染", group: "quality", desc: "能在图内渲染可读文字" },
  { id: "character_consistency", label: "主体一致性", group: "quality", desc: "多轮编辑保持主体特征" },

  { id: "local", label: "本地运行", group: "local", desc: "无网络依赖，素材不出本机" },
  { id: "upscale", label: "超分", group: "local", desc: "本地超分辨率（Real-ESRGAN）" },
  { id: "matting", label: "抠图", group: "local", desc: "本地主体分割与背景移除" },
  { id: "ocr", label: "文字检测", group: "local", desc: "本地 OCR 文字区域检测与识别" },
];

const META_MAP = new Map<string, FeatureMeta>(FEATURE_META.map((m) => [m.id, m]));

export function isKnownFeature(id: string): id is KnownFeatureId {
  return META_MAP.has(id);
}

/** 未知能力显式标注，避免 UI 出现无法解释的状态。 */
export function featureLabel(id: string): string {
  return META_MAP.get(id)?.label ?? `${id}（未知能力）`;
}

export function featureGroup(id: string): FeatureGroup | "unknown" {
  return META_MAP.get(id)?.group ?? "unknown";
}

export function featureDesc(id: string): string {
  return META_MAP.get(id)?.desc ?? "该能力尚未在本地登记，按不支持处理";
}

export const FEATURE_GROUP_LABEL: Record<FeatureGroup | "unknown", string> = {
  generate: "生成",
  edit: "编辑",
  output: "输出",
  quality: "质量",
  local: "本地",
  unknown: "未知",
};
