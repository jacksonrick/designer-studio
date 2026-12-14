/**
 * 内置技能包（运行时注册表）。
 *
 * 数据来自仓库根目录 `skills/<id>/{skill.yaml, SKILL.md, preview.*}`：`builtinPacks.ts` 解析后
 * 通过 `setBuiltinPacks()` 注册进来，**启动只做一次**。
 *
 * 这里之所以不直接 import 文件原文：`pnpm verify:*` 用 `--module commonjs` 编译，
 * 而读原文那层（`import.meta.glob`）只能活在 Vite 里 —— 测试脚本用 fs 读同一批文件，
 * 再调同一个 setter，保证「验的就是真文件」。
 */

import type { SkillSpec } from "../providers/types";

export interface BuiltinPack {
  spec: SkillSpec;
  /** `SKILL.md` 原文 */
  markdown: string;
  /** 预览图地址（可选；没有走占位） */
  previewUrl?: string;
}

let packs: BuiltinPack[] = [];

/** 注册内置技能包（启动时由 `providers/index.ts` 调用；重复调用以最后一次为准） */
export function setBuiltinPacks(next: BuiltinPack[]): void {
  packs = [...next];
}

export function builtinPacks(): BuiltinPack[] {
  return packs;
}

export function builtinSkillSpecs(): SkillSpec[] {
  return packs.map((p) => p.spec);
}

export function builtinSkillMarkdown(id: string): string {
  return packs.find((p) => p.spec.id === id)?.markdown ?? "";
}

export function builtinSkillPreview(id: string): string | undefined {
  return packs.find((p) => p.spec.id === id)?.previewUrl;
}
