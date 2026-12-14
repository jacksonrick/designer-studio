/**
 * 用户技能包（磁盘上的 `skills/<id>/{skill.yaml, SKILL.md, preview.*}`）。
 *
 * - 内置包在代码侧注册（`builtinSkills.ts`），这里是**用户自建 / 导入**的那部分；
 * - 列表由 Rust 侧解析 YAML 后返回 JSON，这里只做归一化与缓存；
 * - 预览图不随列表返回（17 张 base64 太重）：列表只给 `has_preview`，真正要显示时按需拉取。
 */

import { create } from "zustand";
import { ipc, isDesktop } from "../lib/ipc";
import type { SkillSpec } from "../providers/types";
import { legacySkillMarkdown, normalizeSkillSpec } from "./skillYaml";
import { builtinSkillMarkdown } from "./builtinSkills";

export interface UserSkill {
  spec: SkillSpec;
  /** `SKILL.md` 内容（注入 Agent 系统提示） */
  markdown: string;
  hasPreview: boolean;
  /** 老格式（promptSpec / slots 写在 yaml 里，内容被合进 markdown 兜底） */
  legacy: boolean;
}

/** 保存时附带的预览图；`undefined` = 不动，`null` = 删除 */
export type PreviewInput = { bytesBase64: string; mime: string } | null | undefined;

interface UserSkillsState {
  items: UserSkill[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  load: () => Promise<void>;
  save: (id: string, yaml: string, markdown: string, preview?: PreviewInput) => Promise<void>;
  remove: (id: string) => Promise<void>;
  exportBundle: (id: string) => Promise<string>;
  importBundle: (bundle: string) => Promise<string>;
}

export const useUserSkillsStore = create<UserSkillsState>((set, get) => ({
  items: [],
  loaded: false,
  loading: false,
  error: null,

  load: async () => {
    if (!isDesktop()) {
      set({ loaded: true, items: [] });
      return;
    }
    set({ loading: true, error: null });
    try {
      const metas = await ipc.skillList();
      const items: UserSkill[] = [];
      for (const meta of metas) {
        const spec = normalizeSkillSpec(meta.spec);
        if (!spec) continue;
        let markdown = "";
        const legacy = hasLegacyFields(meta.spec);
        if (meta.has_markdown) {
          try {
            markdown = (await ipc.skillRead(meta.id)).markdown;
          } catch {
            markdown = "";
          }
        }
        // 老包把规范写在 yaml 里：只在内存里合进 SOP，不改用户磁盘
        const resolved = legacy ? legacySkillMarkdown(meta.spec, markdown) : markdown;
        items.push({
          spec,
          markdown: resolved,
          hasPreview: meta.has_preview,
          legacy: legacy && !markdown.trim(),
        });
      }
      set({ items, loaded: true, loading: false });
    } catch (e) {
      set({
        loaded: true,
        loading: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  },

  save: async (id, yaml, markdown, preview) => {
    await ipc.skillWrite(id, yaml, markdown, preview);
    // 预览换了（或删了）必须让缓存失效，否则卡片还显示旧图
    dropPreviewCache(id);
    await get().load();
  },

  remove: async (id) => {
    await ipc.skillDelete(id);
    dropPreviewCache(id);
    await get().load();
  },

  exportBundle: async (id) => ipc.skillExport(id),

  importBundle: async (bundle) => {
    const meta = await ipc.skillImport(bundle);
    await get().load();
    return meta.id;
  },
}));

function hasLegacyFields(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (
    (typeof r.promptSpec === "string" && r.promptSpec.trim().length > 0) ||
    Array.isArray(r.slots) ||
    Array.isArray(r.negative) ||
    Array.isArray(r.never)
  );
}

/** 读某个用户技能包的 SKILL.md（带缓存） */
export async function loadSkillMarkdown(id: string): Promise<string> {
  if (!isDesktop()) return "";
  const file = await ipc.skillRead(id);
  return file.markdown;
}

/** 当前全部用户技能包声明（同步读缓存） */
export function userSkillSpecs(): SkillSpec[] {
  return useUserSkillsStore.getState().items.map((i) => i.spec);
}

/** 某个技能包的 SKILL.md：用户包优先，其次内置包（同步读缓存） */
export function userSkillMarkdown(id: string): string {
  return useUserSkillsStore.getState().items.find((i) => i.spec.id === id)?.markdown ?? "";
}

/**
 * 任意技能包的 `SKILL.md`（用户包覆盖内置包）。
 *
 * Agent 系统提示要用它把「怎么做、怎么问、怎么自检」带进去。
 */
export function skillMarkdownOf(id: string): string {
  return userSkillMarkdown(id) || builtinSkillMarkdown(id);
}

/* ============================================================
   预览图：按需加载 + 模块级缓存
   ============================================================ */

const previewCache = new Map<string, string>();

function dropPreviewCache(id: string): void {
  const url = previewCache.get(id);
  if (url) URL.revokeObjectURL(url);
  previewCache.delete(id);
}

/** 取用户技能包的预览图（objectURL）；没有预览 / 失败返回 null */
export async function loadUserSkillPreview(id: string): Promise<string | null> {
  const cached = previewCache.get(id);
  if (cached) return cached;
  if (!isDesktop()) return null;
  try {
    const file = await ipc.skillPreview(id);
    if (!file.bytes_base64) return null;
    const blob = base64ToBlob(file.bytes_base64, file.mime);
    const url = URL.createObjectURL(blob);
    previewCache.set(id, url);
    return url;
  } catch {
    return null;
  }
}

function base64ToBlob(base64: string, mime: string): Blob {
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: mime || "image/webp" });
}
