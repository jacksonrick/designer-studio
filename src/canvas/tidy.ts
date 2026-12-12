/**
 * 整理画布：按连线关系把节点自动排成从左到右的列。
 *
 * 规则：
 * - 有入边的节点排在它的来源之后（最长路径分层，避免环导致死循环）；
 * - 同一层的节点从上到下排开，层内顺序保持稳定（按原来的 y，再按 id）；
 * - 没连线的孤立节点排在最后；
 * - 纯函数：只返回每个节点的新位置，不改 store。
 */

import type { StudioEdge, StudioNode } from "../store/canvas";
import { NODE_DEFAULT_HEIGHT, NODE_DEFAULT_WIDTH } from "../store/canvas";

export const TIDY_GAP_X = 96;
export const TIDY_GAP_Y = 48;

export interface TidyResult {
  positions: Record<string, { x: number; y: number }>;
  /** 排了多少列 */
  columns: number;
}

function sizeOf(node: StudioNode): { w: number; h: number } {
  return {
    w: node.measured?.width ?? NODE_DEFAULT_WIDTH,
    h: node.measured?.height ?? NODE_DEFAULT_HEIGHT,
  };
}

/** 每个节点的层级：有入边 = max(来源层级) + 1；环上节点按 0 处理 */
function computeDepth(nodes: StudioNode[], edges: StudioEdge[]): Map<string, number> {
  const ids = new Set(nodes.map((n) => n.id));
  const incoming = new Map<string, string[]>();
  for (const n of nodes) incoming.set(n.id, []);
  for (const e of edges) {
    if (!ids.has(e.source) || !ids.has(e.target)) continue;
    if (e.source === e.target) continue;
    incoming.get(e.target)!.push(e.source);
  }

  const depth = new Map<string, number>();
  const visiting = new Set<string>();

  function resolve(id: string): number {
    const known = depth.get(id);
    if (known !== undefined) return known;
    // 环：直接当 0，避免无限递归
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let d = 0;
    for (const src of incoming.get(id) ?? []) {
      d = Math.max(d, resolve(src) + 1);
    }
    visiting.delete(id);
    depth.set(id, d);
    return d;
  }

  for (const n of nodes) resolve(n.id);
  return depth;
}

export function tidyLayout(nodes: StudioNode[], edges: StudioEdge[]): TidyResult {
  if (nodes.length === 0) return { positions: {}, columns: 0 };

  const depth = computeDepth(nodes, edges);
  const maxDepth = Math.max(...depth.values());
  // 连线上的节点按层级排；孤立节点整体放到最后一级
  const connected = new Set<string>();
  for (const e of edges) {
    connected.add(e.source);
    connected.add(e.target);
  }
  const orphanDepth = maxDepth + 1;

  const columns = new Map<number, StudioNode[]>();
  for (const node of nodes) {
    const d = connected.has(node.id) ? (depth.get(node.id) ?? 0) : orphanDepth;
    const list = columns.get(d);
    if (list) list.push(node);
    else columns.set(d, [node]);
  }

  const order = [...columns.keys()].sort((a, b) => a - b);
  const positions: Record<string, { x: number; y: number }> = {};

  let x = 0;
  for (const d of order) {
    const list = columns.get(d)!;
    // 层内保持原有上下顺序，避免整理后节点上下乱跳
    list.sort((a, b) => a.position.y - b.position.y || a.id.localeCompare(b.id));
    const width = Math.max(...list.map((n) => sizeOf(n).w));

    let y = 0;
    for (const node of list) {
      positions[node.id] = { x, y };
      y += sizeOf(node).h + TIDY_GAP_Y;
    }
    x += width + TIDY_GAP_X;
  }

  return { positions, columns: order.length };
}
