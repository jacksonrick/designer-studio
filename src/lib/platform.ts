/**
 * 平台判断与快捷键文案（2026-12-09 Windows 适配）。
 *
 * 画布的撤销 / 重做本来就同时监听 `metaKey` 与 `ctrlKey`，但界面上的提示原来写死 `⌘Z`，
 * Windows 用户看到的是 macOS 的键位。这里统一出「当前平台的写法」：
 * - macOS：`⌘Z` / `⌘⇧Z`
 * - Windows / 其它：`Ctrl+Z` / `Ctrl+Shift+Z`
 */

/** 当前是不是 macOS（WebView 里 `navigator.platform` 最稳，退化到 UA） */
export function isMac(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform = navigator.platform ?? "";
  if (platform) return /mac|iphone|ipad/i.test(platform);
  return /mac os x/i.test(navigator.userAgent ?? "");
}

/** 修饰键文案：macOS `⌘`，其它 `Ctrl` */
export const MOD_KEY = isMac() ? "⌘" : "Ctrl";

/** 组合快捷键文案：`shortcut("Z")` → `⌘Z` / `Ctrl+Z`；`shortcut("Z", "shift")` → `⌘⇧Z` / `Ctrl+Shift+Z` */
export function shortcut(...keys: string[]): string {
  const parts = keys.map((k) => (k.toLowerCase() === "shift" ? (isMac() ? "⇧" : "Shift") : k.toUpperCase()));
  return isMac() ? `${MOD_KEY}${parts.join("")}` : [MOD_KEY, ...parts].join("+");
}
