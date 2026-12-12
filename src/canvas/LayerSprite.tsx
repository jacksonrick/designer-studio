import { useMemo, useState } from "react";
import type { StudioLayer } from "../store/canvas";
import { useLazyThumb } from "./useLazyThumb";
import { cssFont, isTextEdited, layoutTextLayer } from "../lib/textLayout";
import { createCanvasMeasurer, textCaps } from "../lib/textRender";
import { useFontsStore } from "../lib/fonts";

/** 舞台 / 图层显示用缩略图的长边（像素）。合并、拆回节点、作为模型输入仍读原图 */
export const STAGE_THUMB = 512;

/**
 * 单个图层：按 bounding_box 定位，可拖动 / 缩放 / 旋转；文字图层被改过 → 实时文本（DOM）。
 *
 * 画布上的图层组节点（老项目）与面板左列的预览（`LayerStage`）共用这一个组件，
 * 排版与导出同源（`lib/textLayout`）。
 */
export function LayerSprite({
  layer,
  scale,
  baseWidth,
  baseHeight,
  active,
  editable,
  onSelect,
  onEditText,
  onStartDrag,
}: {
  layer: StudioLayer;
  scale: number;
  baseWidth: number;
  baseHeight: number;
  active: boolean;
  editable: boolean;
  onSelect: () => void;
  onEditText: (text: string) => void;
  onStartDrag: (mode: "move" | "resize" | "rotate", e: React.PointerEvent) => void;
}) {
  const { ref, thumb } = useLazyThumb(layer.assetHash, STAGE_THUMB);
  const box = layer.box ?? [0, 0, layer.width ?? 100, layer.height ?? 100];
  const left = (box[0] + layer.dx) * scale;
  const top = (box[1] + layer.dy) * scale;
  const width = Math.max(8, (box[2] - box[0]) * scale * layer.scale);
  const height = Math.max(8, (box[3] - box[1]) * scale * layer.scale);
  const boxWidth = Math.max(1, box[2] - box[0]);
  const boxHeight = Math.max(1, box[3] - box[1]);
  /** 内层按底图像素排版，再整体缩放到这个图层的显示尺寸（与导出同一份布局） */
  const innerScale = width / boxWidth;

  const [editingText, setEditingText] = useState(false);
  const liveText = isTextEdited(layer);
  /** 字体刚加载完 / 判定不可用 → 重排（DOM 预览要跟着换成真的字体，2026-12-12） */
  const fontAvailability = useFontsStore((s) => s.availability);
  const layout = useMemo(
    () =>
      liveText
        ? layoutTextLayer(
            layer,
            { width: baseWidth, height: baseHeight },
            createCanvasMeasurer(),
            textCaps(),
          )
        : null,
    [layer, baseWidth, baseHeight, liveText, fontAvailability],
  );

  return (
    <div
      ref={ref}
      data-role="layer"
      className={editable ? "nodrag absolute cursor-move" : "absolute"}
      style={{
        left,
        top,
        width,
        height,
        transform: `rotate(${layer.rotate}deg) scaleX(${layer.flipX ? -1 : 1})`,
        outline: active ? "1.5px solid var(--canvas-selection)" : "none",
      }}
      onPointerDown={(e) => {
        if (!editable || editingText) return;
        e.stopPropagation();
        onSelect();
        onStartDrag("move", e);
      }}
      onDoubleClick={(e) => {
        // 双击文字图层 = 选中它（右侧面板里出属性）；编辑态下再进原地改字（照 Lovart 的「编辑元素」）
        if (!layer.textRecognition) return;
        e.stopPropagation();
        onSelect();
        if (editable) setEditingText(true);
      }}
    >
      {editingText ? (
        <textarea
          autoFocus
          data-role="layer-text-input"
          value={layer.edited?.text ?? layer.textRecognition?.text ?? ""}
          onChange={(e) => onEditText(e.target.value)}
          onBlur={() => setEditingText(false)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              setEditingText(false);
            }
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className="nodrag h-full w-full resize-none rounded-[4px] p-1 outline-none"
          style={{
            background: "var(--surface-raised)",
            color: "var(--text-primary)",
            border: "1px solid var(--canvas-selection)",
            fontSize: 12,
            lineHeight: "16px",
          }}
        />
      ) : layout ? (
        <div
          className="pointer-events-none absolute top-0 left-0 origin-top-left"
          style={{ width: boxWidth, height: boxHeight, transform: `scale(${innerScale})` }}
        >
          {layout.lines.map((line, lineIndex) =>
            line.segments.map((seg, segIndex) => (
              <span
                key={`${lineIndex}-${segIndex}`}
                style={{
                  position: "absolute",
                  left: seg.x,
                  top: (line.box[1] + line.box[3]) / 2,
                  transform: "translateY(-50%)",
                  whiteSpace: "pre",
                  font: cssFont(seg.style),
                  color: seg.style.color,
                  letterSpacing: `${seg.style.letterSpacing}px`,
                  textDecoration:
                    [
                      seg.style.underline ? "underline" : "",
                      seg.style.strikethrough ? "line-through" : "",
                    ]
                      .filter(Boolean)
                      .join(" ") || undefined,
                  textShadow: seg.style.shadow
                    ? `0 ${seg.style.fontSize * 0.04}px ${seg.style.fontSize * 0.12}px rgba(0, 0, 0, 0.45)`
                    : undefined,
                }}
              >
                {seg.text}
              </span>
            )),
          )}
        </div>
      ) : (
        thumb && (
          <img
            src={thumb.url}
            alt={layer.name ?? "图层"}
            className="pointer-events-none h-full w-full object-contain"
            draggable={false}
            decoding="async"
          />
        )
      )}
      {active && !editingText && (
        <>
          {/* 四角缩放手柄（右下角为代表，够用且不遮挡） */}
          <span
            className="absolute -right-1.5 -bottom-1.5 h-3 w-3 cursor-nwse-resize rounded-[3px]"
            style={{ background: "var(--canvas-selection)" }}
            onPointerDown={(e) => {
              e.stopPropagation();
              onStartDrag("resize", e);
            }}
          />
          {/* 旋转手柄 */}
          <span
            className="absolute -top-4 left-1/2 h-3 w-3 -translate-x-1/2 cursor-grab rounded-full"
            style={{ background: "var(--canvas-selection)" }}
            onPointerDown={(e) => {
              e.stopPropagation();
              onStartDrag("rotate", e);
            }}
          />
        </>
      )}
    </div>
  );
}
