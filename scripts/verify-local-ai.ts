/**
 * 本地 AI 参数与蒙版处理的纯逻辑验证。
 *
 * 不需要浏览器 / Tauri / 模型：只验证能在 Node 里跑的纯函数
 * （膨胀 / 腐蚀 / 模糊 / OCR 角度归一化）与工具参数声明。
 * 运行：pnpm verify:local-ai
 */
import assert from "node:assert";
import {
  boxBlurGray,
  normalizeTextAngle,
  overflowScaleFor,
  scaleBox,
  scaledMaskLine,
  slidingGray,
  type TextReplacement,
} from "../src/lib/localAi";
import {
  fontSizeForBoxHeight,
  layoutRow,
  layoutTextLayer,
  type TextMeasurer,
  type TextStyle,
} from "../src/lib/textLayout";
import type { StudioLayer } from "../src/store/canvas";
import {
  appliedReplacements,
  DEFAULT_ROW_STYLE,
  isRowApplied,
  isRowEdited,
  previewReplacement,
  resolveTextReplaceOwnerId,
  snapshotOf,
  type TextReplaceRow,
} from "../src/canvas/textReplaceSession";
import { defaultRenderFamily, matchFontFamily } from "../src/lib/fonts";
import type { OcrLine } from "../src/lib/ipc";
import { BUILTIN_TOOLS } from "../src/providers/tool/builtinToolProvider";
import type { ToolInputField } from "../src/providers/types";

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`ok    ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL  ${name}`);
    console.log(`      ${e instanceof Error ? e.message : String(e)}`);
  }
}

function gray(width: number, height: number, fill = 0): Uint8Array {
  return new Uint8Array(width * height).fill(fill);
}

/* ---------- 膨胀 / 腐蚀 ---------- */

test("膨胀：单点按半径扩成方形（半径 2 → 5×5）", () => {
  const w = 9;
  const h = 9;
  const src = gray(w, h);
  src[4 * w + 4] = 255;
  const out = slidingGray(src, w, h, 2, "max");
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const inside = Math.abs(x - 4) <= 2 && Math.abs(y - 4) <= 2;
      assert.equal(out[y * w + x], inside ? 255 : 0, `(${x},${y})`);
    }
  }
});

test("腐蚀：5×5 方块按半径 1 缩成 3×3", () => {
  const w = 9;
  const h = 9;
  const src = gray(w, h);
  for (let y = 2; y <= 6; y += 1) for (let x = 2; x <= 6; x += 1) src[y * w + x] = 255;
  const out = slidingGray(src, w, h, 1, "min");
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const inside = x >= 3 && x <= 5 && y >= 3 && y <= 5;
      assert.equal(out[y * w + x], inside ? 255 : 0, `(${x},${y})`);
    }
  }
});

test("半径 0 时膨胀 / 腐蚀都是恒等", () => {
  const src = gray(6, 5);
  src[7] = 200;
  src[20] = 30;
  assert.deepEqual([...slidingGray(src, 6, 5, 0, "max")], [...src]);
  assert.deepEqual([...slidingGray(src, 6, 5, 0, "min")], [...src]);
});

/* ---------- 羽化（盒式模糊） ---------- */

test("模糊：竖直硬边变成过渡带，两侧远端不变", () => {
  const w = 16;
  const h = 8;
  const src = gray(w, h);
  for (let y = 0; y < h; y += 1) for (let x = 8; x < w; x += 1) src[y * w + x] = 255;
  const out = boxBlurGray(src, w, h, 2, 2);
  // 远端保持
  assert.equal(out[0], 0);
  assert.equal(out[w - 1], 255);
  // 边缘附近是过渡值，且单调
  const row = Array.from({ length: w }, (_, x) => out[3 * w + x] ?? 0);
  for (let x = 1; x < w; x += 1) assert.ok((row[x] ?? 0) >= (row[x - 1] ?? 0), `x=${x}`);
  assert.ok((row[7] ?? 0) > 0 && (row[7] ?? 0) < 255, "边缘应被柔化");
});

test("模糊：纯色图不变", () => {
  const out = boxBlurGray(gray(10, 10, 137), 10, 10, 3, 2);
  assert.ok(out.every((v) => v === 137));
});

test("模糊：半径 0 是恒等", () => {
  const src = gray(5, 5);
  src[12] = 255;
  assert.deepEqual([...boxBlurGray(src, 5, 5, 0)], [...src]);
});

/* ---------- OCR 角度归一化（修「文字倒过来」） ---------- */

test("角度：π / -π / 2π 都折成 0（水平文本框不会画倒）", () => {
  assert.equal(normalizeTextAngle(Math.PI), 0);
  assert.equal(normalizeTextAngle(-Math.PI), 0);
  assert.equal(normalizeTextAngle(Math.PI * 2), 0);
});

test("角度：3π/4 → -π/4，0.3 保持，±π/2 保持正向", () => {
  assert.ok(Math.abs(normalizeTextAngle((3 * Math.PI) / 4) + Math.PI / 4) < 1e-6);
  assert.ok(Math.abs(normalizeTextAngle(0.3) - 0.3) < 1e-6);
  assert.ok(Math.abs(normalizeTextAngle(Math.PI / 2) - Math.PI / 2) < 1e-6);
  assert.ok(Math.abs(normalizeTextAngle(-Math.PI / 2) - Math.PI / 2) < 1e-6);
});

test("角度：非数字退回 0", () => {
  assert.equal(normalizeTextAngle(Number.NaN), 0);
});

/* ---------- 工具参数声明 ---------- */

test("智能消除：新增「涂抹外扩 / 边缘羽化」，默认 0", () => {
  const tool = BUILTIN_TOOLS.find((t) => t.id === "remove");
  assert.ok(tool, "缺少 remove");
  for (const key of ["expand", "feather"]) {
    const field: ToolInputField | undefined = tool.inputs.find((f) => f.key === key);
    assert.ok(field, `缺少参数 ${key}`);
    assert.equal(field.type, "number");
    assert.equal(field.default, 0);
    assert.equal(field.min, 0);
  }
});

test("抠图：新增「边缘收缩 / 边缘羽化」，默认 0", () => {
  const tool = BUILTIN_TOOLS.find((t) => t.id === "matting");
  assert.ok(tool, "缺少 matting");
  for (const key of ["shrink", "feather"]) {
    const field: ToolInputField | undefined = tool.inputs.find((f) => f.key === key);
    assert.ok(field, `缺少参数 ${key}`);
    assert.equal(field.type, "number");
    assert.equal(field.default, 0);
  }
});

test("高清化：仍然只有 2× / 4× 倍率", () => {
  const tool = BUILTIN_TOOLS.find((t) => t.id === "upscale");
  assert.ok(tool);
  const scale: ToolInputField | undefined = tool.inputs.find((f) => f.key === "scale");
  assert.deepEqual(scale?.options?.map((o) => o.value), ["2", "4"]);
});


/* ---------- 文字排版（图层文字与本地改文字共用同一份） ---------- */

/** 假测量器：每个字符宽 0.5em，字间距另加（不依赖浏览器） */
const fakeMeasure: TextMeasurer = (text, font, letterSpacing) => {
  const px = Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 0);
  const chars = Array.from(text);
  return chars.length * px * 0.5 + letterSpacing * Math.max(0, chars.length - 1);
};

function style(overrides: Partial<TextStyle> = {}): TextStyle {
  return {
    fontFamily: "PingFang SC",
    fontSize: 40,
    fontWeight: 400,
    italic: false,
    underline: false,
    strikethrough: false,
    color: "#111111",
    letterSpacing: 0,
    shadow: false,
    ...overrides,
  };
}

test("排一行：左对齐从行框左边起，框高沿用行框", () => {
  const line = layoutRow({
    segs: [{ text: "abcd", style: style() }],
    left: 10,
    top: 20,
    width: 400,
    height: 40,
    align: "left",
    fit: "overflow",
    measure: fakeMeasure,
  });
  assert.equal(line.width, 80, "4 字 × 40px × 0.5");
  assert.equal(line.segments[0]?.x, 10);
  assert.deepEqual(line.box, [10, 20, 90, 60]);
});

test("排一行：居中 / 右对齐按行框算左边界", () => {
  const base = { segs: [{ text: "ab", style: style() }], top: 0, width: 200, height: 40, fit: "overflow" as const, measure: fakeMeasure };
  const center = layoutRow({ ...base, left: 0, align: "center" });
  const right = layoutRow({ ...base, left: 0, align: "right" });
  assert.equal(center.width, 40);
  assert.equal(center.segments[0]?.x, 80, "(200 - 40) / 2");
  assert.equal(right.segments[0]?.x, 160, "200 - 40");
});

test("排一行：字间距计入行宽", () => {
  const line = layoutRow({
    segs: [{ text: "abc", style: style({ letterSpacing: 5 }) }],
    left: 0,
    top: 0,
    width: 400,
    height: 40,
    align: "left",
    fit: "overflow",
    measure: fakeMeasure,
  });
  assert.equal(line.width, 3 * 20 + 2 * 5, "字间距只在字与字之间加");
});

test("排一行：缩字号保证不超出原框，且不小于 8px", () => {
  const line = layoutRow({
    segs: [{ text: "abcdefghij", style: style() }],
    left: 0,
    top: 0,
    width: 100,
    height: 40,
    align: "left",
    fit: "shrink",
    measure: fakeMeasure,
  });
  assert.ok(line.width <= 100 + 1e-6, `缩完仍超框：${line.width}`);
  assert.ok(line.fontSize < 40, "字号被缩小");
  assert.ok(line.fontSize >= 8);

  const tiny = layoutRow({
    segs: [{ text: "abcdefghij", style: style() }],
    left: 0,
    top: 0,
    width: 1,
    height: 40,
    align: "left",
    fit: "shrink",
    measure: fakeMeasure,
  });
  assert.equal(tiny.fontSize, 8, "再小也保底 8px");
});

test("排一行：允许溢出时字号与行宽都不动", () => {
  const line = layoutRow({
    segs: [{ text: "abcdefghij", style: style() }],
    left: 0,
    top: 0,
    width: 100,
    height: 40,
    align: "left",
    fit: "overflow",
    measure: fakeMeasure,
  });
  assert.equal(line.fontSize, 40);
  assert.equal(line.width, 200);
});

test("字号对齐框高：按字形墨迹高度反推字号（框高 ≠ 字号）", () => {
  // 假字形：墨迹高度 = 0.88em（汉字满格）
  const ink = (_text: string, font: string) => Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 0) * 0.88;
  const size = fontSizeForBoxHeight(style(), "国", 44, ink);
  assert.equal(size, 50, "44 / 0.88 = 50");
});

test("字号对齐框高：量不到墨迹高度 / 空文本时退回经验比例（0.82 × 框高）", () => {
  assert.equal(fontSizeForBoxHeight(style(), "国", 100, () => 0), 82);
  assert.equal(fontSizeForBoxHeight(style(), "   ", 100, () => 40), 82);
});

test("字号对齐框高：纯标点这类极矮墨迹不会把字号放大到离谱", () => {
  const ink = (_text: string, font: string) => Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 0) * 0.12;
  const size = fontSizeForBoxHeight(style(), "。", 100, ink);
  assert.ok(size <= 82 * 2, `超过经验值 2 倍：${size}`);
});

test("图层文字排版：未编辑返回 null（保持原位图）", () => {
  const layer = {
    id: "l1",
    assetHash: "h",
    mime: "image/png",
    zIndex: 0,
    isBase: false,
    dx: 0,
    dy: 0,
    scale: 1,
    rotate: 0,
    flipX: false,
    visible: true,
    textRecognition: { text: "你好", lines: [{ box: [0, 0, 200, 40] as [number, number, number, number], runs: [{ text: "你好", style: {} }] }] },
  } as StudioLayer;
  assert.equal(layoutTextLayer(layer, { width: 400, height: 400 }, fakeMeasure), null);
});

test("图层文字排版：改文案后按 OCR 行框排（与本地改文字同一份 layoutRow）", () => {
  const layer = {
    id: "l1",
    assetHash: "h",
    mime: "image/png",
    zIndex: 0,
    isBase: false,
    dx: 0,
    dy: 0,
    scale: 1,
    rotate: 0,
    flipX: false,
    visible: true,
    box: [0, 0, 400, 100] as [number, number, number, number],
    textRecognition: { text: "你好", lines: [{ box: [10, 20, 210, 60] as [number, number, number, number], runs: [{ text: "你好", style: {} }] }] },
    edited: { text: "你好世界" },
  } as StudioLayer;
  const layout = layoutTextLayer(layer, { width: 400, height: 400 }, fakeMeasure);
  assert.ok(layout, "编辑过就要重排");
  assert.equal(layout.lines.length, 1);
  const line = layout.lines[0]!;
  assert.equal(line.fontSize, 33, "行框高 40 × 0.82");
  assert.equal(line.segments[0]?.x, 10, "默认左对齐、默认允许溢出");
  assert.equal(line.width, 4 * 33 * 0.5);
});

/* ---------- 本地改文字会话（识别只跑一次 / 逐行应用 / 删除一行） ---------- */

function ocrLine(text = "原文"): OcrLine {
  return {
    box: {
      points: [
        [0, 0],
        [100, 0],
        [100, 20],
        [0, 20],
      ],
      bbox: [0, 0, 100, 20],
      angle: 0,
      score: 0.9,
    },
    text,
    confidence: 0.9,
  };
}

function sessionRow(overrides: Partial<TextReplaceRow> = {}): TextReplaceRow {
  const line = ocrLine();
  return { line, text: line.text, ...DEFAULT_ROW_STYLE, applied: null, ...overrides };
}

test("本地改文字会话：没改过的行既不算已改动也不算已应用", () => {
  const row = sessionRow();
  assert.equal(isRowEdited(row), false);
  assert.equal(isRowApplied(row), false);
  assert.deepEqual(appliedReplacements({ recognizedAt: 0, rows: [row] }), []);
});

test("本地改文字会话：点「应用」后快照一致才算已应用，继续改文案就要重新应用", () => {
  const row = sessionRow({ text: "新文案" });
  assert.equal(isRowEdited(row), true);
  const applied = { ...row, applied: snapshotOf(row) };
  assert.equal(isRowApplied(applied), true);
  const edited = { ...applied, text: "又改了" };
  assert.equal(isRowApplied(edited), false, "改了文案不算已应用");
  assert.equal(isRowEdited(edited), true);
});

test("本地改文字会话：结果只用已应用的快照（没点应用的改动不混进结果）", () => {
  const applied = sessionRow({ text: "已应用", applied: snapshotOf(sessionRow({ text: "已应用" })) });
  const pending = sessionRow({ text: "还没应用" });
  const out = appliedReplacements({ recognizedAt: 0, rows: [applied, pending] });
  assert.equal(out.length, 1);
  assert.equal(out[0]?.text, "已应用");
});

test("本地改文字会话：已应用的行改了样式（字号 / 字重）也要重新应用", () => {
  const base = sessionRow({ text: "文案", fontSize: 40 });
  const applied = { ...base, applied: snapshotOf(base) };
  assert.equal(isRowApplied(applied), true);
  assert.equal(isRowApplied({ ...applied, fontSize: 48 }), false);
  assert.equal(isRowApplied({ ...applied, fontWeight: 700 }), false);
  assert.equal(isRowApplied({ ...applied, underline: true }), false);
});

test("本地改文字会话：样式字段原样进重渲染请求（自动值不编）", () => {
  const base = sessionRow({ text: "文案", fontFamily: "Songti SC", fontWeight: 700, shadow: true, letterSpacing: 2 });
  const out = appliedReplacements({ recognizedAt: 0, rows: [{ ...base, applied: snapshotOf(base) }] });
  assert.equal(out.length, 1);
  const r = out[0]!;
  assert.equal(r.text, "文案");
  assert.equal(r.fontFamily, "Songti SC");
  assert.equal(r.fontWeight, 700);
  assert.equal(r.shadow, true);
  assert.equal(r.letterSpacing, 2);
  assert.equal(r.color, undefined, "空颜色 = 自动识别，不编一个颜色");
  assert.equal(r.fontSize, undefined, "null 字号 = 自动，不编一个字号");
});

test("本地改文字会话：一个原图连多个任务节点 → 会话各归各的（点哪个就在哪个节点开面板）", () => {
  const nodes = [
    { id: "src", data: {} },
    { id: "taskA", data: { textReplace: { recognizedAt: 0, rows: [], targetNodeId: "taskA" } } },
    { id: "taskB", data: {} },
  ];
  assert.equal(resolveTextReplaceOwnerId(nodes, "taskA"), "taskA", "任务节点 A 的会话归它自己");
  assert.equal(resolveTextReplaceOwnerId(nodes, "taskB"), "taskB", "任务节点 B 不会被 A 的会话抢走");
  assert.equal(resolveTextReplaceOwnerId(nodes, "src"), "src", "原图节点自己点「编辑文字」也是独立会话");
});

test("本地改文字会话：结果节点点「编辑文字」→ 重开它所属的那个会话", () => {
  const nodes = [
    { id: "src", data: { textReplace: { recognizedAt: 0, rows: [], targetNodeId: "result" } } },
    { id: "result", data: {} },
  ];
  assert.equal(resolveTextReplaceOwnerId(nodes, "result"), "src", "结果节点指回拥有会话的节点");
  assert.equal(
    resolveTextReplaceOwnerId(nodes, "src"),
    "src",
    "拥有者自己不会被自己的落点绕回去",
  );
});

test("本地改文字预览：没改过的行不重画，改了文案 / 样式才进预览", () => {
  const untouched = sessionRow({ text: "原文" });
  assert.equal(previewReplacement(untouched), null, "与原文相同且样式默认 → 预览不盖不画");

  const retyped = sessionRow({ text: "新文案" });
  const a = previewReplacement(retyped);
  assert.ok(a, "改了文案就要实时预览");
  assert.equal(a!.text, "新文案");
  assert.equal(a!.fontFamily, undefined, "空字体 = 默认，不编一个字体名");
  assert.equal(a!.fontSize, undefined, "null 字号 = 自动，不编一个字号");

  const restyled = sessionRow({ text: "原文", fontWeight: 700 });
  assert.ok(previewReplacement(restyled), "只改样式也要实时预览");

  const empty = sessionRow({ text: "   " });
  assert.equal(previewReplacement(empty), null, "文案清空不预览（等用户填）");
});

test("本地改文字预览：用当前值而不是已应用快照（预览 = 正在改的样子）", () => {
  const base = sessionRow({ text: "旧文案" });
  const row: TextReplaceRow = { ...base, applied: snapshotOf(base), text: "新文案", fontSize: 48 };
  const item = previewReplacement(row);
  assert.ok(item);
  assert.equal(item!.text, "新文案");
  assert.equal(item!.fontSize, 48);
});

test("字体匹配：中文展示名也能匹配到渲染族名（避免「选楷体却是黑体」）", () => {
  const families = [
    { family: "Kaiti SC", display: "楷体-简", weights: [400], cjk: true },
    { family: "PingFang SC", display: "苹方-简", weights: [400], cjk: true },
  ];
  assert.equal(matchFontFamily("Kaiti SC", families), "Kaiti SC", "英文名精确匹配");
  assert.equal(matchFontFamily("楷体-简", families), "Kaiti SC", "中文展示名精确匹配 → 渲染用英文族名");
  assert.equal(matchFontFamily("楷体", families), "Kaiti SC", "中文名模糊包含也能匹配");
  assert.equal(matchFontFamily("本机没有的字体", families), null, "匹配不到就如实返回 null（由调用方落到默认字体）");
});

test("字号溢出：没显式给字号 → 不放大；给大了 → 按比例放大；给小了 → 仍按 1（原文必须擦掉）", () => {
  const line = sessionRow({ text: "原文" }).line;
  const base: TextReplacement = { line, text: "新文案" };
  assert.equal(overflowScaleFor(base), 1, "自动字号不放大");

  const auto = overflowScaleFor({ ...base, fontSize: 8 });
  const big = overflowScaleFor({ ...base, fontSize: 400 });
  assert.ok(big > 1, `显式给大字号要放大（得到 ${big}）`);
  assert.ok(auto >= 1, "倍数永远 ≥ 1");
});

test("字号溢出：scaleBox / scaledMaskLine 以框中心为基准等比放大", () => {
  const box: [number, number, number, number] = [100, 100, 200, 140];
  const scaled = scaleBox(box, 2);
  assert.deepEqual(scaled, [50, 80, 250, 160], "中心不变、宽高各 ×2");
  assert.deepEqual(scaleBox(box, 1), box, "倍数 1 原样返回");

  const row = sessionRow({ text: "原文" });
  const mask = scaledMaskLine(row.line, 2);
  const [x1, y1, x2, y2] = row.line.box.bbox;
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  mask.box.points.forEach((p, i) => {
    const o = row.line.box.points[i]!;
    assert.ok(Math.abs(p[0] - (cx + (o[0] - cx) * 2)) < 1e-6);
    assert.ok(Math.abs(p[1] - (cy + (o[1] - cy) * 2)) < 1e-6);
  });
  assert.equal(mask.box.angle, row.line.box.angle, "角度不变");
  assert.equal(scaledMaskLine(row.line, 1), row.line, "倍数 1 原样返回同一对象");
});

test("默认兜底字体按平台选（Windows 不能用 macOS 的苹方）", () => {
  const family = defaultRenderFamily();
  assert.ok(
    ["PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC"].includes(family),
    `兜底字体必须是三平台之一，得到 ${family}`,
  );
  // Node 里没有 navigator：按 Linux 兜底；WebView 里会按 UA 选微软雅黑 / 苹方
  assert.equal(typeof family, "string");
});

console.log(`\n${passed} 通过 / ${failed} 失败`);
if (failed > 0) process.exit(1);