/**
 * 内置技能包（仓库根目录 `skills/<id>/{skill.yaml, SKILL.md}`）。
 *
 * 为什么不是 TS 常量：技能包是**内容**，不是代码 —— 一个目录一个包，改规范不用改 TS，
 * 用户也能把自己的包按同样结构放进数据目录（`~/.design-studio/skills/`）。
 *
 * 加载时机：**软件启动一次**（`bootstrapProviders` 之前）。Vite 用 `import.meta.glob`
 * 把文件原文打进包里（eager），这里只做 YAML → SkillSpec 的解析。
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
}

/** id → 文件原文 */
export interface PackFiles {
  yaml: Record<string, string>;
  markdown: Record<string, string>;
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

function idOf(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 2] ?? "";
}

/** `skills/*` 原文（启动时调用一次；测试可以自己塞文件进来） */
export function builtinPackFiles(): PackFiles {
  const yaml: Record<string, string> = {};
  const markdown: Record<string, string> = {};
  for (const [path, text] of Object.entries(yamlFiles)) yaml[idOf(path)] = text;
  for (const [path, text] of Object.entries(markdownFiles)) markdown[idOf(path)] = text;
  return { yaml, markdown };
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
      packs.push({ spec, markdown: files.markdown[id] ?? "" });
    } catch (e) {
      errors.push(`${id}：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // 固定展示顺序（技能包列表、@ 候选都按这个来）：常见场景在前，
  // 不按字母排 —— 目录名是英文，排出来用户找不到「电商主图」。
  const ORDER = [
    "taobao-main-image",
    "product-scene-mockup",
    "marketing-key-visual",
    "brand-identity-board",
    "style-transfer-series",
  ];
  const rank = (id: string) => {
    const at = ORDER.indexOf(id);
    return at < 0 ? ORDER.length : at;
  };
  packs.sort((a, b) => rank(a.spec.id) - rank(b.spec.id) || a.spec.id.localeCompare(b.spec.id));
  return { packs, errors };
}
