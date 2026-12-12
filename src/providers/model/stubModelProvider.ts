/**
 * 骨架阶段的默认模型 Provider：本地 stub。
 *
 * 作用：
 * - 让「模型 ↔ 工具 / 技能包」的能力门控在离线环境下可完整演示；
 * - 提供 invoke 的形状（输入 / 输出 / 计费 / 耗时），后续真实 Provider 直接替换。
 *
 * 模型清单不写死在这里：图像与语言模型都来自生效 catalog（含用户覆盖层）。
 *
 * ⚠️ 本 Provider 不发起任何网络请求，也不读取任何密钥。
 */

import {
  getImageModel,
  listImageModels,
  listLlmModels,
  type ImageModelSpec,
} from "../../models/catalog";
import { imageCostCny } from "../../models/pricing";
import { placeholderAssetHash, sleep } from "../../lib/util";
import type {
  LlmModelSpec,
  ModelInvokeInput,
  ModelInvokeOutput,
  ModelProvider,
} from "../types";

export class StubModelProvider implements ModelProvider {
  readonly id = "stub";
  readonly kind = "model" as const;
  readonly version = "0.1.0";
  readonly displayName = "本地 Stub 模型";
  readonly capabilities = ["catalog", "offline", "simulated-invoke"] as const;

  listImageModels(): ImageModelSpec[] {
    return listImageModels();
  }

  listLlmModels(): LlmModelSpec[] {
    return listLlmModels();
  }

  isAvailable(): boolean {
    return true;
  }

  unavailableReason(): string | null {
    return null;
  }

  async invoke(input: ModelInvokeInput): Promise<ModelInvokeOutput> {
    const model = getImageModel(input.modelId);
    if (!model) {
      throw new Error(`未知模型：${input.modelId}`);
    }

    const started = Date.now();
    // 本地模型快、云模型慢：只用于演示进度与耗时展示
    const simulatedMs = model.kind === "local" ? 400 : 1800;
    await sleep(simulatedMs, input.signal);

    const costCny = imageCostCny(model);

    return {
      outputAssets: [placeholderAssetHash(`${model.id}:${input.prompt}`)],
      mime: model.features.includes("gif")
        ? "image/gif"
        : model.features.includes("svg")
          ? "image/svg+xml"
          : "image/png",
      costCny,
      elapsedMs: Date.now() - started,
      note: "本地 stub 模拟结果，未发起任何网络请求",
    };
  }
}
