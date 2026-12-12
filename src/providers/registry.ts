/**
 * Provider 注册表。
 *
 * 职责：
 * - 注册 / 查找 Provider（按 kind + id）
 * - 汇总各 Provider 暴露的模型、工具、技能包
 * - 统一的能力解析（模型 ↔ 工具 / 技能包），门控逻辑只在这里走一次
 *
 * Provider 之间不得互相直接依赖；跨 Provider 的解析一律经由本注册表。
 */

import type { ImageModelSpec } from "../models/catalog";
import type { FeatureRequirement } from "../models/gating";
import { resolveModels, type ModelResolution } from "../models/gating";
import type {
  AnyProvider,
  LlmModelSpec,
  ModelProvider,
  ProviderKind,
  SkillProvider,
  SkillSpec,
  SlotValidationResult,
  SlotValue,
  ToolProvider,
  ToolSpec,
} from "./types";

export class ProviderRegistry {
  private readonly modelProviders = new Map<string, ModelProvider>();
  private readonly toolProviders = new Map<string, ToolProvider>();
  private readonly skillProviders = new Map<string, SkillProvider>();

  register(provider: AnyProvider): void {
    const bucket = this.bucketFor(provider.kind);
    if (bucket.has(provider.id)) {
      throw new Error(`Provider 重复注册：${provider.kind}/${provider.id}`);
    }
    bucket.set(provider.id, provider as never);
  }

  unregister(kind: ProviderKind, id: string): void {
    this.bucketFor(kind).delete(id);
  }

  private bucketFor(kind: ProviderKind): Map<string, unknown> {
    switch (kind) {
      case "model":
        return this.modelProviders as Map<string, unknown>;
      case "tool":
        return this.toolProviders as Map<string, unknown>;
      case "skill":
        return this.skillProviders as Map<string, unknown>;
    }
  }

  /* ---------- Provider 列表 ---------- */

  listModelProviders(): ModelProvider[] {
    return [...this.modelProviders.values()];
  }

  listToolProviders(): ToolProvider[] {
    return [...this.toolProviders.values()];
  }

  listSkillProviders(): SkillProvider[] {
    return [...this.skillProviders.values()];
  }

  listAll(): AnyProvider[] {
    return [
      ...this.listModelProviders(),
      ...this.listToolProviders(),
      ...this.listSkillProviders(),
    ];
  }

  getModelProvider(id: string): ModelProvider | undefined {
    return this.modelProviders.get(id);
  }

  getToolProvider(id: string): ToolProvider | undefined {
    return this.toolProviders.get(id);
  }

  getSkillProvider(id: string): SkillProvider | undefined {
    return this.skillProviders.get(id);
  }

  /* ---------- 汇总视图 ---------- */

  /** 全部图像模型（去重按 id）。仅包含所属 Provider 可用者由调用方判断。 */
  allImageModels(): ImageModelSpec[] {
    const seen = new Set<string>();
    const out: ImageModelSpec[] = [];
    for (const p of this.listModelProviders()) {
      for (const m of p.listImageModels()) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        out.push(m);
      }
    }
    return out;
  }

  allLlmModels(): LlmModelSpec[] {
    const seen = new Set<string>();
    const out: LlmModelSpec[] = [];
    for (const p of this.listModelProviders()) {
      for (const m of p.listLlmModels()) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        out.push(m);
      }
    }
    return out;
  }

  allTools(): ToolSpec[] {
    return this.listToolProviders().flatMap((p) => p.listTools());
  }

  getTool(id: string): ToolSpec | undefined {
    for (const p of this.listToolProviders()) {
      const t = p.getTool(id);
      if (t) return t;
    }
    return undefined;
  }

  /** 找到能执行某工具的 Provider */
  findToolExecutor(toolId: string): ToolProvider | undefined {
    return this.listToolProviders().find((p) => p.getTool(toolId) !== undefined);
  }

  allSkills(): SkillSpec[] {
    return this.listSkillProviders().flatMap((p) => p.listSkills());
  }

  getSkill(id: string): SkillSpec | undefined {
    return this.allSkills().find((s) => s.id === id);
  }

  findSkillProvider(skillId: string): SkillProvider | undefined {
    return this.listSkillProviders().find((p) =>
      p.listSkills().some((s) => s.id === skillId),
    );
  }

  /* ---------- 能力解析（统一门控入口） ---------- */

  resolveModelsFor(requirement: FeatureRequirement | undefined): ModelResolution {
    if (!requirement) {
      return { available: this.allImageModels(), blocked: [] };
    }
    return resolveModels(this.allImageModels(), requirement);
  }

  resolveModelsForTool(toolId: string): ModelResolution {
    const tool = this.getTool(toolId);
    if (!tool) return { available: [], blocked: [] };
    return this.resolveModelsFor(tool.requires);
  }

  /**
   * 技能包提交校验 = Provider 的结构校验 + 跨 Provider 的模型能力校验。
   * 这是唯一允许把两者组合起来的地方。
   */
  validateSkillSubmission(
    skillId: string,
    values: Record<string, SlotValue>,
  ): SlotValidationResult {
    const skill = this.getSkill(skillId);
    const provider = this.findSkillProvider(skillId);
    if (!skill || !provider) {
      return {
        ok: false,
        issues: [{ slotId: "-", message: `未知技能包：${skillId}` }],
        values: {},
      };
    }

    const base = provider.validateSlots(skill, values);
    const issues = [...base.issues];

    return { ok: issues.length === 0, issues, values: base.values };
  }
}

/** 应用级单例注册表 */
export const registry = new ProviderRegistry();
