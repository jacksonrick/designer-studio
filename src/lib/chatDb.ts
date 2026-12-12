/**
 * 对话 / 消息的**存储适配层**（标准 `conversations` + `messages` 两张表）。
 *
 * 桌面端走 Tauri 命令（库在 Rust 侧），web 模式（`pnpm dev:web` / 浏览器自动化验收）
 * 没有 IPC，退到一份内存实现 —— UI 与 store 的调用方式完全一致，不需要到处写 `if (isDesktop())`。
 *
 * 2026-12-11 用户要求：「按 conversations 和 messages 表设计，历史数据不兼容不迁移，
 * 记忆层先不做，只需 messages 短期记忆即可」。
 */

import { ipc, isDesktop } from "./ipc";
import { newId } from "./util";

/** 会话（列表 / 切换用，不含消息正文） */
export interface ConversationRow {
  id: string;
  project_id: string;
  title: string;
  /** 会话级设置（JSON 字符串）：effort / llmModelId / imageModelId */
  settings: string;
  created_at: number;
  updated_at: number;
  message_count: number;
}

/** 一条消息：`kind = text` 是气泡，`kind = run` 是执行卡（`meta` 存动作 / 思考 / 统计） */
export interface MessageRow {
  id: string;
  conversation_id: string;
  seq: number;
  role: "user" | "agent" | "system";
  kind: "text" | "run";
  content: string;
  mentions: string;
  meta: string;
  ts: number;
}

export interface AppendMessageArgs {
  /** 前端自带 id（执行卡的 runId 就是消息 id，后续 update 才对得上） */
  id?: string;
  conversationId: string;
  role: MessageRow["role"];
  kind: MessageRow["kind"];
  content: string;
  mentions?: string;
  meta?: string;
  ts?: number;
}

/* ============================================================
   web 模式的内存兜底（无 IPC）
   ============================================================ */

const memConversations = new Map<string, ConversationRow>();
const memMessages = new Map<string, MessageRow[]>();

const mem = {
  list(projectId: string): ConversationRow[] {
    return [...memConversations.values()]
      .filter((c) => c.project_id === projectId)
      .sort((a, b) => b.updated_at - a.updated_at);
  },
  create(projectId: string, title: string, settings: string): ConversationRow {
    const now = Date.now();
    const row: ConversationRow = {
      id: newId("conv"),
      project_id: projectId,
      title: title.trim() || "新对话",
      settings,
      created_at: now,
      updated_at: now,
      message_count: 0,
    };
    memConversations.set(row.id, row);
    memMessages.set(row.id, []);
    return row;
  },
  messages(conversationId: string): MessageRow[] {
    return [...(memMessages.get(conversationId) ?? [])].sort((a, b) => a.seq - b.seq);
  },
};

function memAppend(args: AppendMessageArgs): MessageRow {
  const list = memMessages.get(args.conversationId) ?? [];
  const seq = list.reduce((max, m) => Math.max(max, m.seq), 0) + 1;
  const ts = args.ts ?? Date.now();
  const row: MessageRow = {
    id: args.id?.trim() || newId("msg"),
    conversation_id: args.conversationId,
    seq,
    role: args.role,
    kind: args.kind,
    content: args.content,
    mentions: args.mentions?.trim() || "[]",
    meta: args.meta?.trim() || "{}",
    ts,
  };
  memMessages.set(args.conversationId, [...list, row]);
  const conv = memConversations.get(args.conversationId);
  if (conv) {
    memConversations.set(conv.id, {
      ...conv,
      updated_at: ts,
      message_count: list.length + 1,
    });
  }
  return row;
}

/* ============================================================
   对外接口
   ============================================================ */

export const chatDb = {
  listConversations(projectId: string): Promise<ConversationRow[]> {
    if (isDesktop()) return ipc.chatListConversations(projectId);
    return Promise.resolve(mem.list(projectId));
  },

  createConversation(projectId: string, title: string, settings: string): Promise<ConversationRow> {
    if (isDesktop()) return ipc.chatCreateConversation(projectId, title, settings);
    return Promise.resolve(mem.create(projectId, title, settings));
  },

  renameConversation(id: string, title: string): Promise<void> {
    if (isDesktop()) return ipc.chatRenameConversation(id, title);
    const conv = memConversations.get(id);
    if (conv) memConversations.set(id, { ...conv, title: title.trim() || conv.title });
    return Promise.resolve();
  },

  saveConversationSettings(id: string, settings: string): Promise<void> {
    if (isDesktop()) return ipc.chatSaveConversationSettings(id, settings);
    const conv = memConversations.get(id);
    if (conv) memConversations.set(id, { ...conv, settings });
    return Promise.resolve();
  },

  /** 标成「最近使用」（切换对话时调，列表按最近用过的排） */
  touchConversation(id: string): Promise<void> {
    if (isDesktop()) return ipc.chatTouchConversation(id);
    const conv = memConversations.get(id);
    if (conv) {
      const maxTs = Math.max(0, ...[...memConversations.values()].map((c) => c.updated_at));
      memConversations.set(id, { ...conv, updated_at: Math.max(Date.now(), maxTs + 1) });
    }
    return Promise.resolve();
  },

  deleteConversation(id: string): Promise<void> {
    if (isDesktop()) return ipc.chatDeleteConversation(id);
    memConversations.delete(id);
    memMessages.delete(id);
    return Promise.resolve();
  },

  messages(conversationId: string, limit?: number): Promise<MessageRow[]> {
    if (isDesktop()) return ipc.chatMessages(conversationId, limit ?? null);
    const all = mem.messages(conversationId);
    return Promise.resolve(limit && limit > 0 ? all.slice(-limit) : all);
  },

  append(args: AppendMessageArgs): Promise<MessageRow> {
    if (isDesktop()) return ipc.chatAppendMessage(args);
    return Promise.resolve(memAppend(args));
  },

  update(id: string, patch: { content?: string; meta?: string; ts?: number }): Promise<void> {
    if (isDesktop()) return ipc.chatUpdateMessage(id, patch);
    for (const [convId, list] of memMessages) {
      const idx = list.findIndex((m) => m.id === id);
      if (idx < 0) continue;
      const next = [...list];
      next[idx] = {
        ...next[idx]!,
        content: patch.content ?? next[idx]!.content,
        meta: patch.meta ?? next[idx]!.meta,
        ts: patch.ts ?? next[idx]!.ts,
      };
      memMessages.set(convId, next);
    }
    return Promise.resolve();
  },

  deleteMessage(id: string): Promise<void> {
    if (isDesktop()) return ipc.chatDeleteMessage(id);
    for (const [convId, list] of memMessages) {
      memMessages.set(
        convId,
        list.filter((m) => m.id !== id),
      );
    }
    return Promise.resolve();
  },
};

/* ============================================================
   写队列：同一条对话的写操作**严格按调用顺序**落库
   ------------------------------------------------------------
   追加执行卡（append）与后续更新（update）是两次独立调用，
   不排队的话 update 可能先到、命中「消息不存在」。
   ============================================================ */

const chains = new Map<string, Promise<unknown>>();

/** 按 key 串行执行；失败只记日志，不打断后续写入 */
export function enqueueChatWrite(key: string, task: () => Promise<unknown>): void {
  const prev = chains.get(key) ?? Promise.resolve();
  const next = prev
    .then(task)
    .catch((e: unknown) => {
      // 写盘失败不该让对话功能整体不可用：如实打日志，UI 侧仍有内存数据
      console.error(`[chat] 写入失败（${key}）：`, e);
    });
  chains.set(key, next);
}

/** 等所有排队中的写入落地（切项目 / 关窗前用） */
export async function flushChatWrites(): Promise<void> {
  await Promise.all([...chains.values()]);
}
