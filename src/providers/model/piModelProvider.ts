/**
 * Pi 模型 Provider —— 真实 LLM 调用（pi-ai）。
 *
 * 已核实的 pi-ai 1.8.0 事实（不必再查）：
 * - `@earendil-works/pi-ai/compat` 导出 `stream` / `complete` / `streamSimple` / `completeSimple`；
 * - `openai-responses` 与 `openai-completions` 适配器都接受 `options.fetch` 与 `options.apiKey`；
 * - `Model<TApi>` 必填：id / name / api / provider / baseUrl / input / cost / reasoning /
 *   contextWindow / maxTokens；`cost` 为「每百万 token 的 USD」；
 * - `Context` = { systemPrompt?, messages: Message[] }，`UserMessage` 需带 `timestamp`。
 *
 * 密钥策略（重要）：JS 侧**不持有密钥**。这里给 pi-ai 一个占位 apiKey，并把 `fetch`
 * 换成 `createProviderFetch` —— 请求交给 Rust 侧发出，Rust 剥离占位鉴权头后注入真实密钥。
 *
 * 图像模型不走 pi-ai（pi-ai 的 ImagesModels 仅 OpenRouter），由自建适配器负责。
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import {
  getLlmModel,
  getProvider,
  listLlmModels,
  type ImageModelSpec,
  type LlmModelSpec,
} from "../../models/catalog";
import { createProviderFetch, describeNetError } from "../../lib/providerFetch";
import { ipc, isDesktop } from "../../lib/ipc";
import { llmCostCny } from "../../models/pricing";
import {
  applyEffortPatch,
  DEFAULT_EFFORT,
  resolveEffort,
  type EffortLevel,
} from "../../models/reasoning";
import type {
  LlmInvokeInput,
  LlmInvokeOutput,
  ModelInvokeInput,
  ModelInvokeOutput,
  ModelProvider,
} from "../types";

/** 占位密钥：真实密钥由 Rust 注入，JS 侧永远拿不到 */
const KEY_PLACEHOLDER = "via-rust-bridge";

/** catalog 的语言模型 → pi-ai 的 Model */
export function toPiModel(spec: LlmModelSpec): Model<Api> {
  return {
    id: spec.modelCode,
    name: spec.displayName,
    api: spec.api as Api,
    provider: spec.providerId,
    baseUrl: spec.baseUrl,
    input: spec.supportsVision ? ["text", "image"] : ["text"],
    // pi-ai 的 cost 字段单位是「每百万 token 的 USD」，本项目不使用它做计费展示：
    // 费用预估统一走 models/pricing.ts（人民币，用户单价）。这里填 0 以免两套口径混淆。
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    reasoning: false,
    contextWindow: spec.contextWindow ?? 128_000,
    maxTokens: 8_192,
  };
}

export class PiModelProvider implements ModelProvider {
  readonly id = "pi";
  readonly kind = "model" as const;
  readonly version = "0.2.0";
  readonly displayName = "Pi（pi-ai / pi-agent-core）";
  readonly capabilities = [
    "openai-responses",
    "openai-completions",
    "google-generative-ai",
    "anthropic-messages",
    "tool-calling",
    "multimodal",
    "rust-fetch-bridge",
  ] as const;

  /** 图像模型不走 pi-ai：由 models/catalog.ts 自建 catalog 统一管理 */
  listImageModels(): ImageModelSpec[] {
    return [];
  }

  listLlmModels(): LlmModelSpec[] {
    return listLlmModels();
  }

  isAvailable(): boolean {
    return isDesktop() && listLlmModels().length > 0;
  }

  unavailableReason(): string | null {
    if (!isDesktop()) return "非桌面环境：无法通过 Rust 侧出网";
    if (listLlmModels().length === 0) {
      return "没有可用的语言模型：请在「设置 → 模型」启用或新增";
    }
    return null;
  }

  async invoke(_input: ModelInvokeInput): Promise<ModelInvokeOutput> {
    throw new Error("图像模型调用由自建适配器负责，不走 pi-ai");
  }

  async complete(input: LlmInvokeInput): Promise<LlmInvokeOutput> {
    return this.run(input, false);
  }

  async completeStream(
    input: LlmInvokeInput,
    onDelta: (delta: string) => void,
  ): Promise<LlmInvokeOutput> {
    return this.run(input, true, onDelta);
  }

  private async run(
    input: LlmInvokeInput,
    stream: boolean,
    onDelta?: (delta: string) => void,
  ): Promise<LlmInvokeOutput> {
    const spec = getLlmModel(input.modelId);
    if (!spec) throw new Error(`未知语言模型：${input.modelId}`);

    const provider = getProvider(spec.providerId);
    if (!provider) {
      throw new Error(`模型「${spec.displayName}」引用了不存在的供应商：${spec.providerId}`);
    }
    if (!isDesktop()) {
      throw new Error("非桌面环境：无法通过 Rust 侧出网");
    }

    const model = toPiModel(spec);
    const started = Date.now();

    // 多模态：只有支持 vision 的模型才允许带图，否则退化为纯文本
    const parts = Array.isArray(input.prompt) ? input.prompt : [{ type: "text" as const, text: input.prompt }];
    const canSee = spec.supportsVision === true;
    const content = canSee
      ? parts
      : parts.filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text");

    // 用量详情里要能看到这次发出去的提示词：文本原样拼起来，图片只留占位（不存 base64）
    const promptText = parts.map((p) => (p.type === "text" ? p.text : "[图片]")).join("\n");

    const fetchImpl = createProviderFetch({
      providerId: spec.providerId,
      modelId: spec.id,
      // 模型级覆盖优先（接中转时同一供应商下只有某个模型换鉴权方式）
      auth: spec.authStyle ?? provider.authStyle,
      stream,
    });

    // 思考强度：按供应商 / 模型映射成原生字段，合并进请求体（拿不到映射就不发）
    const effort: EffortLevel = input.effort ?? DEFAULT_EFFORT;
    const resolution = resolveEffort(
      { providerId: spec.providerId, api: spec.api, modelCode: spec.modelCode },
      effort,
    );
    const fetchWithEffort: typeof globalThis.fetch = resolution.patch
      ? async (reqInput, init) => {
          try {
            const req =
              reqInput instanceof Request ? reqInput : new Request(reqInput as RequestInfo, init);
            if (req.method !== "POST") return fetchImpl(reqInput, init);
            const raw = await req.clone().text();
            const patched = applyEffortPatch(JSON.parse(raw), resolution);
            return fetchImpl(
              new Request(req.url, {
                method: req.method,
                headers: req.headers,
                body: JSON.stringify(patched),
                signal: init?.signal ?? req.signal,
              }),
            );
          } catch {
            // 解析不了就按原样发，绝不因为注入参数把请求搞挂
            return fetchImpl(reqInput, init);
          }
        }
      : fetchImpl;

    try {
      // 动态导入：pi-ai 体积较大，只有真正调用 LLM 时才加载，不进首屏包
      const compat = await import("@earendil-works/pi-ai/compat");

      const context = {
        systemPrompt: input.system,
        messages: [{ role: "user" as const, content, timestamp: Date.now() }],
      };
      const options = {
        apiKey: KEY_PLACEHOLDER,
        fetch: fetchWithEffort,
        signal: input.signal,
      };

      let message;
      if (stream) {
        const events = compat.stream(model, context, options);
        // 逐段回调：只取正文增量（thinking 增量不进最终 text）
        for await (const event of events) {
          if (event.type === "text_delta") onDelta?.(event.delta);
        }
        message = await events.result();
      } else {
        message = await compat.complete(model, context, options);
      }

      if (message.stopReason === "error") {
        throw new Error(message.errorMessage ?? "模型调用失败");
      }

      const text = message.content
        .filter((c): c is Extract<typeof c, { type: "text" }> => c.type === "text")
        .map((c) => c.text)
        .join("");

      const usage = message.usage;
      // 费用预估按用户设置的单价（元 / 百万输入、输出 token）计算，不区分档位与缓存
      const costCny = llmCostCny(spec, usage.input, usage.output);

      // 用量记录（失败不影响对话，但必须留痕：以前这里静默吞错，导致「设置 → 用量」一直没有数据）
      try {
        await ipc.usageAdd({
          kind: "llm",
          providerId: spec.providerId,
          modelId: spec.id,
          toolId: input.toolId ?? "agent",
          inputTokens: usage.input,
          outputTokens: usage.output,
          cacheReadTokens: usage.cacheRead,
          cacheWriteTokens: usage.cacheWrite,
          costCny,
          note: text.slice(0, 120),
          // 记下这次实际发出去的用户提示词，用量页「详情」里能原样看到
          prompt: promptText,
        });
      } catch (e) {
        console.warn("[usage] 语言模型用量记录写入失败：", e instanceof Error ? e.message : String(e));
      }

      return {
        text,
        costCny,
        elapsedMs: Date.now() - started,
        modelName: spec.displayName,
        inputTokens: usage.input,
        outputTokens: usage.output,
      };
    } catch (e) {
      throw new Error(describeNetError(e));
    }
  }
}
