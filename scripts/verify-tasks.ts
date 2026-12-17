/**
 * 节点任务模型纯逻辑验证（任务表 / 命名 / 连线规则 / 生成数量）。
 *
 * 不需要浏览器、Tauri 或密钥：全部是纯函数 + 画布 store 的内存状态。
 * 运行：pnpm verify:tasks
 */
import assert from "node:assert";
import {
  MAX_REFERENCE_INPUTS,
  NODE_TASKS,
  SKETCH_TASK_ID,
  nextTaskTitle,
  resolveTaskId,
  syncGenerateTasks,
  taskOf,
} from "../src/canvas/tasks";
import { BUILTIN_TOOLS, buildImageRequest } from "../src/providers/tool/builtinToolProvider";
import { useCanvasStore, sanitizeNodes } from "../src/store/canvas";
import { INPUT_ITEMS, createFreshNode, pickTask } from "../src/canvas/taskMenu";
import { usePainterStore } from "../src/canvas/painterStore";
import { useLayerEditorStore } from "../src/canvas/layerStore";
import { mergePosition } from "../src/canvas/layerMerge";
import { parseWxH } from "../src/canvas/layerSize";
import { appendHistory, MAX_HISTORY_ENTRIES, MAX_HISTORY_PROMPT } from "../src/canvas/history";
import { useSketchStore } from "../src/canvas/sketch/sketchStore";
import { useOutpaintStore } from "../src/canvas/outpaintStore";
import {
  clampOutpaint,
  EMPTY_FRAME,
  fitAspectFrame,
  isExpanded,
  moveOutpaintFrame,
  outpaintTargetSize,
  parseAspectRatio,
  resizeOutpaintFrame,
} from "../src/canvas/outpaint";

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

/* ---------- 任务表 ---------- */

test("新节点只能生图（文生图 / GIF / SVG）或手绘", () => {
  const fresh = NODE_TASKS.filter((t) => t.fresh).map((t) => t.toolId).sort();
  assert.deepEqual(fresh, ["generate", "gif", SKETCH_TASK_ID, "svg"].sort());
});

test("只有参考生图可以多对一", () => {
  const multi = NODE_TASKS.filter((t) => t.multiInput).map((t) => t.toolId);
  assert.deepEqual(multi, ["reference-generate"]);
});

test("任务名 = 节点名，按任务各自计数（扩图1、扩图2）", () => {
  const nodes = [
    { data: { toolId: "outpaint" } },
    { data: { toolId: "outpaint" } },
    { data: { toolId: "generate" } },
  ];
  assert.equal(nextTaskTitle("outpaint", nodes), "扩图3");
  assert.equal(nextTaskTitle("generate", nodes), "文生图2");
  assert.equal(nextTaskTitle("reference-generate", nodes), "参考生图1");
});

test("已下线的「组图」回落成文生图；认不出的 toolId 没有任务", () => {
  assert.equal(resolveTaskId("group-generate"), "generate");
  assert.equal(resolveTaskId(undefined), undefined);
  assert.equal(resolveTaskId("nope"), undefined);
  assert.equal(taskOf("generate")?.inputRole, "none");
  assert.equal(taskOf("outpaint")?.inputRole, "source");
});

/* ---------- 工具表与生成数量 ---------- */

test("工具表里已经没有「组图」", () => {
  assert.equal(BUILTIN_TOOLS.some((t) => t.id === "group-generate"), false);
});

test("生成数量进了工具请求：文生图 / 参考生图都带 n，并夹在 1–4（执行层并发发 N 个 n=1 请求）", () => {
  assert.equal(buildImageRequest("generate", { prompt: "猫", count: 4 }).params.n, 4);
  assert.equal(buildImageRequest("generate", { prompt: "猫", count: 9 }).params.n, 4);
  assert.equal(buildImageRequest("generate", { prompt: "猫" }).params.n, 1);
  const ref = buildImageRequest("reference-generate", {
    prompt: "猫",
    count: 2,
    references: ["h1", "h2"],
  });
  assert.equal(ref.params.n, 2);
  assert.deepEqual(ref.inputAssets, ["h1", "h2"]);
  assert.deepEqual(ref.roles, ["reference", "reference"]);
});

test("只有文生图 / 参考生图声明了生成数量", () => {
  const withCount = BUILTIN_TOOLS.filter((t) => t.inputs.some((f) => f.key === "count")).map(
    (t) => t.id,
  );
  assert.deepEqual(withCount.sort(), ["generate", "reference-generate"]);
});

/* ---------- 连线规则 ---------- */

function reset() {
  useCanvasStore.setState({ nodes: [], edges: [], past: [], future: [], dirty: false, notice: null });
}

function img(toolId: string | undefined, assetHash?: string): string {
  return useCanvasStore.getState().addImageNode({
    title: toolId ?? "导入",
    x: 0,
    y: 0,
    toolId,
    assetHash,
  });
}

test("编辑类任务（扩图）只接受一张输入图，第二条被拒并给出原因", () => {
  reset();
  const a = img(undefined, "ha");
  const b = img(undefined, "hb");
  const target = img("outpaint");
  const first = useCanvasStore.getState().connect(a, target);
  assert.equal(first.ok, true);
  const second = useCanvasStore.getState().connect(b, target);
  assert.equal(second.ok, false);
  assert.ok(second.reason && second.reason.includes("扩图"));
  assert.equal(useCanvasStore.getState().edges.length, 1);
  assert.equal(useCanvasStore.getState().edges[0]?.data?.relation, "source");
});

test("参考生图可以多对一，关系是参考图", () => {
  reset();
  const a = img(undefined, "ha");
  const b = img(undefined, "hb");
  const target = img("reference-generate");
  assert.equal(useCanvasStore.getState().connect(a, target).ok, true);
  assert.equal(useCanvasStore.getState().connect(b, target).ok, true);
  assert.equal(useCanvasStore.getState().edges.length, 2);
  assert.ok(useCanvasStore.getState().edges.every((e) => e.data?.relation === "reference"));
});

test("手绘 / SVG 节点仍然不接受图片输入（文生图节点接上图片会变成图生图，见后文）", () => {
  reset();
  const a = img(undefined, "ha");
  const sketch = img(SKETCH_TASK_ID);
  const svg = img("svg");
  assert.equal(useCanvasStore.getState().connect(a, sketch).ok, false);
  assert.equal(useCanvasStore.getState().connect(a, svg).ok, false);
  assert.equal(useCanvasStore.getState().edges.length, 0);
});

test("提示词节点连出去 = 供给提示词；图片连进提示词节点 = 参考图", () => {
  reset();
  const prompt = useCanvasStore.getState().addTextNode({ title: "提示词 1", x: 0, y: 0 });
  const gen = img("generate");
  assert.equal(useCanvasStore.getState().connect(prompt, gen).ok, true);
  assert.equal(useCanvasStore.getState().edges[0]?.data?.relation, "prompt");

  const src = img(undefined, "ha");
  assert.equal(useCanvasStore.getState().connect(src, prompt).ok, true);
  assert.equal(useCanvasStore.getState().edges[1]?.data?.relation, "reference");
});

test("重复连线幂等；自己连自己被拒", () => {
  reset();
  const a = img(undefined, "ha");
  const target = img("reference-generate");
  assert.equal(useCanvasStore.getState().connect(a, target).ok, true);
  const again = useCanvasStore.getState().connect(a, target);
  assert.equal(again.ok, true);
  assert.equal(again.existed, true);
  assert.equal(useCanvasStore.getState().edges.length, 1);
  assert.equal(useCanvasStore.getState().connect(a, a).ok, false);
});

test("导入的图片节点（没有任务）不能当连线目标", () => {
  reset();
  const a = img(undefined, "ha");
  const imported = img(undefined, "hb");
  const result = useCanvasStore.getState().connect(a, imported);
  assert.equal(result.ok, false);
});

/* ---------- 没有图片的节点不能连出（2026-12-09 用户要求） ---------- */

test("没有图片的节点不能连出：线拖到别的节点被拒并给出原因", () => {
  reset();
  const empty = img("generate"); // 空节点（还没出图）
  const target = img("reference-generate");
  const result = useCanvasStore.getState().connect(empty, target);
  assert.equal(result.ok, false);
  assert.ok(result.reason && result.reason.includes("还没有图片"), result.reason);
  assert.equal(useCanvasStore.getState().edges.length, 0);
  // 这次连线不能让目标节点的任务 / 名字变掉
  const node = useCanvasStore.getState().nodes.find((n) => n.id === target);
  assert.equal(node?.data.toolId, "reference-generate");
});

test("没有图片的节点不能连出：拖线菜单 / 快捷操作建不出任务节点", () => {
  reset();
  const empty = img(undefined); // 导入 / 空节点
  const id = pickTask({ sourceId: empty, sourceType: "image", toolId: "outpaint" });
  assert.equal(id, null, "不建任务节点");
  const { nodes, edges, notice } = useCanvasStore.getState();
  assert.equal(nodes.length, 1, "画布上只有原来那个空节点");
  assert.equal(edges.length, 0);
  assert.ok(notice && notice.includes("还没有图片"), String(notice));
  // 提示词节点也建不出来（它需要这张图当参考）
  assert.equal(pickTask({ sourceId: empty, sourceType: "image", toolId: "text" }), null);
});

test("出了图就能连出；提示词节点没有图但本来就允许连出", () => {
  reset();
  const a = img(undefined, "ha");
  const outpaint = img("outpaint");
  assert.equal(useCanvasStore.getState().connect(a, outpaint).ok, true);

  // 空节点出了图之后照常能连
  const b = img("generate");
  assert.equal(useCanvasStore.getState().connect(b, img("reference-generate")).ok, false);
  useCanvasStore.getState().updateNodeData(b, { assetHash: "hb", mime: "image/png" });
  const ref = img("reference-generate");
  assert.equal(useCanvasStore.getState().connect(b, ref).ok, true);

  // 提示词节点：没有画面，但连出去是「供给提示词」，不受这条规则限制
  const prompt = useCanvasStore.getState().addTextNode({ title: "提示词 1", x: 0, y: 0 });
  const gen = createFreshNode("generate", { x: 0, y: 0 });
  assert.equal(useCanvasStore.getState().connect(prompt, gen).ok, true);
});

/* ---------- 快捷操作 / 拖线菜单共用的落点逻辑 ---------- */

test("参考生图：从来源节点建任务节点并连成参考图", () => {
  reset();
  const src = img(undefined, "ha");
  const id = pickTask({ sourceId: src, sourceType: "image", toolId: "reference-generate" });
  assert.ok(id);
  const state = useCanvasStore.getState();
  const node = state.nodes.find((n) => n.id === id);
  assert.equal(node?.data.title, "参考生图1");
  assert.equal(node?.data.toolId, "reference-generate");
  assert.equal(state.edges[0]?.data?.relation, "reference");
  assert.equal(state.nodes.find((n) => n.id === id)?.selected, true);
});

test("局部编辑：只建节点并连线，不自动弹画笔（先在面板配参数）", () => {
  reset();
  const src = img(undefined, "ha");
  const id = pickTask({ sourceId: src, sourceType: "image", toolId: "inpaint" });
  assert.ok(id);
  // 2026-12-08 用户要求：先展示并配置节点面板参数，涂抹由面板上的按钮打开
  assert.equal(usePainterStore.getState().painting, null);
  const node = useCanvasStore.getState().nodes.find((n) => n.id === id);
  assert.equal(node?.data.title, "局部编辑1");
  assert.equal(node?.data.toolId, "inpaint");
  assert.equal(node?.selected, true);
  assert.equal(useCanvasStore.getState().edges[0]?.data?.relation, "source");
});

test("涂抹弹窗：画完点「完成」把蒙版写进任务节点（生成由面板发起）", () => {
  reset();
  const src = img(undefined, "ha");
  const id = pickTask({ sourceId: src, sourceType: "image", toolId: "inpaint" });
  assert.ok(id);
  // 面板上的「涂抹」按钮：打开画笔（在依赖图上画，结果写进任务节点）
  usePainterStore.getState().openPainter({
    nodeId: src,
    targetNodeId: id,
    toolId: "inpaint",
    kind: "mask",
  });
  const painting = usePainterStore.getState().painting;
  assert.equal(painting?.nodeId, src);
  assert.equal(painting?.targetNodeId, id);
  assert.equal(painting?.kind, "mask");
  // 「完成」= 写回 data.paint；这里直接模拟画笔写回的结果
  useCanvasStore.getState().updateNodeData(id, {
    paint: { kind: "mask", assetHash: "hmask", boxes: [{ x1: 1, y1: 2, x2: 30, y2: 40 }] },
  });
  usePainterStore.getState().closePainter();
  const node = useCanvasStore.getState().nodes.find((n) => n.id === id);
  assert.equal(node?.data.paint?.kind, "mask");
  assert.equal(node?.data.paint?.assetHash, "hmask");
  // 蒙版随项目持久化（载入消毒不会把它洗掉）
  const reloaded = sanitizeNodes(useCanvasStore.getState().nodes);
  assert.equal(reloaded.find((n) => n.id === id)?.data.paint?.assetHash, "hmask");
});

test("扩图：只建节点并连线，不自动弹窗；画幅由「调整」弹窗写", () => {
  reset();
  const src = img(undefined, "ha");
  const id = pickTask({ sourceId: src, sourceType: "image", toolId: "outpaint" });
  assert.ok(id);
  assert.equal(taskOf("outpaint")?.frame, true);
  assert.equal(useOutpaintStore.getState().adjusting, null);
  const node = useCanvasStore.getState().nodes.find((n) => n.id === id);
  assert.equal(node?.data.title, "扩图1");
  assert.equal(useCanvasStore.getState().edges[0]?.data?.relation, "source");

  // 面板上的「调整」按钮：打开弹窗（在依赖图上拖画框，结果写进任务节点）
  useOutpaintStore.getState().openOutpaint({ sourceNodeId: src, targetNodeId: id });
  const adjusting = useOutpaintStore.getState().adjusting;
  assert.equal(adjusting?.sourceNodeId, src);
  assert.equal(adjusting?.targetNodeId, id);
  useOutpaintStore.getState().closeOutpaint();
});

test("扩图画框：目标画幅 = 原图 + 四边外扩，吸附到常用比例", () => {
  // 1024×1024 向右扩 512 → 1536×1024 = 3:2
  assert.equal(outpaintTargetSize(1024, 1024, { l: 0, t: 0, r: 512, b: 0 }), "3:2");
  // 1024×1024 四边各扩 512 → 2048×2048 = 1:1
  assert.equal(outpaintTargetSize(1024, 1024, { l: 512, t: 512, r: 512, b: 512 }), "1:1");
  // 1024×1024 上下各扩 512 → 1024×2048 = 9:16
  assert.equal(outpaintTargetSize(1024, 1024, { l: 0, t: 512, r: 0, b: 512 }), "9:16");
  assert.equal(isExpanded(EMPTY_FRAME), false);
  assert.equal(isExpanded({ l: 0, t: 0, r: 8, b: 0 }), true);
  // 外扩有上限、且不能为负（拖出弹窗 / 拖回原图以内）
  assert.equal(clampOutpaint(-20, 200), 0);
  assert.equal(clampOutpaint(999, 200), 200);
  assert.equal(clampOutpaint(Number.NaN, 200), 0);
});

test("扩图快捷比例：居中比例框 + 同比例放大 + 整框拖动方向 + 拖角等比缩放", () => {
  assert.equal(parseAspectRatio("9:16"), 9 / 16);
  assert.equal(parseAspectRatio("坏值"), null);
  assert.equal(parseAspectRatio("0:1"), null);

  // 1024×1024 选 9:16：上下各扩 398 → 1024×1820，吸附回 9:16
  const tall = fitAspectFrame(1024, 1024, "9:16", 600, 600);
  assert.deepEqual(tall, { l: 0, t: 398, r: 0, b: 398 });
  assert.equal(outpaintTargetSize(1024, 1024, tall!), "9:16");

  // 1024×1024 选 16:9：左右均分外扩 → 吸附回 16:9
  const wide = fitAspectFrame(1024, 1024, "16:9", 600, 600);
  assert.equal(wide!.t + wide!.b, 0);
  assert.equal(wide!.l + wide!.r, Math.round((1024 * 16) / 9 - 1024));
  assert.equal(wide!.l, wide!.r);
  assert.equal(outpaintTargetSize(1024, 1024, wide!), "16:9");

  // 同比例（1:1 图点 1:1）：放大一圈，不能是空画框
  const same = fitAspectFrame(1024, 1024, "1:1", 400, 400);
  assert.ok(same && isExpanded(same));
  assert.equal(same!.l, same!.r);
  assert.equal(same!.t, same!.b);
  assert.ok(same!.l > 0 && same!.l <= 400);
  assert.equal(outpaintTargetSize(1024, 1024, same!), "1:1");

  // bounds 装不下 → null（弹窗据此缩小原图显示比例）
  assert.equal(fitAspectFrame(1024, 1024, "21:9", 50, 50), null);

  // 整框拖动：方向跟鼠标一致（往右拖 = 框往右 = 左边少扩、右边多扩）
  const totalX = wide!.l + wide!.r;
  const right = moveOutpaintFrame(wide!, 9999, 0, 800, 800);
  assert.equal(right.l, 0);
  assert.equal(right.r, totalX);
  const left = moveOutpaintFrame(wide!, -9999, 0, 800, 800);
  assert.equal(left.l, totalX);
  assert.equal(left.r, 0);
  // bounds 比单边外扩小时贴边，总外扩量不变
  const tight = moveOutpaintFrame(wide!, 9999, 0, 600, 600);
  assert.equal(tight.l, totalX - 600);
  assert.equal(tight.r, 600);
  assert.equal(tight.l + tight.r, totalX);
  // 纵向没有外扩：左右拖动不影响上下
  assert.deepEqual(moveOutpaintFrame(wide!, 0, 200, 600, 600), wide);

  // 拖角等比缩放：9:16 居中框（1024×1820）→ 右下角往右 100，左上固定、框变大仍 9:16
  const grown = resizeOutpaintFrame(tall!, "br", 100, 0, 1024, 1024, "9:16", 600, 600);
  assert.equal(grown.l, tall!.l);
  assert.equal(grown.t, tall!.t);
  assert.equal(grown.r, 100);
  const gw = 1024 + grown.l + grown.r;
  const gh = 1024 + grown.t + grown.b;
  assert.ok(Math.abs(gw / gh - 9 / 16) < 0.002, `拖角后比例仍应是 9:16（${gw}x${gh}）`);
  // 拖左上角往左上（dx 为负）= 变大；右下固定
  const grownTl = resizeOutpaintFrame(tall!, "tl", -100, 0, 1024, 1024, "9:16", 600, 600);
  assert.equal(grownTl.r, tall!.r);
  assert.equal(grownTl.b, tall!.b);
  assert.ok(grownTl.l > tall!.l);
  // 往里拖不能缩到包不住原图（下限 = 能包住原图的最小比例框）
  const shrunk = resizeOutpaintFrame(grown, "br", -9999, -9999, 1024, 1024, "9:16", 600, 600);
  assert.equal(shrunk.l, tall!.l);
  assert.equal(shrunk.t, tall!.t);
  assert.ok(shrunk.r <= 1 && shrunk.b <= 399);
  // 往外拖不能超过 bounds，且比例仍锁定
  const capped = resizeOutpaintFrame(tall!, "br", 9999, 9999, 1024, 1024, "9:16", 400, 400);
  assert.ok(capped.r <= 400 && capped.b <= 400);
  assert.equal(capped.b, 400);
});

test("图层文字分离：建任务节点并连成原图；「图层分离」入口已移除", () => {
  reset();
  const src = img(undefined, "ha");
  const id = pickTask({ sourceId: src, sourceType: "image", toolId: "layer-text-split" });
  assert.ok(id, "应当建出任务节点");
  const node = useCanvasStore.getState().nodes.find((n) => n.id === id);
  assert.equal(node?.data.toolId, "layer-text-split");
  assert.equal(node?.data.title, "图层文字分离1");
  const edge = useCanvasStore.getState().edges.find((e) => e.target === id);
  assert.equal(edge?.data?.relation, "source");
  // 「图层分离」不再出现在拖线菜单里（2026-12-08 用户要求）
  assert.equal(INPUT_ITEMS.some((item) => item.toolId === "layer-split"), false);
  assert.equal(INPUT_ITEMS.some((item) => item.toolId === "layer-text-split"), true);
  // 也不会再直接进沉浸模式
  assert.equal(useLayerEditorStore.getState().nodeId, null);
});

test("手绘：建节点并直接打开编辑器，不连图片输入", () => {
  reset();
  const src = img(undefined, "ha");
  const id = pickTask({ sourceId: src, sourceType: "image", toolId: SKETCH_TASK_ID });
  assert.ok(id);
  assert.equal(useSketchStore.getState().editing?.nodeId, id);
  assert.equal(useCanvasStore.getState().edges.length, 0);
  useSketchStore.setState({ editing: null });
});

test("从提示词节点建任务节点：连线是提示词供给", () => {
  reset();
  const prompt = useCanvasStore.getState().addTextNode({ title: "提示词 1", x: 0, y: 0 });
  const id = pickTask({ sourceId: prompt, sourceType: "text", toolId: "generate" });
  assert.ok(id);
  assert.equal(useCanvasStore.getState().edges[0]?.data?.relation, "prompt");
});

/* ---------- 图层合并结果的落点 ---------- */

test("合并结果固定在图层组右侧 50px、顶部齐平", () => {
  reset();
  const group = useCanvasStore.getState().addImageNode({ title: "图层组", x: 100, y: 200 });
  const node = useCanvasStore.getState().nodes.find((n) => n.id === group);
  assert.ok(node);
  const pos = mergePosition(node);
  // 未测量时按图层组卡片宽度 320 算
  assert.equal(pos.x, 100 + 320 + 50);
  assert.equal(pos.y, 200);
});

test("合并落点不做避让：右侧已有节点也照旧落在这里", () => {
  reset();
  const group = useCanvasStore.getState().addImageNode({ title: "图层组", x: 0, y: 0 });
  useCanvasStore.getState().addImageNode({ title: "挡住", x: 370, y: 0 });
  const node = useCanvasStore.getState().nodes.find((n) => n.id === group);
  assert.ok(node);
  const pos = mergePosition(node);
  assert.equal(pos.x, 370);
  assert.equal(pos.y, 0);
});

/* ---------- 右键菜单：空白处新建节点 ---------- */

test("右键新建：生图类节点落在鼠标位置、按任务计数、不连线并被选中", () => {
  reset();
  const a = createFreshNode("generate", { x: 320, y: 180 });
  const b = createFreshNode("gif", { x: 640, y: 180 });
  const c = createFreshNode("svg", { x: 960, y: 180 });
  const { nodes, edges } = useCanvasStore.getState();
  assert.equal(nodes.length, 3);
  assert.equal(edges.length, 0);
  const titles = nodes.map((n) => n.data.title);
  assert.deepEqual(titles, ["文生图1", "GIF 动图1", "SVG 矢量1"]);
  const pos = nodes.map((n) => n.position);
  assert.deepEqual(pos, [
    { x: 320, y: 180 },
    { x: 640, y: 180 },
    { x: 960, y: 180 },
  ]);
  // 每类任务各自计数
  const d = createFreshNode("generate", { x: 0, y: 0 });
  assert.equal(useCanvasStore.getState().nodes.find((n) => n.id === d)?.data.title, "文生图2");
  assert.ok(a && b && c);
});

test("右键新建提示词：type=text，标题「提示词 N」", () => {
  reset();
  const id = createFreshNode("text", { x: 40, y: 60 });
  const node = useCanvasStore.getState().nodes.find((n) => n.id === id);
  assert.equal(node?.type, "text");
  assert.equal(node?.data.title, "提示词 1");
  assert.deepEqual(node?.position, { x: 40, y: 60 });
});

test("右键新建手绘：建好直接进手绘编辑器", () => {
  reset();
  const id = createFreshNode(SKETCH_TASK_ID, { x: 10, y: 20 });
  assert.equal(useSketchStore.getState().editing?.nodeId, id);
  useSketchStore.setState({ editing: null });
});

/* ---------- 文生图 ↔ 图生图：接上图片引用就变图生图 ---------- */

test("文生图节点接上图片 → 变成图生图（任务 + 节点名一起换），边是参考关系", () => {
  reset();
  const a = img(undefined, "ha");
  const target = createFreshNode("generate", { x: 0, y: 0 });
  assert.equal(useCanvasStore.getState().nodes.find((n) => n.id === target)?.data.title, "文生图1");
  assert.equal(useCanvasStore.getState().connect(a, target).ok, true);

  const node = useCanvasStore.getState().nodes.find((n) => n.id === target);
  assert.equal(node?.data.toolId, "reference-generate");
  assert.equal(node?.data.title, "参考生图1");
  assert.equal(useCanvasStore.getState().edges[0]?.data?.relation, "reference");
});

test("变成图生图后可以多对一，第 11 张被拒", () => {
  reset();
  const target = img("generate");
  const sources = Array.from({ length: MAX_REFERENCE_INPUTS + 1 }, (_, i) => img(undefined, `h${i}`));
  sources.slice(0, MAX_REFERENCE_INPUTS).forEach((src) => {
    assert.equal(useCanvasStore.getState().connect(src, target).ok, true);
  });
  const over = useCanvasStore.getState().connect(sources[MAX_REFERENCE_INPUTS]!, target);
  assert.equal(over.ok, false);
  assert.ok(over.reason && over.reason.includes(String(MAX_REFERENCE_INPUTS)));
  assert.equal(useCanvasStore.getState().edges.length, MAX_REFERENCE_INPUTS);
});

test("图片入边全部断开 → 变回文生图", () => {
  reset();
  const a = img(undefined, "ha");
  const b = img(undefined, "hb");
  const target = createFreshNode("generate", { x: 0, y: 0 });
  useCanvasStore.getState().connect(a, target);
  useCanvasStore.getState().connect(b, target);
  const edges = useCanvasStore.getState().edges;
  useCanvasStore.getState().disconnect(edges[0]!.id);
  // 还剩一张：仍是图生图
  assert.equal(
    useCanvasStore.getState().nodes.find((n) => n.id === target)?.data.toolId,
    "reference-generate",
  );
  useCanvasStore.getState().disconnect(edges[1]!.id);
  const node = useCanvasStore.getState().nodes.find((n) => n.id === target);
  assert.equal(node?.data.toolId, "generate");
  assert.equal(node?.data.title, "文生图1");
});

test("删掉来源节点 → 目标变回文生图", () => {
  reset();
  const a = img(undefined, "ha");
  const target = createFreshNode("generate", { x: 0, y: 0 });
  useCanvasStore.getState().connect(a, target);
  useCanvasStore.getState().removeNodes([a]);
  const node = useCanvasStore.getState().nodes.find((n) => n.id === target);
  assert.equal(node?.data.toolId, "generate");
  assert.equal(useCanvasStore.getState().edges.length, 0);
});

test("提示词节点连到文生图节点：只是供给提示词，任务不变", () => {
  reset();
  const prompt = useCanvasStore.getState().addTextNode({ title: "提示词 1", x: 0, y: 0 });
  const target = createFreshNode("generate", { x: 0, y: 0 });
  assert.equal(useCanvasStore.getState().connect(prompt, target).ok, true);
  const node = useCanvasStore.getState().nodes.find((n) => n.id === target);
  assert.equal(node?.data.toolId, "generate");
  assert.equal(node?.data.title, "文生图1");
  assert.equal(useCanvasStore.getState().edges[0]?.data?.relation, "prompt");
});

test("SVG / 手绘仍然不接受图片输入", () => {
  reset();
  const a = img(undefined, "ha");
  for (const toolId of ["svg", SKETCH_TASK_ID]) {
    const target = img(toolId);
    const result = useCanvasStore.getState().connect(a, target);
    assert.equal(result.ok, false);
    assert.equal(useCanvasStore.getState().nodes.find((n) => n.id === target)?.data.toolId, toolId);
  }
  assert.equal(useCanvasStore.getState().edges.length, 0);
});

test("syncGenerateTasks：幂等、悬空边不算、只动生图节点", () => {
  const nodes = [
    { id: "a", type: "image", data: { toolId: "generate", title: "文生图1" } },
    { id: "b", type: "image", data: { toolId: "outpaint", title: "扩图1" } },
    { id: "t", type: "text", data: { title: "提示词 1" } },
  ];
  // 悬空边（来源节点不存在）不算引用
  const dangling = syncGenerateTasks(nodes, [{ source: "gone", target: "a" }]);
  assert.equal(dangling, nodes, "没有要改的就原样返回");
  // 提示词入边不算引用
  const withPrompt = syncGenerateTasks(nodes, [{ source: "t", target: "a", data: { relation: "prompt" } }]);
  assert.equal(withPrompt, nodes);
  // 真图片入边 → 变图生图；编辑类任务不动
  const synced = syncGenerateTasks(nodes, [
    { source: "b", target: "a", data: { relation: "reference" } },
  ]);
  assert.equal(synced[0]?.data.toolId, "reference-generate");
  assert.equal(synced[0]?.data.title, "参考生图1");
  assert.equal(synced[1]?.data.toolId, "outpaint");
  // 再跑一次是幂等的
  assert.equal(syncGenerateTasks(synced, [{ source: "b", target: "a" }]), synced);
});

test("图层组尺寸解析：`2048x1152` → [2048,1152]（不能用 4 元组的框解析去拆尺寸串）", () => {
  assert.deepEqual(parseWxH("2048x1152"), [2048, 1152]);
  assert.deepEqual(parseWxH(" 1024 × 768 "), [1024, 768]);
  assert.deepEqual(parseWxH("512*512"), [512, 512]);
  assert.equal(parseWxH("auto"), undefined);
  assert.equal(parseWxH(undefined), undefined);
  assert.equal(parseWxH("0x100"), undefined);
});

test("生成历史：同 hash 去重、最多 30 条、超长提示词截断（项目 JSON 不能随历史无限膨胀）", () => {
  const entry = (hash: string, prompt?: string) => ({ hash, mime: "image/png", ts: 1, name: hash, prompt });

  // 同 hash 只留最早那条
  const once = appendHistory([], [entry("a"), entry("a")]);
  assert.equal(once.length, 1);

  // 超过上限时丢最老的（最新的在末尾）
  const many = appendHistory([], Array.from({ length: 40 }, (_, i) => entry(`h${i}`)));
  assert.equal(many.length, MAX_HISTORY_ENTRIES);
  assert.equal(many[0]?.hash, "h10");
  assert.equal(many[many.length - 1]?.hash, "h39");

  // 超长提示词截断，短的原样保留
  const long = appendHistory([], [entry("p", "字".repeat(MAX_HISTORY_PROMPT + 50))]);
  assert.equal(long[0]?.prompt?.startsWith("字".repeat(20)), true);
  assert.equal(long[0]?.prompt?.endsWith("…（已截断）"), true);
  assert.equal(appendHistory([], [entry("q", "短的")])[0]?.prompt, "短的");
});

console.log(`\n${passed} 项通过 / ${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
