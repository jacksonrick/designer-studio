/**
 * 图层重绘：用云模型只重画**一个图层**，其余图层与底图不动。
 *
 * 与「合并后再改图」相比，这条路不会把已经摆好的其它图层一起带偏，
 * 也不会因为整图重绘而丢掉透明通道之外的排版。
 *
 * 实现：把该图层的当前资产当作原图，走 `instruction-edit`（指令改图）；
 * 产物写回该图层的 `assetHash`，并把原资产记在 `previousHash` 里，
 * 便于用户在画布上撤销（`pushHistory` 已压栈）。
 *
 * **透明通道（2026-12-08 用户反馈：重绘后是白底）**：
 * 1. 模型支持透明背景（Seedream 5.5 / 5.0、gpt-image 等 `transparent_bg`）→ **直接向模型要透明 PNG**
 *    （`background: transparent` + `output_format: png`），产物自带 alpha，原样使用；
 * 2. 模型不支持 / 产物仍是不透明图（白底）→ 退回按**原图层 alpha** 重新抠一遍（`destination-in`），
 *    轮廓与原来一致、背景透明；
 * 3. 两条都不通 → 退回模型原图，并在提示里如实说明「可能带白底」。
 *
 * 注意：不要在提示词里写「背景保持透明」这类话 —— 模型会把它画成**白色条纹 / 棋盘格**，
 * 透明要靠协议参数（`background`），不是靠文案。
 */

import { registry } from "../providers";
import { assetDataUrl, markAssetsInternal, putAsset } from "../lib/assets";
import { useCanvasStore, type StudioLayer } from "../store/canvas";
import { cloudDefaultImageModelId } from "../store/settings";

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("图片解码失败"));
    img.src = url;
  });
}

/** 产物是否真的带透明像素（模型说「透明」也可能给一张白底） */
async function hasTransparency(hash: string): Promise<boolean> {
  try {
    const img = await loadImage(await assetDataUrl(hash));
    const width = img.naturalWidth;
    const height = img.naturalHeight;
    if (!width || !height) return false;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return false;
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, width, height).data;
    for (let i = 3; i < data.length; i += 4) {
      const alpha = data[i];
      if (alpha !== undefined && alpha < 250) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 把重绘结果按**原图层的 alpha** 重新抠回透明，返回新资产哈希；失败返回 `null`（调用方退回模型原图）。
 *
 * 尺寸以原图层为准（模型可能改了画幅），所以轮廓、位置、图层大小都不会变。
 */
async function restoreAlpha(originalHash: string, nextHash: string): Promise<string | null> {
  try {
    const [originalUrl, nextUrl] = await Promise.all([assetDataUrl(originalHash), assetDataUrl(nextHash)]);
    const [original, next] = await Promise.all([loadImage(originalUrl), loadImage(nextUrl)]);
    const width = original.naturalWidth || next.naturalWidth;
    const height = original.naturalHeight || next.naturalHeight;
    if (!width || !height) return null;

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    ctx.drawImage(next, 0, 0, width, height);
    // 只保留原图层有像素的地方：背景（白底）被裁掉，主体轮廓与原来一致
    ctx.globalCompositeOperation = "destination-in";
    ctx.drawImage(original, 0, 0, width, height);

    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) return null;
    const info = await putAsset(new Uint8Array(await blob.arrayBuffer()), "image/png");
    return info.hash;
  } catch {
    return null;
  }
}

export interface RepaintResult {
  ok: boolean;
  message: string;
  costCny: number;
}

export async function repaintLayer(
  groupNodeId: string,
  layerId: string,
  prompt: string,
): Promise<RepaintResult> {
  const store = useCanvasStore.getState();
  const node = store.nodes.find((n) => n.id === groupNodeId);
  const layer = node?.data.layers?.find((l: StudioLayer) => l.id === layerId);
  if (!node || !layer) return { ok: false, message: "图层已不存在", costCny: 0 };
  if (layer.isBase) return { ok: false, message: "底图已锁定，不能单独重绘", costCny: 0 };

  const text = prompt.trim();
  if (!text) return { ok: false, message: "请先写一句重绘说明", costCny: 0 };

  const tool = registry.getTool("instruction-edit");
  if (!tool) return { ok: false, message: "指令改图能力未注册", costCny: 0 };

  const { available, blocked } = registry.resolveModelsForTool(tool.id);
  if (available.length === 0) {
    const why = blocked[0] ? `（例如 ${blocked[0].model.displayName}）` : "";
    return {
      ok: false,
      message: `没有模型支持指令改图${why}。到「设置 → 模型」接入后重试。`,
      costCny: 0,
    };
  }
  const preferred = cloudDefaultImageModelId();
  const chosen = available.find((m) => m.id === preferred) ?? available[0];
  if (!chosen) return { ok: false, message: "没有可用模型", costCny: 0 };

  // 能不能直接要透明底：既要模型能力，也要协议支持（OpenAI 图像 / 火山方舟）
  const supportsTransparent =
    chosen.features.includes("transparent_bg") &&
    (chosen.imageApi === "ark-images" ||
      chosen.imageApi === "openai-images" ||
      chosen.imageApi === "openai-compatible-images");

  const executor = registry.findToolExecutor(tool.id);
  if (!executor) return { ok: false, message: "找不到能执行指令改图的 Provider", costCny: 0 };

  store.updateGroup(groupNodeId, { status: "running", step: `重绘图层「${layer.name ?? layerId}」` });

  let result;
  try {
    result = await executor.execute(
      tool.id,
      {
        source: layer.assetHash,
        // 提示词原样给用户写的说明（不要追加「背景透明」之类的话，模型会画成白条纹）
        prompt: text,
        ...(supportsTransparent ? { background: "transparent", output_format: "png" } : {}),
      },
      {
        modelId: chosen.id,
        onProgress: (p) => {
          useCanvasStore.getState().updateNodeData(groupNodeId, { progress: p.percent, step: p.step });
        },
      },
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    useCanvasStore.getState().updateGroup(groupNodeId, { status: "success", step: undefined, progress: undefined });
    return { ok: false, message, costCny: 0 };
  }

  useCanvasStore.getState().updateGroup(groupNodeId, { status: "success", step: undefined, progress: undefined });

  const rawHash = result.outputAssets[0];
  if (!result.ok || !rawHash) {
    return { ok: false, message: result.message || "模型没有返回图片", costCny: result.costCny };
  }

  // ① 模型直接给了透明底 → 原样用；② 仍是不透明图（白底）→ 按原图层 alpha 抠回透明；③ 都不行 → 退回原图
  const transparentOut = await hasTransparency(rawHash);
  const cutout = transparentOut ? null : await restoreAlpha(layer.assetHash, rawHash);
  const hash = transparentOut ? rawHash : (cutout ?? rawHash);

  // 重绘产物（模型原图 + 抠回透明的那张）同样是图层中间产物：不进素材库
  await markAssetsInternal([rawHash, hash]);

  const canvas = useCanvasStore.getState();
  canvas.pushHistory();
  canvas.updateLayer(groupNodeId, layerId, {
    assetHash: hash,
    mime: transparentOut || cutout ? "image/png" : (result.mime ?? layer.mime),
    previousHash: layer.assetHash,
    repaintPrompt: text,
  });

  return {
    ok: true,
    message: transparentOut
      ? `已重绘「${layer.name ?? "图层"}」（${chosen.displayName}，透明底）`
      : cutout
        ? `已重绘「${layer.name ?? "图层"}」（${chosen.displayName}，模型没给透明底，已按原图层轮廓抠回透明）`
        : `已重绘「${layer.name ?? "图层"}」（${chosen.displayName}），但没能恢复透明通道，可能带白底`,
    costCny: result.costCny,
  };
}

/** 撤销一次图层重绘，恢复到重绘前的资产 */
export function restoreLayer(groupNodeId: string, layerId: string): boolean {
  const store = useCanvasStore.getState();
  const layer = store.nodes
    .find((n) => n.id === groupNodeId)
    ?.data.layers?.find((l: StudioLayer) => l.id === layerId);
  if (!layer?.previousHash) return false;
  store.pushHistory();
  store.updateLayer(groupNodeId, layerId, {
    assetHash: layer.previousHash,
    previousHash: undefined,
    repaintPrompt: undefined,
  });
  return true;
}
