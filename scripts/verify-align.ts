/**
 * 画布自动对齐的纯逻辑验证（store.onNodesChange + React Flow v13 的变更序列）。
 *
 * 重点覆盖「松开鼠标后节点回弹」这个回归：
 * React Flow 收尾时会用「按指针算出的未吸附位置」再发一次 position 变更（dragging=false），
 * 吸附必须在这帧保持住，否则对齐线贴合了、节点却弹开几个像素。
 *
 * 运行：pnpm verify:align
 */

import { NodeChangeset } from "@xyflow/react";
import { useCanvasStore, type StudioNode } from "../src/store/canvas";

let failed = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${name}${detail ? ` —— ${detail}` : ""}`);
  }
}

function node(id: string, x: number, y: number): StudioNode {
  return {
    id,
    type: "image",
    position: { x, y },
    data: {},
    measured: { width: 200, height: 200 },
  } as unknown as StudioNode;
}

function reset(): void {
  useCanvasStore.setState({
    nodes: [node("a", 0, 0), node("b", 400, 400)],
    viewport: { x: 0, y: 0, zoom: 1 },
    guides: [],
  });
}

/** 模拟 React Flow 的一帧：position 变更 + dragging 标记 */
function frame(id: string, x: number, y: number, dragging: boolean): void {
  const changes = new NodeChangeset<StudioNode>([
    { id, type: "position", position: { x, y }, dragging },
  ]);
  useCanvasStore.getState().onNodesChange(changes);
}

function posOf(id: string): { x: number; y: number } {
  const found = useCanvasStore.getState().nodes.find((n) => n.id === id);
  if (!found) throw new Error(`节点 ${id} 不存在`);
  return found.position;
}

console.log("拖动中吸附");
reset();
// b 往左拖到 x=3（与 a 的左边差 3px，在 6px 阈值内）→ 应吸附到 0
frame("b", 3, 400, true);
check("左对齐吸附到 x=0", posOf("b").x === 0, `实际 x=${posOf("b").x}`);
check("吸附时画出参考线", useCanvasStore.getState().guides.length > 0);

console.log("松开鼠标不弹回");
reset();
frame("b", 3, 400, true);
const snapped = { ...posOf("b") };
// React Flow 收尾：dragItem.position 是未吸附的指针位置，dragging=false
frame("b", 3, 400, false);
check("松开后保持吸附位置", posOf("b").x === snapped.x && posOf("b").y === snapped.y, `实际 ${JSON.stringify(posOf("b"))}`);
check("松开后清掉参考线", useCanvasStore.getState().guides.length === 0);

console.log("顶部对齐不弹回");
reset();
frame("b", 400, 2, true);
const topSnapped = { ...posOf("b") };
frame("b", 400, 2, false);
check("松开后保持顶部对齐", posOf("b").y === topSnapped.y && topSnapped.y === 0, `实际 y=${posOf("b").y}`);

console.log("未命中吸附时松手不动");
reset();
frame("b", 333, 777, true);
const free = { ...posOf("b") };
frame("b", 333, 777, false);
check("位置保持指针位置", posOf("b").x === free.x && posOf("b").y === free.y, `实际 ${JSON.stringify(posOf("b"))}`);

console.log("多选拖动松手都不弹回");
reset();
useCanvasStore.setState({ nodes: [node("a", 0, 0), node("b", 400, 400), node("c", 800, 800)] });
frame("b", 3, 400, true);
frame("c", 403, 800, true);
const bSnapped = { ...posOf("b") };
const cSnapped = { ...posOf("c") };
const end = new NodeChangeset<StudioNode>([
  { id: "b", type: "position", position: { x: 3, y: 400 }, dragging: false },
  { id: "c", type: "position", position: { x: 403, y: 800 }, dragging: false },
]);
useCanvasStore.getState().onNodesChange(end);
check("b 保持吸附", posOf("b").x === bSnapped.x && posOf("b").y === bSnapped.y);
check("c 保持吸附", posOf("c").x === cSnapped.x && posOf("c").y === cSnapped.y);

console.log("只选中 / 只量尺寸不产生改动");
reset();
const dirtyBefore = useCanvasStore.getState().dirty;
useCanvasStore.getState().onNodesChange(
  new NodeChangeset<StudioNode>([{ id: "a", type: "select", selected: true }]),
);
check("dirty 不被置位", useCanvasStore.getState().dirty === dirtyBefore);

if (failed > 0) {
  console.error(`\n${failed} 项未通过`);
  process.exit(1);
}
console.log("\n全部通过");
