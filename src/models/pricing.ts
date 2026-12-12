/**
 * 费用预估（纯函数）。
 *
 * 规则（用户明确要求，2026-12-07）：
 * - 单价是 **内置参考价**，写在 `catalog.json` 里、由软件维护，用户不能改：
 *   图像模型「元 / 张」；语言模型区分「元 / 百万输入 token」与「元 / 百万输出 token」；
 * - **不区分档位**（complexity / quality）与**缓存**（cache read / write）—— 只做量级预估；
 * - 未内置单价的模型预估为 0，并在界面上提示「未内置单价」，避免给出虚假的确定数字；
 * - 本地模型零成本。
 *
 * 数据来源：内置 catalog 每个模型的 `pricing`（见 `catalog.json` / `catalog.ts`）：
 * 图像模型 `pricing.estimateUsd`（元 / 张），语言模型 `pricing.input` / `pricing.output`（元 / 百万 token）。
 */

import type { ImageModelSpec, LlmModelSpec } from "./catalog";

/** 单价是否已设置 */
export function hasPrice(price: number | undefined): price is number {
  return typeof price === "number" && Number.isFinite(price) && price >= 0;
}

/** 图像模型一次生成的预估费用（元）；本地模型恒为 0 */
export function imageCostCny(model: Pick<ImageModelSpec, "kind" | "pricing">): number {
  if (model.kind === "local") return 0;
  return hasPrice(model.pricing.estimateUsd) ? model.pricing.estimateUsd : 0;
}

/** 语言模型是否至少设置了一项单价 */
export function hasLlmPrice(model: Pick<LlmModelSpec, "pricing">): boolean {
  return hasPrice(model.pricing?.input) || hasPrice(model.pricing?.output);
}

/** 语言模型按输入 / 输出 token 数估算费用（元）；未设置的那一侧按 0 计 */
export function llmCostCny(
  model: Pick<LlmModelSpec, "pricing">,
  inputTokens: number,
  outputTokens: number,
): number {
  const inputPrice = model.pricing?.input;
  const outputPrice = model.pricing?.output;
  const input =
    hasPrice(inputPrice) && Number.isFinite(inputTokens) && inputTokens > 0
      ? (inputTokens / 1_000_000) * inputPrice
      : 0;
  const output =
    hasPrice(outputPrice) && Number.isFinite(outputTokens) && outputTokens > 0
      ? (outputTokens / 1_000_000) * outputPrice
      : 0;
  return input + output;
}
