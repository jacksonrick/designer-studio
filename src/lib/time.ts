/**
 * 时间显示（顶栏「最近保存」用）。
 *
 * 规则：刚刚 / N 分钟前 / 今天 HH:mm / MM-DD HH:mm。
 * 纯函数，无副作用，便于单测。
 */

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** 把时间戳格式化成「最近保存」文案；ts 为空时返回空串 */
export function formatSavedAt(ts: number | null | undefined, now = Date.now()): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  const date = new Date(ts);
  const diff = now - ts;
  if (diff < 0) return "刚刚";
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;

  const today = new Date(now);
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate();
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (sameDay) return `今天 ${hm}`;
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hm}`;
}
