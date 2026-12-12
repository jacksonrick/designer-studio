/**
 * 手绘参考图纯逻辑验证（文档模型 / 几何 / 变换 / 命中）。
 *
 * 不需要浏览器、Tauri 或密钥：全部是纯函数与假数据。
 * 运行：pnpm verify:sketch
 */
import assert from "node:assert";
import {
  HANDLES,
  SKETCH_ASPECTS,
  SKETCH_COLORS,
  SKETCH_EXPORT_BACKGROUND,
  SKETCH_WIDTH_DEFAULT,
  SKETCH_WIDTH_MAX,
  SKETCH_WIDTH_MIN,
  cloneDoc,
  createDoc,
  distanceToSegment,
  docSizeForAspect,
  handlePoint,
  hitItem,
  hitTest,
  isDocEmpty,
  isSelectable,
  isValidDoc,
  itemBounds,
  recolorItem,
  resizeBox,
  scaleItem,
  simplifyPoints,
  textSizeForWidth,
  translateItem,
  type SketchDoc,
  type SketchItem,
  type SketchShape,
  type SketchStroke,
  type SketchText,
} from "../src/canvas/sketch/doc";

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

function stroke(points: [number, number][], width = 6): SketchStroke {
  return {
    id: "s1",
    kind: "stroke",
    smooth: false,
    points: points.map(([x, y]) => ({ x, y })),
    color: SKETCH_COLORS[0],
    width,
  };
}

function shape(kind: SketchShape["shape"], x1: number, y1: number, x2: number, y2: number): SketchShape {
  return { id: "sh1", kind: "shape", shape: kind, x1, y1, x2, y2, color: SKETCH_COLORS[3], width: 6 };
}

function text(x: number, y: number, value = "标题"): SketchText {
  return { id: "t1", kind: "text", x, y, text: value, color: SKETCH_COLORS[0], size: 24, w: 60, h: 30 };
}

/* 1. 画布尺寸与比例 */
check("画布尺寸按比例（长边 1024）", () => {
  assert.deepEqual(docSizeForAspect("1:1"), { w: 1024, h: 1024 });
  assert.deepEqual(docSizeForAspect("3:4"), { w: 768, h: 1024 });
  assert.deepEqual(docSizeForAspect("16:9"), { w: 1024, h: 576 });
  assert.deepEqual(docSizeForAspect("9:16"), { w: 576, h: 1024 });
  // 不认识的比例回落到 1:1
  const doc = createDoc("5:2");
  assert.equal(doc.aspect, "1:1");
  assert.equal(doc.w, 1024);
  assert.equal(isDocEmpty(doc), true);
  assert.equal(SKETCH_ASPECTS.includes("21:9"), true);
});

/* 2. 文档克隆与校验 */
check("文档克隆是深拷贝", () => {
  const doc: SketchDoc = { ...createDoc("1:1"), items: [stroke([[0, 0], [10, 10]]), shape("rect", 0, 0, 50, 50)] };
  const copy = cloneDoc(doc);
  assert.notEqual(copy.items, doc.items);
  const first = copy.items[0];
  assert.ok(first && first.kind === "stroke");
  first.points[0]!.x = 999;
  const original = doc.items[0];
  assert.ok(original && original.kind === "stroke");
  assert.equal(original.points[0]!.x, 0, "改副本不影响原文档");
});

check("文档校验拦住坏数据", () => {
  assert.equal(isValidDoc(createDoc("1:1")), true);
  assert.equal(isValidDoc(null), false);
  assert.equal(isValidDoc({ w: 10, h: 10 }), false, "缺 items");
  assert.equal(isValidDoc({ w: 10, h: 10, items: [{}] }), false, "图元缺 kind");
  assert.equal(isValidDoc({ w: 10, h: 10, items: [{ kind: "stroke" }] }), false, "笔画缺点集");
  assert.equal(
    isValidDoc({ w: 10, h: 10, items: [{ kind: "text", x: 1, y: 1, text: "a" }] }),
    true,
  );
});

/* 3. 几何 */
check("点到线段距离", () => {
  assert.equal(distanceToSegment({ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 10, y: 0 }), 0);
  assert.equal(distanceToSegment({ x: 5, y: 3 }, { x: 0, y: 0 }, { x: 10, y: 0 }), 3);
  // 端点外侧取端点距离
  assert.equal(distanceToSegment({ x: -4, y: 3 }, { x: 0, y: 0 }, { x: 10, y: 0 }), 5);
  assert.equal(distanceToSegment({ x: 1, y: 1 }, { x: 0, y: 0 }, { x: 0, y: 0 }), Math.SQRT2);
});

check("包围盒含笔触外扩", () => {
  const b = itemBounds(shape("rect", 100, 100, 200, 160));
  assert.deepEqual(b, { x1: 97, y1: 97, x2: 203, y2: 163 });
  const s = itemBounds(stroke([[10, 10], [30, 20]], 4));
  assert.deepEqual(s, { x1: 8, y1: 8, x2: 32, y2: 22 });
  const t = itemBounds(text(50, 60));
  assert.deepEqual(t, { x1: 50, y1: 60, x2: 110, y2: 90 });
  // 拖拽方向反过来也能规范化
  const flipped = itemBounds(shape("rect", 200, 160, 100, 100));
  assert.deepEqual(flipped, b);
});

/* 4. 命中 */
check("命中：图形按包围盒、线按线段、文字按框", () => {
  const rect = shape("rect", 100, 100, 200, 200);
  assert.equal(hitItem(rect, { x: 150, y: 150 }), true);
  assert.equal(hitItem(rect, { x: 300, y: 150 }), false);

  const line = shape("line", 0, 0, 100, 0);
  assert.equal(hitItem(line, { x: 50, y: 3 }), true);
  assert.equal(hitItem(line, { x: 50, y: 40 }), false, "线只认线段附近");

  const t = text(10, 10);
  assert.equal(hitItem(t, { x: 30, y: 20 }), true);
  assert.equal(hitItem(t, { x: 300, y: 20 }), false);
});

check("命中：笔画与擦除不可选中", () => {
  const s = stroke([[0, 0], [100, 0]]);
  assert.equal(hitItem(s, { x: 50, y: 2 }), true, "笔画本身可命中");
  assert.equal(isSelectable(s), false, "但不是可选对象");
  const erase: SketchItem = { id: "e", kind: "erase", points: [{ x: 0, y: 0 }], width: 10 };
  assert.equal(hitItem(erase, { x: 0, y: 0 }), false);
  assert.equal(isSelectable(shape("rect", 0, 0, 10, 10)), true);
  assert.equal(isSelectable(text(0, 0)), true);
});

check("命中测试取最上层", () => {
  const bottom = shape("rect", 0, 0, 100, 100);
  const top: SketchShape = { ...shape("rect", 0, 0, 100, 100), id: "sh2" };
  const hit = hitTest([bottom, top], { x: 50, y: 50 });
  assert.equal(hit?.id, "sh2");
  assert.equal(hitTest([bottom, top], { x: 500, y: 500 }), null);
});

/* 5. 变换 */
check("移动：笔画 / 图形 / 文字", () => {
  const movedStroke = translateItem(stroke([[0, 0], [10, 10]]), 5, -3);
  assert.ok(movedStroke.kind === "stroke");
  assert.deepEqual(movedStroke.points, [
    { x: 5, y: -3 },
    { x: 15, y: 7 },
  ]);

  const movedShape = translateItem(shape("rect", 0, 0, 10, 10), 20, 30);
  assert.deepEqual(
    [movedShape.x1, movedShape.y1, movedShape.x2, movedShape.y2],
    [20, 30, 30, 40],
  );

  const movedText = translateItem(text(10, 10), 5, 5);
  assert.equal(movedText.x, 15);
  assert.equal(movedText.y, 15);
  assert.equal(movedText.w, 60, "移动不改尺寸");
});

check("缩放：按包围盒映射，笔触跟随", () => {
  const from = { x1: 0, y1: 0, x2: 100, y2: 100 };
  const to = { x1: 0, y1: 0, x2: 200, y2: 200 };
  const scaled = scaleItem(shape("rect", 0, 0, 100, 100), from, to);
  assert.deepEqual([scaled.x1, scaled.y1, scaled.x2, scaled.y2], [0, 0, 200, 200]);
  assert.equal(scaled.width, 12, "放大 2 倍 → 粗细 ×√4 = ×2");

  const half = scaleItem(shape("rect", 0, 0, 100, 100), from, { x1: 0, y1: 0, x2: 50, y2: 50 });
  assert.equal(half.width, 3, "缩小一半 → 粗细 ×0.5");

  const scaledText = scaleItem(text(0, 0), from, to);
  assert.equal(scaledText.size, 48);
  assert.equal(scaledText.w, 120);
  assert.equal(scaledText.h, 60);

  const scaledStroke = scaleItem(stroke([[0, 0], [100, 100]]), from, to);
  assert.ok(scaledStroke.kind === "stroke");
  assert.deepEqual(scaledStroke.points, [
    { x: 0, y: 0 },
    { x: 200, y: 200 },
  ]);
});

check("改色：擦除笔画不受影响", () => {
  assert.equal(recolorItem(shape("rect", 0, 0, 1, 1), "#ff0000").color, "#ff0000");
  assert.equal(recolorItem(text(0, 0), "#00ff00").color, "#00ff00");
  const erase: SketchItem = { id: "e", kind: "erase", points: [], width: 8 };
  assert.equal("color" in recolorItem(erase, "#ff0000"), false);
});

/* 6. 手柄 */
check("手柄位置与拖拽缩放", () => {
  const box = { x1: 0, y1: 0, x2: 100, y2: 60 };
  assert.deepEqual(handlePoint(box, "nw"), { x: 0, y: 0 });
  assert.deepEqual(handlePoint(box, "se"), { x: 100, y: 60 });
  assert.deepEqual(handlePoint(box, "n"), { x: 50, y: 0 });
  assert.deepEqual(handlePoint(box, "w"), { x: 0, y: 30 });
  assert.equal(HANDLES.length, 8);

  // 拖右下角：左上不动
  const resized = resizeBox(box, "se", { x: 200, y: 120 });
  assert.deepEqual(resized, { x1: 0, y1: 0, x2: 200, y2: 120 });
  // 拖左上角：右下不动
  const resized2 = resizeBox(box, "nw", { x: -50, y: -20 });
  assert.deepEqual(resized2, { x1: -50, y1: -20, x2: 100, y2: 60 });
  // 拖过头也会规范化（不出现负宽高）
  const flipped = resizeBox(box, "e", { x: -40, y: 30 });
  assert.equal(flipped.x2 - flipped.x1, 40);
});

/* 7. 抽稀 */
check("笔画抽稀：去掉过密的点，首尾保留", () => {
  const dense = [
    { x: 0, y: 0 },
    { x: 0.2, y: 0 },
    { x: 0.4, y: 0 },
    { x: 10, y: 0 },
    { x: 10.2, y: 0 },
    { x: 20, y: 0 },
  ];
  const out = simplifyPoints(dense, 1.5);
  assert.deepEqual(out, [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 20, y: 0 },
  ]);
  assert.equal(simplifyPoints([{ x: 0, y: 0 }], 1.5).length, 1);
  assert.equal(simplifyPoints([{ x: 0, y: 0 }, { x: 5, y: 5 }], 1.5).length, 2);
});

/* 8. 常量与导出约定 */
check("调色板 / 粗细 / 导出底色", () => {
  assert.equal(SKETCH_COLORS.length, 13);
  assert.equal(SKETCH_COLORS[0], "#ffffff", "默认白色笔触（深色画布上可见）");
  assert.ok(SKETCH_WIDTH_MIN < SKETCH_WIDTH_DEFAULT && SKETCH_WIDTH_DEFAULT < SKETCH_WIDTH_MAX);
  assert.equal(textSizeForWidth(SKETCH_WIDTH_DEFAULT), 24);
  assert.equal(textSizeForWidth(SKETCH_WIDTH_MIN), 16, "字号有下限");
  assert.equal(SKETCH_EXPORT_BACKGROUND, "#ffffff", "导出白底");
});

console.log(results.join("\n"));
console.log(`\n${results.length - failed} 项通过 / ${failed} 项失败`);
if (failed > 0) process.exitCode = 1;
