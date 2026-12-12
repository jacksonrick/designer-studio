import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, Check, Eraser, Pencil, Square, Undo2, X } from "lucide-react";
import { assetDataUrl, getAsset, putAsset } from "../lib/assets";
import { useCanvasStore } from "../store/canvas";
import { usePainterStore } from "./painterStore";
import {
  arrowHead,
  isMeaningfulBox,
  rectBox,
  type Box,
  type Point,
} from "./markupShapes";

const MAX_W = 800;
const MAX_H = 600;
const MAX_UNDO = 12;

/**
 * 撤销快照 = PNG Blob（不是 `getImageData`）。
 *
 * 画布后备尺寸就是**原图像素**（CSS 再缩到 MAX_W × MAX_H 显示），所以一张 4K 图的
 * `ImageData` 是 33MB，原来存 12 步 = 几百 MB，画几笔就吃光内存。
 * 蒙版 / 标注层大面积是纯白或透明，PNG 压完通常只有几十 KB。
 */
interface UndoSnapshot {
  seq: number;
  blob: Blob;
  /** 这一步之前的框选列表（撤销要把框也一起还原） */
  boxes: Box[];
}

type ShapeTool = "brush" | "rect" | "arrow";

/**
 * 涂抹 / 圈注画笔：**只负责画**，不再执行生成（2026-12-08 用户要求）。
 *
 * 流程：节点参数面板里先配好提示词 / 模型 / 参数 → 点「涂抹」打开本窗口 →
 * 画完点「完成」→ 蒙版 / 标注层存成资产写进**任务节点**的 `data.paint` → 窗口关闭 →
 * 回到面板点「生成」（提示词 / 模型 / 参数都取任务节点，`runJob` 由面板统一发起）。
 *
 * - mask：alpha=0 的区域会被重绘 → 画布先铺满不透明白色，画笔用 destination-out 擦出透明区；
 * - markup：透明底上画红色标记，尺寸与原图完全一致（本地前置校验会核对）；
 * - 图元：自由画笔 / 矩形框选 / 箭头（Seedream 交互编辑支持 `<bbox>` 坐标与箭头，比自由画笔精确）；
 * - 矩形会被记成像素坐标，生成时若模型支持交互编辑，提示词里自动追加 `<bbox>l t r b</bbox>`；
 * - 重新打开时会载入上一次「完成」的结果，可以接着改；「取消」不写回，保留上一次的结果。
 */
export function MaskPainter() {
  const painting = usePainterStore((s) => s.painting);
  const closePainter = usePainterStore((s) => s.closePainter);
  const nodes = useCanvasStore((s) => s.nodes);
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const last = useRef<Point | null>(null);
  /** 拖拽图元前的画面（用于实时预览） */
  const committed = useRef<ImageData | null>(null);
  const dragStart = useRef<Point | null>(null);
  const undoStack = useRef<UndoSnapshot[]>([]);
  /** 快照序号：`toBlob` 是异步的，连续两笔可能乱序回来，按它排序 */
  const undoSeq = useRef(0);

  const [brush, setBrush] = useState(36);
  const [shape, setShape] = useState<ShapeTool>("brush");
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  /** 上一次「完成」留下的蒙版 / 标注层（重新打开时载入，可以接着改） */
  const [previous, setPrevious] = useState<{ url: string; boxes: Box[] } | null>(null);

  const node = painting ? nodes.find((n) => n.id === painting.nodeId) : undefined;
  const target = painting ? nodes.find((n) => n.id === painting.targetNodeId) : undefined;
  const hash = node?.data.assetHash;
  const isMask = painting?.kind === "mask";
  const saved = target?.data.paint;

  useEffect(() => {
    if (!painting || !hash) return;
    let cancelled = false;
    setError(null);
    setImageUrl(null);
    setNatural(null);
    setPrevious(null);
    setBoxes([]);
    setShape("brush");
    undoStack.current = [];

    void (async () => {
      try {
        const url = await assetDataUrl(hash);

        // 尺寸以「字节解码结果」为准：<img>.decode() 失败时 naturalWidth 会退化成 0，
        // 以前兜底成 1024×1024，导出的蒙版就和原图不同尺寸（云端直接 400 invalid_image_size）
        let w = 0;
        let h = 0;
        try {
          const { bytes, mime } = await getAsset(hash);
          const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: mime }));
          w = bitmap.width;
          h = bitmap.height;
          bitmap.close?.();
        } catch {
          /* 回落 <img> 探测 */
        }

        const img = new Image();
        img.src = url;
        await img.decode().catch(() => undefined);
        if (cancelled) return;

        if (!w || !h) {
          w = img.naturalWidth;
          h = img.naturalHeight;
        }
        if (!w || !h) {
          setError("读不到原图尺寸，无法绘制蒙版：请重新导入这张图片后再试");
          return;
        }

        setImageUrl(url);
        setNatural({ w, h });

        // 上一次「完成」的成果（同类才载入）：接着改，不用重画
        if (saved && saved.kind === painting.kind && saved.assetHash) {
          try {
            const prevUrl = await assetDataUrl(saved.assetHash);
            if (!cancelled) setPrevious({ url: prevUrl, boxes: saved.boxes ?? [] });
          } catch {
            /* 读不到就当没有 */
          }
        }
      } catch (e) {
        // 读不到原图 / 解码失败：给可读错误，别让弹窗一直空着
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();

    return () => {
      cancelled = true;
    };
    // `saved` 只在打开时读一次：面板里改参数不该重置画布
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [painting, hash]);

  /**
   * 画布初始化必须放在**挂载之后**的 effect 里：以前在异步加载末尾用 `requestAnimationFrame` 铺底，
   * 那一帧可能早于 React 提交，`<canvas>` 还没挂上 → 静默 return → 画布停在默认 300×150，
   * 导出的蒙版尺寸与原图不一致（云端报 invalid_image_size）。
   */
  useEffect(() => {
    if (!imageUrl || !natural) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    canvas.width = natural.w;
    canvas.height = natural.h;
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, natural.w, natural.h);
    undoStack.current = [];

    if (!previous) {
      // mask：整张铺白（画笔擦出透明区）；markup：保持透明底
      if (painting?.kind === "mask") {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, natural.w, natural.h);
      }
      return;
    }

    // 载入上一次的结果：mask 是「白底 + 透明洞」，直接画上去就是对的
    const img = new Image();
    img.src = previous.url;
    void img.decode().then(() => {
      const c = canvasRef.current;
      const context = c?.getContext("2d");
      if (!c || !context) return;
      context.globalCompositeOperation = "source-over";
      context.globalAlpha = 1;
      context.clearRect(0, 0, c.width, c.height);
      context.drawImage(img, 0, 0, c.width, c.height);
      setBoxes(previous.boxes);
    });
  }, [imageUrl, natural, painting?.kind, previous]);

  if (!painting || !node || !target || !hash) return null;

  /**
   * 原图尺寸读回来之前**只铺遮罩、不渲染弹窗内容**（2026-12-08 用户反馈「先宽后窄」的闪烁）：
   * 弹窗宽度跟着画布显示尺寸走，尺寸未知时只能先按 MAX_W × MAX_H 占位，
   * 真实尺寸回来那一帧再收窄 —— 肉眼就是一次抖动。这里等尺寸确定后一次性按最终尺寸渲染。
   */
  if (!imageUrl || !natural) {
    return createPortal(
      <div
        className="fixed inset-0 z-[70] flex items-center justify-center"
        style={{ background: "color-mix(in srgb, var(--background) 72%, transparent)" }}
        role="dialog"
        aria-modal="true"
        aria-label="正在载入原图"
      >
        {error && (
          <div
            className="chrome flex max-w-[92vw] flex-col gap-3 rounded-[16px] border p-4"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <p className="text-[13px] leading-[18px]" style={{ color: "var(--status-danger)" }}>
              {error}
            </p>
            <div className="flex items-center justify-end">
              <button
                type="button"
                data-role="painter-cancel"
                onClick={closePainter}
                className="flex h-[32px] items-center gap-1 rounded-[8px] px-3 text-[13px] leading-[18px]"
                style={{ color: "var(--text-secondary)" }}
              >
                <X size={14} aria-hidden />
                关闭
              </button>
            </div>
          </div>
        )}
      </div>,
      document.body,
    );
  }

  const scale = Math.min(MAX_W / natural.w, MAX_H / natural.h, 1);

  function pointerPos(e: React.PointerEvent<HTMLCanvasElement>): Point {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvas.width,
      y: ((e.clientY - rect.top) / rect.height) * canvas.height,
    };
  }

  function applyPaintStyle(ctx: CanvasRenderingContext2D, width: number) {
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = width;
    if (painting?.kind === "mask") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.strokeStyle = "rgba(0,0,0,1)";
      ctx.fillStyle = "rgba(0,0,0,1)";
    } else {
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = "rgba(255,59,48,0.9)";
      ctx.fillStyle = "rgba(255,59,48,0.9)";
    }
  }

  function pushUndo() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const seq = (undoSeq.current += 1);
    // 像素在这一刻被捕获（规范保证），回调只是稍后拿到编码结果
    canvas.toBlob((blob) => {
      if (!blob) return;
      const stack = undoStack.current;
      // 记下「这一步之前」的框选：撤销时框和画面一起还原
      stack.push({ seq, blob, boxes });
      stack.sort((a, b) => a.seq - b.seq);
      if (stack.length > MAX_UNDO) stack.splice(0, stack.length - MAX_UNDO);
    }, "image/png");
  }

  function stroke(from: Point, to: Point) {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || !painting) return;
    applyPaintStyle(ctx, brush);
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
  }

  /** 矩形框（markup 画空心框 + 半透明填充；mask 直接擦除整块） */
  function drawRect(from: Point, to: Point) {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    applyPaintStyle(ctx, Math.max(4, Math.round(brush / 4)));
    const box = rectBox(from, to);
    const x = box.x1;
    const y = box.y1;
    const w = box.x2 - box.x1;
    const h = box.y2 - box.y1;
    if (painting?.kind === "mask") {
      ctx.fillRect(x, y, w, h);
    } else {
      ctx.globalAlpha = 0.18;
      ctx.fillRect(x, y, w, h);
      ctx.globalAlpha = 1;
      ctx.strokeRect(x, y, w, h);
    }
  }

  /** 箭头：从起点指向终点 */
  function drawArrow(from: Point, to: Point) {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const width = Math.max(6, Math.round(brush / 3));
    applyPaintStyle(ctx, width);

    const [left, right] = arrowHead(from, to, width);

    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(to.x, to.y);
    ctx.lineTo(left.x, left.y);
    ctx.lineTo(right.x, right.y);
    ctx.closePath();
    ctx.fill();
  }

  function clearAll() {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || !painting) return;
    pushUndo();
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (painting.kind === "mask") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    setBoxes([]);
  }

  async function undo() {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const snap = undoStack.current.pop();
    if (!snap) return;
    try {
      const bitmap = await createImageBitmap(snap.blob);
      // 解码期间画布可能被重新初始化（关掉又打开 / 换节点）：这时别往旧画布上画
      const live = canvasRef.current;
      if (!live || live !== canvas) {
        bitmap.close?.();
        return;
      }
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close?.();
      setBoxes(snap.boxes);
    } catch {
      // 解码失败：这一步就当丢了，不要把界面卡在「点了没反应」
    }
  }

  /** 完成：把画好的蒙版 / 标注层存成资产，写进任务节点，然后关窗（生成由面板发起） */
  async function finish() {
    const canvas = canvasRef.current;
    if (!canvas || !painting || !target) return;
    setSaving(true);
    setError(null);
    try {
      if (!natural) throw new Error("原图还没加载完，请稍等一秒再试");

      // 导出前兜底：蒙版 / 标注层必须与原图**同尺寸**（云端会校验，尺寸不一致直接 400）。
      // 画布若被异常重置过（默认 300×150），按比例拉伸回原图尺寸 —— 涂抹是相对位置，语义不变。
      let out: HTMLCanvasElement = canvas;
      if (canvas.width !== natural.w || canvas.height !== natural.h) {
        const fixed = document.createElement("canvas");
        fixed.width = natural.w;
        fixed.height = natural.h;
        const fixedCtx = fixed.getContext("2d");
        if (!fixedCtx) throw new Error("无法创建 2D 画布上下文");
        fixedCtx.imageSmoothingEnabled = false;
        fixedCtx.drawImage(canvas, 0, 0, natural.w, natural.h);
        out = fixed;
      }

      const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("无法导出画笔结果");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      // 蒙版 / 标注层是过程图：写进资产库（节点要读），但不进素材库
      const asset = await putAsset(bytes, "image/png", undefined, true);

      updateNodeData(target.id, {
        paint: { kind: painting.kind, assetHash: asset.hash, boxes },
      });
      setSaving(false);
      closePainter();
    } catch (e) {
      setSaving(false);
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const shapeButtons: { id: ShapeTool; label: string; icon: typeof Pencil }[] = [
    { id: "brush", label: "画笔", icon: Pencil },
    { id: "rect", label: "矩形", icon: Square },
    { id: "arrow", label: "箭头", icon: ArrowUpRight },
  ];

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center"
      style={{ background: "color-mix(in srgb, var(--background) 72%, transparent)" }}
      role="dialog"
      aria-modal="true"
      aria-label={isMask ? "涂抹要重绘的区域" : "圈出要修改的位置"}
    >
      <div
        className="chrome flex max-w-[92vw] flex-col gap-3 rounded-[16px] border p-4"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center justify-between gap-4">
          <span className="text-[13px] leading-[18px] font-medium">
            {isMask ? "涂抹要重绘的区域" : "圈出要修改的位置1"}
          </span>

          <div className="flex items-center gap-3">
            <div
              className="flex items-center gap-0.5 rounded-[8px] p-0.5"
              style={{ background: "var(--surface-control)" }}
              role="group"
              aria-label="标注图元"
            >
              {shapeButtons.map((b) => {
                const Icon = b.icon;
                const selected = shape === b.id;
                return (
                  <button
                    key={b.id}
                    type="button"
                    data-role={`shape-${b.id}`}
                    aria-pressed={selected}
                    onClick={() => setShape(b.id)}
                    className="flex h-[26px] items-center gap-1 rounded-[6px] px-2 text-[12px] leading-[16px]"
                    style={{
                      background: selected ? "var(--surface-raised)" : "transparent",
                      color: selected ? "var(--text-primary)" : "var(--text-secondary)",
                    }}
                  >
                    <Icon size={13} aria-hidden />
                    {b.label}
                  </button>
                );
              })}
            </div>

            <label className="flex items-center gap-2 text-[12px] leading-[16px]">
              <span style={{ color: "var(--text-tertiary)" }}>粗细</span>
              <input
                type="range"
                min={8}
                max={120}
                value={brush}
                onChange={(e) => setBrush(Number(e.target.value))}
              />
            </label>
          </div>
        </div>

        <div
          className="relative self-center overflow-hidden rounded-[8px]"
          style={{
            width: natural.w * scale,
            height: natural.h * scale,
            background: "var(--surface-control)",
          }}
        >
          {imageUrl && (
            <img
              src={imageUrl}
              alt=""
              aria-hidden
              className="pointer-events-none absolute inset-0 h-full w-full object-contain"
            />
          )}
          <canvas
            ref={canvasRef}
            data-role="painter-canvas"
            className="absolute inset-0 h-full w-full touch-none"
            style={{ cursor: "crosshair", opacity: isMask ? 0.55 : 1 }}
            onPointerDown={(e) => {
              const canvas = canvasRef.current;
              const ctx = canvas?.getContext("2d");
              if (!canvas || !ctx) return;
              drawing.current = true;
              e.currentTarget.setPointerCapture(e.pointerId);
              const p = pointerPos(e);
              pushUndo();
              last.current = p;

              if (shape === "brush") {
                stroke(p, p);
              } else {
                committed.current = ctx.getImageData(0, 0, canvas.width, canvas.height);
                dragStart.current = p;
              }
            }}
            onPointerMove={(e) => {
              if (!drawing.current) return;
              const p = pointerPos(e);
              if (shape === "brush") {
                stroke(last.current ?? p, p);
                last.current = p;
                return;
              }
              const canvas = canvasRef.current;
              const ctx = canvas?.getContext("2d");
              const from = dragStart.current;
              if (!canvas || !ctx || !from || !committed.current) return;
              ctx.globalCompositeOperation = "source-over";
              ctx.globalAlpha = 1;
              ctx.putImageData(committed.current, 0, 0);
              if (shape === "rect") drawRect(from, p);
              else drawArrow(from, p);
            }}
            onPointerUp={(e) => {
              if (!drawing.current) return;
              drawing.current = false;
              last.current = null;

              if (shape !== "brush" && dragStart.current) {
                const from = dragStart.current;
                const to = pointerPos(e);
                if (shape === "rect") {
                  const box = rectBox(from, to);
                  // 太小的框当作误触丢掉
                  if (isMeaningfulBox(box)) setBoxes((prev) => [...prev, box]);
                }
              }
              dragStart.current = null;
              committed.current = null;
            }}
          />
        </div>

        {boxes.length > 0 && (
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            已框选 {boxes.length} 个区域
          </p>
        )}

        {error && (
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--status-danger)" }}>
            {error}
          </p>
        )}

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            data-role="painter-undo"
            onClick={() => void undo()}
            className="flex h-[32px] items-center gap-1 rounded-[8px] px-3 text-[13px] leading-[18px]"
            style={{ color: "var(--text-secondary)" }}
          >
            <Undo2 size={14} aria-hidden />
            撤销
          </button>
          <button
            type="button"
            data-role="painter-clear"
            onClick={clearAll}
            className="flex h-[32px] items-center gap-1 rounded-[8px] px-3 text-[13px] leading-[18px]"
            style={{ color: "var(--text-secondary)" }}
          >
            <Eraser size={14} aria-hidden />
            清空
          </button>
          <button
            type="button"
            data-role="painter-cancel"
            onClick={closePainter}
            className="flex h-[32px] items-center gap-1 rounded-[8px] px-3 text-[13px] leading-[18px]"
            style={{ color: "var(--text-secondary)" }}
          >
            <X size={14} aria-hidden />
            取消
          </button>
          <button
            type="button"
            data-role="painter-finish"
            onClick={() => void finish()}
            disabled={saving || !natural}
            className="flex h-[32px] items-center gap-1 rounded-[8px] px-3 text-[13px] leading-[18px] font-medium disabled:opacity-40"
            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
          >
            <Check size={14} aria-hidden />
            {saving ? "保存中…" : "完成"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
