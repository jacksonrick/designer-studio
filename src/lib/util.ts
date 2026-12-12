/** 轻量 id 生成（骨架阶段用；正式版改用 Rust 侧 uuidv7） */
export function newId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  const time = Date.now().toString(36);
  return `${prefix}_${time}${rand}`;
}

/** 骨架阶段的内容寻址占位：真实实现走 Rust 侧 blake3 */
export function placeholderAssetHash(seed: string): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0") + Date.now().toString(16);
}

/** 费用预估展示（人民币）。0 也显示为 ¥0，不说「免费」——避免把「未设单价」误导成免费 */
export function formatCny(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "¥0";
  if (amount < 0.01) return `¥${amount.toFixed(4)}`;
  return `¥${amount.toFixed(2)}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("已取消", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new DOMException("已取消", "AbortError"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
