/**
 * Provider 装配入口。
 *
 * 新增 Provider 只需：实现契约 → 在此注册。不改任何调用方。
 */

import { registry } from "./registry";
import { StubModelProvider } from "./model/stubModelProvider";
import { PiModelProvider } from "./model/piModelProvider";
import { ImageModelProvider } from "./model/image";
import { BuiltinToolProvider } from "./tool/builtinToolProvider";
import { BuiltinSkillProvider } from "./skill/builtinSkillProvider";
import { builtinPackFiles, parsePacks } from "../skills/builtinPacks";
import { setBuiltinPacks } from "../skills/builtinSkills";

let bootstrapped = false;

export function bootstrapProviders(): void {
  if (bootstrapped) return;
  bootstrapped = true;

  // 内置技能包：仓库 skills/<id>/{skill.yaml,SKILL.md}，启动只读一次
  setBuiltinPacks(parsePacks(builtinPackFiles()).packs);

  registry.register(new StubModelProvider());
  registry.register(new PiModelProvider());
  registry.register(new ImageModelProvider());
  registry.register(new BuiltinToolProvider());
  registry.register(new BuiltinSkillProvider());
}

export { registry };
export * from "./types";
