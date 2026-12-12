/**
 * catalog 纯逻辑验证脚本（合并 / 校验 / 门控）。
 *
 * 真实 catalog.json + 用户层纯函数，不需要浏览器或 Tauri 运行时。
 * 运行：pnpm verify:catalog
 */
import assert from "node:assert";
import {
  BUNDLED_CATALOG,
  parseCatalog,
  listImageModels,
  listLlmModels,
  getImageModel,
  getProvider,
  setCurrentCatalog,
} from "../src/models/catalog";
import {
  EMPTY_USER_LAYER,
  hasLegacyLayerData,
  mergeCatalog,
  parseUserLayer,
  pruneUserLayer,
  resetModelOverride,
  resetProviderAuthStyle,
  resetProviderBaseUrl,
  serializeUserLayer,
  validateUserLayer,
  withModelOverride,
  withProviderOverride,
  type UserLayer,
} from "../src/models/userLayer";
import { evaluate } from "../src/models/gating";
import { hasLlmPrice, hasPrice, imageCostCny, llmCostCny } from "../src/models/pricing";

const results: string[] = [];
let failed = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    results.push(`ok    ${name}`);
  } catch (e) {
    failed += 1;
    results.push(`FAIL  ${name}：${(e as Error).message.split("\n")[0]}`);
  }
}

/* 1. 内置 catalog 可解析 */
const parsed = parseCatalog(JSON.stringify(BUNDLED_CATALOG));
check("内置 catalog 解析通过", () => {
  assert.equal(parsed.ok, true, parsed.errors.join("；"));
  assert.equal(parsed.catalog?.providers.length, 5);
  assert.equal(parsed.catalog?.imageModels.length, 10);
  assert.equal(parsed.catalog?.llmModels.length, 6);
  assert.equal(parsed.catalog?.localModels.length, 4);
});

/* 2. 默认合并 */
setCurrentCatalog(mergeCatalog(BUNDLED_CATALOG, EMPTY_USER_LAYER));
check("默认生效视图", () => {
  assert.equal(listImageModels().length, 14, "10 云图像 + 4 本地");
  assert.equal(listLlmModels().length, 6);
  assert.equal(getProvider("openai")?.baseUrl, "https://api.openai.com/v1");
  assert.equal(getImageModel("seedream-5.5")?.modelCode, "doubao-seedream-5-5-261028");
  assert.equal(getImageModel("seedream-5.0-pro")?.modelCode, "doubao-seedream-5-0-pro-260628");
  assert.equal(getImageModel("seedream-5.0-flash")?.modelCode, "doubao-seedream-5-0-flash-260915");
  assert.equal(getImageModel("seedream-4.0")?.modelCode, "doubao-seedream-4-0-260415");
  assert.equal(getImageModel("seedream-4.5"), undefined, "4.5 不是官方型号");
  assert.equal(getImageModel("nano-banana-2.1")?.modelCode, "gemini-nano-banana-2.1");
  assert.equal(getImageModel("nano-banana-3")?.modelCode, "gemini-nano-banana-3");
  assert.equal(getImageModel("local-lama")?.kind, "local");
});

/* 3. 供应商级 baseUrl 覆盖 → 该供应商下模型继承 */
let layer: UserLayer = withProviderOverride(EMPTY_USER_LAYER, "openai", {
  baseUrl: "https://relay.example.com/v1",
});
check("供应商 baseUrl 覆盖", () => {
  assert.deepEqual(validateUserLayer(layer, BUNDLED_CATALOG), []);
  const eff = mergeCatalog(BUNDLED_CATALOG, layer);
  const openai = eff.providers.find((p) => p.id === "openai");
  assert.equal(openai?.baseUrl, "https://relay.example.com/v1");
  assert.equal(openai?.baseUrlOverridden, true);
  const m = eff.imageModels.find((x) => x.id === "gpt-image-2.6-flare");
  assert.equal(m?.baseUrl, "https://relay.example.com/v1");
  assert.equal(m?.baseUrlOverridden, false, "模型自身未覆盖");
  const other = eff.imageModels.find((x) => x.id === "seedream-5.5");
  assert.equal(other?.baseUrl, "https://ark.cn-beijing.volces.com/api/v3");
});

/* 4. 模型级 baseUrl 覆盖（唯一可配字段） */
layer = withModelOverride(layer, "gpt-image-2.5", {
  baseUrl: "https://other.example.com/v1",
});
layer = withModelOverride(layer, "llm-deepseek-flash", {
  baseUrl: "https://llm-relay.example.com/v1",
});
check("模型级 baseUrl 覆盖", () => {
  assert.deepEqual(validateUserLayer(layer, BUNDLED_CATALOG), []);
  const eff = mergeCatalog(BUNDLED_CATALOG, layer);
  const img = eff.imageModels.find((x) => x.id === "gpt-image-2.5");
  assert.equal(img?.baseUrl, "https://other.example.com/v1");
  assert.equal(img?.baseUrlOverridden, true);
  assert.equal(img?.modelCode, "gpt-image-2.5", "modelCode 是内置值，用户不能改");
  const llm = eff.llmModels.find((x) => x.id === "llm-deepseek-flash");
  assert.equal(llm?.baseUrl, "https://llm-relay.example.com/v1");
  assert.equal(llm?.api, "openai-responses", "协议是内置值，用户不能改");
  // 模型级覆盖不外溢到同供应商的其它模型
  assert.equal(
    eff.imageModels.find((x) => x.id === "gpt-image-2.6-flare")?.baseUrl,
    "https://relay.example.com/v1",
  );
});

/* 5. 恢复默认：清掉覆盖后回到内置地址 */
check("恢复默认 baseUrl", () => {
  const cleared = resetModelOverride(
    resetProviderBaseUrl(layer, "openai"),
    "gpt-image-2.5",
    ["baseUrl"],
  );
  assert.deepEqual(validateUserLayer(cleared, BUNDLED_CATALOG), []);
  const eff = mergeCatalog(BUNDLED_CATALOG, cleared);
  assert.equal(eff.providers.find((p) => p.id === "openai")?.baseUrl, "https://api.openai.com/v1");
  assert.equal(eff.providers.find((p) => p.id === "openai")?.baseUrlOverridden, false);
  assert.equal(
    eff.imageModels.find((x) => x.id === "gpt-image-2.5")?.baseUrl,
    "https://api.openai.com/v1",
  );
  // 只清供应商级时，模型自己的覆盖仍在
  const onlyProvider = resetProviderBaseUrl(layer, "openai");
  assert.equal(
    mergeCatalog(BUNDLED_CATALOG, onlyProvider).imageModels.find((x) => x.id === "gpt-image-2.5")
      ?.baseUrl,
    "https://other.example.com/v1",
  );
});

/* 6. 历史自定义供应商 / 模型 / 单价：解析时直接丢弃（用户要求清掉），只留 baseUrl 覆盖 */
const legacyJson = JSON.stringify({
  version: 1,
  customProviders: [
    {
      id: "relay",
      displayName: "中转站",
      defaultBaseUrl: "https://relay2.example.com/v1",
      llmApi: "openai-completions",
      imageApi: "openai-compatible-images",
    },
  ],
  customModels: [
    {
      id: "custom-relay-deepseek",
      providerId: "relay",
      modality: "llm",
      modelCode: "deepseek-v4.1-flash",
      displayName: "DeepSeek V4.1 Flash（中转）",
    },
    {
      id: "custom-relay-image",
      providerId: "relay",
      modality: "image",
      modelCode: "gpt-image-2.6-flare",
      displayName: "GPT-Image（中转）",
      features: ["text_to_image", "gif"],
    },
  ],
  providerOverrides: { openai: { baseUrl: "https://relay.example.com/v1", enabled: false } },
  modelOverrides: { "gpt-image-2.5": { modelCode: "hacked", api: "openai-responses" } },
  prices: { "gpt-image-2.5": { perImage: 0.35 }, "llm-deepseek-flash": 9 },
});
const legacyParsed = parseUserLayer(legacyJson);
check("历史自定义项被清掉", () => {
  assert.equal(legacyParsed.ok, true, legacyParsed.errors.join("；"));
  assert.deepEqual(validateUserLayer(legacyParsed.layer, BUNDLED_CATALOG), []);

  // 解析结果里只剩 baseUrl 覆盖
  assert.deepEqual(Object.keys(legacyParsed.layer), [
    "version",
    "providerOverrides",
    "modelOverrides",
  ]);
  assert.deepEqual(legacyParsed.layer.providerOverrides, {
    openai: { baseUrl: "https://relay.example.com/v1" },
  });
  assert.deepEqual(legacyParsed.layer.modelOverrides, {}, "只有 modelCode 的旧覆盖整条丢弃");

  // 回写的新格式不再含任何历史字段
  const rewritten = JSON.parse(serializeUserLayer(legacyParsed.layer)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(rewritten), ["version", "providerOverrides", "modelOverrides"]);
  assert.equal(rewritten.version, 2);

  // 一次性清库判定：旧数据命中、新格式不命中
  assert.equal(hasLegacyLayerData(legacyJson), true);
  assert.equal(hasLegacyLayerData(serializeUserLayer(legacyParsed.layer)), false);
  assert.equal(hasLegacyLayerData(""), false);
  assert.equal(hasLegacyLayerData("not json"), false);
  assert.equal(
    hasLegacyLayerData('{"version":2,"providerOverrides":{"openai":{"baseUrl":"https://x.example.com"}}}'),
    false,
  );
  assert.equal(
    hasLegacyLayerData('{"version":2,"modelOverrides":{"gpt-image-2.5":{"baseUrl":null}}}'),
    false,
    "只有 baseUrl 字段不算历史数据",
  );

  // 合并结果里没有自定义供应商 / 模型
  const eff = mergeCatalog(BUNDLED_CATALOG, legacyParsed.layer);
  assert.equal(eff.providers.length, 5, "不新增自定义供应商");
  assert.equal(eff.providers.some((p) => p.id === "relay"), false);
  assert.equal(eff.llmModels.some((m) => m.id === "custom-relay-deepseek"), false);
  assert.equal(eff.imageModels.some((m) => m.id === "custom-relay-image"), false);
  assert.equal(eff.imageModels.length, 10);
  assert.equal(eff.llmModels.length, 6);

  // 历史覆盖字段（modelCode / 协议 / 启用）也不再生效
  const img = eff.imageModels.find((m) => m.id === "gpt-image-2.5");
  assert.equal(img?.modelCode, "gpt-image-2.5");
  assert.equal(img?.enabled, true);
  const openai = eff.providers.find((p) => p.id === "openai");
  assert.equal(openai?.enabled, true, "历史 enabled 覆盖被丢弃");
  assert.equal(openai?.baseUrl, "https://relay.example.com/v1", "baseUrl 覆盖仍生效");
});

/* 6b. 鉴权方式覆盖：接中转站必须能改（内置 google 是 x-goog-api-key，中转只认 Bearer） */
check("鉴权方式覆盖", () => {
  const relay = withProviderOverride(EMPTY_USER_LAYER, "google", {
    baseUrl: "https://relay.example.com/v1",
    authStyle: "bearer",
  });
  assert.deepEqual(validateUserLayer(relay, BUNDLED_CATALOG), []);
  const eff = mergeCatalog(BUNDLED_CATALOG, relay);
  const google = eff.providers.find((p) => p.id === "google");
  assert.equal(google?.authStyle, "bearer", "供应商级覆盖生效");
  assert.equal(google?.authStyleOverridden, true);
  assert.equal(google?.defaultAuthStyle, "google-api-key", "内置默认值不变");
  assert.equal(eff.imageModels.find((m) => m.id === "nano-banana-3")?.authStyle, "bearer");
  assert.equal(
    eff.llmModels.find((m) => m.providerId === "google")?.authStyle,
    "bearer",
    "语言模型同样继承",
  );
  // 其它供应商不受影响
  assert.equal(eff.providers.find((p) => p.id === "openai")?.authStyle, "bearer");
  assert.equal(eff.providers.find((p) => p.id === "openai")?.authStyleOverridden, false);

  // 模型级覆盖优先于供应商级
  const mixed = withModelOverride(relay, "nano-banana-3", { authStyle: "google-api-key" });
  const eff2 = mergeCatalog(BUNDLED_CATALOG, mixed);
  assert.equal(eff2.imageModels.find((m) => m.id === "nano-banana-3")?.authStyle, "google-api-key");
  assert.equal(
    eff2.imageModels.find((m) => m.id === "nano-banana-2.1")?.authStyle,
    "bearer",
    "模型级覆盖不外溢",
  );

  // 恢复默认
  const reset = resetProviderAuthStyle(relay, "google");
  const eff3 = mergeCatalog(BUNDLED_CATALOG, reset);
  assert.equal(eff3.providers.find((p) => p.id === "google")?.authStyle, "google-api-key");
  assert.equal(eff3.providers.find((p) => p.id === "google")?.authStyleOverridden, false);
  assert.equal(
    eff3.providers.find((p) => p.id === "google")?.baseUrl,
    "https://relay.example.com/v1",
    "只清鉴权方式，baseUrl 覆盖仍在",
  );

  // 非法值被拦
  const bad = withProviderOverride(EMPTY_USER_LAYER, "google", {
    authStyle: "basic" as never,
  });
  assert.ok(validateUserLayer(bad, BUNDLED_CATALOG).some((e) => e.includes("鉴权方式无效")));

  // 落库 JSON 里带 authStyle，且不被当成历史数据清掉
  const json = serializeUserLayer(relay);
  assert.ok(json.includes('"authStyle": "bearer"'));
  assert.equal(hasLegacyLayerData(json), false, "authStyle 是当前格式，不是历史数据");
  const back = parseUserLayer(json);
  assert.equal(back.ok, true, back.errors.join("；"));
  assert.equal(back.layer.providerOverrides["google"]?.authStyle, "bearer");
});

/* 7. 校验拦截：只拦 baseUrl 相关的错 */
check("校验拦截非法用户层", () => {
  const bad1 = withProviderOverride(EMPTY_USER_LAYER, "openai", {
    baseUrl: "ftp://relay",
  });
  assert.ok(validateUserLayer(bad1, BUNDLED_CATALOG).some((e) => e.includes("baseUrl 无效")));

  const bad2 = withModelOverride(EMPTY_USER_LAYER, "gpt-image-2.5", {
    baseUrl: "relay.example.com",
  });
  assert.ok(validateUserLayer(bad2, BUNDLED_CATALOG).some((e) => e.includes("baseUrl 无效")));

  const bad3 = withProviderOverride(EMPTY_USER_LAYER, "no-such-provider", {
    baseUrl: "https://x.example.com",
  });
  assert.ok(
    validateUserLayer(bad3, BUNDLED_CATALOG).some((e) => e.includes("不存在的供应商")),
  );

  const bad4 = withModelOverride(EMPTY_USER_LAYER, "no-such-model", {
    baseUrl: "https://x.example.com",
  });
  assert.ok(validateUserLayer(bad4, BUNDLED_CATALOG).some((e) => e.includes("不存在的模型")));

  // 空串 / null 视为「不覆盖」，不报错
  const empty = withProviderOverride(EMPTY_USER_LAYER, "openai", { baseUrl: "  " });
  assert.deepEqual(validateUserLayer(empty, BUNDLED_CATALOG), []);
  assert.equal(mergeCatalog(BUNDLED_CATALOG, empty).providers[0]?.baseUrlOverridden, false);
});

/* 8. 序列化往返（只含 baseUrl 覆盖，归一化后稳定） */
check("用户层序列化往返", () => {
  const json1 = serializeUserLayer(legacyParsed.layer);
  const back = parseUserLayer(json1);
  assert.equal(back.ok, true, back.errors.join("；"));
  assert.equal(back.layer.providerOverrides["openai"]?.baseUrl, "https://relay.example.com/v1");
  assert.deepEqual(back.layer.modelOverrides, {});

  // 归一化后再序列化应稳定
  const json2 = serializeUserLayer(back.layer);
  const back2 = parseUserLayer(json2);
  assert.equal(back2.ok, true, back2.errors.join("；"));
  assert.equal(serializeUserLayer(back2.layer), json2, "归一化后再序列化应稳定");

  // 空层
  const empty = parseUserLayer(serializeUserLayer(EMPTY_USER_LAYER));
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.layer.providerOverrides, {});
  assert.deepEqual(empty.layer.modelOverrides, {});
});

/* 10. 能力门控仍按 features 生效 */
check("features 门控", () => {
  setCurrentCatalog(mergeCatalog(BUNDLED_CATALOG, EMPTY_USER_LAYER));
  const flare = getImageModel("gpt-image-2.6-flare");
  const s55 = getImageModel("seedream-5.5");
  const s50 = getImageModel("seedream-5.0-pro");
  const s40 = getImageModel("seedream-4.0");
  if (!flare || !s55 || !s50 || !s40) throw new Error("缺少内置模型");
  assert.equal(evaluate(flare, { allOf: ["gif"] }).ok, true);
  assert.equal(evaluate(s55, { allOf: ["gif"] }).ok, false);
  assert.equal(
    evaluate(s55, {
      anyOfGroups: [["text_replace"], ["instruction_edit", "text_render"]],
    }).ok,
    true,
  );

  // 图层拆分：5.5 / 5.0 支持，4.0 与 OpenAI 系不支持
  assert.equal(evaluate(s55, { allOf: ["layer_decomposition"] }).ok, true);
  assert.equal(evaluate(s50, { allOf: ["layer_decomposition"] }).ok, true);
  assert.equal(evaluate(s40, { allOf: ["layer_decomposition"] }).ok, false);
  assert.equal(evaluate(flare, { allOf: ["layer_decomposition"] }).ok, false);

  // 富文本 OCR 只有 5.5
  assert.equal(evaluate(s55, { allOf: ["rich_text_ocr"] }).ok, true);
  assert.equal(evaluate(s50, { allOf: ["rich_text_ocr"] }).ok, false);

  // 组图只有 4.0
  assert.equal(evaluate(s40, { allOf: ["sequential"] }).ok, true);
  assert.equal(evaluate(s55, { allOf: ["sequential"] }).ok, false);
  assert.equal(evaluate(s50, { allOf: ["sequential"] }).ok, false);

  // 图层上限与富文本开关按 catalog 声明
  assert.deepEqual(s55?.limits.layerLimits, [1, 99]);
  assert.deepEqual(s50?.limits.layerLimits, [1, 16]);
  assert.deepEqual(s55?.limits.layerMaxImages, [2, 100]);
  assert.equal(s55?.limits.layerTextRecognition, true);
  assert.equal(s50?.limits.layerTextRecognition, false);
  assert.equal(s55?.limits.maxEdge, undefined, "方舟按总像素与宽高比限制，不设单边上限");
  assert.equal(flare?.limits.maxEdge, 3840, "OpenAI 官方最大分辨率 3840x2160");

  // Nano Banana 3：图层拆分 / 分层 SVG / 透明背景 / 二值蒙版
  const nb3 = getImageModel("nano-banana-3");
  if (!nb3) throw new Error("缺少内置模型 nano-banana-3");
  assert.equal(evaluate(nb3, { allOf: ["layer_decomposition"] }).ok, true);
  assert.equal(evaluate(nb3, { allOf: ["svg"] }).ok, true);
  assert.equal(evaluate(nb3, { allOf: ["transparent_bg"] }).ok, true);
  assert.equal(evaluate(nb3, { allOf: ["inpaint_mask"] }).ok, true);
  assert.equal(evaluate(nb3, { allOf: ["rich_text_ocr"] }).ok, false, "Nano Banana 3 不返回富文本 OCR");
  assert.equal(evaluate(nb3, { allOf: ["gif"] }).ok, false);
  assert.deepEqual(nb3.limits.layerMaxImages, [3, 6], "一次 3~6 张（含底图）");
  assert.deepEqual(nb3.limits.layerSizeTiers, ["1K", "2K"]);
  assert.equal(nb3.limits.layerCountByModel, true);
  assert.deepEqual(nb3.limits.svgSizeTiers, ["1K", "2K"], "内嵌位图层上限 2K");
  assert.equal(nb3.limits.svgAcceptsInput, true);
  assert.equal(nb3.limits.maskMaxEdge, 2048);
  assert.equal(nb3.limits.requiresBeta, true);
  assert.equal(nb3.limits.aspectRatios?.length, 14);
});

/* 11. 内置参考单价（catalog 维护，用户不可改） */
check("内置参考单价", () => {
  const eff = mergeCatalog(BUNDLED_CATALOG, EMPTY_USER_LAYER);

  // 9 个云端图像模型都有「元 / 张」，本地模型不设价
  for (const m of eff.imageModels) {
    assert.ok(hasPrice(m.pricing.estimateUsd), `图像模型 ${m.id} 缺少内置单价`);
  }
  for (const m of eff.localModels) {
    assert.equal(m.pricing.estimateUsd, undefined, `本地模型 ${m.id} 不应设价`);
  }
  assert.equal(
    eff.imageModels.find((m) => m.id === "gpt-image-2.6-flare")?.pricing.estimateUsd,
    0.15,
  );
  assert.equal(eff.imageModels.find((m) => m.id === "seedream-5.5")?.pricing.estimateUsd, 0.28);

  // 6 个语言模型都有「元 / 百万输入」与「元 / 百万输出」
  for (const m of eff.llmModels) {
    assert.ok(hasLlmPrice(m), `语言模型 ${m.id} 缺少内置单价`);
    assert.ok(hasPrice(m.pricing?.input), `语言模型 ${m.id} 缺少输入单价`);
    assert.ok(hasPrice(m.pricing?.output), `语言模型 ${m.id} 缺少输出单价`);
  }
  const gpt = eff.llmModels.find((m) => m.id === "llm-gpt-6.2");
  assert.equal(gpt?.pricing?.input, 36);
  assert.equal(gpt?.pricing?.output, 213);

  // 历史用户单价已被清掉：内置参考价不被覆盖
  const afterLegacy = mergeCatalog(BUNDLED_CATALOG, legacyParsed.layer);
  assert.equal(
    afterLegacy.imageModels.find((m) => m.id === "gpt-image-2.5")?.pricing.estimateUsd,
    0.04,
    "历史单价不覆盖内置参考价",
  );
  assert.equal(
    afterLegacy.llmModels.find((m) => m.id === "llm-deepseek-flash")?.pricing?.input,
    1.1,
  );

  // 预估函数：本地模型恒为 0，未内置单价为 0；语言模型按输入 / 输出分别计
  assert.equal(
    imageCostCny({ kind: "cloud", pricing: { unit: "per_image", estimateUsd: 0.35 } }),
    0.35,
  );
  assert.equal(imageCostCny({ kind: "local", pricing: { unit: "free" } }), 0);
  assert.equal(imageCostCny({ kind: "cloud", pricing: { unit: "per_image" } }), 0);
  assert.equal(
    llmCostCny({ pricing: { unit: "per_token", input: 2, output: 8 } }, 500_000, 250_000),
    1 + 2,
  );
  assert.equal(
    llmCostCny({ pricing: { unit: "per_token", input: 2 } }, 500_000, 250_000),
    1,
    "未设输出单价时输出侧按 0",
  );
  assert.equal(llmCostCny({}, 500_000, 250_000), 0);
});

check("清理残留引用：指向已删除供应商 / 模型的覆盖被清掉", () => {
  const dirty: UserLayer = {
    ...EMPTY_USER_LAYER,
    modelOverrides: {
      "seedream-4.5": { baseUrl: "https://x.example.com" },
      "gpt-image-2.5": { baseUrl: "https://y.example.com" },
    },
    providerOverrides: {
      "no-such-provider": { baseUrl: "https://z.example.com" },
      openai: { baseUrl: "https://relay.example.com/v1" },
    },
  };
  assert.ok(validateUserLayer(dirty, BUNDLED_CATALOG).length > 0, "清理前校验必须报错");

  const { layer: pruned, dropped } = pruneUserLayer(dirty, BUNDLED_CATALOG);
  assert.deepEqual(Object.keys(pruned.modelOverrides), ["gpt-image-2.5"]);
  assert.deepEqual(Object.keys(pruned.providerOverrides), ["openai"]);
  assert.equal(dropped.length, 2);
  assert.deepEqual(validateUserLayer(pruned, BUNDLED_CATALOG), [], "清理后保存不再被挡住");
});

check("清理残留引用：没有脏数据时原样返回", () => {
  const clean = withModelOverride(EMPTY_USER_LAYER, "gpt-image-2.5", {
    baseUrl: "https://y.example.com",
  });
  const { layer: pruned, dropped } = pruneUserLayer(clean, BUNDLED_CATALOG);
  assert.equal(pruned, clean);
  assert.deepEqual(dropped, []);
});

console.log(results.join("\n"));
console.log(`\n${results.length - failed} 项通过 / ${failed} 项失败`);
if (failed > 0) process.exitCode = 1;
