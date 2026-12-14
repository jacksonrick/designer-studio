/**
 * 设置与外壳状态。
 *
 * 模型与密钥统一收纳在「设置」模块（PRD §11）；本 store 只放壳层状态，
 * 密钥相关状态在 Rust 侧，前端只拿 has_key 与掩码。
 */

import { create } from "zustand";
import { SETTING_KEYS, saveSetting } from "../lib/ipc";
import { isLocalModel } from "../models/catalog";

export type NavKey = "projects" | "canvas" | "skills" | "assets" | "toolbox" | "settings";

export type ThemeMode = "dark" | "light" | "system";

export const NAV_ITEMS: { key: NavKey; label: string }[] = [
  { key: "projects", label: "我的项目" },
  { key: "canvas", label: "画布" },
  { key: "skills", label: "技能" },
  { key: "assets", label: "素材库" },
  { key: "toolbox", label: "工具箱" },
  { key: "settings", label: "设置" },
];

function resolveTheme(mode: ThemeMode): "dark" | "light" {
  if (mode !== "system") return mode;
  const prefersDark =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  return prefersDark ? "dark" : "light";
}

export function applyTheme(mode: ThemeMode): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = resolveTheme(mode);
}

export interface SettingsState {
  theme: ThemeMode;
  activeNav: NavKey;
  /**
   * 「设置 → 默认模型」的**图像默认模型**（catalog id）。
   * 所有用到图像模型的地方（节点参数面板、Agent、runJob 兜底）首次都先选它。
   */
  defaultImageModelId: string | null;
  /** 「设置 → 默认模型」的 **LLM 默认模型**（catalog id）；Agent 与提示词节点首次都先选它 */
  defaultLlmModelId: string | null;
  /** 画布左键行为：move = 拖节点 / 框选；hand = 抓手平移 */
  panMode: "move" | "hand";
  /**
   * 默认下载目录（绝对路径）。
   * 画布「下载原图」、素材库下载、工具箱输出的保存位置。默认为系统下载目录。
   */
  downloadDir: string | null;

  setTheme: (mode: ThemeMode) => void;
  setActiveNav: (key: NavKey) => void;
  setDefaultImageModelId: (id: string | null) => void;
  setDefaultLlmModelId: (id: string | null) => void;
  setPanMode: (mode: "move" | "hand") => void;
  setDownloadDir: (dir: string | null) => void;
  /** 用后端持久化的设置覆盖当前值（启动时调用） */
  hydrate: (values: Record<string, string>) => void;
}

export const useSettingsStore = create<SettingsState>((set) => ({
  theme: "dark",
  activeNav: "projects",
  defaultImageModelId: null,
  defaultLlmModelId: null,
  panMode: "move",
  downloadDir: null,

  setTheme: (mode) => {
    applyTheme(mode);
    set({ theme: mode });
    void saveSetting(SETTING_KEYS.theme, mode);
  },
  setActiveNav: (key) => set({ activeNav: key }),
  setDefaultImageModelId: (id) => {
    set({ defaultImageModelId: id });
    void saveSetting(SETTING_KEYS.defaultImageModel, id ?? "");
  },
  setDefaultLlmModelId: (id) => {
    set({ defaultLlmModelId: id });
    void saveSetting(SETTING_KEYS.defaultLlmModel, id ?? "");
  },
  setPanMode: (mode) => set({ panMode: mode }),
  setDownloadDir: (dir) => {
    const value = dir?.trim() || null;
    set({ downloadDir: value });
    void saveSetting(SETTING_KEYS.downloadDir, value ?? "");
  },

  hydrate: (values) => {
    const theme = values[SETTING_KEYS.theme];
    if (theme === "dark" || theme === "light" || theme === "system") {
      applyTheme(theme);
      set({ theme });
    }
    const image = values[SETTING_KEYS.defaultImageModel];
    if (typeof image === "string") set({ defaultImageModelId: image || null });
    const llm = values[SETTING_KEYS.defaultLlmModel];
    if (typeof llm === "string") set({ defaultLlmModelId: llm || null });
    const dir = values[SETTING_KEYS.downloadDir];
    if (typeof dir === "string") set({ downloadDir: dir.trim() || null });
  },
}));

/**
 * 实际可用的「图像默认模型」：本地模型（消除 / 抠图 / 超分 / OCR 等图像处理算法）不能当默认模型，
 * 之前误选成本地模型时按「自动」处理。
 */
export function cloudDefaultImageModelId(): string | null {
  const id = useSettingsStore.getState().defaultImageModelId;
  if (!id) return null;
  return isLocalModel(id) ? null : id;
}
