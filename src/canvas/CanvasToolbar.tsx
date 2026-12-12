import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  FolderOpen,
  ImagePlus,
  Loader2,
  Plus,
  Redo2,
  Type as TypeIcon,
  Undo2,
} from "lucide-react";
import { putAsset } from "../lib/assets";
import { shortcut } from "../lib/platform";
import { useCanvasStore } from "../store/canvas";
import { ChatOpenButton } from "../chat/ChatOpenButton";
import { AssetPickerModal } from "../views/assets/AssetPickerModal";
import { viewportCenterFlow } from "./flowPosition";
import { addImportedAssetNodes, type ImportedAsset } from "./importFiles";
import { nextTaskTitle, SKETCH_TASK_ID } from "./tasks";
import { useSketchStore } from "./sketch/sketchStore";

/** 空白处新建节点只能做这些：生图（文生图 / GIF / SVG）或手绘 */
const FRESH_TASKS: { toolId: string; label: string }[] = [
  { toolId: "generate", label: "文生图" },
  { toolId: "gif", label: "GIF 动图" },
  { toolId: "svg", label: "SVG 矢量" },
  { toolId: SKETCH_TASK_ID, label: "手绘参考图" },
];

/** 图片节点卡片（宽固定 240；空白节点按 1:1 占位 240 高）；用于把落点当中心 */
const IMAGE_CARD_W = 240;
const IMAGE_CARD_H = 240;
/** 提示词节点卡片（`TextNode` 宽 260，高度随内容，取一个大致高度把落点当中心） */
const PROMPT_CARD_W = 260;
const PROMPT_CARD_H = 160;

/**
 * 画布工具条：只放「往画布里放东西」和撤销 / 重做。
 *
 * 位置：顶栏右侧（与项目名同一栏），不在画布内 —— 画布上只有节点与连线。
 * AI 能力不在这里：它们在节点上（选中节点后下方长出参数面板）。
 */
export function CanvasToolbar() {
  const undo = useCanvasStore((s) => s.undo);
  const redo = useCanvasStore((s) => s.redo);
  const canUndo = useCanvasStore((s) => s.past.length > 0);
  const canRedo = useCanvasStore((s) => s.future.length > 0);
  const addImageNode = useCanvasStore((s) => s.addImageNode);
  const addTextNode = useCanvasStore((s) => s.addTextNode);
  const selectOnly = useCanvasStore((s) => s.selectOnly);
  const openSketch = useSketchStore((s) => s.openSketch);

  const fileRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const importMenuRef = useRef<HTMLDivElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    if (!menuOpen && !importMenuOpen) return;
    function onPointerDown(e: PointerEvent) {
      const target = e.target as Node;
      if (menuOpen && !menuRef.current?.contains(target)) setMenuOpen(false);
      if (importMenuOpen && !importMenuRef.current?.contains(target)) setImportMenuOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setMenuOpen(false);
        setImportMenuOpen(false);
      }
    }
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen, importMenuOpen]);

  /** 新建一个空白节点：任务固定，节点名 = 任务名 + 序号；落点固定在可视区域正中间（不跟节点数走） */
  function newTaskNode(toolId: string) {
    const center = viewportCenterFlow();
    const store = useCanvasStore.getState();
    const id = addImageNode({
      title: nextTaskTitle(toolId, store.nodes),
      x: center.x - IMAGE_CARD_W / 2,
      y: center.y - IMAGE_CARD_H / 2,
      status: "idle",
      toolId,
    });
    selectOnly(id);
    if (toolId === SKETCH_TASK_ID) openSketch(id);
    setMenuOpen(false);
  }

  /** 新建提示词节点：同样落在可视区域正中间 */
  function newPromptNode() {
    const center = viewportCenterFlow();
    const promptCount = useCanvasStore.getState().nodes.filter((n) => n.type === "text").length;
    const id = addTextNode({
      title: `提示词 ${promptCount + 1}`,
      x: center.x - PROMPT_CARD_W / 2,
      y: center.y - PROMPT_CARD_H / 2,
    });
    selectOnly(id);
  }

  async function onFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      const items: ImportedAsset[] = [];
      for (const file of [...files]) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const mime = file.type || "image/png";
        const asset = await putAsset(bytes, mime, file.name);
        items.push({
          title: file.name.replace(/\.[^.]+$/, "") || "导入图片",
          hash: asset.hash,
          mime,
        });
      }
      // 第一张在可视区域正中间，其余依次往右排、换行接在下面（同一批内部不重合）
      await addImportedAssetNodes(items, viewportCenterFlow());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  /** 从素材库多选导入：第一张在可视区域正中间，其余依次往右排 */
  async function onPickAssets(assets: { hash: string; name: string | null; mime: string }[]) {
    setPickerOpen(false);
    if (assets.length === 0) return;
    setError(null);
    try {
      await addImportedAssetNodes(
        assets.map((asset) => ({
          title: asset.name?.replace(/\.[^.]+$/, "").trim() || asset.hash.slice(0, 8),
          hash: asset.hash,
          mime: asset.mime,
        })),
        viewportCenterFlow(),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="flex items-center gap-1" role="toolbar" aria-label="画布工具">
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => void onFiles(e.target.files)}
      />
      <div className="relative flex items-center" ref={menuRef}>
        <button
          type="button"
          data-role="toolbar-new-image"
          onClick={() => newTaskNode("generate")}
          title="新建一个文生图节点，选中后在下方填提示词与参数"
          className="flex h-[28px] items-center gap-1.5 rounded-l-[8px] px-2 text-[13px] leading-[18px] hover:bg-[var(--surface-control)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <Plus size={15} aria-hidden />
          <span>图片节点</span>
        </button>
        <button
          type="button"
          data-role="toolbar-new-image-menu"
          aria-label="选择新建节点的任务"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((v) => !v)}
          title="新建 GIF / SVG / 手绘节点"
          className="flex h-[28px] w-[22px] items-center justify-center rounded-r-[8px] hover:bg-[var(--surface-control)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <ChevronDown size={14} aria-hidden />
        </button>

        {menuOpen && (
          <div
            data-role="toolbar-new-image-options"
            className="chrome absolute top-[34px] right-0 z-40 flex w-[160px] flex-col gap-0.5 rounded-[12px] border p-1.5"
            style={{
              background: "var(--surface-raised)",
              borderColor: "var(--border-subtle)",
            }}
          >
            {FRESH_TASKS.map((task) => (
              <button
                key={task.toolId}
                type="button"
                onClick={() => newTaskNode(task.toolId)}
                className="rounded-[8px] px-2 py-1.5 text-left text-[13px] leading-[18px] hover:bg-[var(--surface-control)]"
                style={{ color: "var(--text-primary)" }}
              >
                {task.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <button
        type="button"
        data-role="toolbar-new-prompt"
        onClick={newPromptNode}
        title="添加提示词节点：可以让模型帮你写提示词，也能被别的节点引用"
        className="flex h-[28px] items-center gap-1.5 rounded-[8px] px-2 text-[13px] leading-[18px] hover:bg-[var(--surface-control)]"
        style={{ color: "var(--text-secondary)" }}
      >
        <TypeIcon size={15} aria-hidden />
        <span>提示词节点</span>
      </button>

      <div className="relative flex items-center" ref={importMenuRef}>
        <button
          type="button"
          data-role="toolbar-import"
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
          title="导入本地图片到画布"
          className="flex h-[28px] items-center gap-1.5 rounded-l-[8px] px-2 text-[13px] leading-[18px] hover:bg-[var(--surface-control)] disabled:opacity-40"
          style={{ color: "var(--text-secondary)" }}
        >
          {uploading ? <Loader2 size={15} className="animate-spin" aria-hidden /> : <ImagePlus size={15} aria-hidden />}
          <span>导入图片</span>
        </button>
        <button
          type="button"
          data-role="toolbar-import-menu"
          aria-label="选择导入方式"
          aria-expanded={importMenuOpen}
          onClick={() => setImportMenuOpen((v) => !v)}
          title="从素材库选择图片导入"
          className="flex h-[28px] w-[22px] items-center justify-center rounded-r-[8px] hover:bg-[var(--surface-control)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <ChevronDown size={14} aria-hidden />
        </button>

        {importMenuOpen && (
          <div
            data-role="toolbar-import-options"
            className="chrome absolute top-[34px] right-0 z-40 flex w-[180px] flex-col gap-0.5 rounded-[12px] border p-1.5"
            style={{
              background: "var(--surface-raised)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <button
              type="button"
              data-role="toolbar-import-local"
              onClick={() => {
                setImportMenuOpen(false);
                fileRef.current?.click();
              }}
              className="flex items-center gap-1.5 rounded-[8px] px-2 py-1.5 text-left text-[13px] leading-[18px] hover:bg-[var(--surface-control)]"
              style={{ color: "var(--text-primary)" }}
            >
              <ImagePlus size={14} aria-hidden />
              <span>本地文件…</span>
            </button>
            <button
              type="button"
              data-role="toolbar-import-library"
              onClick={() => {
                setImportMenuOpen(false);
                setPickerOpen(true);
              }}
              className="flex items-center gap-1.5 rounded-[8px] px-2 py-1.5 text-left text-[13px] leading-[18px] hover:bg-[var(--surface-control)]"
              style={{ color: "var(--text-primary)" }}
            >
              <FolderOpen size={14} aria-hidden />
              <span>从素材库选择…</span>
            </button>
          </div>
        )}
      </div>

      <span className="mx-1 h-4 w-px" style={{ background: "var(--border-subtle)" }} aria-hidden />

      <button
        type="button"
        onClick={undo}
        disabled={!canUndo}
        title={`撤销 ${shortcut("Z")}`}
        aria-label="撤销"
        className="flex h-[28px] w-[28px] items-center justify-center rounded-[8px] hover:bg-[var(--surface-control)] disabled:opacity-40"
        style={{ color: "var(--text-secondary)" }}
      >
        <Undo2 size={15} aria-hidden />
      </button>
      <button
        type="button"
        onClick={redo}
        disabled={!canRedo}
        title={`重做 ${shortcut("Z", "shift")}`}
        aria-label="重做"
        className="flex h-[28px] w-[28px] items-center justify-center rounded-[8px] hover:bg-[var(--surface-control)] disabled:opacity-40"
        style={{ color: "var(--text-secondary)" }}
      >
        <Redo2 size={15} aria-hidden />
      </button>

      <span className="mx-1 h-4 w-px" style={{ background: "var(--border-subtle)" }} aria-hidden />

      {/* Agent 入口：撤销 / 重做之后，多色图标（显隐按项目记住） */}
      <ChatOpenButton />

      {error && (
        <span className="px-2 text-[12px] leading-[16px]" style={{ color: "var(--status-danger)" }}>
          {error}
        </span>
      )}

      {/* 从素材库多选导入（卡片走缩略图，不读原图） */}
      <AssetPickerModal
        open={pickerOpen}
        selected={[]}
        onClose={() => setPickerOpen(false)}
        onConfirm={(assets) => void onPickAssets(assets)}
      />
    </div>
  );
}
