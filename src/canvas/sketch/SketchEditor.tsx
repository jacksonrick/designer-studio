/**
 * 手绘参考图编辑器（居中弹窗，画布保持节点比例，对标 ChatGPT 手绘）。
 *
 * - 顶部居中工具条：画笔 / 文字 / 图形（线·箭头·矩形·圆·三角·菱形·星·心）/ 橡皮 / 清空；
 * - 右上：撤销 / 重做；左上：关闭；右下：确认；底部：调色板；左侧：竖向笔触粗细滑杆；
 * - 图形与文字是「对象」：画完自动选中，可拖动、拖手柄缩放、点调色板改色、删除；
 * - 笔画不是对象：只能用橡皮按像素擦除，或撤销；
 * - 确认后导出**白底** PNG 落资产，变成该节点的图（并保留文档，之后可再编辑）。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Circle,
  Diamond,
  Eraser,
  Heart,
  Pencil,
  Redo2,
  Shapes,
  Slash,
  Square,
  Star,
  Trash2,
  Triangle,
  Type as TypeIcon,
  Undo2,
  X,
} from "lucide-react";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import { putAsset } from "../../lib/assets";
import { useCanvasStore, type StudioNode } from "../../store/canvas";
import { useSketchStore } from "./sketchStore";
import {
  HANDLES,
  SKETCH_COLORS,
  SKETCH_EXPORT_BACKGROUND,
  SKETCH_WIDTH_DEFAULT,
  SKETCH_WIDTH_MAX,
  SKETCH_WIDTH_MIN,
  cloneDoc,
  createDoc,
  drawItem,
  handlePoint,
  hitTest,
  isDocEmpty,
  isSelectable,
  isValidDoc,
  itemBounds,
  measureText,
  renderDoc,
  resizeBox,
  scaleItem,
  simplifyPoints,
  textSizeForWidth,
  translateItem,
  type HandleId,
  type SketchBox,
  type SketchDoc,
  type SketchItem,
  type SketchPoint,
  type SketchShapeKind,
  type SketchText,
} from "./doc";

type Tool = "pen" | "text" | "shape" | "eraser";

const MAX_HISTORY = 60;
/** 画布区四周留给控件的边距（左 64 + 右 32 / 上 64 + 下 72），弹窗尺寸 = 画布显示尺寸 + 这圈边距 */
const STAGE_PAD_X = 96;
const STAGE_PAD_Y = 136;
/** 选中手柄的命中半径（屏幕像素） */
const HANDLE_HIT_PX = 12;
/** 命中对象的容差（屏幕像素） */
const HIT_TOLERANCE_PX = 8;

const TOOLS: { id: Tool; label: string; icon: typeof Pencil }[] = [
  { id: "pen", label: "画笔", icon: Pencil },
  { id: "text", label: "文字", icon: TypeIcon },
  { id: "shape", label: "图形", icon: Shapes },
  { id: "eraser", label: "橡皮", icon: Eraser },
];

const SHAPES: { id: SketchShapeKind; label: string; icon: typeof Square }[] = [
  { id: "line", label: "线", icon: Slash },
  { id: "arrow", label: "箭头", icon: ArrowUpRight },
  { id: "rect", label: "矩形", icon: Square },
  { id: "ellipse", label: "圆", icon: Circle },
  { id: "triangle", label: "三角形", icon: Triangle },
  { id: "diamond", label: "菱形", icon: Diamond },
  { id: "star", label: "星形", icon: Star },
  { id: "heart", label: "心形", icon: Heart },
];

type Drag =
  | { mode: "draw"; item: SketchItem }
  | { mode: "move"; id: string; start: SketchPoint; original: SketchItem; before: SketchDoc; moved: boolean }
  | {
      mode: "scale";
      id: string;
      handle: HandleId;
      from: SketchBox;
      original: SketchItem;
      before: SketchDoc;
      moved: boolean;
    };

interface TextDraft {
  /** 正在编辑已有文字时带上它的 id */
  id?: string;
  x: number;
  y: number;
  value: string;
  size: number;
  color: string;
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 导出白底 PNG（先在透明画布重放，擦除生效后再铺白底） */
async function exportPng(doc: SketchDoc): Promise<Blob> {
  const scratch = document.createElement("canvas");
  scratch.width = doc.w;
  scratch.height = doc.h;
  const sctx = scratch.getContext("2d");
  if (!sctx) throw new Error("无法创建导出画布");
  renderDoc(sctx, doc);

  const out = document.createElement("canvas");
  out.width = doc.w;
  out.height = doc.h;
  const octx = out.getContext("2d");
  if (!octx) throw new Error("无法创建导出画布");
  octx.fillStyle = SKETCH_EXPORT_BACKGROUND;
  octx.fillRect(0, 0, doc.w, doc.h);
  octx.drawImage(scratch, 0, 0);

  const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("无法导出手绘图");
  return blob;
}

export function SketchEditor() {
  const editing = useSketchStore((s) => s.editing);
  const closeSketch = useSketchStore((s) => s.closeSketch);
  const nodes = useCanvasStore((s) => s.nodes);
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  const pushHistory = useCanvasStore((s) => s.pushHistory);

  const node: StudioNode | undefined = editing
    ? nodes.find((n) => n.id === editing.nodeId)
    : undefined;

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const past = useRef<SketchDoc[]>([]);
  const future = useRef<SketchDoc[]>([]);
  const docRef = useRef<SketchDoc | null>(null);

  const [doc, setDocState] = useState<SketchDoc>(() => createDoc("1:1"));
  const [tool, setTool] = useState<Tool>("pen");
  const [shapeKind, setShapeKind] = useState<SketchShapeKind>("rect");
  const [shapeMenuOpen, setShapeMenuOpen] = useState(false);
  const [color, setColor] = useState<string>(SKETCH_COLORS[0]);
  const [width, setWidth] = useState<number>(SKETCH_WIDTH_DEFAULT);
  const [draft, setDraft] = useState<SketchItem | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);
  /** 文字草稿同步放一份 ref：失焦 / 点画布 / 切工具都要能立刻提交，不能等 state 刷新 */
  const textDraftRef = useRef<TextDraft | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  const [viewport, setViewport] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  const [stage, setStage] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [historyTick, setHistoryTick] = useState(0);

  const setTextDraftBoth = useCallback((next: TextDraft | null) => {
    textDraftRef.current = next;
    setTextDraft(next);
  }, []);

  const setDoc = useCallback((next: SketchDoc) => {
    docRef.current = next;
    setDocState(next);
  }, []);

  /* 打开时载入：已有草图就接着编辑，否则按节点比例新建空白画布 */
  useEffect(() => {
    if (!editing || !node) return;
    const saved = node.data.sketch;
    const next = isValidDoc(saved) ? cloneDoc(saved) : createDoc(node.data.aspect ?? "1:1");
    past.current = [];
    future.current = [];
    dragRef.current = null;
    setDoc(next);
    setTool("pen");
    setShapeKind("rect");
    setShapeMenuOpen(false);
    setColor(SKETCH_COLORS[0]);
    setWidth(SKETCH_WIDTH_DEFAULT);
    setDraft(null);
    setSelectedId(null);
    setTextDraftBoth(null);
    setClearOpen(false);
    setError(null);
    setSaving(false);
    setHistoryTick((t) => t + 1);
    // 只在打开 / 换节点时初始化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing?.nodeId]);

  /* 窗口尺寸：弹窗不铺满屏，画布按节点比例取一个合适的显示尺寸 */
  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const panelSize = useMemo(() => {
    const maxW = Math.min(viewport.w * 0.92, 1180);
    const maxH = Math.min(viewport.h * 0.88, 860);
    const s = Math.min(
      Math.max(160, maxW - STAGE_PAD_X) / doc.w,
      Math.max(160, maxH - STAGE_PAD_Y) / doc.h,
      1,
    );
    return {
      w: Math.round(Math.max(Math.min(660, maxW), doc.w * s + STAGE_PAD_X)),
      h: Math.round(Math.max(Math.min(480, maxH), doc.h * s + STAGE_PAD_Y)),
    };
  }, [viewport, doc.w, doc.h]);

  /* 画布区尺寸（工具条 / 调色板留出固定边距） */
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      setStage({ w: Math.max(120, rect.width), h: Math.max(120, rect.height) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [editing]);

  const scale = useMemo(() => {
    if (!doc.w || !doc.h || !stage.w || !stage.h) return 1;
    return Math.min(stage.w / doc.w, stage.h / doc.h);
  }, [doc.w, doc.h, stage.w, stage.h]);

  const selected = useMemo(
    () => (selectedId ? (doc.items.find((i) => i.id === selectedId) ?? null) : null),
    [doc.items, selectedId],
  );
  const selectedBox = useMemo(() => (selected ? itemBounds(selected) : null), [selected]);

  /* 重绘：文档 + 正在拖的草稿 */
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    if (canvas.width !== doc.w) canvas.width = doc.w;
    if (canvas.height !== doc.h) canvas.height = doc.h;
    renderDoc(ctx, doc);
    if (draft) drawItem(ctx, draft);
  }, [doc, draft]);

  /* 文字输入框出现时聚焦 */
  useEffect(() => {
    if (textDraft) requestAnimationFrame(() => textRef.current?.focus());
  }, [textDraft]);

  function commit(next: SketchDoc) {
    const current = docRef.current ?? doc;
    past.current = [...past.current.slice(-(MAX_HISTORY - 1)), current];
    future.current = [];
    setDoc(next);
    setHistoryTick((t) => t + 1);
  }

  function undo() {
    // 正在输入的文字先落进画布，否则撤销会把它一起丢掉
    if (textDraftRef.current) commitText();
    const prev = past.current[past.current.length - 1];
    if (!prev) return;
    past.current = past.current.slice(0, -1);
    future.current = [docRef.current ?? doc, ...future.current];
    setDoc(prev);
    setSelectedId(null);
    setHistoryTick((t) => t + 1);
  }

  function redo() {
    if (textDraftRef.current) commitText();
    const next = future.current[0];
    if (!next) return;
    future.current = future.current.slice(1);
    past.current = [...past.current, docRef.current ?? doc];
    setDoc(next);
    setSelectedId(null);
    setHistoryTick((t) => t + 1);
  }

  function clearAll() {
    if (isDocEmpty(doc)) return;
    setDraft(null);
    commit({ ...doc, items: [] });
    setSelectedId(null);
  }

  function deleteSelected() {
    if (!selectedId) return;
    commit({ ...doc, items: doc.items.filter((i) => i.id !== selectedId) });
    setSelectedId(null);
  }

  function pickColor(next: string) {
    setColor(next);
    if (selected && isSelectable(selected) && selected.color !== next) {
      commit({
        ...doc,
        items: doc.items.map((i) => (i.id === selected.id ? { ...i, color: next } : i)),
      });
    }
  }

  function switchTool(next: Tool) {
    if (textDraftRef.current) commitText();
    setTool(next);
    setSelectedId(null);
    setTextDraftBoth(null);
    if (next !== "shape") setShapeMenuOpen(false);
  }

  function toDocPoint(e: React.PointerEvent<HTMLCanvasElement>): SketchPoint {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * doc.w,
      y: ((e.clientY - rect.top) / rect.height) * doc.h,
    };
  }

  function hitHandle(box: SketchBox, p: SketchPoint): HandleId | null {
    const radius = HANDLE_HIT_PX / Math.max(scale, 0.05);
    for (const handle of HANDLES) {
      const hp = handlePoint(box, handle);
      if (Math.hypot(hp.x - p.x, hp.y - p.y) <= radius) return handle;
    }
    return null;
  }

  function onPointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    if (e.button !== 0 || saving) return;
    const p = toDocPoint(e);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // 合成事件（自动化验收）没有真实指针，忽略即可
    }
    setError(null);

    // 0) 正在输入的文字先提交（点画布不该把已输入的内容弄丢）
    const pending = textDraftRef.current;
    const hadPendingText = !!pending && pending.value.trim().length > 0;
    if (pending) commitText();
    // 这一下点击只负责把文字落进画布（不能再走下面的「清选中 / 起笔」，否则刚选中的文字会被清掉）
    if (hadPendingText) return;

    // 1) 选中对象的手柄 → 缩放
    if (selected && selectedBox && isSelectable(selected)) {
      const handle = hitHandle(selectedBox, p);
      if (handle) {
        dragRef.current = {
          mode: "scale",
          id: selected.id,
          handle,
          from: selectedBox,
          original: selected,
          before: cloneDoc(doc),
          moved: false,
        };
        return;
      }
    }

    // 2) 图形 / 文字工具点中对象 → 选中并拖动
    if (tool === "shape" || tool === "text") {
      const hit = hitTest(doc.items, p, HIT_TOLERANCE_PX / Math.max(scale, 0.05));
      if (hit) {
        setSelectedId(hit.id);
        setTextDraftBoth(null);
        dragRef.current = {
          mode: "move",
          id: hit.id,
          start: p,
          original: hit,
          before: cloneDoc(doc),
          moved: false,
        };
        return;
      }
    }

    setSelectedId(null);

    // 3) 按当前工具起笔
    if (tool === "pen") {
      const item: SketchItem = {
        id: newId("stroke"),
        kind: "stroke",
        smooth: false,
        points: [p],
        color,
        width,
      };
      dragRef.current = { mode: "draw", item };
      setDraft(item);
      return;
    }
    if (tool === "eraser") {
      const item: SketchItem = { id: newId("erase"), kind: "erase", points: [p], width: width * 2 };
      dragRef.current = { mode: "draw", item };
      setDraft(item);
      return;
    }
    if (tool === "shape") {
      const item: SketchItem = {
        id: newId("shape"),
        kind: "shape",
        shape: shapeKind,
        x1: p.x,
        y1: p.y,
        x2: p.x,
        y2: p.y,
        color,
        width,
      };
      dragRef.current = { mode: "draw", item };
      setDraft(item);
      return;
    }
    // 文字：点一下落一个输入框
    setTextDraftBoth({ x: p.x, y: p.y, value: "", size: textSizeForWidth(width), color });
  }

  function onPointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    const p = toDocPoint(e);

    if (drag.mode === "draw") {
      const item = drag.item;
      if (item.kind === "stroke" || item.kind === "erase") {
        const next: SketchItem = { ...item, points: [...item.points, p] };
        dragRef.current = { mode: "draw", item: next };
        setDraft(next);
        return;
      }
      if (item.kind === "shape") {
        const next: SketchItem = { ...item, x2: p.x, y2: p.y };
        dragRef.current = { mode: "draw", item: next };
        setDraft(next);
      }
      return;
    }

    if (drag.mode === "move") {
      const dx = p.x - drag.start.x;
      const dy = p.y - drag.start.y;
      if (!drag.moved && Math.hypot(dx, dy) * scale < 3) return;
      dragRef.current = { ...drag, moved: true };
      const moved = translateItem(drag.original, dx, dy);
      setDoc({ ...doc, items: doc.items.map((i) => (i.id === drag.id ? moved : i)) });
      return;
    }

    // 缩放：拖手柄，对侧不动
    const to = resizeBox(drag.from, drag.handle, p);
    const scaled = scaleItem(drag.original, drag.from, to);
    dragRef.current = { ...drag, moved: true };
    setDoc({ ...doc, items: doc.items.map((i) => (i.id === drag.id ? scaled : i)) });
  }

  function onPointerUp(e: React.PointerEvent<HTMLCanvasElement>) {
    const drag = dragRef.current;
    dragRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // 同上
    }
    if (!drag) return;

    if (drag.mode === "draw") {
      setDraft(null);
      const item = drag.item;
      if (item.kind === "stroke" || item.kind === "erase") {
        const points = simplifyPoints(item.points);
        if (points.length < 2) return;
        commit({ ...doc, items: [...doc.items, { ...item, points }] });
        return;
      }
      if (item.kind === "shape") {
        // 太小的拖拽当误触忽略（按屏幕像素算，避免被描边外扩的包围盒骗过）
        const dx = Math.abs(item.x2 - item.x1) * scale;
        const dy = Math.abs(item.y2 - item.y1) * scale;
        if (dx < 6 && dy < 6) return;
        commit({ ...doc, items: [...doc.items, item] });
        setSelectedId(item.id);
      }
      return;
    }

    if (drag.moved) {
      // 一次拖动 = 一步撤销
      past.current = [...past.current.slice(-(MAX_HISTORY - 1)), drag.before];
      future.current = [];
      setHistoryTick((t) => t + 1);
    }
  }

  function commitText() {
    const draftText = textDraftRef.current;
    if (!draftText) return;
    setTextDraftBoth(null);
    const text = draftText.value.trim();
    if (!text) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!ctx) return;
    const { w, h } = measureText(ctx, text, draftText.size);
    const item: SketchText = {
      id: draftText.id ?? newId("text"),
      kind: "text",
      x: draftText.x,
      y: draftText.y,
      text,
      color: draftText.color,
      size: draftText.size,
      w,
      h,
    };
    const current = docRef.current ?? doc;
    const items = draftText.id
      ? current.items.map((i) => (i.id === draftText.id ? item : i))
      : [...current.items, item];
    commit({ ...current, items });
    setSelectedId(item.id);
  }

  async function confirm() {
    if (!node || saving) return;
    if (textDraftRef.current) commitText();
    const latest = docRef.current ?? doc;
    if (isDocEmpty(latest)) {
      setError("先画点内容再确认");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const blob = await exportPng(latest);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      // 手绘草图是过程图：节点照常显示 / 可回编辑器再改，但不进素材库
      const asset = await putAsset(bytes, "image/png", "手绘参考图.png", true);

      // 草图变成该节点的图：这个节点的任务就是「手绘」（任务创建后不能切换），
      // 后续要生成就从他右侧 + 拖出去建「参考生图」任务节点
      pushHistory();
      updateNodeData(node.id, {
        assetHash: asset.hash,
        mime: "image/png",
        status: "success",
        aspect: latest.aspect,
        sketch: cloneDoc(latest),
        progress: undefined,
        step: undefined,
        message: undefined,
      });
      setSaving(false);
      closeSketch();
    } catch (e) {
      setSaving(false);
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  /* 键盘：删除选中、撤销重做、Esc */
  useEffect(() => {
    if (!editing || clearOpen) return;
    function onKey(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const typing = !!target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT");
      if (typing) return;
      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        deleteSelected();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if (e.key === "Escape") {
        if (shapeMenuOpen) setShapeMenuOpen(false);
        else if (selectedId) setSelectedId(null);
        else closeSketch();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!editing || !node) return null;

  const canUndo = past.current.length > 0;
  const canRedo = future.current.length > 0;
  void historyTick;

  const displayW = doc.w * scale;
  const displayH = doc.h * scale;

  return createPortal(
    <div
      data-role="sketch-backdrop"
      className="fixed inset-0 z-[75] flex items-center justify-center"
      style={{ background: "var(--scrim)" }}
    >
    <div
      data-role="sketch-editor"
      data-items={doc.items.length}
      data-kinds={doc.items.map((i) => i.kind).join(",")}
      data-selected={selectedId ?? ""}
      className="relative select-none overflow-hidden rounded-[16px]"
      style={{
        width: panelSize.w,
        height: panelSize.h,
        background: "var(--sketch-surface)",
        border: "0.5px solid var(--sketch-hairline)",
        boxShadow: "var(--shadow-modal)",
      }}
      role="dialog"
      aria-modal="true"
      aria-label="手绘参考图"
    >
      {/* 左上：关闭 */}
      <button
        type="button"
        data-role="sketch-close"
        aria-label="关闭手绘"
        onClick={closeSketch}
        className="absolute top-4 left-4 z-30 flex h-[36px] w-[36px] items-center justify-center rounded-full"
        style={{ color: "var(--sketch-icon)" }}
      >
        <X size={20} aria-hidden />
      </button>

      {/* 顶部居中：工具条（图形下拉会伸进画布区，必须压在画布之上） */}
      <div
        className="absolute top-3 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1 rounded-full p-1"
        style={{ background: "var(--sketch-toolbar)" }}
        role="toolbar"
        aria-label="手绘工具"
      >
        {TOOLS.map(({ id, label, icon: Icon }) => {
          const active = tool === id;
          if (id === "shape") {
            const ShapeIcon = SHAPES.find((s) => s.id === shapeKind)?.icon ?? Shapes;
            return (
              <div key={id} className="relative">
                <button
                  type="button"
                  data-role="sketch-tool-shape"
                  aria-label={label}
                  aria-pressed={active}
                  onClick={() => {
                    if (tool !== "shape") switchTool("shape");
                    setShapeMenuOpen((v) => !v);
                  }}
                  className="flex h-[36px] items-center gap-0.5 rounded-full px-2.5"
                  style={{
                    background: active ? "var(--sketch-tool-active)" : "transparent",
                    color: active ? "var(--sketch-icon)" : "var(--sketch-icon-muted)",
                  }}
                >
                  <ShapeIcon size={18} aria-hidden />
                  <ChevronDown size={12} aria-hidden />
                </button>
                {shapeMenuOpen && (
                  <div
                    data-role="sketch-shape-menu"
                    className="absolute top-[44px] left-1/2 grid w-[176px] -translate-x-1/2 grid-cols-4 gap-1 rounded-[12px] p-2"
                    style={{ background: "var(--sketch-toolbar)" }}
                  >
                    {SHAPES.map(({ id: sid, label: slabel, icon: SIcon }) => (
                      <button
                        key={sid}
                        type="button"
                        data-role={`sketch-shape-${sid}`}
                        aria-label={slabel}
                        aria-pressed={shapeKind === sid}
                        onClick={() => {
                          setShapeKind(sid);
                          setShapeMenuOpen(false);
                          if (tool !== "shape") switchTool("shape");
                        }}
                        className="flex h-[36px] w-[36px] items-center justify-center rounded-[8px]"
                        style={{
                          background: shapeKind === sid ? "var(--sketch-tool-active)" : "transparent",
                          color: "var(--sketch-icon)",
                        }}
                      >
                        <SIcon size={18} aria-hidden />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          }
          return (
            <button
              key={id}
              type="button"
              data-role={`sketch-tool-${id}`}
              aria-label={label}
              aria-pressed={active}
              onClick={() => switchTool(id)}
              className="flex h-[36px] w-[36px] items-center justify-center rounded-full"
              style={{
                background: active ? "var(--sketch-tool-active)" : "transparent",
                color: active ? "var(--sketch-icon)" : "var(--sketch-icon-muted)",
              }}
            >
              <Icon size={18} aria-hidden />
            </button>
          );
        })}
        <span className="mx-1 h-[20px] w-[1px]" style={{ background: "var(--sketch-hairline)" }} aria-hidden />
        <button
          type="button"
          data-role="sketch-clear"
          aria-label="清空画布"
          disabled={isDocEmpty(doc)}
          onClick={() => setClearOpen(true)}
          className="flex h-[36px] w-[36px] items-center justify-center rounded-full disabled:opacity-35"
          style={{ color: "var(--sketch-icon-muted)" }}
        >
          <Trash2 size={18} aria-hidden />
        </button>
      </div>

      {/* 右上：撤销 / 重做 */}
      <div className="absolute top-4 right-4 z-30 flex items-center gap-1">
        <button
          type="button"
          data-role="sketch-undo"
          aria-label="撤销"
          disabled={!canUndo}
          onClick={undo}
          className="flex h-[36px] w-[36px] items-center justify-center rounded-full disabled:opacity-35"
          style={{ color: "var(--sketch-icon)" }}
        >
          <Undo2 size={19} aria-hidden />
        </button>
        <button
          type="button"
          data-role="sketch-redo"
          aria-label="重做"
          disabled={!canRedo}
          onClick={redo}
          className="flex h-[36px] w-[36px] items-center justify-center rounded-full disabled:opacity-35"
          style={{ color: "var(--sketch-icon)" }}
        >
          <Redo2 size={19} aria-hidden />
        </button>
      </div>

      {/* 左侧：竖向笔触粗细滑杆 */}
      <div
        data-role="sketch-width"
        role="slider"
        aria-label="笔触粗细"
        aria-valuemin={SKETCH_WIDTH_MIN}
        aria-valuemax={SKETCH_WIDTH_MAX}
        aria-valuenow={width}
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "ArrowUp" || e.key === "ArrowRight") {
            e.preventDefault();
            setWidth((w) => Math.min(SKETCH_WIDTH_MAX, w + 1));
          } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
            e.preventDefault();
            setWidth((w) => Math.max(SKETCH_WIDTH_MIN, w - 1));
          }
        }}
        onPointerDown={(e) => {
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // 合成事件没有真实指针
          }
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = 1 - Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
          setWidth(Math.round(SKETCH_WIDTH_MIN + ratio * (SKETCH_WIDTH_MAX - SKETCH_WIDTH_MIN)));
        }}
        onPointerMove={(e) => {
          let captured = false;
          try {
            captured = e.currentTarget.hasPointerCapture(e.pointerId);
          } catch {
            captured = true;
          }
          if (!captured) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = 1 - Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
          setWidth(Math.round(SKETCH_WIDTH_MIN + ratio * (SKETCH_WIDTH_MAX - SKETCH_WIDTH_MIN)));
        }}
        className="absolute top-1/2 left-4 z-30 h-[220px] w-[28px] -translate-y-1/2 cursor-ns-resize"
      >
        <span
          className="absolute top-0 bottom-0 left-1/2 w-[2px] -translate-x-1/2 rounded-full"
          style={{ background: "var(--sketch-hairline)" }}
        />
        <span
          className="absolute left-1/2 rounded-full"
          style={{
            top: `${(1 - (width - SKETCH_WIDTH_MIN) / (SKETCH_WIDTH_MAX - SKETCH_WIDTH_MIN)) * 100}%`,
            width: Math.max(10, Math.min(26, width * 0.7)),
            height: Math.max(10, Math.min(26, width * 0.7)),
            transform: "translate(-50%, -50%)",
            background: "var(--sketch-icon)",
          }}
        />
      </div>

      {/* 画布区 */}
      <div
        ref={stageRef}
        className="absolute"
        style={{ top: 64, bottom: 72, left: 64, right: 32 }}
      >
        <div
          className="relative mx-auto"
          style={{ width: displayW, height: displayH, marginTop: (stage.h - displayH) / 2 }}
        >
          <canvas
            ref={canvasRef}
            data-role="sketch-canvas"
            width={doc.w}
            height={doc.h}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onDoubleClick={(e) => {
              // 双击已有文字 → 重新编辑文案
              const canvas = canvasRef.current;
              if (!canvas) return;
              const rect = canvas.getBoundingClientRect();
              const p = {
                x: ((e.clientX - rect.left) / rect.width) * doc.w,
                y: ((e.clientY - rect.top) / rect.height) * doc.h,
              };
              const hit = hitTest(doc.items, p, HIT_TOLERANCE_PX / Math.max(scale, 0.05));
              if (hit && hit.kind === "text") {
                setTextDraftBoth({
                  id: hit.id,
                  x: hit.x,
                  y: hit.y,
                  value: hit.text,
                  size: hit.size,
                  color: hit.color,
                });
                setSelectedId(hit.id);
              }
            }}
            className="block h-full w-full touch-none"
            style={{
              // 画布边界给一圈细线，方便知道能画到哪
              boxShadow: "0 0 0 1px var(--sketch-hairline)",
              cursor:
                tool === "eraser"
                  ? "cell"
                  : tool === "text"
                    ? "text"
                    : tool === "shape"
                      ? "crosshair"
                      : "crosshair",
            }}
          />

          {/* 选中框 + 8 个手柄（DOM 绘制，不进导出） */}
          {selected && selectedBox && isSelectable(selected) && (
            <>
              <div
                data-role="sketch-selection"
                className="pointer-events-none absolute"
                style={{
                  left: selectedBox.x1 * scale,
                  top: selectedBox.y1 * scale,
                  width: Math.max(1, (selectedBox.x2 - selectedBox.x1) * scale),
                  height: Math.max(1, (selectedBox.y2 - selectedBox.y1) * scale),
                  border: "1.5px dashed var(--sketch-selection)",
                }}
              />
              {HANDLES.map((handle) => {
                const hp = handlePoint(selectedBox, handle);
                return (
                  <span
                    key={handle}
                    data-role={`sketch-handle-${handle}`}
                    className="pointer-events-none absolute h-[10px] w-[10px] rounded-[2px]"
                    style={{
                      left: hp.x * scale,
                      top: hp.y * scale,
                      transform: "translate(-50%, -50%)",
                      background: "var(--sketch-icon)",
                      border: "1.5px solid var(--sketch-selection)",
                    }}
                  />
                );
              })}
              <button
                type="button"
                data-role="sketch-delete"
                aria-label="删除选中"
                onClick={deleteSelected}
                className="absolute flex h-[28px] w-[28px] items-center justify-center rounded-full"
                style={{
                  left: selectedBox.x1 * scale,
                  top: selectedBox.y1 * scale - 36,
                  background: "var(--sketch-toolbar)",
                  color: "var(--sketch-icon)",
                }}
              >
                <Trash2 size={14} aria-hidden />
              </button>
            </>
          )}

          {/* 文字输入 */}
          {textDraft && (
            <textarea
              ref={textRef}
              data-role="sketch-text-input"
              value={textDraft.value}
              rows={1}
              onChange={(e) => {
                const current = textDraftRef.current;
                if (current) setTextDraftBoth({ ...current, value: e.target.value });
              }}
              onBlur={commitText}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  commitText();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setTextDraftBoth(null);
                }
              }}
              className="absolute resize-none outline-none"
              style={{
                left: textDraft.x * scale,
                top: textDraft.y * scale,
                minWidth: 120,
                background: "transparent",
                color: textDraft.color,
                fontSize: textDraft.size * scale,
                lineHeight: 1.2,
                fontFamily: "var(--font-sans)",
                caretColor: "var(--sketch-icon)",
              }}
            />
          )}
        </div>
      </div>

      {/* 底部：调色板 */}
      <div
        className="absolute bottom-5 left-1/2 flex -translate-x-1/2 items-center gap-2"
        role="group"
        aria-label="颜色"
      >
        <label
          className="relative flex h-[28px] w-[28px] cursor-pointer items-center justify-center rounded-full"
          title="自定义颜色"
          style={{
            background:
              "conic-gradient(from 0deg, #ff3b30, #ff9500, #ffcc00, #34c759, #32ade6, #5e5ce6, #bf5af2, #ff2d55, #ff3b30)",
          }}
        >
          <input
            type="color"
            data-role="sketch-color-custom"
            aria-label="自定义颜色"
            value={color}
            onChange={(e) => pickColor(e.target.value)}
            className="absolute inset-0 cursor-pointer opacity-0"
          />
        </label>
        {SKETCH_COLORS.map((swatch) => {
          const active = color.toLowerCase() === swatch.toLowerCase();
          return (
            <button
              key={swatch}
              type="button"
              data-role="sketch-color"
              aria-label={`颜色 ${swatch}`}
              aria-pressed={active}
              onClick={() => pickColor(swatch)}
              className="h-[28px] w-[28px] rounded-full"
              style={{
                background: swatch,
                outline: active ? "2px solid var(--sketch-selection)" : "none",
                outlineOffset: 2,
              }}
            />
          );
        })}
      </div>

      {/* 右下：确认 */}
      <button
        type="button"
        data-role="sketch-confirm"
        aria-label="完成手绘"
        disabled={saving}
        onClick={() => void confirm()}
        className="absolute right-6 bottom-5 flex h-[44px] w-[44px] items-center justify-center rounded-full disabled:opacity-50"
        style={{ background: "var(--sketch-selection)", color: "var(--sketch-icon)" }}
      >
        <Check size={22} aria-hidden />
      </button>

      {error && (
        <div
          data-role="sketch-error"
          className="absolute bottom-[84px] left-1/2 -translate-x-1/2 rounded-[10px] px-3 py-1.5 text-[12px] leading-[16px]"
          style={{ background: "var(--sketch-toolbar)", color: "var(--status-danger)" }}
        >
          {error}
        </div>
      )}
    </div>

      <ConfirmDialog
        open={clearOpen}
        title="清空画布"
        description="会清掉画布上的全部笔画、图形和文字。清空后可以用撤销找回。"
        confirmLabel="清空"
        danger
        onConfirm={() => {
          clearAll();
          setClearOpen(false);
        }}
        onCancel={() => setClearOpen(false)}
      />
    </div>,
    document.body,
  );
}
