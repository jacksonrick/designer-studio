import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Download, Eye, Trash2 } from "lucide-react";
import { ipc, isDesktop, type AssetInfo } from "../lib/ipc";
import { assetThumb, forgetAsset, type ThumbInfo } from "../lib/assets";
import { useProjectStore } from "../store/projects";
import { useSettingsStore } from "../store/settings";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import { toast } from "../components/ui/Toast";
import { assetLabel, formatBytes } from "../lib/format";
import { AssetLightbox } from "./assets/AssetLightbox";

/** 每页（每次滚动加载）20 张 */
const PAGE_SIZE = 20;
/** 瀑布流：列最小宽度与间距 */
const COL_MIN = 200;
const GAP = 12;
/** 卡片信息区高度（名字 + 体积 + 归属 + 操作），用于估算列高做最短列分配 */
const INFO_H = 76;
/** 卡片图片区最高比例（高 / 宽），超过就裁切，避免超长图把一列拉得过高 */
const MAX_TALL = 1.6;

/** 素材库筛选：全部 / 某个项目 / 未被引用 */
type Filter = { kind: "all" } | { kind: "project"; id: string } | { kind: "orphan" };

/**
 * 素材库：全局可见（内容寻址、跨项目去重），可按项目筛选。
 *
 * - **缩略图**：卡片只读 512px 缩略图（后端缓存到 `cache/thumbs/`），原图只在「预览」时读；
 * - **瀑布流**：默认加载 20 张，滚到底自动加载下一批；
 * - **下载**：必须先设置「默认下载目录」（右上角），下载由后端直接写文件到该目录；
 * - **多选**：点卡片选中（Shift 连选），支持批量下载 / 批量删除。
 */
export function AssetsView() {
  const projects = useProjectStore((s) => s.items);
  const loadProjects = useProjectStore((s) => s.load);
  const downloadDir = useSettingsStore((s) => s.downloadDir);

  const [assets, setAssets] = useState<AssetInfo[]>([]);
  const [total, setTotal] = useState(0);
  const [ownerMap, setOwnerMap] = useState<Record<string, string[]>>({});
  const [thumbs, setThumbs] = useState<Record<string, ThumbInfo>>({});
  const [filter, setFilter] = useState<Filter>({ kind: "all" });
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const lastClicked = useRef<string | null>(null);

  /** 待确认删除的素材（null = 弹窗关闭） */
  const [pendingDelete, setPendingDelete] = useState<AssetInfo[] | null>(null);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const loadingRef = useRef(false);

  const projectName = useMemo(() => {
    const map = new Map(projects.map((p) => [p.id, p.name]));
    return (id: string) => map.get(id) ?? "已删除项目";
  }, [projects]);

  /* ---------- 列表加载（分页 / 瀑布流） ---------- */

  const queryArgs = useMemo((): { project?: string; orphan: boolean } => {
    if (filter.kind === "project") return { project: filter.id, orphan: false };
    if (filter.kind === "orphan") return { orphan: true };
    return { orphan: false };
  }, [filter]);

  /** 读一批缩略图（并发与缓存由 `assetThumb` 统一管），拿到后写入 dims */
  const loadThumbs = useCallback((list: AssetInfo[]) => {
    for (const asset of list) {
      void assetThumb(asset.hash, 512)
        .then((info) => {
          setThumbs((prev) => (prev[asset.hash] ? prev : { ...prev, [asset.hash]: info }));
        })
        .catch(() => {
          /* 单张失败就保持占位，不影响其它卡片 */
        });
    }
  }, []);

  const loadPage = useCallback(
    async (offset: number) => {
      if (!isDesktop() || loadingRef.current) return;
      loadingRef.current = true;
      if (offset === 0) setLoading(true);
      else setLoadingMore(true);
      try {
        const [list, count] = await Promise.all([
          ipc.assetList(PAGE_SIZE, offset, queryArgs.project, queryArgs.orphan),
          offset === 0
            ? ipc.assetCount(queryArgs.project, queryArgs.orphan)
            : Promise.resolve<number | null>(null),
        ]);
        setAssets((prev) => {
          if (offset === 0) return list;
          // 去重追加（翻页期间列表可能被删过）
          const seen = new Set(prev.map((a) => a.hash));
          return [...prev, ...list.filter((a) => !seen.has(a.hash))];
        });
        if (count !== null) setTotal(count);
        loadThumbs(list);
      } catch (e: unknown) {
        toast.error(e instanceof Error ? e.message : String(e));
      } finally {
        loadingRef.current = false;
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [queryArgs, loadThumbs],
  );

  // 首次进入 / 筛选变化：重新从第 1 批开始
  useEffect(() => {
    setSelected(new Set());
    setPreviewIndex(null);
    void loadPage(0);
  }, [loadPage]);

  useEffect(() => {
    void loadProjects();
    if (!isDesktop()) return;
    void ipc
      .assetProjects()
      .then(setOwnerMap)
      .catch(() => {
        /* 归属信息拿不到不影响列表 */
      });
  }, [loadProjects]);

  const hasMore = assets.length < total;

  // 滚到底自动加载下一批
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadPage(assets.length);
      },
      { rootMargin: "320px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, assets.length, loadPage]);

  // 容器宽度 → 列数（瀑布流）
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const apply = () => setContainerWidth(el.clientWidth);
    apply();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /* ---------- 多选 ---------- */

  function toggleSelect(hash: string, shift: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (shift && lastClicked.current) {
        const from = assets.findIndex((a) => a.hash === lastClicked.current);
        const to = assets.findIndex((a) => a.hash === hash);
        if (from >= 0 && to >= 0) {
          const [lo, hi] = from < to ? [from, to] : [to, from];
          for (let i = lo; i <= hi; i += 1) {
            const item = assets[i];
            if (item) next.add(item.hash);
          }
          lastClicked.current = hash;
          return next;
        }
      }
      if (next.has(hash)) next.delete(hash);
      else next.add(hash);
      lastClicked.current = hash;
      return next;
    });
  }

  function selectAllLoaded() {
    setSelected(new Set(assets.map((a) => a.hash)));
  }

  const selectedAssets = useMemo(
    () => assets.filter((a) => selected.has(a.hash)),
    [assets, selected],
  );

  /* ---------- 下载 / 删除 ---------- */

  async function downloadMany(list: AssetInfo[]) {
    const dir = downloadDir || (await ipc.defaultDownloadDir());
    if (!dir) {
      toast.error("请先在设置中配置默认下载目录");
      return;
    }
    if (list.length === 0) return;
    setBusy(`正在下载 0/${list.length}…`);
    let ok = 0;
    const failed: string[] = [];
    try {
      for (let i = 0; i < list.length; i += 1) {
        const asset = list[i];
        if (!asset) continue;
        setBusy(`正在下载 ${i + 1}/${list.length}…`);
        try {
          await ipc.assetExport(asset.hash, dir);
          ok += 1;
        } catch (e: unknown) {
          failed.push(`${assetLabel(asset)}（${e instanceof Error ? e.message : String(e)}）`);
        }
      }
    } finally {
      setBusy(null);
    }
    if (failed.length === 0) {
      toast.success(`已下载 ${ok} 个文件到 ${dir}`);
    } else {
      toast.success(`已下载 ${ok} 个文件到 ${dir}`);
      toast.error(`有 ${failed.length} 个下载失败：${failed.join("；")}`);
    }
  }

  async function confirmDelete() {
    const targets = pendingDelete;
    if (!targets || targets.length === 0) return;
    setBusy(`正在删除 0/${targets.length}…`);
    const deleted: string[] = [];
    const failed: string[] = [];
    try {
      for (let i = 0; i < targets.length; i += 1) {
        const asset = targets[i];
        if (!asset) continue;
        setBusy(`正在删除 ${i + 1}/${targets.length}…`);
        try {
          await ipc.assetDelete(asset.hash);
          forgetAsset(asset.hash);
          deleted.push(asset.hash);
        } catch (e: unknown) {
          failed.push(`${assetLabel(asset)}（${e instanceof Error ? e.message : String(e)}）`);
        }
      }
    } finally {
      setBusy(null);
      setPendingDelete(null);
    }

    if (deleted.length > 0) {
      const gone = new Set(deleted);
      setAssets((prev) => prev.filter((a) => !gone.has(a.hash)));
      setTotal((t) => Math.max(0, t - gone.size));
      setSelected((prev) => {
        const next = new Set(prev);
        for (const h of gone) next.delete(h);
        return next;
      });
      setThumbs((prev) => {
        const next = { ...prev };
        for (const h of gone) delete next[h];
        return next;
      });
      setPreviewIndex(null);
    }

    toast.success(`已删除 ${deleted.length} 个素材`);
    if (failed.length > 0) {
      toast.error(`有 ${failed.length} 个删除失败：${failed.join("；")}`);
    }
  }

  /* ---------- 瀑布流列分配 ---------- */

  const columns = useMemo(() => {
    const cols = Math.max(2, Math.min(6, Math.floor((containerWidth + GAP) / (COL_MIN + GAP))));
    const colWidth = containerWidth > 0 ? (containerWidth - GAP * (cols - 1)) / cols : COL_MIN;
    const heights = new Array<number>(cols).fill(0);
    const out: AssetInfo[][] = Array.from({ length: cols }, () => []);
    for (const asset of assets) {
      const t = thumbs[asset.hash];
      const ratio =
        t && t.width > 0 && t.height > 0 ? Math.min(t.height / t.width, MAX_TALL) : 1;
      let target = 0;
      for (let i = 1; i < cols; i += 1) {
        if ((heights[i] ?? 0) < (heights[target] ?? 0)) target = i;
      }
      out[target]?.push(asset);
      heights[target] = (heights[target] ?? 0) + colWidth * ratio + INFO_H + GAP;
    }
    return { cols, colWidth, items: out };
  }, [assets, thumbs, containerWidth]);

  /* ---------- 渲染 ---------- */

  const pendingBytes = useMemo(
    () => (pendingDelete ?? []).reduce((sum, a) => sum + a.bytes, 0),
    [pendingDelete],
  );
  const pendingOwners = useMemo(() => {
    const ids = new Set<string>();
    for (const a of pendingDelete ?? []) {
      for (const id of ownerMap[a.hash] ?? []) ids.add(id);
    }
    return [...ids];
  }, [pendingDelete, ownerMap]);

  const allLoadedSelected = assets.length > 0 && selected.size >= assets.length;

  return (
    <div className="h-full w-full overflow-y-auto p-6">
      <div className="mx-auto flex max-w-[1100px] flex-col gap-4">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-[20px] leading-[25px] font-semibold">素材库</h1>
            <p className="mt-1 text-[13px] leading-[18px]" style={{ color: "var(--text-tertiary)" }}>
              所有项目生成的图都在这里。共 {total} 个，已加载 {assets.length} 个。
            </p>
          </div>

          {/* 右上角：项目筛选 */}
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={filter.kind === "project" ? filter.id : filter.kind}
              onChange={(e) => {
                const v = e.target.value;
                if (v === "all") setFilter({ kind: "all" });
                else if (v === "orphan") setFilter({ kind: "orphan" });
                else setFilter({ kind: "project", id: v });
              }}
              aria-label="按项目筛选"
              className="h-[32px] rounded-[8px] px-2.5 text-[13px] leading-[18px]"
              style={{
                background: "var(--surface-control)",
                color: "var(--text-primary)",
                border: "0.5px solid var(--border-subtle)",
              }}
            >
              <option value="all">全部项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
              <option value="orphan">未被项目引用</option>
            </select>
          </div>
        </header>

        {/* 多选工具条 */}
        <div
          className="flex flex-wrap items-center gap-2 rounded-[10px] px-2.5 py-2"
          style={{
            background: "var(--surface-raised)",
            border: "0.5px solid var(--border-subtle)",
          }}
          data-role="assets-toolbar"
        >
          <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
            已选 {selected.size} 个
          </span>
          <button
            type="button"
            disabled={assets.length === 0}
            onClick={() => (allLoadedSelected ? setSelected(new Set()) : selectAllLoaded())}
            className="h-[28px] rounded-[7px] px-2 text-[12px] leading-[16px] disabled:opacity-40"
            style={{ border: "0.5px solid var(--border-strong)", color: "var(--text-primary)" }}
          >
            {allLoadedSelected ? "取消全选" : `全选已加载（${assets.length}）`}
          </button>
          <button
            type="button"
            data-role="assets-batch-download"
            disabled={selected.size === 0 || busy !== null}
            title="把选中的素材下载到默认下载目录"
            onClick={() => void downloadMany(selectedAssets)}
            className="flex h-[28px] items-center gap-1 rounded-[7px] px-2 text-[12px] leading-[16px] disabled:opacity-40"
            style={{ border: "0.5px solid var(--border-strong)", color: "var(--text-primary)" }}
          >
            <Download size={13} aria-hidden />
            批量下载
          </button>
          <button
            type="button"
            data-role="assets-batch-delete"
            disabled={selected.size === 0 || busy !== null}
            onClick={() => setPendingDelete(selectedAssets)}
            className="flex h-[28px] items-center gap-1 rounded-[7px] px-2 text-[12px] leading-[16px] disabled:opacity-40"
            style={{ border: "0.5px solid var(--border-strong)", color: "var(--status-danger)" }}
          >
            <Trash2 size={13} aria-hidden />
            批量删除
          </button>
          {busy && (
            <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
              {busy}
            </span>
          )}
        </div>
        {loading && (
          <p className="text-[13px] leading-[18px]" style={{ color: "var(--text-tertiary)" }}>
            加载中…
          </p>
        )}
        {!loading && assets.length === 0 && (
          <p className="text-[13px] leading-[18px]" style={{ color: "var(--text-tertiary)" }}>
            {filter.kind === "all"
              ? "还没有素材。在画布上生成或导入图片后会出现在这里。"
              : "没有符合筛选条件的素材。"}
          </p>
        )}

        {/* 瀑布流：按最短列分配，卡片高度随原图比例变化 */}
        <div ref={containerRef} className="flex items-start" style={{ gap: GAP }}>
          {columns.items.map((col, ci) => (
            <div
              key={ci}
              className="flex flex-col"
              style={{ width: columns.colWidth, gap: GAP }}
            >
              {col.map((asset) => {
                const t = thumbs[asset.hash];
                const ratio =
                  t && t.width > 0 && t.height > 0 ? Math.min(t.height / t.width, MAX_TALL) : 1;
                const isSelected = selected.has(asset.hash);
                const owners = ownerMap[asset.hash] ?? [];
                return (
                  <div
                    key={asset.hash}
                    data-role="asset-card"
                    className="flex flex-col overflow-hidden rounded-[12px]"
                    style={{
                      background: "var(--surface-raised)",
                      border: isSelected
                        ? "1.5px solid var(--selection)"
                        : "0.5px solid var(--border-subtle)",
                    }}
                  >
                    <button
                      type="button"
                      aria-label={isSelected ? "取消选中" : "选中"}
                      aria-pressed={isSelected}
                      onClick={(e) => toggleSelect(asset.hash, e.shiftKey)}
                      className="relative block w-full"
                      style={{
                        aspectRatio: `${1} / ${ratio}`,
                        background: "var(--surface-control)",
                      }}
                    >
                      {t ? (
                        <img
                          src={t.url}
                          alt=""
                          aria-hidden
                          draggable={false}
                          decoding="async"
                          className="h-full w-full"
                          style={{ objectFit: "cover", display: "block" }}
                        />
                      ) : null}
                      <span
                        className="absolute top-1.5 left-1.5 flex h-[18px] w-[18px] items-center justify-center rounded-full"
                        style={{
                          background: isSelected ? "var(--selection)" : "var(--surface-raised)",
                          border: isSelected ? "none" : "0.5px solid var(--border-strong)",
                          color: "var(--accent-text)",
                          opacity: isSelected ? 1 : 0.75,
                        }}
                      >
                        {isSelected && <Check size={12} aria-hidden />}
                      </span>
                    </button>

                    <div className="flex flex-col gap-1 p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className="truncate text-[12px] leading-[16px]"
                          title={assetLabel(asset)}
                          style={{ fontFamily: "var(--font-mono)" }}
                        >
                          {assetLabel(asset)}
                        </span>
                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            aria-label="预览原图"
                            title="预览原图"
                            data-role="asset-preview"
                            onClick={() =>
                              setPreviewIndex(assets.findIndex((a) => a.hash === asset.hash))
                            }
                            className="flex h-[24px] w-[24px] items-center justify-center rounded-[6px]"
                            style={{ color: "var(--text-tertiary)" }}
                          >
                            <Eye size={13} aria-hidden />
                          </button>
                          <button
                            type="button"
                            aria-label="下载"
                            title="下载到默认下载目录"
                            data-role="asset-download"
                            disabled={busy !== null}
                            onClick={() => void downloadMany([asset])}
                            className="flex h-[24px] w-[24px] items-center justify-center rounded-[6px] disabled:opacity-40"
                            style={{ color: "var(--text-tertiary)" }}
                          >
                            <Download size={13} aria-hidden />
                          </button>
                          <button
                            type="button"
                            aria-label="删除素材"
                            title="删除素材"
                            data-role="asset-delete"
                            disabled={busy !== null}
                            onClick={() => setPendingDelete([asset])}
                            className="flex h-[24px] w-[24px] items-center justify-center rounded-[6px] disabled:opacity-40"
                            style={{ color: "var(--status-danger)" }}
                          >
                            <Trash2 size={13} aria-hidden />
                          </button>
                        </div>
                      </div>
                      <span
                        className="text-[12px] leading-[16px]"
                        style={{ color: "var(--text-tertiary)" }}
                      >
                        {asset.mime} · {formatBytes(asset.bytes)}
                      </span>
                      <span
                        className="truncate text-[12px] leading-[16px]"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {owners.length === 0 ? "未被引用" : owners.map(projectName).join("、")}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>

        {/* 滚动加载哨兵 */}
        <div ref={sentinelRef} className="py-2 text-center">
          {loadingMore && (
            <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
              加载中…
            </span>
          )}
          {!loadingMore && !hasMore && assets.length > 0 && (
            <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
              已加载全部 {assets.length} 个素材
            </span>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={pendingDelete !== null}
        title={
          pendingDelete && pendingDelete.length > 1
            ? `删除选中的 ${pendingDelete.length} 个素材？`
            : `删除素材「${pendingDelete?.[0] ? assetLabel(pendingDelete[0]) : ""}」？`
        }
        danger
        busy={busy !== null}
        confirmLabel="删除素材"
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      >
        <div className="flex flex-col gap-2 text-[13px] leading-[18px]">
          <p style={{ color: "var(--text-secondary)" }}>
            文件会从磁盘删除（共 {formatBytes(pendingBytes)}），
            <strong style={{ color: "var(--text-primary)" }}>无法恢复</strong>。
          </p>
          {pendingOwners.length > 0 ? (
            <p
              className="rounded-[8px] p-2 text-[12px] leading-[16px]"
              style={{
                background: "var(--status-warning-surface)",
                color: "var(--status-warning)",
              }}
            >
              其中有素材正被 {pendingOwners.length} 个项目引用（
              {pendingOwners.map(projectName).join("、")}），删除后这些画布上的图片将无法显示。
            </p>
          ) : (
            <p
              className="rounded-[8px] p-2 text-[12px] leading-[16px]"
              style={{
                background: "var(--status-info-surface)",
                color: "var(--status-info)",
              }}
            >
              这些素材没有被任何项目引用，可以放心删除。
            </p>
          )}
        </div>
      </ConfirmDialog>

      {previewIndex !== null && assets[previewIndex] && (
        <AssetLightbox
          assets={assets}
          index={previewIndex}
          onIndexChange={setPreviewIndex}
          onClose={() => setPreviewIndex(null)}
          onDownload={(asset) => void downloadMany([asset])}
          downloadDisabled={busy !== null}
          downloadHint="请先在设置中配置默认下载目录"
        />
      )}
    </div>
  );
}
