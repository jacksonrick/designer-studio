/**
 * 图像适配器纯逻辑验证（请求构造 / multipart / 响应解析 / 本地前置校验）。
 *
 * 不需要浏览器、Tauri 或密钥：全部是纯函数与假数据。
 * 运行：pnpm verify:image
 */
import assert from "node:assert";
import { BUNDLED_CATALOG, getImageModel, type ImageModelSpec, type ProviderSpec } from "../src/models/catalog";
import {
  parseUserLayer,
  mergeCatalog,
  hasLegacyLayerData,
  serializeUserLayer,
  EMPTY_USER_LAYER,
} from "../src/models/userLayer";
import { setCurrentCatalog } from "../src/models/catalog";
import { absolutizeTextRecognition, normalizedToPixels, resolveLayerBox } from "../src/providers/model/image/layerBox";
import {
  parseSize,
  toOpenAiSize,
  toArkSize,
  toGeminiAspect,
  toPixelSize,
  tierForLongEdge,
  toOpenAiStandardSize,
  mimeOfOutputFormat,
  extOfMime,
  type ImageAdapterContext,
  type ImageInput,
} from "../src/providers/model/image/types";
import {
  buildGenerationsBody,
  buildEditsParts,
  pickImageSource,
  describeResponseShape,
} from "../src/providers/model/image/openaiImages";
import { buildArkBody, parseArkLayers } from "../src/providers/model/image/arkImages";
import { buildGeminiBody, parseGeminiImages, parseGeminiLayers, pickSvgOutput } from "../src/providers/model/image/geminiImage";
import { buildMultipart, imageFromDataUrl } from "../src/providers/model/image/http";
import { preflight } from "../src/providers/model/image";
import { resolveTarget, aspectCloseEnough } from "../src/providers/model/image/alignOverlay";
import { buildImageRequest } from "../src/providers/tool/builtinToolProvider";
import { sanitizeViewport, sanitizeNodes, sanitizeEdges } from "../src/store/canvas";
import { readPngMeta, isPng } from "../src/lib/png";
import { base64ToBytes, bytesToBase64, parseDataUrl } from "../src/lib/assets";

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

setCurrentCatalog(mergeCatalog(BUNDLED_CATALOG, EMPTY_USER_LAYER));

function model(id: string): ImageModelSpec {
  const m = getImageModel(id);
  if (!m) throw new Error(`缺少内置模型 ${id}`);
  return m;
}

const openaiProvider: ProviderSpec = {
  id: "openai",
  displayName: "OpenAI",
  description: "",
  builtin: true,
  defaultBaseUrl: "https://api.openai.com/v1",
  baseUrl: "https://api.openai.com/v1",
  baseUrlOverridden: false,
  enabled: true,
  defaultAuthStyle: "bearer",
  authStyle: "bearer",
  authStyleOverridden: false,
};

function ctxOf(
  m: ImageModelSpec,
  prompt: string,
  params: Record<string, string | number>,
  inputs: ImageInput[] = [],
): ImageAdapterContext {
  return {
    model: m,
    provider: openaiProvider,
    prompt,
    params,
    inputs,
    fetch: (() => Promise.reject(new Error("测试不发起请求"))) as never,
    fetchPublic: (() => Promise.reject(new Error("测试不发起请求"))) as never,
  };
}

/** 构造一个最小 PNG（只写签名 + IHDR），用于尺寸与 alpha 校验 */
function fakePng(width: number, height: number, colorType: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // length = 13
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  const view = new DataView(bytes.buffer, 16, 13);
  view.setUint32(0, width, false);
  view.setUint32(4, height, false);
  view.setUint8(8, 8); // bit depth
  view.setUint8(9, colorType);
  return bytes;
}

/* 1. 尺寸映射 */
check("尺寸映射", () => {
  assert.equal(toOpenAiSize(parseSize("1:1")), "1024x1024");
  assert.equal(toOpenAiSize(parseSize("16:9")), "1536x1024");
  assert.equal(toOpenAiSize(parseSize("9:16")), "1024x1536");
  assert.equal(toOpenAiSize(parseSize("1536x864")), "1536x864");
  assert.equal(toOpenAiSize(parseSize("auto")), "auto");

  assert.equal(toArkSize(parseSize("1:1")), "2K");
  assert.equal(toArkSize(parseSize("1:1"), "4K"), "4K");
  assert.equal(toArkSize(parseSize("2048x2048")), "2048x2048");

  assert.equal(toGeminiAspect(parseSize("3:4")), "3:4");
  assert.equal(toGeminiAspect(parseSize("7:3")), undefined, "不在支持列表内应返回 undefined");
  assert.equal(toGeminiAspect(parseSize("1024x1024")), "1:1");

  assert.equal(mimeOfOutputFormat("gif"), "image/gif");
  assert.equal(mimeOfOutputFormat("svg"), "image/svg+xml");
  assert.equal(extOfMime("image/jpeg"), "jpg");
});

/* 2. OpenAI 生成请求体 */
check("OpenAI 生成请求体", () => {
  const body = buildGenerationsBody(
    ctxOf(model("gpt-image-2.6-flare"), "一只猫", { size: "1:1", n: 2, complexity: "medium" }),
  );
  assert.equal(body.model, "gpt-image-2.6-flare");
  assert.equal(body.prompt, "一只猫");
  assert.equal(body.size, "1024x1024");
  assert.equal(body.n, 2);
  assert.equal(body.complexity, "medium");
  assert.equal("response_format" in body, false, "GPT Image 不支持 response_format");
  assert.equal("frame_count" in body, false, "非 GIF 不应带帧参数");

  const gif = buildGenerationsBody(
    ctxOf(model("gpt-image-2.6-flare"), "灯笼", {
      output_format: "gif",
      frame_count: 9,
      frame_duration_ms: 200,
      frame_size: "512x512",
      size: "1:1",
    }),
  );
  assert.equal(gif.output_format, "gif");
  assert.equal(gif.frame_count, 9);
  assert.equal(gif.frame_duration_ms, 200);
  assert.equal(gif.size, "512x512", "GIF 用 frame_size 表达尺寸");
});

/* 3. OpenAI 编辑 multipart 字段 */
check("OpenAI 编辑字段", () => {
  const inputs: ImageInput[] = [
    { role: "source", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
    { role: "mask", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
  ];
  const parts = buildEditsParts(
    ctxOf(model("gpt-image-2.6-flare"), "把帽子换成红色", { complexity: "low", size: "1:1" }, inputs),
  );
  const names = parts.map((p) => p.name);
  assert.ok(names.includes("model"));
  assert.ok(names.includes("prompt"));
  assert.equal(names.filter((n) => n === "image[]").length, 1);
  assert.ok(names.includes("mask"));
  assert.equal(names.includes("markup"), false);
  const image = parts.find((p) => p.name === "image[]");
  assert.equal(image?.filename, "image-1.png");
  assert.equal(image?.contentType, "image/png");
});

/* 3b. GIF + 参考图：走编辑端点，帧参数随 multipart 一起发 */
check("GIF 参考图编辑字段", () => {
  const parts = buildEditsParts(
    ctxOf(
      model("gpt-image-2.6-flare"),
      "让灯笼随风摆动",
      { output_format: "gif", frame_count: 9, frame_duration_ms: 200, frame_size: "512x512" },
      [{ role: "reference", mime: "image/png", bytes: fakePng(512, 512, 6) }],
    ),
  );
  const value = (name: string) => parts.find((p) => p.name === name)?.value;
  assert.equal(value("output_format"), "gif");
  assert.equal(value("frame_count"), "9");
  assert.equal(value("frame_duration_ms"), "200");
  assert.equal(value("size"), "512x512", "GIF 用 frame_size 表达尺寸");
  assert.equal(parts.filter((p) => p.name === "image[]").length, 1);
});

/* 4. multipart 拼装 */
check("multipart 拼装", () => {
  const body = buildMultipart(
    [
      { name: "model", value: "gpt-image-2.6-flare" },
      { name: "image[]", bytes: new Uint8Array([1, 2, 3]), filename: "a.png", contentType: "image/png" },
    ],
    "BOUND",
  );
  const text = new TextDecoder().decode(body);
  assert.ok(text.startsWith("--BOUND\r\nContent-Disposition: form-data; name=\"model\""));
  assert.ok(text.includes("filename=\"a.png\""));
  assert.ok(text.includes("Content-Type: image/png"));
  assert.ok(text.endsWith("--BOUND--\r\n"));
  // 二进制字节原样保留
  assert.ok(body.includes(2), "文件字节应原样出现");
});

/* 5. 方舟请求体 */
check("方舟请求体", () => {
  const inputs: ImageInput[] = [
    { role: "reference", mime: "image/png", bytes: new Uint8Array([1, 2, 3]) },
    { role: "reference", mime: "image/jpeg", bytes: new Uint8Array([4, 5]) },
  ];
  const body = buildArkBody(ctxOf(model("seedream-5.5"), "融合两张图", { size: "1:1" }, inputs));
  assert.equal(body.model, "doubao-seedream-5-5-261028");
  assert.equal(body.size, "2K");
  assert.equal(body.response_format, "b64_json");
  assert.equal(body.watermark, false);
  assert.ok(Array.isArray(body.image), "多张参考图应为数组");
  const urls = body.image as string[];
  assert.equal(urls.length, 2);
  assert.ok(urls[0]?.startsWith("data:image/png;base64,"));
  assert.ok(urls[1]?.startsWith("data:image/jpeg;base64,"));

  const single = buildArkBody(
    ctxOf(model("seedream-5.5"), "图生图", { size: "1:1" }, [inputs[0] as ImageInput]),
  );
  assert.equal(typeof single.image, "string", "单张参考图应为字符串");
});

/* 6. Gemini 请求体与响应解析 */
check("Gemini 请求与解析", () => {
  const inputs: ImageInput[] = [
    { role: "reference", mime: "image/png", bytes: new Uint8Array([1, 2, 3]) },
  ];
  const body = buildGeminiBody(ctxOf(model("nano-banana-2.1"), "改成黑白", { size: "3:4" }, inputs));
  const contents = body.contents as { parts: Record<string, unknown>[] }[];
  assert.equal(contents.length, 1);
  assert.equal(contents[0]?.parts.length, 2, "一张参考图 + 文本");
  const gen = body.generationConfig as Record<string, unknown>;
  assert.deepEqual(gen.responseModalities, ["TEXT", "IMAGE"]);
  assert.equal((gen.imageConfig as Record<string, unknown>).aspectRatio, "3:4");

  const parsed = parseGeminiImages({
    candidates: [
      {
        content: {
          parts: [
            { text: "好的" },
            { inlineData: { mimeType: "image/png", data: bytesToBase64(new Uint8Array([9, 8])) } },
          ],
        },
      },
    ],
  });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.mime, "image/png");
  assert.deepEqual(Array.from(parsed[0]?.bytes ?? []), [9, 8]);

  // 思考 part 必须跳过（否则图层索引会错位）
  const withThought = parseGeminiImages({
    candidates: [
      {
        content: {
          parts: [
            { thought: true, inlineData: { mimeType: "image/png", data: bytesToBase64(new Uint8Array([1])) } },
            { inlineData: { mimeType: "image/png", data: bytesToBase64(new Uint8Array([2])) } },
          ],
        },
      },
    ],
  });
  assert.equal(withThought.length, 1, "thought part 不算产物");
  assert.deepEqual(Array.from(withThought[0]?.bytes ?? []), [2]);

  assert.throws(() => parseGeminiImages({ candidates: [] }), /candidates/);
});

/* 6b. Nano Banana 3：透明背景 / 图层拆分 / 分层 SVG / 二值蒙版 */
check("Nano Banana 3 新能力请求与解析", () => {
  const nb3 = model("nano-banana-3");
  const src: ImageInput = { role: "source", mime: "image/png", bytes: fakePng(1024, 1024, 6) };

  // 透明背景：只发 background=TRANSPARENT；imageConfig 里**不能**有 mime 字段（官方 schema 会 400）
  const transparent = buildGeminiBody(
    ctxOf(nb3, "一只黄铜指南针图标", { size: "1:1", image_size: "2K", background: "transparent" }),
  );
  const tGen = transparent.generationConfig as Record<string, unknown>;
  const tConfig = tGen.imageConfig as Record<string, unknown>;
  assert.equal(tConfig.background, "TRANSPARENT");
  assert.equal(tConfig.imageSize, "2K");
  assert.equal("imageOutputOptions" in tConfig, false, "imageOutputOptions 是 Vertex 专有，官方会 400");
  assert.equal("outputMimeType" in tConfig, false, "outputMimeType 是 Vertex 专有，官方会 400");
  assert.equal((tGen.thinkingConfig as Record<string, unknown>).thinkingLevel, "MEDIUM");

  // 图层拆分：没有 task、不能带 background、不传比例、同样不能带 mime 字段
  const layer = buildGeminiBody(
    ctxOf(
      nb3,
      "拆成 4 个全画布对齐图层",
      { layer_decomposition: "true", layer_size: "2K", size: "16:9" },
      [src],
    ),
  );
  const lGen = layer.generationConfig as Record<string, unknown>;
  const lConfig = lGen.imageConfig as Record<string, unknown>;
  assert.equal("task" in lConfig, false, "光栅图层拆分没有 task 参数");
  assert.equal("background" in lConfig, false, "图层拆分不能传背景（底图会被挖成透明）");
  assert.equal("aspectRatio" in lConfig, false, "图层拆分保持原图画幅，不传比例");
  assert.equal(lConfig.imageSize, "2K");
  assert.equal("imageOutputOptions" in lConfig, false, "图层拆分也不许带 mime 字段");
  assert.equal((lGen.thinkingConfig as Record<string, unknown>).thinkingLevel, "HIGH");

  // 选了 JPEG 也不许往 imageConfig 里塞 mime 字段
  const jpeg = buildGeminiBody(ctxOf(nb3, "猫", { size: "1:1", output_format: "jpeg" }));
  const jConfig = (jpeg.generationConfig as Record<string, unknown>).imageConfig as Record<string, unknown>;
  assert.equal("imageOutputOptions" in jConfig, false, "JPEG 也不能带 imageOutputOptions");
  assert.equal("outputMimeType" in jConfig, false, "JPEG 也不能带 outputMimeType");

  // 分层 SVG：task=SVG_LAYERING；图片 part 在文本之前
  const svg = buildGeminiBody(
    ctxOf(nb3, "一张分层海报", { output_format: "svg", size: "3:4", image_size: "2K" }, [src]),
  );
  const sConfig = (svg.generationConfig as Record<string, unknown>).imageConfig as Record<string, unknown>;
  assert.equal(sConfig.task, "SVG_LAYERING");
  assert.equal(sConfig.aspectRatio, "3:4");
  assert.equal("background" in sConfig, false);
  const sParts = (svg.contents as { parts: Record<string, unknown>[] }[])[0]?.parts ?? [];
  assert.ok("inlineData" in (sParts[0] ?? {}), "图片 part 在文本之前");
  assert.ok("text" in (sParts[1] ?? {}), "文本 part 在后");

  // 二值蒙版：base → BASE_IMAGE，mask → MASK
  const masked = buildGeminiBody(
    ctxOf(nb3, "把蒙版区域换成落地灯", { size: "1:1" }, [
      src,
      { role: "mask", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
    ]),
  );
  const mParts = (masked.contents as { parts: Record<string, unknown>[] }[])[0]?.parts ?? [];
  assert.deepEqual(mParts[0]?.imageMetadata, { referenceType: "BASE_IMAGE" });
  assert.deepEqual(mParts[1]?.imageMetadata, { referenceType: "MASK" });

  // 自定义像素与 aspectRatio 互斥
  const custom = buildGeminiBody(ctxOf(nb3, "猫", { size: "16:9", image_size: "1920x1080" }));
  const cConfig = (custom.generationConfig as Record<string, unknown>).imageConfig as Record<string, unknown>;
  assert.equal(cConfig.imageSize, "1920x1080");
  assert.equal("aspectRatio" in cConfig, false, "自定义像素时必须省略 aspectRatio");

  // 图层解析：第 0 张是底图，全画布框，尺寸从 PNG 头读
  const layers = parseGeminiLayers([
    { bytes: fakePng(2048, 1152, 2), mime: "image/png" },
    { bytes: fakePng(2048, 1152, 6), mime: "image/png" },
    { bytes: fakePng(2048, 1152, 6), mime: "image/png" },
  ]);
  assert.ok(layers);
  assert.equal(layers!.length, 3);
  assert.equal(layers![0]!.isBase, true);
  assert.deepEqual(layers!.map((l) => l.zIndex), [0, 1, 2]);
  assert.equal(layers![0]!.size, "2048x1152");
  assert.deepEqual(layers![1]!.boundingBox?.normalized, [0, 0, 1000, 1000]);
  assert.equal(parseGeminiLayers([{ bytes: new Uint8Array([1]), mime: "image/png" }]), undefined);

  // SVG 产物挑选：优先 svg+xml；没有就退回扁平预览并说明
  const svgPicked = pickSvgOutput([
    { bytes: new Uint8Array([1]), mime: "image/svg+xml" },
    { bytes: new Uint8Array([2]), mime: "image/png" },
  ]);
  assert.equal(svgPicked?.image.mime, "image/svg+xml");
  const fallback = pickSvgOutput([{ bytes: new Uint8Array([2]), mime: "image/png" }]);
  assert.equal(fallback?.image.mime, "image/png");
  assert.ok(fallback?.note?.includes("没有返回分层 SVG"));
});

/* 6c. Nano Banana 3 的本地前置校验 */
check("Nano Banana 3 前置校验", () => {
  const nb3 = model("nano-banana-3");
  const src: ImageInput = { role: "source", mime: "image/png", bytes: fakePng(1024, 1024, 6) };

  // 透明背景：Gemini 协议 + 能力都在才放行
  assert.equal(preflight(nb3, "图标", { size: "1:1", background: "transparent" }, []).ok, true);
  // 透明 + JPEG：Gemini 的 imageConfig 没有 mime 字段（发了官方会 400），所以**不拦**，只提醒
  const jpeg = preflight(nb3, "图标", { size: "1:1", background: "transparent", output_format: "jpeg" }, []);
  assert.equal(jpeg.ok, true, jpeg.errors.join("；"));
  // OpenAI / 方舟仍然拦「透明 + JPEG」
  const openaiJpeg = preflight(
    model("gpt-image-2.6-flare"),
    "图标",
    { size: "1:1", background: "transparent", output_format: "jpeg" },
    [],
  );
  assert.equal(openaiJpeg.ok, false);
  assert.ok(openaiJpeg.errors.some((e) => e.includes("JPEG")));
  // 老 Gemini 型号仍然不支持背景
  assert.equal(preflight(model("nano-banana-2.1"), "图标", { size: "1:1", background: "opaque" }, []).ok, false);

  // 图层拆分：auto 落回 2K 并如实说明；张数参数被丢掉；OCR 不支持
  const layer = preflight(nb3, "拆图层", { layer_decomposition: "true", layer_max_images: 30 }, [src]);
  assert.equal(layer.ok, true, layer.errors.join("；"));
  assert.equal(layer.params.layer_size, "2K");
  assert.equal("layer_max_images" in layer.params, false, "图层数量由模型决定");
  assert.ok(layer.notes.some((n) => n.includes("图层数量由模型决定")));

  const ocr = preflight(nb3, "", { layer_decomposition: "true", layer_text_recognition: "true" }, [src]);
  assert.equal(ocr.ok, false);
  assert.ok(ocr.errors.some((e) => e.includes("不支持富文本 OCR")));

  const bg = preflight(nb3, "", { layer_decomposition: "true", background: "transparent" }, [src]);
  assert.equal(bg.ok, false);
  assert.ok(bg.errors.some((e) => e.includes("不能传背景")));

  const badTier = preflight(nb3, "", { layer_decomposition: "true", layer_size: "4K" }, [src]);
  assert.equal(badTier.ok, false);
  assert.ok(badTier.errors.some((e) => e.includes("分辨率只能是")));

  // 分层 SVG：可以带输入图，但不能带蒙版；分辨率不能超过 2K
  const svg = preflight(nb3, "海报", { output_format: "svg" }, [src]);
  assert.equal(svg.ok, true, svg.errors.join("；"));
  const svgMask = preflight(nb3, "海报", { output_format: "svg" }, [
    src,
    { role: "mask", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
  ]);
  assert.equal(svgMask.ok, false);
  const svg4k = preflight(nb3, "海报", { output_format: "svg", image_size: "4K" }, []);
  assert.equal(svg4k.ok, false);
  assert.ok(svg4k.errors.some((e) => e.includes("分层 SVG 的分辨率")));

  // OpenAI 系 SVG 仍然只能纯提示词
  const openaiSvg = preflight(model("gpt-image-2.6-flare"), "图标", { output_format: "svg" }, [src]);
  assert.equal(openaiSvg.ok, false);
});

/* 8. PNG 头解析 */
check("PNG 头解析", () => {
  const rgba = fakePng(1024, 768, 6);
  assert.ok(isPng(rgba));
  const meta = readPngMeta(rgba);
  assert.equal(meta?.width, 1024);
  assert.equal(meta?.height, 768);
  assert.equal(meta?.hasAlpha, true);

  const rgb = fakePng(1024, 768, 2);
  assert.equal(readPngMeta(rgb)?.hasAlpha, false);
  assert.equal(readPngMeta(new Uint8Array([1, 2, 3])), null);
});

/* 9. 本地前置校验 */
check("本地前置校验", () => {
  const flare = model("gpt-image-2.6-flare");

  // GIF：帧尺寸必须是 16 的倍数
  const badGif = preflight(flare, "灯笼", {
    output_format: "gif",
    frame_count: 9,
    frame_size: "500x500",
  }, []);
  assert.equal(badGif.ok, false);
  assert.ok(badGif.errors.some((e) => e.includes("16 的倍数")));

  // GIF：规整后的参数
  const goodGif = preflight(flare, "灯笼", {
    output_format: "gif",
    frame_count: 9,
    frame_duration_ms: 203,
    frame_size: "512x512",
    size: "1:1",
  }, []);
  assert.equal(goodGif.ok, true, goodGif.errors.join("；"));
  assert.equal(goodGif.params.frame_duration_ms, 200, "帧时长按 10ms 取整");
  assert.equal("size" in goodGif.params, false, "GIF 禁用 aspect_ratio / size");

  // GIF：13~16 帧需要 ≤512
  const tooMany = preflight(flare, "灯笼", {
    output_format: "gif",
    frame_count: 16,
    frame_size: "768x768",
  }, []);
  assert.equal(tooMany.ok, false);

  // GIF 接受参考图 / 原图引导（走编辑端点）
  const gifWithRef = preflight(flare, "灯笼", { output_format: "gif", frame_size: "512x512" }, [
    { role: "reference", mime: "image/png", bytes: fakePng(512, 512, 6) },
  ]);
  assert.equal(gifWithRef.ok, true, gifWithRef.errors.join("；"));

  // GIF 不接受蒙版 / 标注层（动图不做局部重绘）
  const gifWithMask = preflight(flare, "灯笼", { output_format: "gif" }, [
    { role: "source", mime: "image/png", bytes: fakePng(512, 512, 6) },
    { role: "mask", mime: "image/png", bytes: fakePng(512, 512, 6) },
  ]);
  assert.equal(gifWithMask.ok, false);
  assert.ok(gifWithMask.errors.some((e) => e.includes("不支持局部重绘")));

  // 不支持 GIF 的模型
  const noGif = preflight(model("seedream-5.5"), "灯笼", { output_format: "gif" }, []);
  assert.equal(noGif.ok, false);

  // 标注层：尺寸必须与首图一致 + 提示词追加「去除标注圈」
  const markupBad = preflight(flare, "把帽子换成红色", {}, [
    { role: "source", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
    { role: "markup", mime: "image/png", bytes: fakePng(512, 512, 6) },
  ]);
  assert.equal(markupBad.ok, false);
  assert.ok(markupBad.errors.some((e) => e.includes("尺寸必须与首图完全一致")));

  const markupOk = preflight(flare, "把帽子换成红色", {}, [
    { role: "source", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
    { role: "markup", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
  ]);
  assert.equal(markupOk.ok, true, markupOk.errors.join("；"));
  assert.ok(markupOk.prompt.endsWith("去除标注圈。"));

  // 标注层无 alpha
  const markupNoAlpha = preflight(flare, "改", {}, [
    { role: "source", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
    { role: "markup", mime: "image/png", bytes: fakePng(1024, 1024, 2) },
  ]);
  assert.equal(markupNoAlpha.ok, false);

  // mask 与 markup 互斥
  const both = preflight(flare, "改", {}, [
    { role: "source", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
    { role: "mask", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
    { role: "markup", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
  ]);
  assert.equal(both.ok, false);
  assert.ok(both.errors.some((e) => e.includes("不能同时使用")));

  // 蒙版尺寸必须与首图一致（云端对带蒙版编辑的硬约束：invalid_image_size）
  const maskBadSize = preflight(flare, "把帽子换成红色", {}, [
    { role: "source", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
    { role: "mask", mime: "image/png", bytes: fakePng(300, 150, 6) },
  ]);
  assert.equal(maskBadSize.ok, false);
  assert.ok(maskBadSize.errors.some((e) => e.includes("invalid_image_size")));

  const maskOkSize = preflight(flare, "把帽子换成红色", {}, [
    { role: "source", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
    { role: "mask", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
  ]);
  assert.equal(maskOkSize.ok, true, maskOkSize.errors.join("；"));

  // 参考图数量上限
  const tooManyRefs = preflight(model("seedream-5.5"), "融合", {}, Array.from({ length: 20 }, () => ({
    role: "reference" as const,
    mime: "image/png",
    bytes: fakePng(64, 64, 6),
  })));
  assert.equal(tooManyRefs.ok, false);
  assert.ok(tooManyRefs.errors.some((e) => e.includes("参考图数量超过模型上限")));

  // 张数上限
  const tooManyN = preflight(flare, "猫", { n: 20 }, []);
  assert.equal(tooManyN.ok, false);
});

/* 10. base64 / data URL */
check("base64 与 data URL", () => {
  const bytes = new Uint8Array([0, 1, 250, 255]);
  assert.deepEqual(Array.from(base64ToBytes(bytesToBase64(bytes))), Array.from(bytes));

  const url = `data:image/png;base64,${bytesToBase64(bytes)}`;
  const parsed = parseDataUrl(url);
  assert.equal(parsed?.mime, "image/png");
  assert.deepEqual(Array.from(parsed?.bytes ?? []), Array.from(bytes));

  const viaAdapter = imageFromDataUrl(url);
  assert.equal(viaAdapter?.mime, "image/png");
  assert.equal(parseDataUrl("not-a-data-url"), null);
});

/* 11. 用户层解析回归（历史自定义供应商 / 单价直接丢弃，只留 baseUrl 覆盖） */
check("用户层解析回归", () => {
  const legacy =
    '{"version":1,"prices":{"gpt-image-2.5":{"perImage":0.35}},' +
    '"customProviders":[{"id":"relay","displayName":"中转","defaultBaseUrl":"https://r.example.com/v1"}]}';
  const parsed = parseUserLayer(legacy);
  assert.equal(parsed.ok, true, parsed.errors.join("；"));
  assert.deepEqual(parsed.layer.providerOverrides, {});
  assert.deepEqual(parsed.layer.modelOverrides, {});
  assert.equal(hasLegacyLayerData(legacy), true, "旧数据命中一次性清库");
  assert.equal(hasLegacyLayerData(serializeUserLayer(parsed.layer)), false);

  const eff = mergeCatalog(BUNDLED_CATALOG, parsed.layer);
  assert.equal(eff.providers.some((p) => p.id === "relay"), false, "自定义供应商不再合并");
  assert.equal(eff.providers.length, 5, "供应商列表始终是内置的 5 个");
  assert.equal(
    eff.imageModels.find((m) => m.id === "gpt-image-2.5")?.pricing.estimateUsd,
    0.04,
    "内置参考价生效，历史用户单价被清掉",
  );
});

/* 12. 画布载入消毒（回归：空视口 / 残缺节点会让 React Flow 的 transform 变成 NaN 并死循环） */
check("画布载入消毒", () => {
  assert.deepEqual(sanitizeViewport(undefined), { x: 0, y: 0, zoom: 1 });
  assert.deepEqual(sanitizeViewport({}), { x: 0, y: 0, zoom: 1 });
  assert.deepEqual(sanitizeViewport({ x: NaN, y: 10, zoom: 0 }), { x: 0, y: 10, zoom: 1 });
  assert.deepEqual(sanitizeViewport({ x: 12, y: -8, zoom: 1.5 }), { x: 12, y: -8, zoom: 1.5 });

  const nodes = sanitizeNodes([
    { id: "a", type: "image", position: { x: 10, y: 20 }, data: { title: "图", status: "success" } },
    { id: "b", type: "image", position: { x: NaN, y: undefined }, data: {} },
    { id: "c", type: "image" },
    null,
    { type: "image", position: { x: 1, y: 1 } },
  ] as never);
  assert.equal(nodes.length, 3, "丢掉没有 id 的节点");
  assert.equal(nodes[0]?.position.x, 10);
  assert.deepEqual(nodes[1]?.position, { x: 0, y: 0 }, "非法坐标回落 0");
  assert.equal(nodes[1]?.data.title, "节点", "缺 title 补默认");
  assert.equal(nodes[2]?.data.status, "idle");
  for (const n of nodes) {
    assert.ok(Number.isFinite(n.position.x) && Number.isFinite(n.position.y), "坐标必须是有限数字");
  }

  assert.equal(sanitizeEdges([{ id: "e1", source: "a", target: "b" }, { id: "e2", source: "a" }] as never).length, 1);
  assert.equal(sanitizeNodes("nope" as never).length, 0);
});

/* 13. 输出尺寸：像素优先（Seedream 方式 2 / gpt-image-2.6 自定义），按协议归一化 */
check("输出尺寸像素优先与范围校验", () => {
  const flare = model("gpt-image-2.6-flare");
  const old = model("gpt-image-2.5");
  const seedream = model("seedream-5.5");
  const banana = model("nano-banana-2.1");

  // 比例 + 档位 → 16 倍数 WxH
  assert.equal(toPixelSize("16:9", "2K"), "2048x1152");
  assert.equal(toPixelSize("9:16", "2K"), "1152x2048");
  assert.equal(toPixelSize("1:1", "3K"), "3072x3072");
  assert.equal(toPixelSize("1:1", "9K"), undefined);
  assert.equal(tierForLongEdge(1024), "1K");
  assert.equal(tierForLongEdge(2048), "2K");
  assert.equal(tierForLongEdge(4096), "4K");

  // 支持像素的协议：永远发像素，绝不发档位
  const ark = preflight(seedream, "猫", { size: "16:9", resolution: "2816x1584" }, []);
  assert.equal(ark.ok, true, ark.errors.join("；"));
  assert.equal(ark.params.size, "2816x1584");
  assert.equal("size_tier" in ark.params, false, "方舟不传档位");

  // 档位输入也换算成像素（不把档位字符串发给 Seedream）
  const arkTier = preflight(seedream, "猫", { size: "16:9", resolution: "2K" }, []);
  assert.equal(arkTier.params.size, "2048x1152");

  // 没填分辨率：按比例 + 模型默认档位推像素
  const arkDefault = preflight(seedream, "猫", { size: "1:1" }, []);
  assert.equal(arkDefault.params.size, "2048x2048");

  // 超出总像素范围 / 宽高比范围 → 本地拦下
  const tooSmall = preflight(seedream, "猫", { size: "1:1", resolution: "512x512" }, []);
  assert.equal(tooSmall.ok, false);
  assert.ok(tooSmall.errors.some((e) => e.includes("超出")));
  const tooBig = preflight(seedream, "猫", { size: "1:1", resolution: "4096x4096" }, []);
  assert.equal(tooBig.ok, false);

  // gpt-image-2.6：自定义像素；2.5：吸附标准三档
  assert.equal(preflight(flare, "猫", { size: "16:9", resolution: "2048x1152" }, []).params.size, "2048x1152");
  assert.equal(preflight(old, "猫", { size: "16:9", resolution: "2048x1152" }, []).params.size, "1536x1024");
  assert.equal(preflight(old, "猫", { size: "9:16" }, []).params.size, "1024x1536");

  // 只能传档位的协议（Gemini）：像素按长边折算档位
  const gemini = preflight(banana, "猫", { size: "16:9", resolution: "2048x1152" }, []);
  assert.equal(gemini.params.image_size, "2K");
  const geminiTier = preflight(banana, "猫", { size: "16:9", resolution: "4K" }, []);
  assert.equal(geminiTier.params.image_size, "4K");

  // GIF / SVG 不做尺寸归一化
  const gif = preflight(flare, "灯笼", { output_format: "gif", frame_size: "512x512", size: "1:1" }, []);
  assert.equal("size" in gif.params, false);
});

/* 14. 背景：OpenAI 与方舟支持；透明背景要能力；JPEG + 透明互斥 */
check("背景归一化", () => {
  const flare = model("gpt-image-2.6-flare");
  const seedream = model("seedream-5.5");
  // 5.x 全系都有 transparent_bg，这里克隆一份去掉该能力，专门验证「无能力时被拦」
  const noTransparent = {
    ...seedream,
    id: "seedream-no-transparent",
    features: seedream.features.filter((f) => f !== "transparent_bg"),
  };
  const banana = model("nano-banana-2.1");

  assert.equal(preflight(flare, "猫", { size: "1:1", background: "transparent" }, []).ok, true);
  assert.equal(preflight(seedream, "猫", { size: "1:1", background: "transparent" }, []).ok, true);

  const noFeature = preflight(noTransparent, "猫", { size: "1:1", background: "transparent" }, []);
  assert.equal(noFeature.ok, false);
  assert.ok(noFeature.errors.some((e) => e.includes("不支持透明背景")));

  const unsupported = preflight(banana, "猫", { size: "1:1", background: "opaque" }, []);
  assert.equal(unsupported.ok, false);
  assert.ok(unsupported.errors.some((e) => e.includes("不支持背景设置")));

  const jpeg = preflight(flare, "猫", { size: "1:1", background: "transparent", output_format: "jpeg" }, []);
  assert.equal(jpeg.ok, false);
  assert.ok(jpeg.errors.some((e) => e.includes("JPEG")));
});

/* 15. 图层拆分（Seedream layer_decomposition）：请求体、响应解析、本地校验 */
check("图层拆分", () => {
  const s55 = model("seedream-5.5");
  const s50 = model("seedream-5.0-pro");
  const flare = model("gpt-image-2.6-flare");
  const noLayer = model("gpt-image-2.5");
  const src = { role: "source" as const, mime: "image/png", bytes: fakePng(1024, 1024, 6) };

  // 请求体：开关 + 配置；size 只能是档位；不能带 background
  const body = buildArkBody(ctxOf(s55, "每只动物一个图层", {
    layer_decomposition: "true",
    layer_max_images: 40,
    layer_size: "2K",
    layer_text_recognition: "true",
    background: "transparent",
    size: "16:9",
  }, [src]));
  assert.equal(body.layer_decomposition, true);
  assert.deepEqual(body.layer_decomposition_options, { max_images: 40, text_recognition: true });
  assert.equal(body.size, "2K", "图层拆分只传档位，不传像素");
  assert.equal("background" in body, false, "图层拆分不能传 background");

  // 不开 OCR 就不带 text_recognition
  const noOcr = buildArkBody(ctxOf(s55, "", { layer_decomposition: "true" }, [src]));
  assert.equal(noOcr.layer_decomposition, true);
  assert.equal("layer_decomposition_options" in noOcr, false, "没开 OCR 且没设张数时不带配置");

  // 本地校验：单张输入、档位范围、张数范围、OCR 能力
  const ok = preflight(s55, "拆成图层", { layer_decomposition: "true", layer_max_images: 40 }, [src]);
  assert.equal(ok.ok, true, ok.errors.join("；"));
  assert.equal(ok.params.layer_size, "auto", "默认 auto");
  assert.equal(ok.params.n, 1);
  assert.equal("size" in ok.params, false, "图层拆分不做像素尺寸归一化");

  const two = preflight(s55, "", { layer_decomposition: "true" }, [src, src]);
  assert.equal(two.ok, false);
  assert.ok(two.errors.some((e) => e.includes("只能输入一张")));

  const withMask = preflight(s55, "", { layer_decomposition: "true" }, [
    src,
    { role: "mask", mime: "image/png", bytes: fakePng(1024, 1024, 6) },
  ]);
  assert.equal(withMask.ok, false);
  assert.ok(withMask.errors.some((e) => e.includes("不接受蒙版")));

  const badTier = preflight(s55, "", { layer_decomposition: "true", layer_size: "4K" }, [src]);
  assert.equal(badTier.ok, false);
  assert.ok(badTier.errors.some((e) => e.includes("分辨率只能是")));

  const badCount = preflight(s55, "", { layer_decomposition: "true", layer_max_images: 200 }, [src]);
  assert.equal(badCount.ok, false);
  assert.ok(badCount.errors.some((e) => e.includes("2–100")));

  const bg = preflight(s55, "", { layer_decomposition: "true", background: "transparent" }, [src]);
  assert.equal(bg.ok, false);
  assert.ok(bg.errors.some((e) => e.includes("不能传背景")));

  const gif = preflight(s55, "", { layer_decomposition: "true", output_format: "gif" }, [src]);
  assert.equal(gif.ok, false);

  // 能力门控：5.0 不支持 OCR；OpenAI 系不支持图层拆分
  const ocr50 = preflight(s50, "", { layer_decomposition: "true", layer_text_recognition: "true" }, [src]);
  assert.equal(ocr50.ok, false);
  assert.ok(ocr50.errors.some((e) => e.includes("不支持富文本 OCR")));

  const onNoLayer = preflight(noLayer, "", { layer_decomposition: "true" }, [src]);
  assert.equal(onNoLayer.ok, false);
  assert.ok(onNoLayer.errors.some((e) => e.includes("不支持图层拆分")));

  const onOpenai = preflight(flare, "", { layer_decomposition: "true" }, [src]);
  assert.equal(onOpenai.ok, false);

  // 响应解析：z_index / 包围盒 / 名称 / 富文本 OCR；底图 = z_index 最小的那张
  const images = [
    { bytes: new Uint8Array([1]), mime: "image/png" },
    { bytes: new Uint8Array([2]), mime: "image/png" },
    { bytes: new Uint8Array([3]), mime: "image/png" },
  ];
  const layers = parseArkLayers(
    [
      { z_index: 6, bounding_box: { absolute: [1142, 528, 1474, 784], normalized: [643, 529, 830, 786] }, name: "演示者" },
      { z_index: 0, name: "底图", size: "1166x899" },
      {
        z_index: 3,
        name: "标题",
        text_recognition: {
          text: "Presented By : \nAnna Katrina Marchesi",
          lines: [
            {
              bounding_box: { absolute: [1196, 629, 1358, 658] },
              runs: [
                {
                  text: "Presented By : ",
                  style: {
                    similar_font_family: "Helvetica Neue",
                    foreground_color: "#193366",
                    bold: true,
                    italic: false,
                    underline: false,
                    strikethrough: false,
                    shadow: false,
                    translucent: false,
                  },
                },
              ],
            },
          ],
        },
      },
    ],
    images,
  );
  assert.ok(layers, "应解析出图层");
  assert.equal(layers!.length, 3);
  assert.deepEqual(layers!.map((l) => l.zIndex), [0, 3, 6], "按 z_index 升序");
  assert.equal(layers![0]!.isBase, true, "z_index 最小的是底图");
  assert.equal(layers![1]!.isBase, false);
  assert.equal(layers![2]!.name, "演示者");
  assert.deepEqual(layers![2]!.boundingBox?.absolute, [1142, 528, 1474, 784]);
  assert.equal(layers![1]!.textRecognition?.text, "Presented By : \nAnna Katrina Marchesi");
  assert.equal(layers![1]!.textRecognition?.lines[0]?.runs[0]?.style.similar_font_family, "Helvetica Neue");
  assert.equal(layers![1]!.textRecognition?.lines[0]?.runs[0]?.style.foreground_color, "#193366");
  assert.equal(layers![1]!.textRecognition?.lines[0]?.runs[0]?.style.bold, true);

  // 普通生成响应不应被误判成图层
  assert.equal(parseArkLayers([{ b64_json: "x" }], images), undefined);
});

/* 16. 文字图层：富文本 OCR → 画布图层结构（改字不重新生成整图） */
check("文字图层结构", () => {
  const layers = parseArkLayers(
    [
      {
        z_index: 6,
        bounding_box: { absolute: [1142, 528, 1474, 784] },
        name: "演示者",
        text_recognition: {
          text: "Presented By : \nAnna Katrina Marchesi",
          lines: [
            {
              bounding_box: { absolute: [1196, 629, 1358, 658] },
              runs: [
                {
                  text: "Presented By : ",
                  style: {
                    similar_font_family: "Helvetica Neue",
                    foreground_color: "#193366",
                    bold: true,
                    italic: false,
                    underline: false,
                    strikethrough: false,
                    shadow: false,
                    translucent: false,
                  },
                },
              ],
            },
            {
              bounding_box: { absolute: [1195, 651, 1427, 681] },
              runs: [
                {
                  text: "Anna Katrina Marchesi",
                  style: { similar_font_family: "Helvetica Neue", foreground_color: "#46597E", bold: false },
                },
              ],
            },
          ],
        },
      },
      { z_index: 0, name: "底图", size: "1166x899" },
    ],
    [
      { bytes: new Uint8Array([1]), mime: "image/png" },
      { bytes: new Uint8Array([2]), mime: "image/png" },
    ],
  );
  assert.ok(layers);
  const textLayer = layers!.find((l) => l.textRecognition);
  assert.ok(textLayer, "应有带 OCR 的文字图层");
  assert.equal(textLayer!.isBase, false);

  // 逐行包围盒 + 样式片段都能取到（本地重排文字时按它定位）
  const lines = textLayer!.textRecognition!.lines;
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0]!.bounding_box?.absolute, [1196, 629, 1358, 658]);
  assert.equal(lines[0]!.runs[0]!.style.bold, true);
  assert.equal(lines[1]!.runs[0]!.style.foreground_color, "#46597E");
  assert.equal(lines[1]!.runs[0]!.style.similar_font_family, "Helvetica Neue");

  // 底图尺寸可解析（合并时用作画布尺寸）
  const base = layers!.find((l) => l.isBase);
  assert.equal(base?.size, "1166x899");

  // 非文字图层不返回 OCR
  const plain = layers!.find((l) => !l.textRecognition);
  assert.ok(plain);
  assert.equal(plain!.textRecognition, undefined);
});

/* 响应解析：代理站 / 中转站的常见返回形状（曾因只认 b64_json 而报「响应里没有 b64_json 图片数据」） */
check("图片来源识别：b64_json / base64", () => {
  assert.deepEqual(pickImageSource({ b64_json: "AAAA" }), { kind: "b64", value: "AAAA" });
  assert.deepEqual(pickImageSource({ base64: " BBBB " }), { kind: "b64", value: "BBBB" });
});

check("图片来源识别：代理站给 url / data URL / image_url", () => {
  assert.deepEqual(pickImageSource({ url: "https://cdn.example.com/a.png" }), {
    kind: "url",
    value: "https://cdn.example.com/a.png",
  });
  assert.deepEqual(pickImageSource({ url: "data:image/png;base64,AAAA" }), {
    kind: "dataUrl",
    value: "data:image/png;base64,AAAA",
  });
  assert.deepEqual(pickImageSource({ image_url: "https://cdn.example.com/b.png" }), {
    kind: "url",
    value: "https://cdn.example.com/b.png",
  });
  assert.deepEqual(pickImageSource({ image_url: { url: "data:image/webp;base64,CCCC" } }), {
    kind: "dataUrl",
    value: "data:image/webp;base64,CCCC",
  });
});

check("图片来源识别：b64_json 优先；空值 / 未知字段返回 null", () => {
  assert.deepEqual(pickImageSource({ b64_json: "AAAA", url: "https://x/y.png" }), {
    kind: "b64",
    value: "AAAA",
  });
  assert.equal(pickImageSource({}), null);
  assert.equal(pickImageSource({ b64_json: "   ", url: "" }), null);
  assert.equal(pickImageSource({ revised_prompt: "一只猫" }), null);
  assert.equal(pickImageSource({ image_url: { url: 42 } }), null);
});

check("响应形状描述：把顶层字段与 data[0] 字段说清楚", () => {
  const shape = describeResponseShape({ created: 1, data: [{ url: "https://x/y.png" }] });
  assert.ok(shape.includes("created"));
  assert.ok(shape.includes("data[0] 字段：url"));
  assert.ok(describeResponseShape({ error: { message: "x" } }).includes("data 不是数组"));
  assert.ok(describeResponseShape({ data: ["x"] }).includes("（不是对象）"));
});

/* 带蒙版编辑：请求尺寸必须跟着首图走（否则服务端先缩放首图再校验蒙版 → 400 invalid_image_size） */
check("带蒙版编辑的请求尺寸", () => {
  const pixel = {
    roundTo: 16,
    pixelRange: [1048576, 8294400] as [number, number],
    maxEdge: 3840,
  };
  const standard = {
    standardSizes: [
      [1024, 1024],
      [1536, 1024],
      [1024, 1536],
    ] as [number, number][],
  };

  // 原图 1024x1024：面板就算选了 2K，也必须按原图尺寸发（不能跟着面板走）
  assert.deepEqual(resolveTarget(1024, 1024, pixel), { width: 1024, height: 1024 });
  // 非 16 倍数 → 取整到 16 倍数
  assert.deepEqual(resolveTarget(1000, 1000, { roundTo: 16 }), { width: 1008, height: 1008 });
  // 取整后低于像素总量下限 → 再放大到下限（1008x1008 = 1,016,064 < 1,048,576）
  assert.deepEqual(resolveTarget(1000, 1000, pixel), { width: 1024, height: 1024 });
  // 低于像素总量下限 → 等比放大
  assert.deepEqual(resolveTarget(512, 512, pixel), { width: 1024, height: 1024 });
  // 超过单边上限与像素总量上限 → 等比缩小
  assert.deepEqual(resolveTarget(4000, 4000, pixel), { width: 2880, height: 2880 });
  // 只支持标准三档（gpt-image-2.5）：按比例挑最近的一档
  assert.deepEqual(resolveTarget(1536, 1024, standard), { width: 1536, height: 1024 });
  assert.deepEqual(resolveTarget(900, 1400, standard), { width: 1024, height: 1536 });
});

/* 「改文字 / 指令改图 / 贴纸提取」：出图尺寸跟着原图走（2026-12-08 用户要求：改文字节点尺寸与原图节点一致；
   2026-12-09 用户追问「拖出来的节点都是 1:1」时发现指令改图 / 贴纸提取也被缺省比例强制成 1:1） */
check("改文字请求带「尺寸跟原图走」标记", () => {
  const req = buildImageRequest("text-replace", { source: "hash1", new_text: "新品上市" });
  assert.equal(req.params.size_follows_source, "true");
  assert.deepEqual(req.roles, ["source"]);
  // 标记只给我们自己看：不能混进面板参数（面板上没有比例 / 分辨率可调）
  assert.equal(req.params.size, undefined);
});

check("指令改图 / 贴纸提取也带「尺寸跟原图走」标记", () => {
  const edit = buildImageRequest("instruction-edit", { source: "hash1", prompt: "改成夜景" });
  assert.equal(edit.params.size_follows_source, "true");
  assert.deepEqual(edit.roles, ["source"]);
  assert.equal(edit.params.size, undefined);

  const sticker = buildImageRequest("sticker", { source: "hash1" });
  assert.equal(sticker.params.size_follows_source, "true");
  assert.equal(sticker.params.background, "transparent", "贴纸仍然要透明背景");
  assert.deepEqual(sticker.roles, ["source"]);

  // 生图 / 参考生图 / 扩图不吃这一套：尺寸由面板比例 / 分辨率、扩图弹窗的目标画幅决定
  assert.equal(buildImageRequest("generate", { prompt: "猫" }).params.size_follows_source, undefined);
  assert.equal(
    buildImageRequest("reference-generate", { references: "hash1", prompt: "猫" }).params
      .size_follows_source,
    undefined,
  );
  assert.equal(
    buildImageRequest("outpaint", { source: "hash1", target_size: "16:9" }).params
      .size_follows_source,
    undefined,
  );
});

check("产物按原图尺寸重采样的比例判定", () => {
  assert.equal(aspectCloseEnough(1024, 1024, 1000, 1000), true);
  // 16 倍数取整后的轻微偏差（1008x704 vs 1000x700）仍然算「同一画幅」
  assert.equal(aspectCloseEnough(1008, 704, 1000, 700), true);
  // 比例对不上（模型换了画幅）→ 不拉伸，原样保留
  assert.equal(aspectCloseEnough(1024, 1024, 1536, 1024), false);
  assert.equal(aspectCloseEnough(0, 100, 1000, 1000), false);
});

/* 尺寸读不到时绝不能算出 NaN（曾因「close 后再读宽高 = 0」导致请求分辨率变成 NaNxNaN） */
check("尺寸不可用（0 / NaN）时不出 NaN", () => {
  const pixel = {
    roundTo: 16,
    pixelRange: [1048576, 8294400] as [number, number],
    maxEdge: 3840,
  };
  assert.deepEqual(resolveTarget(0, 0, pixel), { width: 0, height: 0 });
  assert.deepEqual(resolveTarget(Number.NaN, Number.NaN, pixel), { width: 0, height: 0 });
  assert.deepEqual(resolveTarget(-10, -10, pixel), { width: 0, height: 0 });
});

/* 尺寸类参数消毒：坏值（历史遗留的 `NaNxNaN`）载入时丢掉，合法值原样保留 */
check("载入时丢掉坏掉的尺寸参数", () => {
  const nodes = sanitizeNodes([
    {
      id: "a",
      type: "image",
      position: { x: 0, y: 0 },
      data: {
        title: "坏分辨率",
        status: "idle",
        params: { size: "16:9", resolution: "NaNxNaN", target_size: "abc", count: 2 },
      },
    },
    {
      id: "b",
      type: "image",
      position: { x: 0, y: 0 },
      data: { title: "好参数", status: "idle", params: { size: "3:2", resolution: "2048x1152" } },
    },
    {
      id: "c",
      type: "image",
      position: { x: 0, y: 0 },
      data: { title: "档位", status: "idle", params: { resolution: "2K", target_size: "auto" } },
    },
  ] as never);

  const bad = nodes[0]?.data.params ?? {};
  assert.equal(bad.resolution, undefined, "NaNxNaN 必须丢掉");
  assert.equal(bad.target_size, undefined, "非法目标画幅必须丢掉");
  assert.equal(bad.size, "16:9", "合法比例保留");
  assert.equal(bad.count, 2, "其它参数不动");

  assert.equal(nodes[1]?.data.params?.resolution, "2048x1152");
  assert.equal(nodes[1]?.data.params?.size, "3:2");
  assert.equal(nodes[2]?.data.params?.resolution, "2K", "档位是合法分辨率");
  assert.equal(nodes[2]?.data.params?.target_size, "auto");
});

check("图层框：normalized（[0,1000]）必须按底图尺寸换成像素，不能当像素直接用", () => {
  // absolute 优先（语义就是像素）
  assert.deepEqual(
    resolveLayerBox({ absolute: [10, 20, 110, 220], normalized: [0, 0, 500, 500] }, 1024, 1024),
    [10, 20, 110, 220],
  );
  // 只有 normalized：2048x1152 的底图，[0,0,500,500] → 左上四分之一
  assert.deepEqual(
    resolveLayerBox({ normalized: [0, 0, 500, 500] }, 2048, 1152),
    [0, 0, 1024, 576],
  );
  // 读不到底图尺寸：如实返回 undefined（下游退回图层自身宽高），绝不把 0–1000 当像素
  assert.equal(resolveLayerBox({ normalized: [0, 0, 500, 500] }, 0, 0), undefined);
  // 坏框（零面积 / 负数 / 长度不对）一律丢掉
  assert.equal(resolveLayerBox({ absolute: [10, 10, 10, 40] }, 1024, 1024), undefined);
  assert.equal(resolveLayerBox({ absolute: [10, 10, 5, 40] }, 1024, 1024), undefined);
  assert.equal(resolveLayerBox(undefined, 1024, 1024), undefined);
  assert.deepEqual(normalizedToPixels([0, 0, 1000, 1000], 800, 600), [0, 0, 800, 600]);
});

check("富文本 OCR 行框同样归一化：进画布前必须变成像素", () => {
  const source = {
    text: "标题",
    lines: [{ bounding_box: { normalized: [100, 200, 300, 250] as [number, number, number, number] }, runs: [] }],
  };
  const out = absolutizeTextRecognition(source, 1000, 1000);
  assert.deepEqual(out?.lines[0]?.bounding_box?.absolute, [100, 200, 300, 250]);
  // 已经是像素的原样保留
  const absolute = {
    text: "标题",
    lines: [{ bounding_box: { absolute: [5, 6, 70, 80] as [number, number, number, number] }, runs: [] }],
  };
  assert.deepEqual(absolutizeTextRecognition(absolute, 1000, 1000)?.lines[0]?.bounding_box?.absolute, [5, 6, 70, 80]);
});

check("尺寸吸附到标准三档时要如实说明（不能静默把 16:9 变成 3:2）", () => {
  const standard = getImageModel("gpt-image-2.5");
  assert.ok(standard, "需要一个 standard 档位模型");
  const ranged = preflight(standard!, "海报", { size: "16:9" }, []);
  assert.equal(ranged.params.size, "1536x1024");
  assert.equal(ranged.notes.length, 1, "比例被改了就必须有说明");
  assert.equal(ranged.notes[0]?.includes("16:9"), true);

  const exact = preflight(standard!, "海报", { size: "3:2" }, []);
  assert.equal(exact.params.size, "1536x1024");
  assert.equal(exact.notes.length, 0, "本来就对得上就不该啰嗦");

  const square = preflight(standard!, "头像", { size: "1:1" }, []);
  assert.equal(square.params.size, "1024x1024");
  assert.equal(square.notes.length, 0);
});

console.log(results.join("\n"));
console.log(`\n${results.length - failed} 项通过 / ${failed} 项失败`);
if (failed > 0) process.exitCode = 1;
