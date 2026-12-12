/**
 * 画布上「正在进行的一次生成」的取消表。
 *
 * 为什么要单独一张表：
 * - 生成动辄几十秒，用户必须能**停下来**（切模型、改提示词、发现参数错了）；
 * - `runJob` 是一次性 async 调用，界面上只有一个「生成中」的按钮，
 *   没有地方持有它的 `AbortController` —— 所以就按节点 id 挂在这里。
 *
 * 约定：
 * - 一个节点同时只允许一个任务：再次开始会把上一个 abort 掉（避免结果互相覆盖）；
 * - 任务结束（成功 / 失败 / 取消）都要 `end()`，否则表会一直占着这个节点。
 */

const active = new Map<string, AbortController>();

/** 开始一个任务：先把同一节点上遗留的任务取消掉 */
export function beginJob(nodeId: string): AbortController {
  active.get(nodeId)?.abort();
  const controller = new AbortController();
  active.set(nodeId, controller);
  return controller;
}

/** 任务收尾：只有「当前登记的仍是它」才清，避免把新任务踢掉 */
export function endJob(nodeId: string, controller: AbortController): void {
  if (active.get(nodeId) === controller) active.delete(nodeId);
}

/** 取消某节点上的任务；没有任务时返回 false（界面上可以据此保持原样） */
export function cancelJob(nodeId: string): boolean {
  const controller = active.get(nodeId);
  if (!controller) return false;
  controller.abort();
  return true;
}

/** 这个节点上是不是还有任务在跑（面板重挂后靠它判断，而不是只看节点 status） */
export function isJobActive(nodeId: string): boolean {
  return active.has(nodeId);
}
