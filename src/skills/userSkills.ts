/**
 * 用户技能包（磁盘上的 `skills/<id>/skill.yaml` + `SKILL.md`）。
 *
 * - 内置 5 个技能包仍在代码里（`builtinSkills.ts`），这里是**用户自建 / 导入**的那部分；
 * - 列表由 Rust 侧解析 YAML 后返回 JSON，这里只做归一化与缓存；
 * - 技能包 Provider 在读取时合并「内置 + 用户」，所以新增 / 删除后需要 `reload()`。
 */

import { create } from "zustand";
import { ipc, isDesktop } from "../lib/ipc";
import type { SkillSpec } from "../providers/types";
import { normalizeSkillSpec } from "./skillYaml";
import { builtinSkillMarkdown } from "./builtinSkills";

export interface UserSkill {
  spec: SkillSpec;
  /** `SKILL.md` 内容（注入 Agent 系统提示） */
  markdown: string;
}

interface UserSkillsState {
  items: UserSkill[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  load: () => Promise<void>;
  save: (id: string, yaml: string, markdown: string) => Promise<void>;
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
        // SKILL.md 必须在这里就读出来：它要进 Agent 的系统提示，
        // 而 `userSkillMarkdown()` 是同步读缓存的（以前永远返回空串，等于没生效）
        let markdown = "";
        if (meta.has_markdown) {
          try {
            markdown = (await ipc.skillRead(meta.id)).markdown;
          } catch {
            markdown = "";
          }
        }
        items.push({ spec, markdown });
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

  save: async (id, yaml, markdown) => {
    await ipc.skillWrite(id, yaml, markdown);
    await get().load();
  },

  remove: async (id) => {
    await ipc.skillDelete(id);
    await get().load();
  },

  exportBundle: async (id) => ipc.skillExport(id),

  importBundle: async (bundle) => {
    const meta = await ipc.skillImport(bundle);
    await get().load();
    return meta.id;
  },
}));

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
 * Agent 系统提示要用它把「怎么想、怎么问、怎么自检」带进去；
 * 以前只读用户包，内置包的 SKILL.md 等于白写。
 */
export function skillMarkdownOf(id: string): string {
  return userSkillMarkdown(id) || builtinSkillMarkdown(id);
}
