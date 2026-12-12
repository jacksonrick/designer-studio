/**
 * 图层顺序（纯函数，无外部依赖，便于单测）。
 *
 * 合并时按 `zIndex` 升序绘制，所以「顺序」= `zIndex` 的相对大小。
 * 底图（`isBase`）永远在最底下，不参与排序。
 */

export interface OrderableLayer {
  id: string;
  zIndex: number;
  isBase: boolean;
}

export type LayerMove = "up" | "down" | "top" | "bottom";

/** 按当前 zIndex 排好序（底图固定在最前） */
export function sortedLayers<T extends OrderableLayer>(layers: T[]): T[] {
  return [...layers].sort((a, b) => {
    if (a.isBase !== b.isBase) return a.isBase ? -1 : 1;
    return a.zIndex - b.zIndex;
  });
}

/** 重新编号 zIndex（0..n-1），保证顺序稳定 */
function renumber<T extends OrderableLayer>(layers: T[]): T[] {
  return layers.map((layer, index) => ({ ...layer, zIndex: index }));
}

/** 可移动区间：底图之后 */
function movableRange<T extends OrderableLayer>(ordered: T[]): [number, number] | null {
  const first = ordered.findIndex((l) => !l.isBase);
  if (first < 0) return null;
  return [first, ordered.length - 1];
}

/**
 * 移动一个图层。返回新的图层数组（不修改入参）。
 *
 * - 底图不可移动，直接原样返回；
 * - 目标位置越界时夹到边界（等价于不动，同样原样返回原数组引用）。
 */
export function moveLayer<T extends OrderableLayer>(
  layers: T[],
  layerId: string,
  move: LayerMove,
): T[] {
  const ordered = sortedLayers(layers);
  const index = ordered.findIndex((l) => l.id === layerId);
  if (index < 0) return layers;
  if (ordered[index]!.isBase) return layers;

  const range = movableRange(ordered);
  if (!range) return layers;
  const [first, last] = range;

  let target = index;
  switch (move) {
    case "up":
      target = Math.min(last, index + 1);
      break;
    case "down":
      target = Math.max(first, index - 1);
      break;
    case "top":
      target = last;
      break;
    case "bottom":
      target = first;
      break;
  }
  if (target === index) return layers;

  const next = [...ordered];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved!);
  return renumber(next);
}

/** 某个图层在当前顺序里能否上移 / 下移（给 UI 置灰用） */
export function canMove<T extends OrderableLayer>(
  layers: T[],
  layerId: string,
  move: LayerMove,
): boolean {
  const ordered = sortedLayers(layers);
  const index = ordered.findIndex((l) => l.id === layerId);
  if (index < 0 || ordered[index]!.isBase) return false;
  const range = movableRange(ordered);
  if (!range) return false;
  const [first, last] = range;
  if (move === "up" || move === "top") return index < last;
  return index > first;
}
