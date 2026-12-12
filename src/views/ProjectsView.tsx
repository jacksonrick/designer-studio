import { useEffect, useState } from "react";
import { Copy, FolderPlus, Pencil, Trash2 } from "lucide-react";
import { useProjectStore } from "../store/projects";
import { useSettingsStore } from "../store/settings";
import { AssetThumb } from "../canvas/AssetThumb";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import type { ProjectMeta } from "../lib/ipc";

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 我的项目：一个项目 = 一张画布 */
export function ProjectsView() {
  const items = useProjectStore((s) => s.items);
  const currentId = useProjectStore((s) => s.currentId);
  const loading = useProjectStore((s) => s.loading);
  const error = useProjectStore((s) => s.error);
  const load = useProjectStore((s) => s.load);
  const open = useProjectStore((s) => s.open);
  const create = useProjectStore((s) => s.create);
  const rename = useProjectStore((s) => s.rename);
  const duplicate = useProjectStore((s) => s.duplicate);
  const remove = useProjectStore((s) => s.remove);
  const setActiveNav = useSettingsStore((s) => s.setActiveNav);

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  /** 待确认删除的项目（null = 弹窗关闭） */
  const [pendingDelete, setPendingDelete] = useState<ProjectMeta | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    void load();
  }, [load]);

  async function openProject(id: string) {
    // 切项目前会先落盘当前项目；落盘失败就不切，错误已经写进 store，留在本页显示
    const opened = await open(id);
    if (opened) setActiveNav("canvas");
  }

  async function newProject() {
    const id = await create("未命名项目");
    if (id) setActiveNav("canvas");
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await remove(pendingDelete.id);
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="h-full w-full overflow-y-auto p-6">
      <div className="mx-auto flex max-w-[980px] flex-col gap-5">
        <header className="flex items-center justify-between gap-4">
          <div>
            <h1 className="text-[20px] leading-[25px] font-semibold">我的项目</h1>
            <p className="mt-1 text-[13px] leading-[18px]" style={{ color: "var(--text-tertiary)" }}>
              一个项目就是一张画布：节点、素材、对话记录都保存在项目里。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void newProject()}
            className="flex h-[32px] items-center gap-1.5 rounded-[8px] px-3 text-[13px] leading-[18px] font-medium"
            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
          >
            <FolderPlus size={15} aria-hidden />
            <span>新建项目</span>
          </button>
        </header>

        {error && (
          <p className="text-[13px] leading-[18px]" style={{ color: "var(--status-danger)" }}>
            {error}
          </p>
        )}

        {loading && items.length === 0 && (
          <p className="text-[13px] leading-[18px]" style={{ color: "var(--text-tertiary)" }}>
            加载中…
          </p>
        )}

        {!loading && items.length === 0 && (
          <div
            className="rounded-[12px] p-8 text-center"
            style={{
              background: "var(--surface-raised)",
              border: "0.5px solid var(--border-subtle)",
            }}
          >
            <p className="text-[13px] leading-[18px]" style={{ color: "var(--text-secondary)" }}>
              还没有项目。新建一个项目，然后在画布上开始创作。
            </p>
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {items.map((p) => (
            <div
              key={p.id}
              className="flex flex-col overflow-hidden rounded-[12px]"
              style={{
                background: "var(--surface-raised)",
                border: `0.5px solid var(--border-subtle)`,
              }}
            >
              <button
                type="button"
                onClick={() => void openProject(p.id)}
                className="flex h-[132px] w-full items-center justify-center overflow-hidden"
                style={{ background: "var(--surface-control)" }}
                aria-label={`打开项目 ${p.name}`}
              >
                {p.cover_hash ? (
                  <AssetThumb
                    hash={p.cover_hash}
                    size={132}
                    style={{ width: "100%", height: "100%", borderRadius: 0 }}
                  />
                ) : (
                  <span className="text-[12px]" style={{ color: "var(--text-tertiary)" }}>
                    空画布
                  </span>
                )}
                {p.id === currentId && (
                  <div 
                    className="absolute top-2 left-2 rounded-[6px] px-1.5 py-0.5 text-[12px] leading-[16px]"
                    style={{background: "var(--surface-raised)", color: "var(--text-tertiary)"}}
                  >
                    当前画布
                  </div>
                )}
              </button>

              <div className="flex flex-col gap-2 p-3">
                {renamingId === p.id ? (
                  <form
                    className="flex items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void rename(p.id, draft);
                      setRenamingId(null);
                    }}
                  >
                    <input
                      autoFocus
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      className="min-w-0 flex-1 rounded-[8px] px-2 text-[13px] leading-[18px] h-[24px]"
                      style={{
                        background: "var(--surface-control)",
                        color: "var(--text-primary)",
                        border: "0.5px solid var(--border-subtle)",
                      }}
                    />
                    <button
                      type="submit"
                      className="text-[12px] leading-[16px] px-1 py-1 rounded-[8px]"
                      style={{ color: "var(--accent)" }}
                    >
                      保存
                    </button>
                  </form>
                ) : (
                  <div
                    onClick={() => void openProject(p.id)}
                    className="truncate text-left text-[15px] leading-[20px] font-medium"
                  >
                    {p.name}
                  </div>
                )}

                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                    {p.node_count} 个节点 · {formatTime(p.updated_at)}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      aria-label="重命名"
                      title="重命名"
                      onClick={() => {
                        setRenamingId(p.id);
                        setDraft(p.name);
                      }}
                      className="flex h-[28px] w-[28px] items-center justify-center rounded-[8px]"
                      style={{ color: "var(--text-tertiary)" }}
                    >
                      <Pencil size={14} aria-hidden />
                    </button>
                    <button
                      type="button"
                      aria-label="复制项目"
                      title="复制项目"
                      onClick={() => void duplicate(p.id)}
                      className="flex h-[28px] w-[28px] items-center justify-center rounded-[8px]"
                      style={{ color: "var(--text-tertiary)" }}
                    >
                      <Copy size={14} aria-hidden />
                    </button>
                    <button
                      type="button"
                      aria-label="删除项目"
                      title="删除项目"
                      onClick={() => setPendingDelete(p)}
                      className="flex h-[28px] w-[28px] items-center justify-center rounded-[8px]"
                      style={{ color: "var(--status-danger)" }}
                    >
                      <Trash2 size={14} aria-hidden />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>

      <ConfirmDialog
        open={pendingDelete !== null}
        title={pendingDelete ? `删除项目「${pendingDelete.name}」？` : "删除项目？"}
        danger
        busy={deleting}
        confirmLabel="删除项目"
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      >
        <div className="flex flex-col gap-2 text-[13px] leading-[18px]">
          <p style={{ color: "var(--text-secondary)" }}>
            画布上的 {pendingDelete?.node_count ?? 0} 个节点、连线与对话记录会被删除，
            <strong style={{ color: "var(--text-primary)" }}>无法恢复</strong>。
          </p>
          <p
            className="rounded-[8px] p-2 text-[12px] leading-[16px]"
            style={{
              background: "var(--status-info-surface)",
              color: "var(--status-info)",
            }}
          >
            项目里用到的图片会保留在素材库，不会被删除。
          </p>
        </div>
      </ConfirmDialog>
    </div>
  );
}
