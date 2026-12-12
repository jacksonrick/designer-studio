/**
 * Gemini 二值蒙版转换（Nano Banana 3 的 `imageMetadata.referenceType = "MASK"`）。
 *
 * 官方约定（generateContent / REST）：
 * - 蒙版必须是**无损 PNG**，尺寸与 base image 完全一致；
 * - **白色像素（>127）= 要编辑的区域**，黑色 = 原样保留；
 * - 传 JPEG 直接 400 INVALID_ARGUMENT。
 *
 * 我们的画笔蒙版是另一套极性：**alpha = 0 的地方才是要重绘的区域**（与 OpenAI Images 一致，
 * 见 `providers/model/image/index.ts` 的本地前置校验）。所以发给 Gemini 之前必须换极性，
 * 否则整张图会被反向重绘 —— 这里统一转成「白 = 改、黑 = 保留」的不透明二值 PNG。
 *
 * 依赖浏览器画布（Tauri WebView 里可用）；不可用时抛可读错误，绝不把原蒙版原样发出去。
 */

const EDIT_ALPHA_THRESHOLD = 128;

function canDecode(): boolean {
  return (
    typeof createImageBitmap === "function" &&
    typeof document !== "undefined" &&
    typeof HTMLCanvasElement !== "undefined"
  );
}

/**
 * 画笔蒙版（alpha=0 = 要改）→ Gemini 二值蒙版（白 = 要改，黑 = 保留）。
 * 返回 PNG 字节；尺寸与输入完全一致。
 */
export async function toBinaryMaskPng(input: { bytes: Uint8Array; mime: string }): Promise<Uint8Array> {
  if (!canDecode()) {
    throw new Error("当前环境无法转换蒙版：Gemini 的蒙版编辑需要浏览器画布把涂抹区域转成二值 PNG");
  }

  const blob = new Blob([input.bytes as BlobPart], { type: input.mime || "image/png" });
  const bitmap = await createImageBitmap(blob);
  const width = bitmap.width;
  const height = bitmap.height;
  if (!(width > 0 && height > 0)) {
    bitmap.close?.();
    throw new Error("蒙版尺寸读不出来（0×0），无法转换");
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    bitmap.close?.();
    throw new Error("无法创建 2D 画布上下文");
  }
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();

  const image = ctx.getImageData(0, 0, width, height);
  const data = image.data;
  let editable = 0;
  for (let i = 0; i < data.length; i += 4) {
    // 画笔蒙版：透明 = 涂过 = 要重绘；半透明按阈值切（与官方 >127 的二值口径对齐）
    const painted = (data[i + 3] ?? 255) < EDIT_ALPHA_THRESHOLD;
    const value = painted ? 255 : 0;
    if (painted) editable += 1;
    data[i] = value;
    data[i + 1] = value;
    data[i + 2] = value;
    data[i + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);

  if (editable === 0) {
    throw new Error("蒙版里没有任何要重绘的区域（全部是保留区），请先涂抹再生成");
  }

  const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!out) throw new Error("二值蒙版导出失败");
  return new Uint8Array(await out.arrayBuffer());
}
