/**
 * 节点生成历史（2026-12-09 用户要求）。
 *
 * - **再次生成不丢上一张**：每次生成的结果都记一条历史，工具栏「历史」里可以回看、左右切换、设为主图；
 * - **一次生成多张不再挤在一个节点里**（见 `runJob`）：节点只留第一张，其余每张落成一个独立图片节点；
 * - 老项目里的 `variants` / `viewIndex`（原来在工具栏里左右切换的那套）不再写，这里只负责把它们**读成**历史。
 *
 * 纯函数，不依赖 store（类型用 `import type`，避免和 `store/canvas` 形成运行时循环依赖）。
 */

import type { StudioNodeData } from "../store/canvas";

export interface NodeHistoryEntry {
  /** 内容寻址 hash */
  hash: string;
  mime: string;
  /** 生成时间（毫秒时间戳）；老数据没有就是 0，界面上如实显示「时间未知」 */
  ts: number;
  /** 展示用文件名（模型产物没有真实文件名，按「节点名-时间」生成） */
  name: string;
  /** 这次实际发出去的提示词（可选，仅供溯源） */
  prompt?: string;
  modelId?: string;
}

/** mime → 扩展名（只覆盖我们会产出的格式，认不出来就退回 png） */
export function extOfMime(mime: string | undefined): string {
  switch ((mime ?? "").toLowerCase()) {
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    case "image/svg+xml":
      return "svg";
    case "image/bmp":
      return "bmp";
    case "image/avif":
      return "avif";
    default:
      return "png";
  }
}

/** 展示用格式名（PNG / JPG / GIF …） */
export function formatLabelOfMime(mime: string | undefined): string {
  return extOfMime(mime).toUpperCase();
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** `2026-12-09 15:30:12`；`ts` 无效时返回 null（界面上显示「时间未知」） */
export function formatHistoryTime(ts: number): string | null {
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 文件名里不能出现的字符（跨平台）统一换成 `-` */
function safeNamePart(text: string): string {
  const cleaned = text.replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "图片";
}

/** 历史条目的文件名：`节点名-20261209-153012.png`（同一批多张时带 `-2` 之类的序号） */
export function historyFileName(
  title: string,
  ts: number,
  mime: string | undefined,
  index = 0,
): string {
  const d = Number.isFinite(ts) && ts > 0 ? new Date(ts) : null;
  const stamp = d
    ? `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
    : "未知时间";
  const suffix = index > 0 ? `-${index + 1}` : "";
  return `${safeNamePart(title)}-${stamp}${suffix}.${extOfMime(mime)}`;
}

/** 读到的历史：优先 `data.history`；老数据回落到 `variants` / 主图 */
export function historyOf(
  data: Pick<StudioNodeData, "history" | "variants" | "assetHash" | "mime" | "provenance"> | undefined,
  title = "图片",
): NodeHistoryEntry[] {
  if (!data) return [];
  if (Array.isArray(data.history) && data.history.length > 0) return data.history;

  // 老数据：多张产物（variants）或只有主图 —— 时间只能拿 provenance.ts 顶上，没有就是 0
  const legacyTs = typeof data.provenance?.ts === "number" ? data.provenance.ts : 0;
  const list = Array.isArray(data.variants) && data.variants.length > 0
    ? data.variants
    : data.assetHash
      ? [{ hash: data.assetHash, mime: data.mime ?? "image/png" }]
      : [];
  return list.map((v, i) => ({
    hash: v.hash,
    mime: v.mime ?? data.mime ?? "image/png",
    ts: legacyTs,
    name: historyFileName(title, legacyTs, v.mime ?? data.mime, list.length > 1 ? i : 0),
  }));
}

/** 每个节点最多留这么多条历史（再老的就丢掉：项目 JSON 会随历史线性膨胀） */
export const MAX_HISTORY_ENTRIES = 30;
/** 历史里记的提示词最多这么长（只用于溯源，完整提示词在节点 / provenance 里） */
export const MAX_HISTORY_PROMPT = 2_000;

/**
 * 追加一批新产物：内容完全相同的图（hash 一样）只留最早那条，避免历史里出现同一张图两次。
 * 最新的永远在数组末尾；超过 `MAX_HISTORY_ENTRIES` 从最老的开始丢。
 *
 * 2026-12-10：以前历史无上限、每条还带完整提示词 —— 一个反复「再次生成」的节点
 * 能把项目 JSON 撑到几 MB（每次保存都要序列化一遍）。
 */
export function appendHistory(
  prev: NodeHistoryEntry[],
  next: NodeHistoryEntry[],
): NodeHistoryEntry[] {
  const out = [...prev];
  const seen = new Set(out.map((e) => e.hash));
  for (const entry of next) {
    if (!entry.hash || seen.has(entry.hash)) continue;
    seen.add(entry.hash);
    out.push(
      entry.prompt && entry.prompt.length > MAX_HISTORY_PROMPT
        ? { ...entry, prompt: `${entry.prompt.slice(0, MAX_HISTORY_PROMPT)}…（已截断）` }
        : entry,
    );
  }
  return out.length > MAX_HISTORY_ENTRIES ? out.slice(out.length - MAX_HISTORY_ENTRIES) : out;
}

/** 载入项目时清洗历史：坏条目直接丢掉；一个都不剩就返回 undefined（不写空数组） */
export function sanitizeHistory(value: unknown): NodeHistoryEntry[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: NodeHistoryEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.hash !== "string" || rec.hash === "") continue;
    out.push({
      hash: rec.hash,
      mime: typeof rec.mime === "string" && rec.mime ? rec.mime : "image/png",
      ts: typeof rec.ts === "number" && Number.isFinite(rec.ts) && rec.ts > 0 ? rec.ts : 0,
      name: typeof rec.name === "string" && rec.name ? rec.name : "",
      ...(typeof rec.prompt === "string" ? { prompt: rec.prompt } : {}),
      ...(typeof rec.modelId === "string" ? { modelId: rec.modelId } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}
