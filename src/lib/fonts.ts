/**
 * 本地字体（图层文字 / 本地改文字换字体用）。
 *
 * - 枚举：WKWebView 没有 `window.queryLocalFonts()`（Chromium 独占），必须走 Rust 的 `fonts_list`；
 *   `pnpm dev:web`（无 Tauri IPC）下拿不到就返回空列表，UI 退回到系统字体栈并如实标注「近似」。
 * - 导入：**不做界面导入**（2026-12-08 用户要求）——把字体文件放到 `~/.design-studio/fonts/` 下，
 *   重启软件后 Rust 侧枚举时自动带上（面板上有 tooltip 说明）。
 * - 匹配：把 OCR 给的 `similar_font_family`（如「思源黑体」「Arial」）与本机族名做归一化模糊匹配。
 */

import { create } from "zustand";
import { ipc, isDesktop, type FontFamily } from "./ipc";
import { setFontFamilyResolver } from "./textLayout";

export type { FontFamily };

interface FontsState {
  families: FontFamily[];
  /** 是否已经尝试过加载（失败也算，避免每次打开面板都重试） */
  loaded: boolean;
  loading: boolean;
  /**
   * 族名 → **WebView 里是不是真的能画**（`undefined` = 还没测过）。
   *
   * 2026-12-12 实测：macOS「按需下载」字体（楷体 / 华文仿宋 / 报隶 / 兰亭黑…）文件在
   * `/System/Library/AssetsV2/...`，但没注册进系统字体数据库，WKWebView 的 Canvas 与 DOM
   * **都画不出来**（像素级验证）。所以「在不在 Rust 列表里」≠「能不能用」，必须单独记一份可用性。
   */
  availability: Record<string, boolean>;
  /** 正在把字体字节喂给 WebView 的族名（面板显示「正在加载字体…」） */
  loadingFamilies: Record<string, boolean>;
  refresh: () => Promise<void>;
  /**
   * 让某个族在 WebView 里真的能画：系统认就跳过；否则向 Rust 要字体文件字节，用 `FontFace` 注册。
   * 结果写进 `availability`（失败也记，避免反复拉几十 MB 的文件）。
   */
  ensureFamily: (family: string) => Promise<boolean>;
}

/** 归一化：去空格 / 连字符 / 大小写 / 常见后缀，便于「思源黑体」「Source Han Sans」这类近似名对齐 */
function normalize(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\s\-_·・.]+/g, "")
    .replace(/(regular|bold|medium|light|black|heavy|thin|extrabold|semibold|italic|oblique|roman|mt|ms|std|pro)$/g, "")
    .trim();
}

/** 同一个族同时只加载一次（几十 MB 的字体文件，别并发拉好几遍） */
const inflight = new Map<string, Promise<boolean>>();

/**
 * 已经喂进 WebView 的 face（按最近使用排序）。
 *
 * 一个按需下载的字体文件动辄几十到上百 MB（实测 Kaiti.ttc 106MB），全留着会把内存撑爆，
 * 所以只保留最近用到的几个，超出就 `document.fonts.delete` 掉最久没用的（下次选中会重新加载）。
 */
const MAX_LOADED_FACES = 3;
const loadedFaces = new Map<string, FontFace>();

/** 记一个 face；超出上限就淘汰最久没用的，并把它从「可用」里清掉（下次用会重新加载） */
function rememberFace(family: string, face: FontFace): void {
  loadedFaces.delete(family);
  loadedFaces.set(family, face);
  while (loadedFaces.size > MAX_LOADED_FACES) {
    const oldest = loadedFaces.keys().next().value as string | undefined;
    if (!oldest) break;
    const victim = loadedFaces.get(oldest);
    loadedFaces.delete(oldest);
    try {
      if (victim) document.fonts.delete(victim);
    } catch {
      // 删不掉就算了（只是多占点内存）
    }
    useFontsStore.setState((s) => {
      if (!(oldest in s.availability)) return s;
      const availability = { ...s.availability };
      delete availability[oldest];
      return { availability };
    });
  }
}

/** 把字体文件字节注册进 WebView（系统字体数据库不认的「按需下载」字体走这里） */
async function registerFontBytes(family: string, data: ArrayBuffer): Promise<void> {
  if (typeof FontFace === "undefined" || typeof document === "undefined" || !document.fonts) {
    throw new Error("当前环境不支持 FontFace");
  }
  let face: FontFace;
  try {
    // 一个族只喂一个 face：字重声明成全区间，粗体由系统合成（否则只认 400）
    face = new FontFace(family, data, { weight: "100 900", style: "normal" });
  } catch {
    face = new FontFace(family, data);
  }
  await face.load();
  document.fonts.add(face);
  rememberFace(family, face);
}

/** 向 Rust 要字体文件字节并注册；失败一律返回 false（调用方如实提示） */
async function loadFamilyIntoWebView(family: string): Promise<boolean> {
  if (!isDesktop()) return false;
  const raw = await ipc.fontsFaceBytes(family);
  const buffer = raw instanceof ArrayBuffer ? raw : new Uint8Array(raw).buffer;
  await registerFontBytes(family, buffer);
  return isFontAvailable(family);
}

export const useFontsStore = create<FontsState>((set, get) => ({
  families: [],
  loaded: false,
  loading: false,
  availability: {},
  loadingFamilies: {},
  refresh: async () => {
    if (get().loading) return;
    set({ loading: true });
    try {
      if (!isDesktop()) {
        set({ families: [], loaded: true, loading: false, availability: {} });
        return;
      }
      const families = await ipc.fontsList();
      // 重新枚举后可用性要重测（用户可能刚装 / 启用了字体）
      set({ families, loaded: true, loading: false, availability: {} });
    } catch {
      // 读不到就当没有：UI 会退回系统字体栈
      set({ families: [], loaded: true, loading: false, availability: {} });
    }
  },
  ensureFamily: async (family) => {
    const name = family.trim();
    if (!name) return false;
    const known = get().availability[name];
    if (known !== undefined) return known;
    const running = inflight.get(name);
    if (running) return running;

    const task = (async () => {
      set((s) => ({ loadingFamilies: { ...s.loadingFamilies, [name]: true } }));
      let ok = false;
      try {
        // 系统已经认得（PingFang / Songti…）就不用白拉一遍文件
        ok = isFontAvailable(name) || (await loadFamilyIntoWebView(name));
      } catch {
        ok = false;
      }
      set((s) => {
        const loadingFamilies = { ...s.loadingFamilies };
        delete loadingFamilies[name];
        return { availability: { ...s.availability, [name]: ok }, loadingFamilies };
      });
      inflight.delete(name);
      return ok;
    })();
    inflight.set(name, task);
    return task;
  },
}));

/**
 * 绘制前把这一批族名都准备好（系统认得 → 立即返回；不认得 → 拉字节注册）。
 *
 * **预览与出图都必须在画之前 await 它**，否则会出现「预览是 A 字体、出图是 B 字体」——
 * 字体没注册时 WebKit 会悄悄回退，而且回退结果两边可能不一致。
 */
export async function prepareFamilies(names: ReadonlyArray<string | undefined>): Promise<void> {
  const targets = new Set<string>();
  for (const raw of names) {
    const name = (raw ?? "").trim();
    if (!name) continue;
    targets.add(name);
    const resolved = resolveRenderFamily(name);
    if (resolved) targets.add(resolved);
  }
  if (targets.size === 0) return;
  await Promise.all([...targets].map((name) => useFontsStore.getState().ensureFamily(name)));
}

/** 所有可选族名（系统字体 + `~/.design-studio/fonts` 里的），按名称排序 —— 值是**渲染用族名** */
export function fontFamilyNames(families: FontFamily[]): string[] {
  return [...new Set(families.map((f) => f.family))].sort((a, b) =>
    fontLabel(a, families).localeCompare(fontLabel(b, families), "zh-Hans-CN"),
  );
}

/**
 * 匹配不上时的**兜底渲染字体**（按平台选一个本机一定有的中文黑体）。
 *
 * 2026-12-09 Windows 适配：原来写死 `"PingFang SC"`（macOS 专有），Windows / Linux 上解析不到会再悄悄回退一次。
 * - macOS：`PingFang SC`
 * - Windows：`Microsoft YaHei`（微软雅黑，Win 7+ 一定有）
 * - 其它（Linux）：`Noto Sans CJK SC`，再兜 `sans-serif`
 */
export function defaultRenderFamily(): string {
  const ua = typeof navigator === "undefined" ? "" : `${navigator.userAgent ?? ""} ${navigator.platform ?? ""}`;
  if (/win/i.test(ua)) return "Microsoft YaHei";
  if (/mac|iphone|ipad/i.test(ua)) return "PingFang SC";
  return "Noto Sans CJK SC";
}

/** 兼容旧引用：模块加载时按当前平台取一次（WebView 平台不会变） */
export const DEFAULT_RENDER_FAMILY = defaultRenderFamily();

/** CSS 通用字体关键字：原样透传，不参与本机匹配 */
const GENERIC_FAMILIES = new Set([
  "sans-serif",
  "serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-sans-serif",
  "ui-serif",
  "ui-monospace",
]);

/**
 * 把一个族名（用户选的 / OCR 给的近似名）解析成**本机真的能渲染**的族名。
 * - 本机枚举还没完成 → 返回 `undefined`（调用方保持原样，不擅自替换）
 * - 匹配到且 WebView 真能画（或还没测过） → 渲染族名
 * - 匹配到但**试过确实画不出来**（字节也拉不到）→ `DEFAULT_RENDER_FAMILY`
 *   （2026-12-12：以前匹配到就原样返回，提示写「已用默认中文字体」实际却是 WebKit 悄悄回退，
 *   提示与行为对不上；现在**真的换成默认字体**）
 * - 匹配不到 → `DEFAULT_RENDER_FAMILY`（绝不原样用未匹配的名字，否则会悄悄回退成黑体）
 */
export function resolveRenderFamily(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  if (GENERIC_FAMILIES.has(trimmed.toLowerCase())) return trimmed;
  const { families, loaded, availability } = useFontsStore.getState();
  if (!loaded) return undefined;
  const matched = matchFontFamily(trimmed, families);
  if (!matched) return DEFAULT_RENDER_FAMILY;
  return availability[matched] === false ? DEFAULT_RENDER_FAMILY : matched;
}

// 注入给 `lib/textLayout`：图层文字的 DOM 预览 / 合并导出 / 本地改文字三处同源
setFontFamilyResolver(resolveRenderFamily);

/** 下拉里显示的名字：中文名（`display`）优先，没有就用渲染族名 */
export function fontLabel(family: string, families: FontFamily[]): string {
  const found = families.find((f) => f.family === family);
  const display = found?.display?.trim();
  return display && display !== family ? `${display}（${family}）` : family;
}

/** 搜索用文本：中文名 + 渲染族名都能搜到（「楷体」「Kaiti SC」都算命中） */
export function fontSearchText(family: string, families: FontFamily[]): string {
  const found = families.find((f) => f.family === family);
  return `${family} ${found?.display ?? ""}`.toLowerCase();
}

/**
 * 这个族名在当前 WebView 里**能不能真的用上**（画出来是不是回退字体）。
 *
 * 做法：同一段文字分别量「该族 + 兜底」与「纯兜底」的宽度 —— 加进去以后宽度**变了**才说明真的用上了它；
 * 两种兜底（monospace / serif）各验一次，避免等宽字体被误判。
 * 用来如实提示「选中的字体本机不可用」，而不是默默画成黑体（2026-12-09 用户反馈）。
 */
export function isFontAvailable(family: string): boolean {
  if (typeof document === "undefined") return true;
  const name = family.trim();
  if (!name) return false;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return true;
  const sample = "字体可用性检测 ABC abc 0123";
  const width = (stack: string) => {
    ctx.font = `72px ${stack}`;
    return ctx.measureText(sample).width;
  };
  const quoted = /[",]/.test(name) ? name : `"${name}"`;
  const differs = (fallback: string) =>
    Math.abs(width(`${quoted}, ${fallback}`) - width(fallback)) > 0.5;
  return differs("monospace") || differs("serif");
}

/** 某个族装了哪些字重（读不到就只给常规两档） */
export function weightsOf(family: string, families: FontFamily[]): number[] {
  const found = families.find((f) => f.family === family);
  if (found && found.weights.length > 0) return found.weights;
  return [400, 700];
}

/**
 * 把 OCR 给的近似字体名匹配到本机字体族。
 *
 * 命中（精确 / 归一化 / 包含）返回族名；命中不了返回 `null` —— 调用方要如实告诉用户「近似」。
 */
export function matchFontFamily(similar: string | undefined, families: FontFamily[]): string | null {
  if (!similar) return null;
  const target = normalize(similar);
  if (!target) return null;
  // 精确：渲染族名或中文展示名
  for (const f of families) {
    if (normalize(f.family) === target) return f.family;
    if (f.display && normalize(f.display) === target) return f.family;
  }
  for (const f of families) {
    const candidate = normalize(f.family);
    const display = f.display ? normalize(f.display) : "";
    if (candidate && (candidate.includes(target) || target.includes(candidate))) return f.family;
    if (display && (display.includes(target) || target.includes(display))) return f.family;
  }
  return null;
}
