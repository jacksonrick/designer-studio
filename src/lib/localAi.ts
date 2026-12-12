/**
 * 本地 AI（ONNX）的前端封装。
 *
 * 四个能力都跑在 Rust 侧，前端只负责传字节、收字节：
 * - `inpaint`（LaMa）：智能消除 / 改文字擦除，需要一张蒙版（白 = 要消除）；
 * - `upscale`（Real-ESRGAN）：高清化 2× / 4×；
 * - `matting`（BiRefNet）：抠图，产物是带透明通道的 PNG；
 * - `ocr`（PP-OCRv5）：文字检测 + 识别，返回行框与文本（改文字轨道 B 的第一步）。
 *
 * 模型**不自动下载**：未安装时 Rust 侧会给出可读错误，提示到设置页下载。
 */

import { ipc, isDesktop, type OcrLine } from "./ipc";
import { base64ToBytes, bytesToBase64 } from "./assets";
import { defaultRenderFamily, prepareFamilies, resolveRenderFamily } from "./fonts";
import {
  clampFontSize,
  fontSizeForBoxHeight,
  layoutRow,
  MIN_FONT_SIZE,
  type TextCaps,
  type TextLayout,
  type TextMeasurer,
  type TextStyle,
} from "./textLayout";
import {
  createCanvasMeasurer,
  createGlyphHeightMeasurer,
  drawTextLayout,
  textCaps,
} from "./textRender";

export interface LocalImageResult {
  bytes: Uint8Array;
  mime: string;
  width: number;
  height: number;
  note?: string;
}

function requireDesktop(): void {
  if (!isDesktop()) {
    throw new Error("非桌面环境：无法调用本地 AI");
  }
}

/** 智能消除：蒙版白色区域会被抹掉并补全背景 */
export async function runInpaint(
  image: Uint8Array,
  mask: Uint8Array,
): Promise<LocalImageResult> {
  requireDesktop();
  const out = await ipc.localInfer({
    op: "inpaint",
    inputBase64: bytesToBase64(image),
    maskBase64: bytesToBase64(mask),
  });
  return {
    bytes: base64ToBytes(out.bytes_base64),
    mime: out.mime,
    width: out.width,
    height: out.height,
    note: out.note ?? undefined,
  };
}

/**
 * 画笔蒙版 → LaMa 蒙版（**极性相反，必须翻转**）。
 *
 * 画笔导出的是「白底 + `destination-out` 擦出透明区」：涂过的地方 alpha = 0，
 * 这套约定是给云端局部编辑用的（alpha=0 = 要重绘）。
 * 而 LaMa 按**亮度**判定（白 = 要消除）：直接把画笔蒙版喂进去，
 * 会把「没涂的地方」全当成要消除 —— 表现就是「消除了涂抹区域外的内容」。
 * 这里把「透明 = 涂过」翻译成「白 = 要消除」，其余一律黑。
 *
 * `expand` / `feather` 是智能消除的两个可调参数：
 * - `expand`：把涂抹区域向外扩 N 像素（吃掉没涂干净的边缘）；
 * - `feather`：边缘羽化 N 像素。LaMa 的模型输入会二值化，但**合成阶段按蒙版灰度做软过渡**，
 *   所以羽化确实能让边界更自然。
 */
export interface MaskAdjust {
  /** 向外扩的像素 */
  expand?: number;
  /** 边缘羽化的像素 */
  feather?: number;
}

function clampPx(value: number | undefined, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(max, Math.round(value)));
}

/** 灰度图上的可分离滑窗极值（`max` = 膨胀，`min` = 腐蚀），O(w·h)；导出仅供 verify 脚本断言 */
export function slidingGray(
  src: Uint8Array,
  width: number,
  height: number,
  radius: number,
  mode: "max" | "min",
): Uint8Array {
  if (radius <= 0) return src.slice();
  // 单调队列：max 时把「不小于新值」的队尾弹掉（队首即窗口最大值），min 相反
  const keep = mode === "max" ? (a: number, b: number) => a <= b : (a: number, b: number) => a >= b;
  const tmp = new Uint8Array(width * height);
  const out = new Uint8Array(width * height);
  const dq = new Int32Array(Math.max(width, height));

  // 横向
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let head = 0;
    let tail = 0;
    for (let x = 0; x < width + radius; x += 1) {
      if (x < width) {
        while (tail > head && keep(src[row + (dq[tail - 1] ?? 0)] ?? 0, src[row + x] ?? 0)) tail -= 1;
        dq[tail] = x;
        tail += 1;
      }
      const o = x - radius;
      if (o >= 0) {
        while ((dq[head] ?? 0) < o - radius) head += 1;
        tmp[row + o] = src[row + (dq[head] ?? 0)] ?? 0;
      }
    }
  }
  // 纵向
  for (let x = 0; x < width; x += 1) {
    let head = 0;
    let tail = 0;
    for (let y = 0; y < height + radius; y += 1) {
      if (y < height) {
        while (tail > head && keep(tmp[(dq[tail - 1] ?? 0) * width + x] ?? 0, tmp[y * width + x] ?? 0)) {
          tail -= 1;
        }
        dq[tail] = y;
        tail += 1;
      }
      const o = y - radius;
      if (o >= 0) {
        while ((dq[head] ?? 0) < o - radius) head += 1;
        out[o * width + x] = tmp[(dq[head] ?? 0) * width + x] ?? 0;
      }
    }
  }
  return out;
}

/** 灰度图上的盒式模糊（跑两遍近似高斯），O(w·h)；导出仅供 verify 脚本断言 */
export function boxBlurGray(
  src: Uint8Array,
  width: number,
  height: number,
  radius: number,
  passes = 2,
): Uint8Array {
  if (radius <= 0) return src.slice();
  const cur = src.slice();
  const tmp = new Uint8Array(width * height);
  const win = 2 * radius + 1;

  for (let p = 0; p < passes; p += 1) {
    for (let y = 0; y < height; y += 1) {
      const row = y * width;
      let sum = 0;
      for (let x = -radius; x <= radius; x += 1) {
        sum += cur[row + Math.max(0, Math.min(width - 1, x))] ?? 0;
      }
      for (let x = 0; x < width; x += 1) {
        tmp[row + x] = Math.round(sum / win);
        const add = x + radius + 1;
        const sub = x - radius;
        sum += (cur[row + Math.min(width - 1, add)] ?? 0) - (cur[row + Math.max(0, sub)] ?? 0);
      }
    }
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      for (let y = -radius; y <= radius; y += 1) {
        sum += tmp[Math.max(0, Math.min(height - 1, y)) * width + x] ?? 0;
      }
      for (let y = 0; y < height; y += 1) {
        cur[y * width + x] = Math.round(sum / win);
        const add = y + radius + 1;
        const sub = y - radius;
        sum +=
          (tmp[Math.min(height - 1, add) * width + x] ?? 0) -
          (tmp[Math.max(0, sub) * width + x] ?? 0);
      }
    }
  }
  return cur;
}

function canvasOf(width: number, height: number): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
} {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 2D 画布上下文");
  return { canvas, ctx };
}

async function canvasToPng(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("无法导出 PNG");
  return new Uint8Array(await blob.arrayBuffer());
}

/** 灰度数组 → 画布（灰度写成 RGB，alpha 恒为 255） */
function grayToCanvas(gray: Uint8Array, width: number, height: number): HTMLCanvasElement {
  const { canvas, ctx } = canvasOf(width, height);
  const img = ctx.createImageData(width, height);
  for (let i = 0, j = 0; i < gray.length; i += 1, j += 4) {
    const v = gray[i] ?? 0;
    img.data[j] = v;
    img.data[j + 1] = v;
    img.data[j + 2] = v;
    img.data[j + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

export async function paintMaskToLamaMask(
  mask: Uint8Array,
  adjust: MaskAdjust = {},
): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(new Blob([mask as BlobPart], { type: "image/png" }));
  const { width, height } = bitmap;
  const { ctx } = canvasOf(width, height);
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();

  // 极性翻转：透明（涂过）→ 白（要消除），其余 → 黑
  const src = ctx.getImageData(0, 0, width, height);
  const binary = new Uint8Array(width * height);
  for (let i = 0, j = 3; i < binary.length; i += 1, j += 4) {
    binary[i] = (src.data[j] ?? 255) < 128 ? 255 : 0;
  }

  const expand = clampPx(adjust.expand, 64);
  const feather = clampPx(adjust.feather, 32);
  let gray = expand > 0 ? slidingGray(binary, width, height, expand, "max") : binary;
  if (feather > 0) gray = boxBlurGray(gray, width, height, feather, 2);
  return canvasToPng(grayToCanvas(gray, width, height));
}

/** 抠图边缘调整：`shrink` 向内收 N 像素，`feather` 羽化 N 像素 */
export interface MattingAdjust {
  /** 边缘收缩的像素（去掉主体边缘残留的背景） */
  shrink?: number;
  /** 边缘羽化的像素 */
  feather?: number;
}

/** 抠图产物的 alpha 调整：只动 alpha 通道，RGB 一律不改 */
export async function adjustMattingAlpha(
  image: Uint8Array,
  adjust: MattingAdjust,
): Promise<Uint8Array> {
  const shrink = clampPx(adjust.shrink, 48);
  const feather = clampPx(adjust.feather, 32);
  if (shrink === 0 && feather === 0) return image;

  const bitmap = await createImageBitmap(new Blob([image as BlobPart], { type: "image/png" }));
  const { width, height } = bitmap;
  const { canvas, ctx } = canvasOf(width, height);
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();

  const px = ctx.getImageData(0, 0, width, height);
  const alpha = new Uint8Array(width * height);
  for (let i = 0, j = 3; i < alpha.length; i += 1, j += 4) alpha[i] = px.data[j] ?? 0;

  let next = shrink > 0 ? slidingGray(alpha, width, height, shrink, "min") : alpha;
  if (feather > 0) next = boxBlurGray(next, width, height, feather, 2);
  for (let i = 0, j = 3; i < next.length; i += 1, j += 4) px.data[j] = next[i] ?? 0;

  ctx.putImageData(px, 0, 0);
  return canvasToPng(canvas);
}

/** 高清化：`scale` 只接受 2 或 4 */
export async function runUpscale(
  image: Uint8Array,
  scale: 2 | 4,
): Promise<LocalImageResult> {
  requireDesktop();
  const out = await ipc.localInfer({
    op: "upscale",
    inputBase64: bytesToBase64(image),
    params: { scale },
  });
  return {
    bytes: base64ToBytes(out.bytes_base64),
    mime: out.mime,
    width: out.width,
    height: out.height,
    note: out.note ?? undefined,
  };
}

/** 抠图：返回带透明通道的 PNG */
export async function runMatting(image: Uint8Array): Promise<LocalImageResult> {
  requireDesktop();
  const out = await ipc.localInfer({
    op: "matting",
    inputBase64: bytesToBase64(image),
  });
  return {
    bytes: base64ToBytes(out.bytes_base64),
    mime: out.mime,
    width: out.width,
    height: out.height,
    note: out.note ?? undefined,
  };
}

export interface OcrResult {
  width: number;
  height: number;
  lines: OcrLine[];
  note?: string;
}

/** 文字检测 + 识别 */
export async function runOcr(image: Uint8Array): Promise<OcrResult> {
  requireDesktop();
  const out = await ipc.localInfer({
    op: "ocr",
    inputBase64: bytesToBase64(image),
  });
  return {
    width: out.width,
    height: out.height,
    lines: out.lines,
    note: out.note ?? undefined,
  };
}

/* ============================================================
   改文字轨道 B：OCR → 擦除 → 重渲染
   ============================================================ */

export interface TextReplacement {
  /** 要替换的那一行（通常直接传 `OcrLine`） */
  line: OcrLine;
  /** 新文字 */
  text: string;
  /** 文字颜色（CSS 颜色），缺省沿用原图该区域的主色 */
  color?: string;
  /** 粗体（旧字段，等价于 `fontWeight: 700`） */
  bold?: boolean;
  /** 斜体 */
  italic?: boolean;
  /** 字号相对「自动字号」的比例（旧字段，默认 1） */
  scale?: number;
  /** 字体族；缺省 `DEFAULT_TEXT_FAMILY` */
  fontFamily?: string;
  /** 字号（px）；缺省 = 字形高度对齐 OCR 框高算出的自动字号 */
  fontSize?: number;
  /** 字重 100–900；缺省 400 */
  fontWeight?: number;
  /** 下划线 */
  underline?: boolean;
  /** 删除线 */
  strikethrough?: boolean;
  /** 阴影 */
  shadow?: boolean;
  /** 字间距（底图像素，缺省 0） */
  letterSpacing?: number;
}

/**
 * 本地改文字的默认字体族：**按平台**取一个本机一定有的中文黑体（macOS `PingFang SC` /
 * Windows `Microsoft YaHei` / 其它 `Noto Sans CJK SC`），与图层文字同一套回退栈。
 */
export const DEFAULT_TEXT_FAMILY = defaultRenderFamily();

/** 把一条替换请求解析成排版样式（字号稍后按框高补） */
function styleOf(item: TextReplacement, color: string): TextStyle {
  const weight = item.fontWeight ?? (item.bold ? 700 : 400);
  return {
    // 族名先过一遍「本机能不能渲染」：本机没有的名字（OCR 给的近似名 / 只有中文名的字体）
    // 直接丢给 Canvas 会悄悄回退成系统默认黑体（2026-12-09 用户反馈「选楷体却是黑体」）
    fontFamily:
      resolveRenderFamily(item.fontFamily?.trim() || DEFAULT_TEXT_FAMILY) ??
      item.fontFamily?.trim() ??
      DEFAULT_TEXT_FAMILY,
    fontSize: MIN_FONT_SIZE,
    fontWeight: Math.min(900, Math.max(100, Math.round(Number.isFinite(weight) ? weight : 400))),
    italic: item.italic ?? false,
    underline: item.underline ?? false,
    strikethrough: item.strikethrough ?? false,
    color,
    letterSpacing: Number.isFinite(item.letterSpacing) ? (item.letterSpacing as number) : 0,
    shadow: item.shadow ?? false,
  };
}

/**
 * 某一行的「自动字号」：把**原识别文字在新字体下的字形高度**对齐到 OCR 框高。
 *
 * 面板（字号占位 / 滑杆起点）与渲染（`replaceTextLocally`）都走这里，两处必须同源。
 */
export function autoFontSize(line: OcrLine, style: Partial<TextStyle> = {}): number {
  const [, y1, , y2] = line.box.bbox;
  const full: TextStyle = {
    fontFamily: DEFAULT_TEXT_FAMILY,
    fontSize: MIN_FONT_SIZE,
    fontWeight: 400,
    italic: false,
    underline: false,
    strikethrough: false,
    color: "#000000",
    letterSpacing: 0,
    shadow: false,
    ...style,
  };
  return fontSizeForBoxHeight(full, line.text, y2 - y1, createGlyphHeightMeasurer());
}

export interface ReplaceTextResult extends LocalImageResult {
  /** 实际重绘了几行 */
  replaced: number;
  /** 未能重绘的行（越界 / 空文本等） */
  skipped: number;
}

/**
 * 猜一块文字区域的**文字颜色**（不是背景色）。
 *
 * 做法：先取出现最多的量化颜色当背景，再在「与背景差异最大」的那批像素里取平均 ——
 * 这样拿到的是笔画本身的颜色，而不是把背景色当文字色（那会让文字看不见）。
 * 返回 `#rrggbb`；整块几乎同色（没有文字）时退回深灰。
 */
export function detectTextColor(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
): string {
  const sx = Math.max(0, Math.floor(x));
  const sy = Math.max(0, Math.floor(y));
  const sw = Math.max(1, Math.min(Math.floor(w), ctx.canvas.width - sx));
  const sh = Math.max(1, Math.min(Math.floor(h), ctx.canvas.height - sy));
  const data = ctx.getImageData(sx, sy, sw, sh).data;

  // 1) 背景色：出现最多的量化颜色
  const counts = new Map<number, number>();
  for (let i = 0; i + 3 < data.length; i += 4) {
    if ((data[i + 3] ?? 0) < 128) continue;
    const key =
      (Math.round((data[i] ?? 0) / 16) << 16) |
      (Math.round((data[i + 1] ?? 0) / 16) << 8) |
      Math.round((data[i + 2] ?? 0) / 16);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (counts.size === 0) return "#111111";

  let bgKey = 0;
  let bgCount = -1;
  for (const [key, count] of counts) {
    if (count > bgCount) {
      bgCount = count;
      bgKey = key;
    }
  }
  const bgR = ((bgKey >> 16) & 0xff) * 16;
  const bgG = ((bgKey >> 8) & 0xff) * 16;
  const bgB = (bgKey & 0xff) * 16;

  // 2) 文字色：与背景差异最大的那批像素（避开抗锯齿边缘）取平均
  const n = data.length / 4;
  const dist = new Float32Array(n);
  let maxD = 0;
  for (let p = 0, i = 0; p < n; p += 1, i += 4) {
    if ((data[i + 3] ?? 0) < 128) continue;
    const dr = (data[i] ?? 0) - bgR;
    const dg = (data[i + 1] ?? 0) - bgG;
    const db = (data[i + 2] ?? 0) - bgB;
    const d = Math.sqrt(dr * dr + dg * dg + db * db);
    dist[p] = d;
    if (d > maxD) maxD = d;
  }
  if (maxD < 24) return "#111111";

  const threshold = Math.max(24, maxD * 0.55);
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let p = 0, i = 0; p < n; p += 1, i += 4) {
    if ((dist[p] ?? 0) < threshold) continue;
    r += data[i] ?? 0;
    g += data[i + 1] ?? 0;
    b += data[i + 2] ?? 0;
    count += 1;
  }
  if (count === 0) return "#111111";
  const hex = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v / count)))
      .toString(16)
      .padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/** 逐行猜文字颜色（给面板显示默认值用） */
export async function detectLineColors(
  image: Uint8Array,
  lines: OcrLine[],
): Promise<string[]> {
  if (lines.length === 0) return [];
  const bitmap = await createImageBitmap(new Blob([image as BlobPart]));
  const { ctx } = canvasOf(bitmap.width, bitmap.height);
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  return lines.map((line) => {
    const [x1, y1, x2, y2] = line.box.bbox;
    return detectTextColor(ctx, x1, y1, x2 - x1, y2 - y1);
  });
}

/**
 * OCR 的 `angle` 是「宽方向与 x 轴的夹角」，**以 π 为周期**：
 * 一个水平文本框既可能返回 0 也可能返回 π，而按 π 旋转会把文字画成倒的。
 * 这里统一折到 (-π/2, π/2]。
 */
export function normalizeTextAngle(angle: number): number {
  if (!Number.isFinite(angle)) return 0;
  let a = angle % Math.PI;
  if (a > Math.PI / 2) a -= Math.PI;
  if (a <= -Math.PI / 2) a += Math.PI;
  return Math.abs(a) < 0.01 ? 0 : a;
}

/**
 * canvas → PNG 字节。
 *
 * 用 `toBlob`（异步编码）而不是 `toDataURL`（同步）：大图 PNG 编码要几百毫秒到一两秒，
 * 同步编码会占住主线程 → 界面转圈、点不动（2026-12-09 用户反馈「用本地模型的工具都卡住」）。
 */
export async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((b) => resolve(b), "image/png");
  });
  if (!blob) throw new Error("canvas 导出 PNG 失败");
  return new Uint8Array(await blob.arrayBuffer());
}

/** 把 OCR 行框画成白色蒙版 PNG（给 LaMa 擦除用），`grow` 是向外扩的像素 */
export async function renderTextMask(
  width: number,
  height: number,
  lines: OcrLine[],
  grow = 4,
): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 2D 画布上下文");
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#ffffff";
  for (const line of lines) {
    const [x1, y1, x2, y2] = line.box.bbox;
    ctx.fillRect(
      Math.max(0, x1 - grow),
      Math.max(0, y1 - grow),
      Math.min(width, x2 + grow) - Math.max(0, x1 - grow),
      Math.min(height, y2 + grow) - Math.max(0, y1 - grow),
    );
  }
  return canvasToPngBytes(canvas);
}

/** 擦干净的底图（LaMa 输出）；只跟「擦哪些行」有关，跟文案 / 样式无关，所以可以缓存复用 */
export interface ErasedBase {
  bytes: Uint8Array;
  mime: string;
  width: number;
  height: number;
}

/**
 * 改文字轨道 B 的**慢一步**：按 OCR 行框生成蒙版 → LaMa 把这些文字擦掉（补全背景）。
 *
 * 结果只取决于「擦哪些行」（行框）与原图，**与文案 / 字体 / 字号无关** —— 所以调用方可以按行框集合缓存，
 * 只改文案 / 样式时直接复用，省掉一次 CPU 推理（`textReplaceJob` 就是这么做的）。
 */
export async function eraseTextLines(
  image: Uint8Array,
  lines: OcrLine[],
  options: { grow?: number; width?: number; height?: number } = {},
): Promise<ErasedBase> {
  let width = options.width ?? 0;
  let height = options.height ?? 0;
  if (!width || !height) {
    // 读不到尺寸就如实报错：蒙版必须与原图同尺寸，绝不编一个尺寸
    const bitmap = await createImageBitmap(new Blob([image as BlobPart]));
    width = bitmap.width;
    height = bitmap.height;
    bitmap.close?.();
  }
  if (!width || !height) throw new Error("读不到原图尺寸，无法擦除文字");
  const mask = await renderTextMask(width, height, lines, options.grow ?? 4);
  const erased = await runInpaint(image, mask);
  return { bytes: erased.bytes, mime: erased.mime, width: erased.width, height: erased.height };
}

/**
 * 用户**显式给了字号**时，新文字可以超出 OCR 框（2026-12-09 用户反馈「字号一旦超出框选区，再放大就无效」）。
 *
 * 返回框需要以中心为基准等比放大的倍数（**≥ 1**）：
 * - 擦除蒙版要盖住「原文字 + 放大后的新文字」，所以小于 1 时也按 1 算（原文字必须擦掉）；
 * - 预览遮盖（`sampleBoxBackground`）与真正出图（`eraseTextLines`）都用它，三处同源。
 */
export function overflowScaleFor(item: TextReplacement, color = "#111111"): number {
  const size = item.fontSize;
  if (!size || !Number.isFinite(size) || size <= 0) return 1;
  const auto = autoFontSize(item.line, styleOf(item, color));
  if (!auto || auto <= 0) return 1;
  return Math.min(8, Math.max(1, size / auto));
}

/** 以框中心为基准等比放大 / 缩小后的 bbox */
export function scaleBox(
  bbox: [number, number, number, number],
  scale: number,
): [number, number, number, number] {
  if (scale === 1) return bbox;
  const [x1, y1, x2, y2] = bbox;
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  const hw = ((x2 - x1) / 2) * scale;
  const hh = ((y2 - y1) / 2) * scale;
  return [cx - hw, cy - hh, cx + hw, cy + hh];
}

/** 把一条 OCR 行的框等比放大（擦除蒙版用：盖住放大后的新文字） */
export function scaledMaskLine(line: OcrLine, scale: number): OcrLine {
  if (scale === 1) return line;
  const [x1, y1, x2, y2] = line.box.bbox;
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  return {
    ...line,
    box: {
      ...line.box,
      bbox: scaleBox(line.box.bbox, scale),
      points: line.box.points.map(([x, y]) => [
        cx + (x - cx) * scale,
        cy + (y - cy) * scale,
      ]) as [number, number][],
    },
  };
}

/**
 * 画之前把这些行用到的字体准备好（2026-12-12）。
 *
 * macOS「按需下载」字体（楷体 / 华文仿宋 / 报隶…）文件在盘上但没注册进系统字体数据库，
 * WebView 直接画会**悄悄回退成默认黑体**；这里先把字节喂给 `FontFace`，
 * **预览与出图都必须在画之前 await 它**，两边才真的同源。
 */
export async function prepareTextReplacements(items: TextReplacement[]): Promise<void> {
  await prepareFamilies(items.map((item) => item.fontFamily?.trim() || DEFAULT_TEXT_FAMILY));
}

export interface ReplacementDrawOptions {
  /** 取某一行的文字颜色（缺省：从 `sourceCtx` 里按框取主色） */
  colorOf?: (item: TextReplacement, box: { x: number; y: number; w: number; h: number }) => string;
  /** 原图上下文：缺省颜色靠它取；面板实时预览自己给颜色就不用传 */
  sourceCtx?: CanvasRenderingContext2D | null;
  measure?: TextMeasurer;
  caps?: TextCaps;
}

/**
 * 把一批「替换请求」按原框位置画到 `ctx` 上（**不擦除**，擦除是 LaMa 的事）。
 *
 * `replaceTextLocally`（真正出图）与面板的**实时预览**共用这一份：
 * 字体 / 字号 / 字重 / 字间距 / 下划线 / 删除线 / 阴影 / 旋转 / 居中 / 缩字号全部同源
 * （2026-12-09 用户要求「改完样式实时生效」，预览必须和最终结果一致）。
 */
export function drawReplacements(
  ctx: CanvasRenderingContext2D,
  items: TextReplacement[],
  options: ReplacementDrawOptions = {},
): { replaced: number; skipped: number } {
  const measure = options.measure ?? createCanvasMeasurer();
  const caps = options.caps ?? textCaps();
  /** 旧 WebKit 画不了字间距 → 和图层文字一样直接关掉 */
  const withCaps = (style: TextStyle): TextStyle =>
    caps.letterSpacing ? style : { ...style, letterSpacing: 0 };

  let replaced = 0;
  let skipped = 0;
  for (const item of items) {
    const rawBox = item.line.box.bbox;
    const rawW = rawBox[2] - rawBox[0];
    const rawH = rawBox[3] - rawBox[1];
    if (rawW <= 1 || rawH <= 1) {
      skipped += 1;
      continue;
    }

    const color =
      options.colorOf?.(item, { x: rawBox[0], y: rawBox[1], w: rawW, h: rawH }) ??
      (options.sourceCtx
        ? detectTextColor(options.sourceCtx, rawBox[0], rawBox[1], rawW, rawH)
        : "#111111");
    const base = styleOf(item, color);
    // 字号：用户给了 px 就用用户的；否则按框高自动对齐（`scale` 是旧字段，作用于自动字号）
    const explicitSize = !!item.fontSize && item.fontSize > 0;
    const auto = autoFontSize(item.line, base);
    const fontSize = clampFontSize(explicitSize ? item.fontSize! : auto * (item.scale ?? 1));
    const style = withCaps({ ...base, fontSize });

    // 用户显式给了字号 → **允许超出 OCR 框**（再放大也有效）；框按比例放大后居中排版，
    // 擦除蒙版 / 预览遮盖用同一个 `overflowScaleFor` 放大，三处同源
    const scale = explicitSize ? overflowScaleFor(item, color) : 1;
    const [x1, y1, x2, y2] = scaleBox(rawBox, scale);
    const boxW = x2 - x1;
    const boxH = y2 - y1;

    const line = layoutRow({
      segs: [{ text: item.text, style }],
      left: x1,
      top: y1,
      width: boxW,
      height: boxH,
      // 对齐 / 行高本轮不做（AI6-b）：沿用旧行为 —— 新文字在框里居中
      align: "center",
      // 自动字号：超出原框宽度就缩字号（保住「文字以外的像素不动」）；
      // 用户显式给了字号：**允许溢出**，不再悄悄缩回去
      fit: explicitSize ? "overflow" : "shrink",
      measure,
    });
    const layout: TextLayout = { box: [x1, y1, x2, y2], lines: [line], align: "center" };

    // 旋转：沿用 OCR 检测到的角度（OCR 角度以 π 为周期，必须折到 ±90° 内，否则文字会倒过来）；绕框中心转
    ctx.save();
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    ctx.translate(cx, cy);
    const angle = normalizeTextAngle(item.line.box.angle);
    if (angle !== 0) {
      ctx.rotate(angle);
    }
    ctx.translate(-cx, -cy);
    drawTextLayout(ctx, layout, { x: 0, y: 0 });
    ctx.restore();
    replaced += 1;
  }
  return { replaced, skipped };
}

/**
 * 取某个框**四周一圈**的平均颜色（给实时预览「盖住原文字」用）。
 *
 * 预览不跑 LaMa（那要几秒），所以用框外一圈的颜色近似背景，把原文字盖掉再画新文字；
 * 真正出图仍然是 LaMa 擦除 + 重建背景，预览只是「所见即所得」的近似。
 */
export function sampleBoxBackground(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  ring = 3,
): string {
  const cw = ctx.canvas.width;
  const ch = ctx.canvas.height;
  const sx = Math.max(0, Math.floor(x - ring));
  const sy = Math.max(0, Math.floor(y - ring));
  const sw = Math.max(1, Math.min(Math.floor(w + ring * 2), cw - sx));
  const sh = Math.max(1, Math.min(Math.floor(h + ring * 2), ch - sy));
  if (sw <= 0 || sh <= 0) return "#ffffff";
  const data = ctx.getImageData(sx, sy, sw, sh).data;
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  const ix0 = Math.floor(x) - sx;
  const iy0 = Math.floor(y) - sy;
  const ix1 = Math.floor(x + w) - sx;
  const iy1 = Math.floor(y + h) - sy;
  for (let py = 0; py < sh; py += 1) {
    for (let px = 0; px < sw; px += 1) {
      // 只取框外的那一圈（框内是原文字）
      if (px >= ix0 && px <= ix1 && py >= iy0 && py <= iy1) continue;
      const i = (py * sw + px) * 4;
      if ((data[i + 3] ?? 0) < 128) continue;
      r += data[i] ?? 0;
      g += data[i + 1] ?? 0;
      b += data[i + 2] ?? 0;
      n += 1;
    }
  }
  if (n === 0) return "#ffffff";
  const hex = (v: number) => Math.round(v / n).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/**
 * 改文字轨道 B（纯本地）：
 * 1. 用 OCR 行框生成蒙版；
 * 2. LaMa 把这些文字擦掉（补全背景）；
 * 3. 在擦干净的底图上按原框位置、字号、颜色重渲染新文字。
 *
 * 与云模型「整块重绘」相比，这条路**不改变文字以外的任何像素**。
 *
 * `options.erased` 传入已擦好的底图（由 `eraseTextLines` 得到）就**跳过第 1、2 步**，只做重渲染 ——
 * 只改文案 / 样式时行框没变，调用方缓存的底图可以直接复用。
 */
export async function replaceTextLocally(
  image: Uint8Array,
  replacements: TextReplacement[],
  options: { erased?: ErasedBase } = {},
): Promise<ReplaceTextResult> {
  const active = replacements.filter((r) => r.text.trim() !== "");
  if (active.length === 0) {
    throw new Error("没有要替换的文字");
  }

  // 1) 探测原图尺寸（蒙版必须与原图同尺寸）
  const bitmap = await createImageBitmap(new Blob([image as BlobPart]));
  const width = bitmap.width;
  const height = bitmap.height;

  // 2) 擦除（有缓存的底图就复用；尺寸对不上就当没有，重新擦）
  const reused =
    options.erased && options.erased.width === width && options.erased.height === height
      ? options.erased
      : undefined;
  const erased =
    reused ?? (await eraseTextLines(image, active.map((r) => r.line), { width, height }));

  // 3) 重渲染
  const erasedBitmap = await createImageBitmap(
    new Blob([erased.bytes as BlobPart], { type: erased.mime }),
  );
  const canvas = document.createElement("canvas");
  canvas.width = erasedBitmap.width;
  canvas.height = erasedBitmap.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 2D 画布上下文");
  ctx.drawImage(erasedBitmap, 0, 0);

  // 先取各行的原色（在擦除前取才对，所以用原图）
  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = width;
  srcCanvas.height = height;
  const srcCtx = srcCanvas.getContext("2d");
  if (!srcCtx) throw new Error("无法创建 2D 画布上下文");
  srcCtx.drawImage(bitmap, 0, 0);

  // 排版 / 渲染与图层文字共用同一份（`lib/textLayout` + `lib/textRender`）：
  // 字体 / 字号 / 字重 / 字间距 / 下划线 / 删除线 / 阴影的规则两处必须一致
  // 字体先准备好（按需下载字体要喂字节给 FontFace），否则画出来会悄悄回退成默认黑体
  await prepareTextReplacements(active);
  const { replaced, skipped } = drawReplacements(ctx, active, { sourceCtx: srcCtx });

  const bytes = await canvasToPngBytes(canvas);

  return {
    bytes,
    mime: "image/png",
    width: canvas.width,
    height: canvas.height,
    note: `本地改文字：擦除并重绘 ${replaced} 行${skipped > 0 ? `，跳过 ${skipped} 行` : ""}`,
    replaced,
    skipped,
  };
}
