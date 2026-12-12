/**
 * PNG 头解析（只读 IHDR，不解码像素）。
 *
 * 用途：本地前置校验标注层 / 蒙版 —— 必须与首图同尺寸、且带 alpha 通道。
 * 不引入图像解码库，保持零依赖。
 */

export interface PngMeta {
  width: number;
  height: number;
  bitDepth: number;
  /** 0 灰度 / 2 RGB / 3 索引 / 4 灰度+alpha / 6 RGBA */
  colorType: number;
  /** 是否带 alpha 通道（colorType 4 或 6；索引色 3 需看 tRNS，保守判为无） */
  hasAlpha: boolean;
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  return SIGNATURE.every((b, i) => bytes[i] === b);
}

/** 解析失败返回 null（非 PNG 或被截断） */
export function readPngMeta(bytes: Uint8Array): PngMeta | null {
  if (!isPng(bytes) || bytes.length < 33) return null;

  // 8 字节签名 → 4 字节长度 → "IHDR"
  const type = String.fromCharCode(bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0);
  if (type !== "IHDR") return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset + 16, 13);
  const width = view.getUint32(0, false);
  const height = view.getUint32(4, false);
  const bitDepth = view.getUint8(8);
  const colorType = view.getUint8(9);

  if (width <= 0 || height <= 0) return null;

  return {
    width,
    height,
    bitDepth,
    colorType,
    hasAlpha: colorType === 4 || colorType === 6,
  };
}
