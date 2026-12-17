/**
 * 工具箱纯逻辑验证（工具默认参数 / 预览尺寸计算 / 裁剪框几何 / 色彩调整公式）。
 * 不需要浏览器、Tauri 或密钥；运行：pnpm verify:toolbox
 */
import assert from "node:assert";
import { BUILTIN_TOOLS } from "../src/providers/tool/builtinToolProvider";
import {
  applyColorAdjust,
  clampCropRect,
  computeResizeTarget,
  cropRectForAspect,
  moveCropRect,
  parseRatio,
  readCropRect,
  resizeCropRect,
} from "../src/views/toolbox/previewMath";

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

const toolOf = (id: string) => BUILTIN_TOOLS.find((t) => t.id === id)!;

test("压缩质量默认 70；格式转换目标格式默认 webp", () => {
  const compress = toolOf("compress");
  assert.equal(compress.inputs.find((f) => f.key === "quality")?.default, 70);
  const convert = toolOf("convert");
  assert.equal(convert.inputs.find((f) => f.key === "target_format")?.default, "webp");
});

test("工具箱所有 image-ops 的 select 都有选项且默认值在选项内（按钮组选项来源）", () => {
  for (const tool of BUILTIN_TOOLS.filter((t) => t.category === "image-ops")) {
    for (const field of tool.inputs.filter((f) => f.type === "select")) {
      assert.ok((field.options ?? []).length >= 2, `${tool.id}.${field.key} 选项不足`);
      const values = (field.options ?? []).map((o) => o.value);
      assert.ok(values.includes(String(field.default)), `${tool.id}.${field.key} 默认值不在选项里`);
    }
  }
});

test("裁剪默认自由裁剪（比例 free），支持任意大小与方向", () => {
  const crop = toolOf("crop");
  const ratio = crop.inputs.find((f) => f.key === "ratio");
  assert.equal(ratio?.default, "free");
  const labels = (ratio?.options ?? []).map((o) => o.label);
  assert.ok(labels.includes("自由"));
});

test("调整大小：最长边 / 百分比 / 像素（拉伸）", () => {
  assert.deepEqual(computeResizeTarget(4000, 2000, "longest", 1920), { width: 1920, height: 960 });
  assert.deepEqual(computeResizeTarget(2000, 4000, "longest", 1000), { width: 500, height: 1000 });
  assert.deepEqual(computeResizeTarget(1000, 500, "scale", 50), { width: 500, height: 250 });
  assert.deepEqual(computeResizeTarget(1000, 500, "pixel", 0, 300, 800), { width: 300, height: 800 });
  // 越界夹紧
  assert.deepEqual(computeResizeTarget(1000, 500, "scale", 9999), { width: 8000, height: 4000 });
});

test("裁剪：比例框居中且与 Rust 算法一致", () => {
  assert.deepEqual(cropRectForAspect(200, 100, "1:1"), { x: 50, y: 0, width: 100, height: 100 });
  assert.deepEqual(cropRectForAspect(200, 100, "free"), { x: 0, y: 0, width: 200, height: 100 });
  const portrait = cropRectForAspect(100, 200, "9:16");
  assert.equal(portrait.width, 100);
  assert.equal(portrait.height, 178);
  assert.equal(portrait.x, 0);
  assert.equal(portrait.y, 11);
  assert.equal(parseRatio("16:9"), 16 / 9);
  assert.equal(parseRatio("free"), null);
});

test("裁剪：整框移动不越界（可横向 / 纵向）", () => {
  const r = { x: 10, y: 20, width: 50, height: 30 };
  assert.deepEqual(moveCropRect(r, 1000, 1000, 100, 100), { x: 50, y: 70, width: 50, height: 30 });
  assert.deepEqual(moveCropRect(r, -1000, -1000, 100, 100), { x: 0, y: 0, width: 50, height: 30 });
});

test("裁剪：自由手柄可任意缩放，支持横向 / 纵向 / 方形", () => {
  const base = { x: 20, y: 20, width: 60, height: 60 };
  // 右下角拉大 → 任意比例（200×80 的横向框）
  assert.deepEqual(resizeCropRect(base, "se", 120, 20, 200, 200, "free"), {
    x: 20,
    y: 20,
    width: 180,
    height: 80,
  });
  // 右侧手柄 → 只改宽
  assert.deepEqual(resizeCropRect(base, "e", 10, 50, 200, 200, "free"), {
    x: 20,
    y: 20,
    width: 70,
    height: 60,
  });
  // 拖出左上边界会被夹住
  assert.deepEqual(resizeCropRect(base, "nw", -100, -100, 200, 200, "free"), {
    x: 0,
    y: 0,
    width: 80,
    height: 80,
  });
  // 最小 1px，不会翻转成负宽高
  const tiny = resizeCropRect(base, "se", -500, -500, 200, 200, "free");
  assert.equal(tiny.width, 1);
  assert.equal(tiny.height, 1);
});

test("裁剪：比例锁定按角手柄等比缩放且不越界", () => {
  const base = { x: 20, y: 20, width: 60, height: 60 };
  const next = resizeCropRect(base, "se", 40, 0, 200, 200, "1:1");
  assert.equal(next.width, next.height);
  assert.equal(next.x, 20);
  assert.equal(next.y, 20);
  assert.equal(next.width, 100);
  // 受图片边界限制
  const clamped = resizeCropRect(base, "nw", -100, -100, 200, 200, "1:1");
  assert.equal(clamped.x, 0);
  assert.equal(clamped.y, 0);
  assert.equal(clamped.width, clamped.height);
  // 带锁定比例时纵向拖动也能生效
  const tall = resizeCropRect(base, "sw", 0, 80, 200, 200, "1:1");
  assert.equal(tall.width, tall.height);
  assert.ok(tall.width > base.width);
});

test("裁剪：读输入与夹紧（缺省为整图）", () => {
  assert.deepEqual(readCropRect({ x: 0, y: 0 }, 300, 200), { x: 0, y: 0, width: 300, height: 200 });
  assert.deepEqual(clampCropRect({ x: 500, y: -5, width: 9999, height: 0 }, 300, 200), {
    x: 0,
    y: 0,
    width: 300,
    height: 1,
  });
});

test("色彩调整与 Rust 同公式（零参数不变、亮度 / 对比 / 饱和 / 色温）", () => {
  const data = new Uint8ClampedArray([100, 150, 200, 255]);
  applyColorAdjust(data, { brightness: 0, contrast: 0, saturation: 0, temperature: 0 });
  assert.deepEqual([...data], [100, 150, 200, 255]);

  const bright = new Uint8ClampedArray([100, 150, 200, 255]);
  applyColorAdjust(bright, { brightness: 20, contrast: 0, saturation: 0, temperature: 0 });
  assert.deepEqual([...bright], [120, 180, 240, 255]);

  const warm = new Uint8ClampedArray([100, 150, 200, 255]);
  applyColorAdjust(warm, { brightness: 0, contrast: 0, saturation: 0, temperature: 50 });
  // 色温 +0.5 → R +20、B -20
  assert.deepEqual([...warm], [120, 150, 180, 255]);

  const gray = new Uint8ClampedArray([100, 150, 200, 255]);
  applyColorAdjust(gray, { brightness: 0, contrast: 0, saturation: -100, temperature: 0 });
  const g = Math.round(0.299 * 100 + 0.587 * 150 + 0.114 * 200);
  assert.deepEqual([...gray], [g, g, g, 255]);
});

console.log(`\n${passed} 项通过 / ${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
