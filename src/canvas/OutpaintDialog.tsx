import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, RotateCcw, X } from "lucide-react";
import { assetDataUrl } from "../lib/assets";
import { useCanvasStore } from "../store/canvas";
import { useOutpaintStore } from "./outpaintStore";
import {
  clampOutpaint,
  EMPTY_FRAME,
  isExpanded,
  outpaintTargetSize,
  type OutpaintFrameValue,
} from "./outpaint";

/** 原图在弹窗里的最大显示尺寸 */
const MAX_W = 440;
const MAX_H = 300;
/** 画框四周留给外扩的显示空间（px） */
const PAD = 180;

type HandleId = "l" | "t" | "r" | "b" | "tl" | "tr" | "bl" | "br";

const HANDLES: { id: HandleId; cursor: string; style: React.CSSProperties }[] = [
  { id: "tl", cursor: "nwse-resize", style: { left: -5, top: -5 } },
  { id: "t", cursor: "ns-resize", style: { left: "calc(50% - 5px)", top: -5 } },
  { id: "tr", cursor: "nesw-resize", style: { right: -5, top: -5 } },
  { id: "r", cursor: "ew-resize", style: { right: -5, top: "calc(50% - 5px)" } },
  { id: "br", cursor: "nwse-resize", style: { right: -5, bottom: -5 } },
  { id: "b", cursor: "ns-resize", style: { left: "calc(50% - 5px)", bottom: -5 } },
  { id: "bl", cursor: "nesw-resize", style: { left: -5, bottom: -5 } },
  { id: "l", cursor: "ew-resize", style: { left: -5, top: "calc(50% - 5px)" } },
];

/**
 * 扩图调整弹窗：**只负责拖画框**，不执行生成。
 *
 * 流程：面板里点「调整」→ 本弹窗（原图居中、四周是虚线画框）→ 拖四边 / 四角向外扩 →
 * 点「完成」把画框（原图像素）与目标画幅写进任务节点后关窗 → 回面板点「生成」。
 * 「取消」不写回，保留上一次的结果。
 */
export function OutpaintDialog() {
  const adjusting = useOutpaintStore((s) => s.adjusting);
  const closeOutpaint = useOutpaintStore((s) => s.closeOutpaint);
  const nodes = useCanvasStore((s) => s.nodes);
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);

  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [frame, setFrame] = useState<OutpaintFrameValue>(EMPTY_FRAME);
  const [error, setError] = useState<string | null>(null);
  const drag = useRef<{ id: HandleId; x: number; y: number; start: OutpaintFrameValue } | null>(
    null,
  );

  const source = adjusting ? nodes.find((n) => n.id === adjusting.sourceNodeId) : undefined;
  const target = adjusting ? nodes.find((n) => n.id === adjusting.targetNodeId) : undefined;
  const hash = source?.data.assetHash;

  useEffect(() => {
    if (!adjusting || !hash) return;
    let cancelled = false;
    setImageUrl(null);
    setNatural(null);
    setError(null);
    // 载入上一次「完成」的画框（原图像素），可以接着调
    setFrame(target?.data.outpaintFrame ?? EMPTY_FRAME);

    void (async () => {
      try {
        const url = await assetDataUrl(hash);
        const img = new Image();
        img.src = url;
        await img.decode().catch(() => undefined);
        if (cancelled) return;
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        if (!w || !h) {
          setError("读不到原图尺寸，无法调整画幅：请重新导入这张图片后再试");
          return;
        }
        setImageUrl(url);
        setNatural({ w, h });
      } catch (e) {
        // 读不到原图 / 解码失败：给可读错误，别让弹窗一直空着
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();

    return () => {
      cancelled = true;
    };
    // 只在打开时读一次：面板里改参数不该重置画框
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adjusting, hash]);

  if (!adjusting || !source || !target || !hash) return null;

  /** 原图尺寸就绪前只铺遮罩：否则会先按占位尺寸渲染一帧、再被真实尺寸改写（和涂抹弹窗同一类闪烁） */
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
                data-role="outpaint-cancel"
                onClick={closeOutpaint}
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
  const displayW = natural.w * scale;
  const displayH = natural.h * scale;
  /** 外扩上限（显示像素换算回原图像素）：不让画框拖出弹窗 */
  const maxOut = Math.round(PAD / (scale || 1));

  const targetSize = natural ? outpaintTargetSize(natural.w, natural.h, frame) : "1:1";
  const expanded = isExpanded(frame);

  function onPointerDown(id: HandleId, e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id, x: e.clientX, y: e.clientY, start: frame };
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current) return;
    e.stopPropagation();
    const dx = (e.clientX - current.x) / (scale || 1);
    const dy = (e.clientY - current.y) / (scale || 1);

    const next = { ...current.start };
    if (current.id.includes("l")) next.l = clampOutpaint(current.start.l - dx, maxOut);
    if (current.id.includes("r")) next.r = clampOutpaint(current.start.r + dx, maxOut);
    if (current.id.includes("t")) next.t = clampOutpaint(current.start.t - dy, maxOut);
    if (current.id.includes("b")) next.b = clampOutpaint(current.start.b + dy, maxOut);
    setFrame(next);
  }

  function onPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (!drag.current) return;
    e.stopPropagation();
    drag.current = null;
  }

  function finish() {
    if (!natural || !target) return;
    updateNodeData(target.id, {
      outpaintFrame: frame,
      params: { ...(target.data.params ?? {}), target_size: targetSize },
    });
    closeOutpaint();
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center"
      style={{ background: "color-mix(in srgb, var(--background) 72%, transparent)" }}
      role="dialog"
      aria-modal="true"
      aria-label="调整扩图画幅"
    >
      <div
        className="chrome flex max-w-[92vw] flex-col gap-3 rounded-[16px] border p-4"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center justify-between gap-4">
          <span className="text-[13px] leading-[18px] font-medium">调整扩图画幅</span>
          <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            拖虚线框的四边或四角向外扩，画框必须包住原图
          </span>
        </div>

        {/* 舞台：原图居中，四周留出可外扩的空间 */}
        <div
          className="relative self-center overflow-hidden rounded-[8px]"
          style={{
            width: displayW + PAD * 2,
            height: displayH + PAD * 2,
            background: "var(--surface-control)",
          }}
        >
          {/* 原图 */}
          <div
            className="absolute"
            style={{
              left: PAD,
              top: PAD,
              width: displayW,
              height: displayH,
              outline: "1px solid var(--border-subtle)",
            }}
          >
            {imageUrl && (
              <img
                src={imageUrl}
                alt="原图"
                className="pointer-events-none h-full w-full object-contain"
                draggable={false}
              />
            )}
          </div>

          {/* 虚线画框：包住原图，可向外拖 */}
          <div
            data-role="outpaint-frame"
            aria-label="扩图画框"
            className="pointer-events-none absolute"
            style={{
              left: PAD - frame.l * scale,
              top: PAD - frame.t * scale,
              width: displayW + (frame.l + frame.r) * scale,
              height: displayH + (frame.t + frame.b) * scale,
              border: "1.5px dashed var(--canvas-selection)",
              borderRadius: 4,
            }}
          >
            <div
              className="absolute -top-[22px] left-0 whitespace-nowrap rounded-[6px] px-1.5 py-0.5 text-[11px] leading-[15px]"
              style={{
                background: "var(--surface-raised)",
                color: "var(--text-secondary)",
              }}
            >
              {expanded ? `目标画幅 ${targetSize} · 完成后点「生成」` : "拖边框向外扩图"}
            </div>

            {HANDLES.map((h) => (
              <div
                key={h.id}
                data-role={`outpaint-handle-${h.id}`}
                className="pointer-events-auto absolute h-[10px] w-[10px] rounded-[2px]"
                style={{
                  ...h.style,
                  cursor: h.cursor,
                  background: "var(--canvas-selection)",
                }}
                onPointerDown={(e) => onPointerDown(h.id, e)}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={() => {
                  drag.current = null;
                }}
              />
            ))}
          </div>
        </div>

        {error && (
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--status-danger)" }}>
            {error}
          </p>
        )}

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            data-role="outpaint-reset"
            onClick={() => setFrame(EMPTY_FRAME)}
            className="flex h-[32px] items-center gap-1 rounded-[8px] px-3 text-[13px] leading-[18px]"
            style={{ color: "var(--text-secondary)" }}
          >
            <RotateCcw size={14} aria-hidden />
            重置
          </button>
          <button
            type="button"
            data-role="outpaint-cancel"
            onClick={closeOutpaint}
            className="flex h-[32px] items-center gap-1 rounded-[8px] px-3 text-[13px] leading-[18px]"
            style={{ color: "var(--text-secondary)" }}
          >
            <X size={14} aria-hidden />
            取消
          </button>
          <button
            type="button"
            data-role="outpaint-finish"
            onClick={finish}
            disabled={!natural || !expanded}
            className="flex h-[32px] items-center gap-1 rounded-[8px] px-3 text-[13px] leading-[18px] font-medium disabled:opacity-40"
            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
          >
            <Check size={14} aria-hidden />
            完成
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
