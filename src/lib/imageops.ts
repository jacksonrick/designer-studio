/**
 * 纯本地图像处理（Rust `image` crate）的前端封装。
 *
 * - 单步操作：`runImageOp(op, bytes, params)`；
 * - 批量：`parseBatchSteps("convert:webp → resize:1920 → watermark")` 解析成步骤链，逐个资产串起来跑；
 * - 水印文字：Rust 侧不引入字体依赖，文字层由这里的 Canvas 2D 渲染成透明 PNG 后作为叠加层传过去。
 */

import { ipc, isDesktop } from "./ipc";
import { base64ToBytes, bytesToBase64 } from "./assets";

export interface ImageOpResult {
  bytes: Uint8Array;
  mime: string;
  width: number;
  height: number;
  note?: string;
}

export type ImageOpParams = Record<string, string | number>;

export async function runImageOp(
  op: string,
  bytes: Uint8Array,
  params: ImageOpParams,
): Promise<ImageOpResult> {
  if (!isDesktop()) {
    throw new Error("非桌面环境：无法调用本地图像处理");
  }
  const out = await ipc.imageOp(op, bytesToBase64(bytes), params);
  return {
    bytes: base64ToBytes(out.bytes_base64),
    mime: out.mime,
    width: out.width,
    height: out.height,
    note: out.note ?? undefined,
  };
}

/** 只读探测尺寸与格式（不解码像素） */
export async function probeImage(
  bytes: Uint8Array,
): Promise<{ width: number; height: number; mime: string }> {
  if (!isDesktop()) {
    throw new Error("非桌面环境：无法调用本地图像处理");
  }
  return ipc.imageInfo(bytesToBase64(bytes));
}

/* ============================================================
   批量步骤解析
   ============================================================ */

export interface BatchStep {
  op: string;
  params: ImageOpParams;
}

const SUPPORTED_STEPS = new Set([
  "convert",
  "compress",
  "resize",
  "crop",
  "rotate",
  "color-adjust",
  "watermark",
]);

/**
 * 步骤写法：`convert:webp → resize:1920 → rotate:cw90 → watermark`
 * 分隔符接受 → / , / ; / 换行；每步是 `操作` 或 `操作:参数`。
 */
export function parseBatchSteps(steps: string): BatchStep[] {
  const out: BatchStep[] = [];
  for (const raw of steps.split(/[→,;\n]/)) {
    const token = raw.trim();
    if (!token) continue;
    const [opRaw, argRaw] = token.split(":");
    const op = (opRaw ?? "").trim();
    const arg = (argRaw ?? "").trim();
    if (!SUPPORTED_STEPS.has(op)) {
      throw new Error(`无法识别的批量步骤「${token}」（支持 ${[...SUPPORTED_STEPS].join(" / ")}）`);
    }

    const params: ImageOpParams = {};
    switch (op) {
      case "convert":
        params.target_format = arg || "webp";
        break;
      case "compress":
        if (arg) params.quality = Number(arg);
        break;
      case "resize":
        params.mode = "longest";
        params.value = Number(arg || 1920);
        break;
      case "crop":
        params.ratio = arg || "1:1";
        break;
      case "rotate":
        params.action = arg || "cw90";
        break;
      case "color-adjust":
        if (arg) params.brightness = Number(arg);
        break;
      case "watermark":
        // 文字与不透明度由调用方补（见 executeImageOps）
        break;
      default:
        break;
    }
    out.push({ op, params });
  }
  if (out.length === 0) {
    throw new Error("批量步骤为空");
  }
  return out;
}

/* ============================================================
   水印文字层（Canvas 2D → 透明 PNG）
   ============================================================ */

export interface WatermarkOverlayOptions {
  text: string;
  /** 相对原图宽度的字号比例（0.02–0.2） */
  scale?: number;
  color?: string;
}

/** 渲染水印文字层，返回 PNG 字节（透明底） */
export function renderWatermarkOverlay(
  imageWidth: number,
  imageHeight: number,
  options: WatermarkOverlayOptions,
): Uint8Array {
  const text = options.text.trim();
  if (!text) throw new Error("水印文字不能为空");

  const scale = Math.min(0.2, Math.max(0.02, options.scale ?? 0.06));
  const fontSize = Math.max(12, Math.round(Math.min(imageWidth, imageHeight) * scale));

  const measure = document.createElement("canvas").getContext("2d");
  if (!measure) throw new Error("无法创建 2D 画布上下文");
  const font = `600 ${fontSize}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
  measure.font = font;
  const textWidth = Math.ceil(measure.measureText(text).width);

  const padding = Math.round(fontSize * 0.4);
  const canvas = document.createElement("canvas");
  canvas.width = Math.min(imageWidth, textWidth + padding * 2);
  canvas.height = Math.min(imageHeight, Math.round(fontSize * 1.4) + padding);

  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 2D 画布上下文");
  ctx.font = font;
  ctx.textBaseline = "middle";
  ctx.fillStyle = options.color ?? "#ffffff";
  ctx.shadowColor = "rgba(0,0,0,0.45)";
  ctx.shadowBlur = Math.max(2, Math.round(fontSize * 0.12));
  ctx.fillText(text, padding, canvas.height / 2);

  const dataUrl = canvas.toDataURL("image/png");
  return base64ToBytes(dataUrl.slice(dataUrl.indexOf(",") + 1));
}
