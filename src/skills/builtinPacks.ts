/**
 * 内置技能包（仓库根目录 `skills/<id>/{skill.yaml, SKILL.md, preview.*}`）。
 *
 * 为什么不是 TS 常量：技能包是**内容**，不是代码 —— 一个目录一个包，改 SOP 不用改 TS，
 * 用户也能把自己的包按同样结构放进数据目录（`~/.design-studio/skills/`）。
 *
 * 加载时机：**软件启动一次**。Vite 用 `import.meta.glob` 把文件原文打进包里（eager），
 * 这里只做 YAML → SkillSpec 的解析；预览图用 `?url` 拿到静态地址（没有就是 undefined，卡片走占位）。
 * `pnpm verify:*` 用 `--module commonjs` 编译，`import.meta` 不可用 —— 所以
 * **这个文件不许被 verify 脚本间接 import**（脚本自己用 fs 读同一批文件再 `setBuiltinPacks`）。
 */

import { parseYaml } from "../lib/miniYaml";
import { normalizeSkillSpec } from "./skillYaml";
import type { SkillSpec } from "../providers/types";

export interface SkillPack {
  spec: SkillSpec;
  /** `SKILL.md` 原文（进 Agent 系统提示） */
  markdown: string;
  /** 预览图地址（内置包由 Vite 静态托管；没有就不显示，卡片走占位底） */
  previewUrl?: string;
}

/** id → 文件原文 */
export interface PackFiles {
  yaml: Record<string, string>;
  markdown: Record<string, string>;
  preview?: Record<string, string>;
}

const yamlFiles = import.meta.glob("../../skills/*/skill.yaml", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const markdownFiles = import.meta.glob("../../skills/*/SKILL.md", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const previewFiles = import.meta.glob("../../skills/*/preview.{webp,png,jpg,jpeg}", {
  query: "?url",
  import: "default",
  eager: true,
}) as Record<string, string>;

function idOf(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 2] ?? "";
}

/** `skills/*` 原文（启动时调用一次；测试可以自己塞文件进来） */
export function builtinPackFiles(): PackFiles {
  const yaml: Record<string, string> = {};
  const markdown: Record<string, string> = {};
  const preview: Record<string, string> = {};
  for (const [path, text] of Object.entries(yamlFiles)) yaml[idOf(path)] = text;
  for (const [path, text] of Object.entries(markdownFiles)) markdown[idOf(path)] = text;
  for (const [path, url] of Object.entries(previewFiles)) preview[idOf(path)] = url;
  return { yaml, markdown, preview };
}

/**
 * 把原文解析成技能包。解析不了的包**跳过并记进 errors**（宁少不多）：
 * 内置包是内容文件，写错一个不应该让整个应用起不来。
 */
export function parsePacks(files: PackFiles): { packs: SkillPack[]; errors: string[] } {
  const packs: SkillPack[] = [];
  const errors: string[] = [];
  for (const [id, text] of Object.entries(files.yaml)) {
    try {
      const spec = normalizeSkillSpec(parseYaml(text));
      if (!spec) {
        errors.push(`${id}：缺少 id 或 name`);
        continue;
      }
      if (spec.id !== id) errors.push(`${id}：目录名与 id「${spec.id}」不一致，已按 id 归类`);
      packs.push({
        spec,
        markdown: files.markdown[id] ?? "",
        previewUrl: files.preview?.[id],
      });
    } catch (e) {
      errors.push(`${id}：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  packs.sort((a, b) => a.spec.category.localeCompare(b.spec.category, "zh") || a.spec.id.localeCompare(b.spec.id));
  return { packs, errors };
}
