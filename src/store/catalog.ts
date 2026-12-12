/**
 * catalog 状态：内置默认 + 覆盖文件 + 用户覆盖层 → 生效 catalog。
 *
 * 加载优先级（内置默认层）：
 *   ~/.design-studio/catalog 的覆盖文件 → Rust 内嵌默认 → 前端打包默认（非桌面环境兜底）
 * 用户层（SQLite）叠加在其上，只记录差异项。
 *
 * 覆盖文件或用户层解析失败时回落默认值，并把错误暴露给 UI，绝不静默。
 */

import { create } from "zustand";
import {
  BUNDLED_CATALOG,
  parseCatalog,
  setCurrentCatalog,
  type CatalogFile,
  type EffectiveCatalog,
} from "../models/catalog";
import {
  EMPTY_USER_LAYER,
  hasLegacyLayerData,
  mergeCatalog,
  parseUserLayer,
  pruneUserLayer,
  serializeUserLayer,
  validateUserLayer,
  type UserLayer,
} from "../models/userLayer";
import { ipc, isDesktop } from "../lib/ipc";

export type CatalogSource = "bundled" | "embedded" | "override";

export interface CatalogState {
  /** 内置默认（可能来自覆盖文件） */
  base: CatalogFile;
  /** 用户覆盖层 */
  layer: UserLayer;
  /** 合并后的生效 catalog：UI 与门控只读这个 */
  effective: EffectiveCatalog;
  source: CatalogSource;
  path: string | null;
  errors: string[];
  loading: boolean;
  saving: boolean;

  load: () => Promise<void>;
  /** 校验并保存用户层；返回错误列表（空数组表示成功） */
  saveLayer: (layer: UserLayer) => Promise<string[]>;
  /** 清空用户层（恢复全部内置默认） */
  resetLayer: () => Promise<void>;
  /** 删除 catalog 覆盖文件，回落到内嵌默认 */
  resetCatalogOverride: () => Promise<void>;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function initialEffective(): EffectiveCatalog {
  return mergeCatalog(BUNDLED_CATALOG, EMPTY_USER_LAYER);
}

export const useCatalogStore = create<CatalogState>((set, get) => {
  const apply = (
    base: CatalogFile,
    layer: UserLayer,
    source: CatalogSource,
    path: string | null,
    errors: string[],
  ): void => {
    const effective = mergeCatalog(base, layer);
    setCurrentCatalog(effective);
    set({ base, layer, effective, source, path, errors, loading: false, saving: false });
  };

  const initial = initialEffective();
  setCurrentCatalog(initial);

  return {
    base: BUNDLED_CATALOG,
    layer: EMPTY_USER_LAYER,
    effective: initial,
    source: "bundled",
    path: null,
    errors: [],
    loading: false,
    saving: false,

    load: async () => {
      set({ loading: true });

      let base = BUNDLED_CATALOG;
      let source: CatalogSource = "bundled";
      let path: string | null = null;
      const errors: string[] = [];

      if (isDesktop()) {
        try {
          const payload = await ipc.catalogLoad();
          const parsed = parseCatalog(payload.json);
          if (parsed.ok && parsed.catalog) {
            base = parsed.catalog;
            source = payload.source;
            path = payload.path;
          } else {
            errors.push("catalog 覆盖文件校验失败，已回落到内置默认：", ...parsed.errors);
          }
        } catch (e) {
          errors.push(`读取 catalog 失败，已回落到内置默认：${message(e)}`);
        }
      }

      let layer = EMPTY_USER_LAYER;
      if (isDesktop()) {
        try {
          const json = await ipc.modelLayerGet();
          const parsed = parseUserLayer(json);
          layer = parsed.layer;
          if (!parsed.ok) {
            errors.push("用户自定义层解析失败：", ...parsed.errors);
          } else {
            // 一次性清库：历史版本留下的自定义供应商 / 模型 / 用户单价 / 旧覆盖字段已不再支持，
            // 解析时已丢弃；这里把只含 baseUrl 覆盖的新格式落库，存量旧数据直接清掉。
            // 同时清掉内置 catalog 升级后残留的脏引用（指向已删除条目），否则会一直报警并挡住保存。
            const legacy = hasLegacyLayerData(json);
            const pruned = pruneUserLayer(layer, base);
            layer = pruned.layer;
            if (legacy || pruned.dropped.length > 0) {
              try {
                await ipc.modelLayerSet(serializeUserLayer(layer));
              } catch {
                // 清理落库失败不影响使用：下次启动还会再清一次
              }
            }
            const invalid = validateUserLayer(layer, base);
            if (invalid.length > 0) errors.push("用户自定义层存在无效项：", ...invalid);
          }
        } catch (e) {
          errors.push(`读取用户自定义层失败：${message(e)}`);
        }
      }

      apply(base, layer, source, path, errors);
    },

    saveLayer: async (layer) => {
      // 先清掉指向已不存在条目的残留项，再校验：否则一条脏覆盖会挡住所有保存
      const next = pruneUserLayer(layer, get().base).layer;
      const invalid = validateUserLayer(next, get().base);
      if (invalid.length > 0) return invalid;

      if (!isDesktop()) {
        // 非桌面环境：只在内存里生效，便于调试 UI
        apply(get().base, next, get().source, get().path, []);
        return [];
      }

      set({ saving: true });
      try {
        await ipc.modelLayerSet(serializeUserLayer(next));
      } catch (e) {
        set({ saving: false });
        return [`保存失败：${message(e)}`];
      }

      apply(get().base, next, get().source, get().path, []);
      return [];
    },

    resetLayer: async () => {
      await get().saveLayer(EMPTY_USER_LAYER);
    },

    resetCatalogOverride: async () => {
      if (isDesktop()) {
        try {
          await ipc.catalogReset();
        } catch (e) {
          set({ errors: [`重置失败：${message(e)}`] });
          return;
        }
      }
      await get().load();
    },
  };
});
