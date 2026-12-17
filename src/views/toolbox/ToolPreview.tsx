import { useEffect, useRef, useState } from "react";
import { assetDataUrl } from "../../lib/assets";
import {
  CROP_FREE,
  CROP_HANDLES_FREE,
  CROP_HANDLES_LOCKED,
  applyColorAdjust,
  colorAdjustParamsOf,
  cropRectForAspect,
  fullCropRect,
  moveCropRect,
  parseRatio,
  readCropRect,
  resizeCropRect,
  type CropHandle,
  type CropRect,
} from "./previewMath";

const MAX_PREVIEW_H = 420;

interface Size {
  width: number;
  height: number;
}

function patchNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function fitDims(w: number, h: number, maxW: number, maxH: number): { w: number; h: number } {
  const iw = Math.max(1, w);
  const ih = Math.max(1, h);
  const scale = Math.min(maxW / iw, maxH / ih);
  return { w: Math.max(1, Math.round(iw * scale)), h: Math.max(1, Math.round(ih * scale)) };
}

function prepareCanvas(
  canvas: HTMLCanvasElement,
  cssW: number,
  cssH: number,
  maxDpr = 2,
): CanvasRenderingContext2D | null {
  const dpr = Math.min(maxDpr, typeof window === "undefined" ? 1 : window.devicePixelRatio || 1);
  canvas.width = Math.max(1, Math.round(cssW * dpr));
  canvas.height = Math.max(1, Math.round(cssH * dpr));
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  return ctx;
}

/**
 * 水印预览：与 `renderWatermarkOverlay` + Rust `op_watermark` 同一套排版，只是按预览比例缩放。
 *
 * 文字与阴影先画到离屏画布（100% 不透明），再整体按不透明度 `drawImage` 合成：
 * **WKWebView（桌面端）在 fillText 带阴影时会忽略 globalAlpha**，直接设 globalAlpha 会导致水印不透明度无效。
 */
function drawWatermark(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  dispW: number,
  dispH: number,
  srcW: number,
  srcH: number,
  text: string,
  opacity: number,
  position: string,
): void {
  const content = text.trim();
  const alpha = Math.max(0, Math.min(100, opacity)) / 100;
  if (!content || alpha <= 0) return;

  const s = Math.min(dispW / srcW, dispH / srcH);
  const fontPx = Math.max(12, Math.round(Math.min(srcW, srcH) * 0.06));
  const family = `-apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;

  // 离屏画布按设备像素 1:1 渲染
  const overlay = document.createElement("canvas");
  overlay.width = Math.max(1, canvas.width);
  overlay.height = Math.max(1, canvas.height);
  const octx = overlay.getContext("2d");
  if (!octx) return;
  const px = overlay.width / dispW;
  octx.setTransform(px, 0, 0, px, 0, 0);
  octx.imageSmoothingEnabled = true;
  octx.imageSmoothingQuality = "high";

  octx.font = `600 ${fontPx}px ${family}`;
  const textW = Math.ceil(octx.measureText(content).width);
  const pad = Math.round(fontPx * 0.4);
  const overlayW = Math.min(srcW, textW + pad * 2);
  const overlayH = Math.min(srcH, Math.round(fontPx * 1.4) + pad);
  const margin = 24;

  const x =
    position === "tl" || position === "bl"
      ? margin
      : position === "tc" || position === "bc"
        ? Math.floor((srcW - overlayW) / 2)
        : srcW - overlayW - margin;
  const y =
    position === "tl" || position === "tr" || position === "tc"
      ? margin
      : srcH - overlayH - margin;

  octx.beginPath();
  octx.rect(x * s, y * s, overlayW * s, overlayH * s);
  octx.clip();
  octx.font = `600 ${Math.max(1, fontPx * s)}px ${family}`;
  octx.textBaseline = "middle";
  octx.fillStyle = "#ffffff";
  octx.shadowColor = "rgba(0,0,0,0.45)";
  octx.shadowBlur = Math.max(1, Math.round(fontPx * 0.12) * s);
  octx.fillText(content, (x + pad) * s, (y + overlayH / 2) * s);

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.drawImage(overlay, 0, 0, dispW, dispH);
  ctx.restore();
}

function drawRotated(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  action: string,
  dispW: number,
  dispH: number,
): void {
  ctx.save();
  ctx.translate(dispW / 2, dispH / 2);
  if (action === "cw90") {
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(img, -dispH / 2, -dispW / 2, dispH, dispW);
  } else if (action === "ccw90") {
    ctx.rotate(-Math.PI / 2);
    ctx.drawImage(img, -dispH / 2, -dispW / 2, dispH, dispW);
  } else if (action === "rotate180") {
    ctx.rotate(Math.PI);
    ctx.drawImage(img, -dispW / 2, -dispH / 2, dispW, dispH);
  } else if (action === "flipH") {
    ctx.scale(-1, 1);
    ctx.drawImage(img, -dispW / 2, -dispH / 2, dispW, dispH);
  } else if (action === "flipV") {
    ctx.scale(1, -1);
    ctx.drawImage(img, -dispW / 2, -dispH / 2, dispW, dispH);
  } else {
    ctx.drawImage(img, -dispW / 2, -dispH / 2, dispW, dispH);
  }
  ctx.restore();
}

const HANDLE_LAYOUT: Record<CropHandle, { left: string; top: string; cursor: string }> = {
  nw: { left: "0%", top: "0%", cursor: "nwse-resize" },
  n: { left: "50%", top: "0%", cursor: "ns-resize" },
  ne: { left: "100%", top: "0%", cursor: "nesw-resize" },
  e: { left: "100%", top: "50%", cursor: "ew-resize" },
  se: { left: "100%", top: "100%", cursor: "nwse-resize" },
  s: { left: "50%", top: "100%", cursor: "ns-resize" },
  sw: { left: "0%", top: "100%", cursor: "nesw-resize" },
  w: { left: "0%", top: "50%", cursor: "ew-resize" },
};

interface CropDrag {
  mode: "move" | CropHandle;
  pointerId: number;
  startX: number;
  startY: number;
  startRect: CropRect;
}

export interface ToolPreviewProps {
  toolId: string;
  /** 只预览第一张 */
  first: { hash: string; name: string } | null;
  inputs: Record<string, unknown>;
  /** 预览把交互结果（裁剪框）写回工具输入 */
  onPatch: (patch: Record<string, unknown>) => void;
}

/**
 * 工具箱预览区（只预览第一张）：
 * 裁剪 / 旋转翻转 / 水印 / 色彩调整 共用；全部用 Canvas 2D 在前端实时计算，
 * 拖动参数时零 IPC、即时出图。裁剪支持鼠标拖动裁剪框与 8 个手柄（比例锁定时 4 个角）。
 */
export function ToolPreview({ toolId, first, inputs, onPatch }: ToolPreviewProps) {
  const hash = first?.hash ?? "";
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [wrapW, setWrapW] = useState(0);

  const measureRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const onPatchRef = useRef(onPatch);
  onPatchRef.current = onPatch;
  const initKeyRef = useRef("");
  const dragRef = useRef<CropDrag | null>(null);

  /* 测量预览容器宽度（随窗口 / 面板宽度变化） */
  useEffect(() => {
    const el = measureRef.current;
    if (!el) return;
    const update = () => setWrapW(el.clientWidth);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /* 第一张图片 → Image（走缩略图之外的原图通道，预览要真实像素） */
  useEffect(() => {
    let cancelled = false;
    setImg(null);
    setLoadError(null);
    initKeyRef.current = "";
    if (!hash) return;
    void assetDataUrl(hash)
      .then((url) => {
        if (cancelled) return;
        const image = new Image();
        image.decoding = "async";
        image.onload = () => {
          if (cancelled) return;
          setImg(image);
        };
        image.onerror = () => {
          if (!cancelled) setLoadError("无法解码预览图");
        };
        image.src = url;
      })
      .catch((e) => {
        if (!cancelled) {
          setLoadError(e instanceof Error ? e.message : "无法读取预览图");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [hash]);

  const srcW = img?.naturalWidth ?? 0;
  const srcH = img?.naturalHeight ?? 0;
  const hasImage = !!img && srcW > 0 && srcH > 0;

  /* ---------- 目标尺寸 / 布局尺寸 ---------- */
  let outSize: Size | null = null;
  if (hasImage) {
    if (toolId === "rotate") {
      const action = String(inputs.action ?? "cw90");
      outSize = action === "cw90" || action === "ccw90" ? { width: srcH, height: srcW } : { width: srcW, height: srcH };
    } else if (toolId === "crop") {
      const rect = readCropRect(inputs, srcW, srcH);
      outSize = { width: rect.width, height: rect.height };
    } else {
      outSize = { width: srcW, height: srcH };
    }
  }

  const cropRect: CropRect | null = hasImage ? readCropRect(inputs, srcW, srcH) : null;
  const cropRatio = String(inputs.ratio ?? CROP_FREE);
  const ratioLocked = parseRatio(cropRatio) !== null;

  const maxW = Math.max(180, (wrapW > 0 ? wrapW : 480) - 24 - (toolId === "crop" ? 12 : 0));
  const layoutSize: Size | null =
    hasImage && outSize
      ? toolId === "crop"
        ? { width: srcW, height: srcH }
        : toolId === "rotate"
          ? outSize
          : { width: srcW, height: srcH }
      : null;
  const disp = layoutSize ? fitDims(layoutSize.width, layoutSize.height, maxW, MAX_PREVIEW_H) : null;

  /* ---------- 裁剪：图片 / 比例变化时初始化裁剪框 ---------- */
  useEffect(() => {
    if (toolId !== "crop" || !hasImage) return;
    const hasBox =
      typeof inputs.width === "number" &&
      inputs.width >= 1 &&
      typeof inputs.height === "number" &&
      inputs.height >= 1;
    const key = `${hash}|${srcW}x${srcH}|${cropRatio}`;
    if (initKeyRef.current === key && hasBox) return;
    initKeyRef.current = key;
    const next =
      cropRatio === CROP_FREE
        ? fullCropRect(srcW, srcH)
        : cropRectForAspect(srcW, srcH, cropRatio);
    onPatchRef.current({ x: next.x, y: next.y, width: next.width, height: next.height });
  }, [toolId, hasImage, hash, srcW, srcH, cropRatio, inputs.width, inputs.height]);

  /* ---------- 绘制 ---------- */
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !hasImage || !img || !disp) return;

    // 色彩调整逐像素循环较重：预览用 1x 画布，拖动滑块才跟手
    const ctx = prepareCanvas(canvas, disp.w, disp.h, toolId === "color-adjust" ? 1 : 2);
    if (!ctx) return;
    ctx.clearRect(0, 0, disp.w, disp.h);

    if (toolId === "rotate") {
      drawRotated(ctx, img, String(inputs.action ?? "cw90"), disp.w, disp.h);
    } else if (toolId === "color-adjust") {
      ctx.drawImage(img, 0, 0, disp.w, disp.h);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
      applyColorAdjust(data.data, colorAdjustParamsOf(inputs));
      ctx.putImageData(data, 0, 0);
    } else if (toolId === "watermark") {
      ctx.drawImage(img, 0, 0, disp.w, disp.h);
      drawWatermark(
        canvas,
        ctx,
        disp.w,
        disp.h,
        srcW,
        srcH,
        typeof inputs.text === "string" ? inputs.text : "",
        patchNumber(inputs.opacity, 40),
        String(inputs.position ?? "br"),
      );
    } else if (toolId === "crop" && cropRect) {
      ctx.drawImage(img, 0, 0, disp.w, disp.h);
      const sx = disp.w / srcW;
      const sy = disp.h / srcH;
      const rx = cropRect.x * sx;
      const ry = cropRect.y * sy;
      const rw = cropRect.width * sx;
      const rh = cropRect.height * sy;
      ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
      if (ry > 0) ctx.fillRect(0, 0, disp.w, ry);
      if (ry + rh < disp.h) ctx.fillRect(0, ry + rh, disp.w, disp.h - (ry + rh));
      if (rx > 0) ctx.fillRect(0, ry, rx, rh);
      if (rx + rw < disp.w) ctx.fillRect(rx + rw, ry, disp.w - (rx + rw), rh);
    }
  }, [toolId, img, hasImage, srcW, srcH, disp, inputs, cropRect]);

  /* ---------- 裁剪拖动 ---------- */
  function beginDrag(e: React.PointerEvent<HTMLDivElement>, mode: "move" | CropHandle) {
    if (!cropRect || e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      mode,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startRect: cropRect,
    };
  }

  function moveDrag(e: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId || !disp || !cropRect) return;
    const sx = disp.w / srcW;
    const sy = disp.h / srcH;
    const dx = (e.clientX - drag.startX) / sx;
    const dy = (e.clientY - drag.startY) / sy;
    const next =
      drag.mode === "move"
        ? moveCropRect(drag.startRect, dx, dy, srcW, srcH)
        : resizeCropRect(drag.startRect, drag.mode, dx, dy, srcW, srcH, cropRatio);
    if (
      next.x !== cropRect.x ||
      next.y !== cropRect.y ||
      next.width !== cropRect.width ||
      next.height !== cropRect.height
    ) {
      onPatchRef.current({ x: next.x, y: next.y, width: next.width, height: next.height });
    }
  }

  function endDrag(e: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }

  /* ---------- 文案 ---------- */
  let info = "";
  if (hasImage && outSize) {
    if (toolId === "crop" && cropRect) {
      info = `裁剪区域：${cropRect.width} × ${cropRect.height} px（原图 ${srcW} × ${srcH}）`;
    } else if (toolId === "rotate") {
      info = `输出尺寸：${outSize.width} × ${outSize.height} px（原图 ${srcW} × ${srcH}）`;
    } else {
      info = `原图尺寸：${srcW} × ${srcH} px`;
    }
  }

  const handles: readonly CropHandle[] = ratioLocked ? CROP_HANDLES_LOCKED : CROP_HANDLES_FREE;

  return (
    <section
      data-role="tool-preview"
      className="flex min-w-0 flex-col gap-2 rounded-[12px] p-3 lg:sticky lg:top-0"
      style={{
        background: "var(--surface-raised)",
        border: "0.5px solid var(--border-subtle)",
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] leading-[18px] font-medium">预览</span>
        <span
          className="max-w-[70%] truncate text-[12px] leading-[16px]"
          style={{ color: "var(--text-tertiary)" }}
          title={first ? `仅预览第一张：${first.name}` : "仅预览第一张"}
        >
          仅预览第一张{first ? ` · ${first.name}` : ""}
        </span>
      </div>

      <div
        ref={measureRef}
        className="flex min-h-[220px] w-full items-center justify-center rounded-[10px] p-3"
        style={{ background: "var(--surface-control)" }}
      >
        {!first ? (
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            导入图片后在这里实时预览（只预览第一张）
          </p>
        ) : loadError ? (
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--status-danger)" }}>
            {loadError}
          </p>
        ) : !hasImage || !disp ? (
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            正在加载预览图…
          </p>
        ) : toolId === "crop" && cropRect ? (
          (() => {
            const sx = disp.w / srcW;
            const sy = disp.h / srcH;
            return (
              <div
                className="relative select-none"
                data-role="crop-stage"
                style={{ width: disp.w, height: disp.h, touchAction: "none" }}
              >
                <canvas ref={canvasRef} className="block rounded-[4px] bg-black" />
                <div
                  data-role="crop-box"
                  onPointerDown={(e) => beginDrag(e, "move")}
                  onPointerMove={moveDrag}
                  onPointerUp={endDrag}
                  onPointerCancel={endDrag}
                  className="absolute"
                  style={{
                    left: cropRect.x * sx,
                    top: cropRect.y * sy,
                    width: cropRect.width * sx,
                    height: cropRect.height * sy,
                    border: "2px solid #ffffff",
                    boxShadow: "0 0 0 1px rgba(0, 0, 0, 0.35)",
                    cursor: "move",
                    touchAction: "none",
                  }}
                >
                  {handles.map((h) => (
                    <div
                      key={h}
                      role="presentation"
                      data-role={`crop-handle-${h}`}
                      onPointerDown={(e) => beginDrag(e, h)}
                      onPointerMove={moveDrag}
                      onPointerUp={endDrag}
                      onPointerCancel={endDrag}
                      className="absolute"
                      style={{
                        ...HANDLE_LAYOUT[h],
                        width: 12,
                        height: 12,
                        transform: "translate(-50%, -50%)",
                        background: "#ffffff",
                        border: "1px solid rgba(0, 0, 0, 0.35)",
                        borderRadius: 3,
                        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.35)",
                        touchAction: "none",
                      }}
                    />
                  ))}
                </div>
              </div>
            );
          })()
        ) : (
          <canvas ref={canvasRef} className="block rounded-[4px] bg-black" />
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] leading-[16px]">
        <span style={{ color: "var(--text-tertiary)" }}>{info || "调整参数后实时预览结果"}</span>
        {toolId === "crop" && hasImage && (
          <span style={{ color: "var(--text-tertiary)" }}>
            {ratioLocked ? "拖动角手柄等比缩放" : "拖动框内移动 · 拖动手柄自由缩放"}
          </span>
        )}
      </div>
    </section>
  );
}
