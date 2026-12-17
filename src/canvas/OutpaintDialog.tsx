import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, RotateCcw, X } from "lucide-react";
import { assetDataUrl } from "../lib/assets";
import { useCanvasStore } from "../store/canvas";
import { useOutpaintStore } from "./outpaintStore";
import { AspectGlyph, groupButtonStyle } from "./aspectUi";
import { ASPECT_OPTIONS } from "./tasks";
import { snapAspect } from "./aspect";
import {
  EMPTY_FRAME,
  fitAspectFrame,
  isExpanded,
  moveOutpaintFrame,
  outpaintTargetSize,
  parseAspectRatio,
  resizeOutpaintFrame,
  type OutpaintCorner,
  type OutpaintFrameValue,
} from "./outpaint";

/** 原图在弹窗里的最大显示尺寸 */
const MAX_W = 440;
const MAX_H = 300;
/** 画框四周留给外扩的显示空间（px） */
const PAD = 180;
/** 选中快捷比例时，比例框与舞台边之间留出的显示余量（同时给拖动留出挪动空间） */
const STAGE_MARGIN = 24;

/** 只保留四个角：非比例的自由拖边已取消，比例只能是下方给定的常用比例 */
const HANDLES: { id: OutpaintCorner; cursor: string; style: React.CSSProperties }[] = [
  { id: "tl", cursor: "nwse-resize", style: { left: -5, top: -5 } },
  { id: "tr", cursor: "nesw-resize", style: { right: -5, top: -5 } },
  { id: "br", cursor: "nwse-resize", style: { right: -5, bottom: -5 } },
  { id: "bl", cursor: "nesw-resize", style: { left: -5, bottom: -5 } },
];

/**
 * 扩图调整弹窗：**只负责拖画框**，不执行生成。
 *
 * 流程：面板里点「调整」→ 本弹窗（原图居中、四周是虚线画框）→
 * 比例只能是下方「快捷比例」给定的常用比例（默认选原图最接近的比例）：
 * 点比例 = 自动生成居中比例框；拖框 = 整框平移（方向跟鼠标）；拖角 = **等比**缩放（改大小不改比例）；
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
  /** 当前比例（锁定为给定的常用比例之一；非空 = 始终比例模式） */
  const [lockedAspect, setLockedAspect] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const drag = useRef<{ id: OutpaintCorner; x: number; y: number; start: OutpaintFrameValue } | null>(
    null,
  );
  const moveDrag = useRef<{ x: number; y: number; start: OutpaintFrameValue } | null>(null);

  const source = adjusting ? nodes.find((n) => n.id === adjusting.sourceNodeId) : undefined;
  const target = adjusting ? nodes.find((n) => n.id === adjusting.targetNodeId) : undefined;
  const hash = source?.data.assetHash;

  useEffect(() => {
    if (!adjusting || !hash) return;
    let cancelled = false;
    setImageUrl(null);
    setNatural(null);
    setError(null);
    // 载入上一次「完成」的画框（原图像素）与比例，可以接着调
    setFrame(target?.data.outpaintFrame ?? EMPTY_FRAME);
    setLockedAspect(target?.data.outpaintAspect ?? null);
    moveDrag.current = null;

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

  const nat: { w: number; h: number } = natural;
  const expanded = isExpanded(frame);
  /** 始终锁定在给定的常用比例上：优先用已选比例；老数据没有就按现状吸附 */
  const aspect =
    lockedAspect ?? (expanded ? outpaintTargetSize(nat.w, nat.h, frame) : snapAspect(nat.w, nat.h));

  /**
   * 舞台尺寸固定按 baseScale 算（弹窗不跳动）；比例变化时原图**只缩不放**，
   * 保证该比例的框完整装进舞台、四周还留出可拖动的余量。
   * boundsX / boundsY = 画框四边每边最多能外扩多少原图像素。
   */
  function aspectGeometry(asp: string) {
    const baseScale = Math.min(MAX_W / nat.w, MAX_H / nat.h, 1);
    const stageW = nat.w * baseScale + PAD * 2;
    const stageH = nat.h * baseScale + PAD * 2;
    const ratio = parseAspectRatio(asp) ?? 1;
    // 包住原图的最小比例框（原图像素）
    const fh = Math.max(nat.h, nat.w / ratio);
    const fw = ratio * fh;
    let scale = Math.min(
      baseScale,
      (stageW - 2 * STAGE_MARGIN) / fw,
      (stageH - 2 * STAGE_MARGIN) / fh,
    );
    if (!(scale > 0)) scale = baseScale;
    const boundsX = Math.max(0, Math.floor((stageW - nat.w * scale) / (2 * scale)));
    const boundsY = Math.max(0, Math.floor((stageH - nat.h * scale) / (2 * scale)));
    const fitted = fitAspectFrame(nat.w, nat.h, asp, boundsX, boundsY);
    return { stageW, stageH, scale, boundsX, boundsY, fitted };
  }

  const geo = aspectGeometry(aspect);
  const scale = geo.scale;
  const displayW = nat.w * scale;
  const displayH = nat.h * scale;
  const imgLeft = (geo.stageW - displayW) / 2;
  const imgTop = (geo.stageH - displayH) / 2;
  const targetSize = aspect;

  function chooseAspect(a: string) {
    const next = aspectGeometry(a);
    setLockedAspect(a);
    if (next.fitted) setFrame(next.fitted);
  }

  /** 拖角：等比缩放（比例恒为 aspect，只改大小） */
  function onCornerPointerDown(id: OutpaintCorner, e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id, x: e.clientX, y: e.clientY, start: frame };
    if (lockedAspect !== aspect) setLockedAspect(aspect);
  }

  function onCornerPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current) return;
    e.stopPropagation();
    const dx = (e.clientX - current.x) / (scale || 1);
    const dy = (e.clientY - current.y) / (scale || 1);
    setFrame(
      resizeOutpaintFrame(
        current.start,
        current.id,
        dx,
        dy,
        nat.w,
        nat.h,
        aspect,
        geo.boundsX,
        geo.boundsY,
      ),
    );
  }

  function onCornerPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (!drag.current) return;
    e.stopPropagation();
    drag.current = null;
  }

  /** 整框拖动（只挪位置，不改尺寸与比例；方向与鼠标一致） */
  function onFramePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    moveDrag.current = { x: e.clientX, y: e.clientY, start: frame };
  }

  function onFramePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const current = moveDrag.current;
    if (!current) return;
    e.stopPropagation();
    const dx = (e.clientX - current.x) / (scale || 1);
    const dy = (e.clientY - current.y) / (scale || 1);
    setFrame(moveOutpaintFrame(current.start, dx, dy, geo.boundsX, geo.boundsY));
  }

  function onFramePointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (!moveDrag.current) return;
    e.stopPropagation();
    moveDrag.current = null;
  }

  function finish() {
    if (!natural || !target) return;
    updateNodeData(target.id, {
      outpaintFrame: frame,
      outpaintAspect: aspect,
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
            点选下方比例自动出框；拖框移动、拖角等比缩放，画框必须包住原图
          </span>
        </div>

        {/* 舞台：原图居中，四周留出可外扩的空间 */}
        <div
          data-role="outpaint-stage"
          className="relative self-center overflow-hidden rounded-[8px]"
          style={{
            width: geo.stageW,
            height: geo.stageH,
            background: "var(--surface-control)",
          }}
        >
          {/* 原图 */}
          <div
            className="absolute"
            style={{
              left: imgLeft,
              top: imgTop,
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

          {/* 虚线画框：包住原图；整框可拖动，四角等比缩放 */}
          <div
            data-role="outpaint-frame"
            data-locked={aspect}
            data-aspect={aspect}
            aria-label="扩图画框"
            className="pointer-events-auto absolute"
            style={{
              left: imgLeft - frame.l * scale,
              top: imgTop - frame.t * scale,
              width: displayW + (frame.l + frame.r) * scale,
              height: displayH + (frame.t + frame.b) * scale,
              border: "1.5px dashed var(--canvas-selection)",
              borderRadius: 4,
              cursor: "grab",
              touchAction: "none",
            }}
            onPointerDown={onFramePointerDown}
            onPointerMove={onFramePointerMove}
            onPointerUp={onFramePointerUp}
            onPointerCancel={() => {
              moveDrag.current = null;
            }}
          >
            <div
              className="pointer-events-none absolute -top-[22px] left-0 whitespace-nowrap rounded-[6px] px-1.5 py-0.5 text-[11px] leading-[15px]"
              style={{
                background: "var(--surface-raised)",
                color: "var(--text-secondary)",
              }}
            >
              {expanded
                ? `拖动框移动 · 拖角等比缩放 · 目标画幅 ${targetSize}`
                : `选下方比例或拖角向外扩 · 当前比例 ${aspect}`}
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
                onPointerDown={(e) => onCornerPointerDown(h.id, e)}
                onPointerMove={onCornerPointerMove}
                onPointerUp={onCornerPointerUp}
                onPointerCancel={() => {
                  drag.current = null;
                }}
              />
            ))}
          </div>
        </div>

        {/* 快捷比例：外观与生图参数面板的「比例」一致；点选后自动出框并锁定比例 */}
        <div className="flex flex-col gap-1 self-center" style={{ width: geo.stageW }}>
          <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
            快捷比例
          </span>
          <div className="grid grid-cols-8 gap-1">
            {ASPECT_OPTIONS.map((a) => (
              <button
                key={a}
                type="button"
                data-role={`outpaint-aspect-${a}`}
                aria-pressed={aspect === a}
                aria-label={`比例 ${a}`}
                onClick={() => chooseAspect(a)}
                className="flex h-[44px] flex-col items-center justify-center gap-0.5 rounded-[8px] text-[11px] leading-[14px]"
                style={groupButtonStyle(aspect === a)}
              >
                <AspectGlyph aspect={a} />
                {a}
              </button>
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
            onClick={() => {
              setFrame(EMPTY_FRAME);
              setLockedAspect(snapAspect(nat.w, nat.h));
            }}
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
