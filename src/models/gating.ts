/**
 * 能力门控（features gating）。
 *
 * 规则（来自 PRD §6.3）：
 * - 工具 / 技能包声明 FeatureRequirement；
 * - 模型选择器只列出满足条件的模型，不满足者置灰并说明缺少的能力；
 * - 未知 feature 视为不支持（保守降级）。
 */

import type { FeatureId } from "./features";
import { featureLabel } from "./features";
import type { ImageModelSpec } from "./catalog";

export interface FeatureRequirement {
  /** 必须全部满足 */
  allOf?: FeatureId[];
  /** 至少满足其中一项（为空则忽略） */
  anyOf?: FeatureId[];
  /**
   * 任一「组」被完整满足即可；组内为 allOf 语义。
   * 用于表达「A，或 B 且 C」这类复合需求（例如改文字）。
   */
  anyOfGroups?: FeatureId[][];
}

export const NO_REQUIREMENT: FeatureRequirement = {};

export function hasFeature(model: ImageModelSpec, feature: FeatureId): boolean {
  return model.features.includes(feature);
}

export interface MissingFeature {
  id: string;
  label: string;
  /** anyOf 组整体未满足时，列出该组全部候选 */
  group: "allOf" | "anyOf" | "anyOfGroups";
}

export interface GateResult {
  ok: boolean;
  missing: MissingFeature[];
}

/** 解析模型对某需求的满足情况，并给出可解释的缺失列表。 */
export function evaluate(model: ImageModelSpec, req: FeatureRequirement): GateResult {
  const missing: MissingFeature[] = [];

  for (const f of req.allOf ?? []) {
    if (!hasFeature(model, f)) {
      missing.push({ id: f, label: featureLabel(f), group: "allOf" });
    }
  }

  const anyOf = req.anyOf ?? [];
  if (anyOf.length > 0 && !anyOf.some((f) => hasFeature(model, f))) {
    for (const f of anyOf) {
      missing.push({ id: f, label: featureLabel(f), group: "anyOf" });
    }
  }

  const groups = req.anyOfGroups ?? [];
  if (groups.length > 0) {
    const satisfied = groups.some((group) => group.every((f) => hasFeature(model, f)));
    if (!satisfied) {
      // 报告「最接近满足」的那一组，缺失最少者最可解释
      const nearest = groups.reduce((best, group) => {
        const miss = group.filter((f) => !hasFeature(model, f));
        return miss.length < best.length ? miss : best;
      }, [] as FeatureId[]);
      for (const f of nearest) {
        missing.push({ id: f, label: featureLabel(f), group: "anyOfGroups" });
      }
    }
  }

  return { ok: missing.length === 0, missing };
}

export function satisfies(model: ImageModelSpec, req: FeatureRequirement): boolean {
  return evaluate(model, req).ok;
}

export interface BlockedModel {
  model: ImageModelSpec;
  missing: MissingFeature[];
}

export interface ModelResolution {
  available: ImageModelSpec[];
  blocked: BlockedModel[];
}

/** 模型选择器的数据源：满足者可选，不满足者置灰 + 原因。 */
export function resolveModels(
  models: ImageModelSpec[],
  req: FeatureRequirement,
): ModelResolution {
  const available: ImageModelSpec[] = [];
  const blocked: BlockedModel[] = [];

  for (const model of models) {
    const result = evaluate(model, req);
    if (result.ok) available.push(model);
    else blocked.push({ model, missing: result.missing });
  }

  return { available, blocked };
}

/** 用于 UI 文案：「需要：文生图 + （蒙版重绘 或 标注层编辑）」 */
export function describeRequirement(req: FeatureRequirement): string {
  const parts: string[] = [];
  if (req.allOf?.length) {
    parts.push(req.allOf.map(featureLabel).join(" + "));
  }
  if (req.anyOf?.length) {
    parts.push(`（${req.anyOf.map(featureLabel).join(" 或 ")}）`);
  }
  if (req.anyOfGroups?.length) {
    const groups = req.anyOfGroups
      .map((g) => g.map(featureLabel).join(" + "))
      .join(" 或 ");
    parts.push(`（${groups}）`);
  }
  return parts.length > 0 ? parts.join(" ") : "无能力要求";
}

/** 用于置灰提示：「缺少能力：GIF 动图」 */
export function describeMissing(missing: MissingFeature[]): string {
  if (missing.length === 0) return "";
  const anyOf = missing.filter((m) => m.group === "anyOf");
  const groups = missing.filter((m) => m.group === "anyOfGroups");
  const allOf = missing.filter((m) => m.group === "allOf");

  const segs: string[] = [];
  if (allOf.length) segs.push(allOf.map((m) => m.label).join("、"));
  if (anyOf.length) segs.push(`以下任一：${anyOf.map((m) => m.label).join(" / ")}`);
  if (groups.length) segs.push(groups.map((m) => m.label).join(" + "));
  return `缺少能力：${segs.join("；")}`;
}
