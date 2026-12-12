/**
 * 图层面板左列的**实时合成预览**（2026-12-12 用户要求：图层与编辑都放进右侧面板，左图右列表）。
 *
 * 与画布上的图层组舞台同一套渲染（`LayerSprite`）与同一套跟手逻辑（`useLayerDrag`），
 * 区别只是这里不随画布缩放（面板控件保持 1:1，`zoomOf()` 恒为 1）。
 * 底图锁定（不可拖动 / 缩放 / 旋转），其余图层可拖动、右下角缩放、顶部旋转；双击文字图层原地改字。
 *
 * 两条硬要求（2026-12-12 用户反馈）：
 * - **四周留白 + 垂直居中**：选中图层的缩放 / 旋转手柄在图层框**外侧**，图层贴边时不留白就点不到；
 * - **不裁切**：文字允许溢出图层框（`fit = overflow`），预览必须和合并结果一致 —— 溢出的字要看得见。
 */

import { useRef } from "react";
import { Eye, EyeOff, FlipHorizontal2, Loader2, RotateCw } from "lucide-react";
import { findNode, useCanvasStore } from "../store/canvas";
import { isTextEdited } from "../lib/textLayout";
import { LayerSprite, STAGE_THUMB } from "./LayerSprite";
import { useLayerDrag } from "./useLayerDrag";
import { useLazyThumb } from "./useLazyThumb";

const CONTROL = {
  background: "var(--surface-control)",
  border: "0.5px solid var(--border-subtle)",
  color: "var(--text-primary)",
};

/** 舞台四周留白（px）：给「缩放 / 旋转」手柄留出可点区域（图层贴边时手柄在舞台外侧） */
const STAGE_PAD = 20;

export function LayerStage({ nodeId, width = 340 }: { nodeId: string; width?: number }) {
  const node = useCanvasStore((s) => findNode(s.nodes, nodeId));
  const updateLayer = useCanvasStore((s) => s.updateLayer);
  const updateGroup = useCanvasStore((s) => s.updateGroup);

  const stageRef = useRef<HTMLDivElement>(null);
  const layers = node?.data.layers ?? [];
  const baseWidth = node?.data.baseWidth ?? 1024;
  const baseHeight = node?.data.baseHeight ?? 1024;
  /** 舞台本身比左列窄一圈（四周留白）；图层坐标与拖动换算都按这个宽度算 */
  const stageWidth = Math.max(120, width - STAGE_PAD * 2);
  const scale = stageWidth / baseWidth;
  const displayHeight = Math.round(baseHeight * scale);

  const { begin } = useLayerDrag(nodeId, scale, () => 1);

  const base = layers.find((l) => l.isBase);
  const baseThumb = useLazyThumb(base?.assetHash ?? node?.data.baseHash, STAGE_THUMB);
  /** 底图也能隐藏：右侧清单里点「显 / 隐」要真的生效（合并时同样跳过隐藏的底图） */
  const baseVisible = base ? base.visible : true;
  const active = layers.find((l) => l.id === node?.data.activeLayerId);

  if (!node) return null;

  return (
    // `my-auto`：左列有富余高度时垂直居中，内容比列高时也不会把顶部裁掉
    <div className="my-auto flex flex-col items-center gap-2">
      {/* 外层挂缩略图的可见性观察（进入视口附近才请求，和画布节点同一套） */}
      <div ref={baseThumb.ref} className="relative" style={{ padding: STAGE_PAD }}>
      <div
        ref={stageRef}
        data-role="layer-stage"
        className="relative"
        style={{
          width: stageWidth,
          height: displayHeight,
          background:
            "repeating-conic-gradient(var(--surface-control) 0% 25%, transparent 0% 50%) 50% / 16px 16px",
          border: "0.5px solid var(--border-subtle)",
        }}
      >
        {/* 底图单独一层裁切（圆角）：舞台本身**不裁**，图层 / 手柄 / 溢出的文字要能画到框外 */}
        <div className="pointer-events-none absolute inset-0 overflow-hidden">
          {baseThumb.thumb && baseVisible ? (
            <img
              src={baseThumb.thumb.url}
              alt="底图"
              draggable={false}
              decoding="async"
              className="h-full w-full object-contain"
            />
          ) : baseThumb.thumb ? (
            <div
              className="flex h-full items-center justify-center text-[11px] leading-[14px]"
              style={{ color: "var(--text-tertiary)" }}
            >
              底图已隐藏
            </div>
          ) : (
            <div className="flex h-full items-center justify-center" style={{ color: "var(--text-tertiary)" }}>
              <Loader2 size={18} className="animate-spin" aria-hidden />
            </div>
          )}
        </div>

        {layers
          .filter((l) => !l.isBase && l.visible)
          .sort((a, b) => a.zIndex - b.zIndex)
          .map((layer) => (
            <LayerSprite
              key={layer.id}
              layer={layer}
              scale={scale}
              baseWidth={baseWidth}
              baseHeight={baseHeight}
              active={node.data.activeLayerId === layer.id}
              editable
              onSelect={() => updateGroup(node.id, { activeLayerId: layer.id })}
              onEditText={(text) => {
                // 第一次改动前压一次撤销栈（updateLayer 本身不入栈）
                if (!isTextEdited(layer)) useCanvasStore.getState().pushHistory();
                updateLayer(node.id, layer.id, { edited: { ...layer.edited, text } });
              }}
              onStartDrag={(mode, e) =>
                begin(layer, mode, e, stageRef.current?.getBoundingClientRect())
              }
            />
          ))}
      </div>
      </div>

      {/* 选中图层的快捷操作（旋转 15° / 翻转 / 隐藏）；完整属性在右侧清单里 */}
      {active && !active.isBase ? (
        <div className="flex items-center gap-1" style={{ width }}>
          <span
            className="min-w-0 flex-1 truncate text-[12px] leading-[16px]"
            style={{ color: "var(--text-secondary)" }}
          >
            {active.name ?? `图层 ${active.zIndex}`}
          </span>
          <button
            type="button"
            title="旋转 15°"
            aria-label="旋转"
            onClick={() => updateLayer(node.id, active.id, { rotate: (active.rotate + 15) % 360 })}
            className="flex h-[26px] w-[26px] items-center justify-center rounded-[6px]"
            style={CONTROL}
          >
            <RotateCw size={13} aria-hidden />
          </button>
          <button
            type="button"
            title="水平翻转"
            aria-label="水平翻转"
            onClick={() => updateLayer(node.id, active.id, { flipX: !active.flipX })}
            className="flex h-[26px] w-[26px] items-center justify-center rounded-[6px]"
            style={CONTROL}
          >
            <FlipHorizontal2 size={13} aria-hidden />
          </button>
          <button
            type="button"
            title={active.visible ? "隐藏图层" : "显示图层"}
            aria-label={active.visible ? "隐藏图层" : "显示图层"}
            onClick={() => updateLayer(node.id, active.id, { visible: !active.visible })}
            className="flex h-[26px] w-[26px] items-center justify-center rounded-[6px]"
            style={CONTROL}
          >
            {active.visible ? <Eye size={13} aria-hidden /> : <EyeOff size={13} aria-hidden />}
          </button>
        </div>
      ) : (
        <span className="text-[11px] leading-[14px]" style={{ color: "var(--text-tertiary)" }}>
          点图层可选中；拖动移动，右下角缩放，顶部圆点旋转；双击文字修改
        </span>
      )}
    </div>
  );
}
