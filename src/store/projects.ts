/**
 * 项目 store：一个项目 = 一张画布（含节点、连线、视口与对话记录）。
 *
 * - 打开项目 → 把画布与对话整体载入；
 * - 画布 / 对话有改动 → 防抖自动保存；
 * - 非桌面环境（pnpm dev:web）退化为内存项目，便于界面调试。
 */

import { create } from "zustand";
import { ipc, isDesktop, type ProjectDetail, type ProjectMeta } from "../lib/ipc";
import { releaseOriginalCaches } from "../lib/assets";
import { firstAssetHash, useCanvasStore, type StudioEdge, type StudioNode } from "./canvas";
import { useChatStore } from "./chat";
import { flushChatWrites } from "../lib/chatDb";

const SAVE_DEBOUNCE_MS = 800;

interface ProjectState {
  items: ProjectMeta[];
  currentId: string | null;
  currentName: string;
  loading: boolean;
  saving: boolean;
  /** 最近一次保存成功的时间戳（毫秒）；null = 本次会话还没保存过 */
  lastSavedAt: number | null;
  error: string | null;

  load: () => Promise<void>;
  /**
   * 打开项目。返回 `true` = 已经切过去；`false` = 没切（项目不存在，或**当前项目没保存成功**，
   * 这时不要丢掉当前画布）。
   */
  open: (id: string) => Promise<boolean>;
  create: (name?: string) => Promise<string | null>;
  rename: (id: string, name: string) => Promise<void>;
  duplicate: (id: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  saveNow: () => Promise<boolean>;
  scheduleSave: () => void;
}

/* ---------- 非桌面环境的内存兜底 ---------- */
const memory = new Map<string, ProjectDetail>();

function memoryList(): ProjectMeta[] {
  return [...memory.values()]
    .map((p) => ({
      id: p.id,
      name: p.name,
      cover_hash: p.cover_hash,
      node_count: safeCount(p.graph),
      created_at: p.created_at,
      updated_at: p.updated_at,
    }))
    .sort((a, b) => b.updated_at - a.updated_at);
}

function safeCount(graph: string): number {
  try {
    const parsed = JSON.parse(graph) as { nodes?: unknown[] };
    return Array.isArray(parsed.nodes) ? parsed.nodes.length : 0;
  } catch {
    return 0;
  }
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    const value = JSON.parse(raw) as T;
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** 保存失败后的重试计时器（退避 1s → 2s → 4s … 上限 30s） */
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryCount = 0;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;

function clearSaveRetry(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  retryCount = 0;
}

/**
 * 保存失败**不能当没发生**：内容还在内存里没落盘，而 `CanvasView` 的基线已经推进，
 * 之后没有新的改动就不会再触发保存 —— 那样关掉应用这次改动就永久丢了。
 * 这里按退避重试，成功或画布变干净（`dirty === false`）就停。
 */
function scheduleSaveRetry(): void {
  if (retryTimer) return;
  const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** retryCount);
  retryCount += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (!useCanvasStore.getState().dirty) {
      retryCount = 0;
      return;
    }
    void useProjectStore.getState().saveNow();
  }, delay);
}

export const useProjectStore = create<ProjectState>((set, get) => ({
  items: [],
  currentId: null,
  currentName: "",
  loading: false,
  saving: false,
  lastSavedAt: null,
  error: null,

  load: async () => {
    set({ loading: true, error: null });
    try {
      const items = isDesktop() ? await ipc.projectList() : memoryList();
      set({ items, loading: false });
    } catch (e) {
      set({ loading: false, error: e instanceof Error ? e.message : String(e) });
    }
  },

  open: async (id) => {
    /**
     * 切项目前**必须先把当前项目落盘**。
     *
     * 自动保存是 800ms 防抖：切项目那一刻计时器里可能还压着最后一次改动，
     * 直接换快照会让它消失（而且计时器到点后 `currentId` 已经指向新项目，
     * 这次改动再也没有机会写回旧项目）。保存失败就不要切 —— 宁可报错，也不静默丢数据。
     */
    const previousId = get().currentId;
    // 只在「真的有东西没落盘」时补一次保存：
    // 无条件保存会把 `updated_at` / 封面也刷新一遍，项目列表按最近编辑排序就会被打乱。
    const pendingSave = hasPendingSave();
    if (previousId && pendingSave) {
      const saved = await get().saveNow();
      if (!saved) {
        set({
          loading: false,
          error: `切换项目已取消：当前项目还没保存成功（${get().error ?? "未知原因"}）。请检查磁盘空间 / 权限后重试。`,
        });
        return false;
      }
    }

    set({ loading: true, error: null });
    try {
      const detail = isDesktop()
        ? await ipc.projectGet(id)
        : memory.get(id) ?? null;
      if (!detail) throw new Error(`项目不存在：${id}`);

      // 换项目：上一个项目的原图 base64 缓存全部释放（缩略图保留，切回来卡片立刻有图）
      if (get().currentId !== detail.id) releaseOriginalCaches();

      const graph = parseJson<{ nodes?: StudioNode[]; edges?: StudioEdge[] }>(detail.graph, {});
      // 视口必须是有限数字：空对象 / 缺字段会让 React Flow 的 transform 变成 NaN，
      // 进而让它的内部 store 反复更新（无限循环、Background / MiniMap 报 NaN）。
      const rawViewport = parseJson<{ x?: number; y?: number; zoom?: number }>(detail.viewport, {});
      const num = (v: unknown, fallback: number) =>
        typeof v === "number" && Number.isFinite(v) ? v : fallback;
      const viewport = {
        x: num(rawViewport.x, 0),
        y: num(rawViewport.y, 0),
        zoom: num(rawViewport.zoom, 1),
      };

      useCanvasStore.getState().loadSnapshot(
        { nodes: graph.nodes ?? [], edges: graph.edges ?? [] },
        viewport,
      );
      // 项目级轻量设置（浮窗显隐 / 思考强度 / 模型偏好）先恢复，
      // 再从 conversations / messages 两张表载入会话与消息（2026-12-11 迭代 48）
      useChatStore.getState().hydrate(detail.chat);
      await useChatStore.getState().loadProject(detail.id);

      set({
        currentId: detail.id,
        currentName: detail.name,
        loading: false,
        lastSavedAt: detail.updated_at,
      });
      return true;
    } catch (e) {
      set({ loading: false, error: e instanceof Error ? e.message : String(e) });
      return false;
    }
  },

  create: async (name = "未命名项目") => {
    try {
      const detail = isDesktop()
        ? await ipc.projectCreate(name)
        : (() => {
            const now = Date.now();
            const p: ProjectDetail = {
              id: `prj_mem_${now.toString(36)}`,
              name,
              graph: "{}",
              chat: "{}",
              viewport: "{}",
              cover_hash: null,
              created_at: now,
              updated_at: now,
            };
            memory.set(p.id, p);
            return p;
          })();

      await get().load();
      const opened = await get().open(detail.id);
      // 老项目没切过去（保存失败）：不要把新项目当成「已打开」返回给调用方
      return opened ? detail.id : null;
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
      return null;
    }
  },

  rename: async (id, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      if (isDesktop()) {
        await ipc.projectRename(id, trimmed);
      } else {
        const p = memory.get(id);
        if (p) memory.set(id, { ...p, name: trimmed, updated_at: Date.now() });
      }
      if (get().currentId === id) set({ currentName: trimmed });
      await get().load();
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
    }
  },

  duplicate: async (id) => {
    try {
      if (isDesktop()) {
        await ipc.projectDuplicate(id);
      } else {
        const src = memory.get(id);
        if (src) {
          const now = Date.now();
          memory.set(`prj_mem_${now.toString(36)}`, {
            ...src,
            id: `prj_mem_${now.toString(36)}`,
            name: `${src.name} 副本`,
            created_at: now,
            updated_at: now,
          });
        }
      }
      await get().load();
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
    }
  },

  remove: async (id) => {
    try {
      if (isDesktop()) {
        await ipc.projectDelete(id);
      } else {
        memory.delete(id);
      }
      if (get().currentId === id) {
        clearSaveRetry();
        set({ currentId: null, currentName: "", lastSavedAt: null, saving: false });
        useCanvasStore.getState().loadSnapshot({ nodes: [], edges: [] });
        useChatStore.setState({ projectId: null });
        useChatStore.getState().clear();
      }
      await get().load();
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
    }
  },

  /**
   * 立刻保存当前项目。
   *
   * 返回 `true` = 已落盘；`false` = 没有当前项目，或**这次保存失败**（调用方据此决定能不能切项目 / 关窗）。
   * 失败时会自动退避重试，不会让这次改动永久留在内存里。
   */
  saveNow: async () => {
    const { currentId } = get();
    if (!currentId) return false;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }

    const canvas = useCanvasStore.getState();
    const chat = useChatStore.getState();
    // 消息是逐条异步写的：保存项目前先把队列清空，免得关窗丢掉最后几句
    await flushChatWrites();
    const graph = JSON.stringify(canvas.snapshot());
    const chatJson = JSON.stringify(chat.serialize());
    const viewport = JSON.stringify(canvas.viewport);
    const cover = firstAssetHash(canvas.nodes);

    set({ saving: true });
    try {
      if (isDesktop()) {
        await ipc.projectSave({
          id: currentId,
          graph,
          chat: chatJson,
          viewport,
          coverHash: cover,
        });
      } else {
        const p = memory.get(currentId);
        if (p) {
          memory.set(currentId, {
            ...p,
            graph,
            chat: chatJson,
            viewport,
            cover_hash: cover,
            updated_at: Date.now(),
          });
        }
      }
      canvas.markSaved();
      clearSaveRetry();
      set({ saving: false, lastSavedAt: Date.now(), error: null });
      return true;
    } catch (e) {
      set({ saving: false, error: e instanceof Error ? e.message : String(e) });
      scheduleSaveRetry();
      return false;
    }
  },

  scheduleSave: () => {
    if (!get().currentId) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void get().saveNow();
    }, SAVE_DEBOUNCE_MS);
  },
}));

/**
 * 有没有「改过但还没落盘」的内容。
 *
 * 画布是 `dirty` 标记，对话只走 `scheduleSave()`：所以「防抖计时器还在排队」就等于对话有改动。
 * 关窗 / 切项目都只看这一个判断，避免无条件保存把 `updated_at` 刷新、打乱项目列表排序。
 */
export function hasPendingSave(): boolean {
  return saveTimer !== null || useCanvasStore.getState().dirty;
}
