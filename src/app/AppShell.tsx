import { useEffect, useRef, useState } from "react";
import { CanvasView } from "../canvas/CanvasView";
import { CanvasToolbar } from "../canvas/CanvasToolbar";
import { ProjectsView } from "../views/ProjectsView";
import { SkillsView } from "../views/SkillsView";
import { AssetsView } from "../views/AssetsView";
import { ToolboxView } from "../views/ToolboxView";
import { SettingsView } from "../views/SettingsView";
import { Sidebar } from "./Sidebar";
import { ToastHost } from "../components/ui/Toast";
import { useSettingsStore } from "../store/settings";
import { useProjectStore } from "../store/projects";
import { useCanvasStore } from "../store/canvas";
import { formatSavedAt } from "../lib/time";
import { useSaveOnClose } from "./useSaveOnClose";

/** 项目名：点击即可改名（Enter / 失焦提交，Esc 取消） */
function ProjectTitle() {
  const name = useProjectStore((s) => s.currentName);
  const currentId = useProjectStore((s) => s.currentId);
  const rename = useProjectStore((s) => s.rename);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      setDraft(name);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [editing, name]);

  function commit() {
    const next = draft.trim();
    setEditing(false);
    if (!currentId || !next || next === name) return;
    void rename(currentId, next);
  }

  if (editing) {
    return (
      <input
        ref={inputRef}
        data-role="project-name-input"
        aria-label="项目名"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            setEditing(false);
          }
        }}
        className="min-w-0 max-w-[260px] px-1.5 rounded"
        style={{
          background: "var(--surface-control)",
          color: "var(--text-primary)",
          border: "0.5px solid var(--border-strong)",
        }}
      />
    );
  }

  return (
    <button
      type="button"
      data-role="project-name"
      onClick={() => setEditing(true)}
      title="点击改名"
      className="min-w-0 truncate rounded-[6px] px-1.5 py-0.5 text-[13px] leading-[18px] font-medium hover:bg-[var(--surface-control)]"
      style={{ color: "var(--text-primary)" }}
    >
      {name || "未打开项目"}
    </button>
  );
}

/** 保存状态：已保存 / 未保存 / 保存中 + 最近保存时间 */
function SaveStatus() {
  const saving = useProjectStore((s) => s.saving);
  const lastSavedAt = useProjectStore((s) => s.lastSavedAt);
  const dirty = useCanvasStore((s) => s.dirty);
  // 每 30 秒刷新一次「几分钟前」
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, []);

  const label = saving ? "保存中…" : dirty ? "未保存" : "已保存";
  const time = formatSavedAt(lastSavedAt);
  return (
    <span
      data-role="save-status"
      className="shrink-0 text-[12px] leading-[16px]"
      style={{ color: dirty ? "var(--status-warning)" : "var(--text-tertiary)" }}
    >
      {label}
      {!saving && time ? ` · ${time}` : ""}
    </span>
  );
}

export function AppShell() {
  const activeNav = useSettingsStore((s) => s.activeNav);

  // 关窗前先落盘（自动保存有 800ms 防抖，直接关会丢掉最后一次改动）
  useSaveOnClose();

  const load = useProjectStore((s) => s.load);
  const open = useProjectStore((s) => s.open);
  const create = useProjectStore((s) => s.create);
  const currentId = useProjectStore((s) => s.currentId);

  // 启动：载入项目列表；没有项目就建一个，保证进来就能画
  useEffect(() => {
    void (async () => {
      await load();
      const { items, currentId: id } = useProjectStore.getState();
      if (id) return;
      if (items.length > 0) await open(items[0]!.id);
      else await create("未命名项目");
    })();
  }, [load, open, create]);

  // 全局兜底：文件被拖到画布 / 工具箱以外的地方时，阻止 WebView 直接把文件当页面打开
  // （那会整页跳转、丢掉当前画布）。各处的拖放区自己的处理不受影响。
  useEffect(() => {
    const onDragOver = (e: DragEvent) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files")) e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files")) e.preventDefault();
    };
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  return (
    <div className="flex h-full w-full overflow-hidden" style={{ background: "var(--surface-app)" }}>
      <Sidebar />

      <main className="relative flex min-w-0 flex-1 flex-col">
        {activeNav === "canvas" && (
          <header
            className="flex h-[40px] shrink-0 items-center justify-between gap-3 px-3 pt-[8px]"
            data-role="topbar"
          >
            <div className="flex min-w-0 items-center gap-2">
              <ProjectTitle />
              {currentId && (
                <>
                  <span
                    className="h-3.5 w-px shrink-0"
                    style={{ background: "var(--border-subtle)" }}
                    aria-hidden
                  />
                  <SaveStatus />
                </>
              )}
            </div>
            <CanvasToolbar />
          </header>
        )}

        {/* 内容层：一张圆角卡片（照 LibTV）—— 左沿贴左侧栏、上 / 右 / 下留缝，左上角圆角露在外壳底色上 */}
        <div className="relative min-h-0 flex-1 pr-2 pb-2 pt-2">
          <div className="content-card relative h-full w-full">
            {activeNav === "projects" && <ProjectsView />}
            {activeNav === "canvas" && <CanvasView />}
            {activeNav === "skills" && <SkillsView />}
            {activeNav === "assets" && <AssetsView />}
            {activeNav === "toolbox" && <ToolboxView />}
            {activeNav === "settings" && <SettingsView />}
          </div>
        </div>
      </main>

      <ToastHost />
    </div>
  );
}
