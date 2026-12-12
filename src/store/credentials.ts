/**
 * 密钥状态（作用域化）。
 *
 * - 供应商级密钥：该供应商下所有模型默认共用；
 * - 模型级密钥：覆盖供应商密钥（例如某个模型走另一家中转）。
 *
 * 安全红线：前端只拿 `has_key` 与掩码，明文永不下发；本 store 不缓存任何明文。
 */

import { create } from "zustand";
import {
  ipc,
  isDesktop,
  type CredentialScope,
  type CredentialSummary,
  type TestResult,
} from "../lib/ipc";

export interface CredentialsState {
  items: CredentialSummary[];
  loading: boolean;
  error: string | null;

  load: () => Promise<void>;
  /** 写入密钥；成功返回 null，失败返回错误信息 */
  setKey: (scope: CredentialScope, scopeId: string, secret: string) => Promise<string | null>;
  deleteKey: (id: string) => Promise<string | null>;
  testKey: (id: string) => Promise<TestResult>;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export const useCredentialsStore = create<CredentialsState>((set) => ({
  items: [],
  loading: false,
  error: null,

  load: async () => {
    if (!isDesktop()) {
      set({ items: [], error: null });
      return;
    }
    set({ loading: true });
    try {
      set({ items: await ipc.credentialList(), loading: false, error: null });
    } catch (e) {
      set({ loading: false, error: `读取密钥失败：${message(e)}` });
    }
  },

  setKey: async (scope, scopeId, secret) => {
    if (!isDesktop()) return "非桌面环境：无法访问本地密钥库";
    if (!secret.trim()) return "密钥不能为空";
    try {
      await ipc.credentialSet(scope, scopeId, secret);
      set({ items: await ipc.credentialList(), error: null });
      return null;
    } catch (e) {
      return message(e);
    }
  },

  deleteKey: async (id) => {
    if (!isDesktop()) return "非桌面环境：无法访问本地密钥库";
    try {
      await ipc.credentialDelete(id);
      set({ items: await ipc.credentialList(), error: null });
      return null;
    } catch (e) {
      return message(e);
    }
  },

  testKey: async (id) => {
    if (!isDesktop()) return { ok: false, message: "非桌面环境：无法访问本地密钥库" };
    try {
      const result = await ipc.credentialTest(id);
      set({ items: await ipc.credentialList() });
      return result;
    } catch (e) {
      return { ok: false, message: message(e) };
    }
  },
}));

/* ============================================================
   纯函数辅助（组件里直接用，避免各自实现一遍作用域解析）
   ============================================================ */

export function findKey(
  items: CredentialSummary[],
  scope: CredentialScope,
  scopeId: string,
): CredentialSummary | undefined {
  return items.find((c) => c.scope === scope && c.scope_id === scopeId);
}

export interface ResolvedKey {
  scope: CredentialScope;
  scopeId: string;
  summary?: CredentialSummary;
}

/** 模型的生效密钥：模型级覆盖优先，其次供应商级 */
export function resolveKeyForModel(
  items: CredentialSummary[],
  model: { id: string; providerId: string },
): ResolvedKey {
  const own = findKey(items, "model", model.id);
  if (own) return { scope: "model", scopeId: model.id, summary: own };
  const provider = findKey(items, "provider", model.providerId);
  if (provider) return { scope: "provider", scopeId: model.providerId, summary: provider };
  return { scope: "provider", scopeId: model.providerId };
}

export function hasKeyForModel(
  items: CredentialSummary[],
  model: { id: string; providerId: string },
): boolean {
  return resolveKeyForModel(items, model).summary !== undefined;
}
