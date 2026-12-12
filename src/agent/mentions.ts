/**
 * `@` 提及（Lovart agent 模式）。
 *
 * 官方行为（lovart.ai/zh/docs/how-to-prompt/chat-tools）：
 * - 输入框打 `@` → 弹出可提及对象列表，继续输入可过滤；
 * - 选中后对象**附加到本次生成请求**，`@` 是高优先级指令，会覆盖模型偏好；
 * - Agent **只使用被提及的资源**作为当前对话的上下文（不读整张画布）；
 * - 每次输入最多 10 个元素（文件、图片、提及合计）。
 */

import { registry } from "../providers/registry";
import { listImageModels } from "../models/catalog";
import { hasKeyForModel, useCredentialsStore } from "../store/credentials";
import type { StudioNode } from "../store/canvas";

export type MentionKind = "node" | "skill" | "model";

export interface Mention {
  kind: MentionKind;
  id: string;
  label: string;
}

/** 每次输入最多 10 个元素（对标 Lovart） */
export const MAX_MENTIONS = 10;

export interface MentionCandidate {
  kind: MentionKind;
  id: string;
  label: string;
  hint: string;
}

/** 节点是否可被提及：带图的节点，或有正文的提示词节点（Agent 不能引用空节点） */
export function isMentionableNode(node: StudioNode): boolean {
  if (node.type === "text") {
    const text = typeof node.data.prompt === "string" ? node.data.prompt.trim() : "";
    return text.length > 0;
  }
  if (node.type === "layerGroup") return typeof node.data.baseHash === "string" && !!node.data.baseHash;
  return typeof node.data.assetHash === "string" && !!node.data.assetHash;
}

/** 可提及的图像模型：已启用 + 已配置密钥 */
export function mentionableModels(): { id: string; label: string }[] {
  const keys = useCredentialsStore.getState().items;
  return listImageModels()
    .filter((m) => m.kind === "cloud" && hasKeyForModel(keys, m))
    .map((m) => ({ id: m.id, label: m.displayName }));
}

/**
 * `@` 候选列表：**只有画布节点**（2026-12-11 用户要求：技能包不再走 `@`，改由输入框左下角的技能按钮选）。
 *
 * 支持按节点名搜索：大小写不敏感、按空格分词后**全部命中**才算（「产品 图1」也能搜到「产品图1」）。
 * **不列模型**：模型在发送按钮左侧的「模型设置」浮窗里选（用户 2026-12-06 明确）。
 */
export function mentionCandidates(nodes: StudioNode[], query: string): MentionCandidate[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const out: MentionCandidate[] = [];

  for (const node of nodes) {
    if (!isMentionableNode(node)) continue;
    const label = node.data.title || "未命名节点";
    out.push({
      kind: "node",
      id: node.id,
      label,
      hint:
        node.type === "layerGroup"
          ? "图层组"
          : node.type === "text"
            ? "提示词节点"
            : (node.data.aspect ?? "图片"),
    });
  }

  if (terms.length === 0) return out;
  return out.filter((c) => {
    const hay = `${c.label} ${c.hint}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

/** 技能包候选：输入框左下角「技能」按钮的弹层用（技能不进 `@` 列表） */
export function skillCandidates(query: string): MentionCandidate[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const out: MentionCandidate[] = registry.allSkills().map((skill) => ({
    kind: "skill" as const,
    id: skill.id,
    label: skill.name,
    hint: `技能包 · ${skill.category}`,
  }));
  if (terms.length === 0) return out;
  return out.filter((c) => {
    const skill = registry.getSkill(c.id);
    const hay = `${c.label} ${c.hint} ${skill?.description ?? ""}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

/**
 * 光标前的 `@` 触发：返回触发起点与已输入的过滤词。
 * 只认「@ 前是行首或空白」的 @，避免邮箱 / 表情里的 @ 误触发。
 */
export function detectMentionTrigger(
  text: string,
  caret: number,
): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0) return null;
  if (at > 0 && !/\s/.test(before[at - 1] ?? "")) return null;
  const query = before.slice(at + 1);
  if (/[\s@]/.test(query)) return null;
  return { start: at, query };
}

export function sameMention(a: Mention, b: Mention): boolean {
  return a.kind === b.kind && a.id === b.id;
}

export function mentionKey(m: Mention): string {
  return `${m.kind}:${m.id}`;
}
