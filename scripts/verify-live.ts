/**
 * 真实密钥端到端验证（需要你自己提供密钥，脚本不读、不写、不打印任何密钥）。
 *
 * 用法：
 *   ARK_API_KEY=xxx pnpm verify:live                 # 只跑火山方舟
 *   OPENAI_API_KEY=xxx pnpm verify:live              # 只跑 OpenAI
 *   ARK_API_KEY=xxx OPENAI_API_KEY=yyy pnpm verify:live
 *   可选：LIVE_ONLY=ark,openai  LIVE_OUT=.shots/live
 *
 * 做什么：复用**真实的** preflight（本地前置校验）+ 图像适配器（请求构造 / 响应解析），
 * 只是把出网换成 Node fetch 并从环境变量注入密钥 —— 因此验证的是「我们的请求形状与解析
 * 在真实 API 上是否成立」，产物写到 .shots/live/（已 gitignore）。
 *
 * 没有对应环境变量时该供应商的用例整组跳过，脚本以 0 退出。
 */

import assert from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  BUNDLED_CATALOG,
  getImageModel,
  getProvider,
  setCurrentCatalog,
  type ImageModelSpec,
} from "../src/models/catalog";
import { adapterFor, preflight } from "../src/providers/model/image";
import type { ImageInput } from "../src/providers/model/image/types";

setCurrentCatalog(BUNDLED_CATALOG);

const OUT = resolve(process.env.LIVE_OUT ?? ".shots/live");
const ONLY = (process.env.LIVE_ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean);
mkdirSync(OUT, { recursive: true });

const results: string[] = [];
let failed = 0;

function report(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed += 1;
  results.push(`${ok ? "ok   " : "FAIL "} ${name}${detail ? ` — ${detail}` : ""}`);
}

function authFetch(key: string, style: string): typeof globalThis.fetch {
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input as RequestInfo, init);
    const headers = new Headers(req.headers);
    if (style === "google-api-key") headers.set("x-goog-api-key", key);
    else if (style !== "none") headers.set("authorization", `Bearer ${key}`);
    return fetch(new Request(req, { headers }));
  };
}

function extOf(mime: string): string {
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  if (mime === "image/svg+xml") return "svg";
  return "png";
}

async function call(
  label: string,
  modelId: string,
  key: string,
  prompt: string,
  params: Record<string, string | number>,
  inputs: ImageInput[] = [],
): Promise<{ bytes: Uint8Array; mime: string } | null> {
  const model: ImageModelSpec | undefined = getImageModel(modelId);
  assert.ok(model, `catalog 里没有模型 ${modelId}`);
  const provider = getProvider(model!.providerId);
  assert.ok(provider, `模型 ${modelId} 的供应商不存在`);

  const adapter = adapterFor(model!.imageApi ?? provider!.imageApi);
  assert.ok(adapter, `没有适配器：${model!.imageApi}`);

  const check = preflight(model!, prompt, params, inputs);
  if (!check.ok) {
    report(label, false, `本地校验未通过：${check.errors.join("；")}`);
    return null;
  }

  const started = Date.now();
  try {
    const result = await adapter!({
      model: model!,
      provider: provider!,
      prompt: check.prompt,
      params: check.params,
      inputs,
      fetch: authFetch(key, provider!.authStyle),
      fetchPublic: (input, init) => fetch(input as RequestInfo, init),
    });
    if (result.images.length === 0) {
      report(label, false, "模型没有返回图片");
      return null;
    }
    const first = result.images[0]!;
    const file = join(OUT, `${label.replace(/[^\w一-龥-]+/g, "_")}.${extOf(first.mime)}`);
    writeFileSync(file, first.bytes);
    report(
      label,
      true,
      `${result.images.length} 张 · ${first.mime} · ${(first.bytes.byteLength / 1024).toFixed(0)} KB · ${Date.now() - started}ms → ${file}${result.note ? ` · ${result.note}` : ""}`,
    );
    return first;
  } catch (e) {
    report(label, false, e instanceof Error ? e.message : String(e));
    return null;
  }
}

async function main(): Promise<void> {
  /* ---------------- 火山方舟（Seedream） ---------------- */

  const arkKey = process.env.ARK_API_KEY;
  if (arkKey && (ONLY.length === 0 || ONLY.includes("ark"))) {
    console.log("火山方舟：Seedream 5.5");

    const base = await call(
      "ark 文生图（像素尺寸 2048x2048）",
      "seedream-5.5",
      arkKey,
      "极简高级的春季新品发布会主视觉，柔和自然光，留白充足",
      { size: "2048x2048", complexity: "medium", n: 1 },
    );

    if (base) {
      await call(
        "ark 参考图生图（多对一：同一张图作参考）",
        "seedream-5.5",
        arkKey,
        "保持同样的风格与配色，换成夏季场景",
        { size: "1:1", complexity: "medium", n: 1 },
        [{ role: "reference", mime: base.mime, bytes: base.bytes }],
      );

      await call(
        "ark 透明背景",
        "seedream-5.5",
        arkKey,
        "一只陶瓷马克杯，纯色背景，产品摄影",
        { size: "1024x1024", background: "transparent", complexity: "medium", n: 1 },
      );

      await call(
        "ark 图层拆分 + 富文本 OCR",
        "seedream-5.5",
        arkKey,
        "把主体、文字与背景拆成独立图层",
        {
          layer_decomposition: "true",
          layer_max_images: 6,
          layer_size: "auto",
          layer_text_recognition: "true",
        },
        [{ role: "source", mime: base.mime, bytes: base.bytes }],
      );
    }
  } else {
    console.log("火山方舟：未设置 ARK_API_KEY，整组跳过");
  }

  /* ---------------- OpenAI（gpt-image） ---------------- */

  const openaiKey = process.env.OPENAI_API_KEY;
  if (openaiKey && (ONLY.length === 0 || ONLY.includes("openai"))) {
    console.log("OpenAI：gpt-image-2.6");

    const base = await call(
      "openai 文生图（像素尺寸 2048x2048）",
      "gpt-image-2.6-flare",
      openaiKey,
      "极简高级的春季新品发布会主视觉，柔和自然光，留白充足",
      { size: "2048x2048", complexity: "medium", n: 1 },
    );

    if (base) {
      await call(
        "openai 指令改图（原图作 source）",
        "gpt-image-2.6-flare",
        openaiKey,
        "把背景换成户外草地，其余不变",
        { complexity: "medium", n: 1 },
        [{ role: "source", mime: base.mime, bytes: base.bytes }],
      );
    }

    await call("openai GIF（512x512 · 4 帧）", "gpt-image-2.6-flare", openaiKey, "一只猫在挥手的循环动图", {
      output_format: "gif",
      frame_count: 4,
      frame_duration_ms: 200,
      frame_size: "512x512",
      n: 1,
      complexity: "medium",
    });
  } else {
    console.log("OpenAI：未设置 OPENAI_API_KEY，整组跳过");
  }

  console.log(`\n产物目录：${OUT}`);
  console.log(results.join("\n"));
  console.log(`\n${results.length - failed} 项通过 / ${failed} 项失败`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
