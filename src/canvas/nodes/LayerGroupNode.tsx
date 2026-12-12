import { useRef } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { Layers, Loader2, Plus } from "lucide-react";
import { useCanvasStore, type StudioNode } from "../../store/canvas";
import { useLayerEditorStore } from "../layerStore";
import { useLazyThumb } from "../useLazyThumb";
import { isTextEdited } from "../../lib/textLayout";
import { LayerSprite, STAGE_THUMB } from "../LayerSprite";
import { useLayerDrag } from "../useLayerDrag";

/** 画布上图层组的显示宽度（px）；高度按底图比例算 */
const DISPLAY_WIDTH = 320;

/**
 * 图层组节点（老项目里的图层分离产物；2026-12-12 起新的「图层文字分离」直接落在图片节点上，
 * 由右侧面板的 `LayerStage` 负责预览与编辑，这里只保证老项目还能看 / 还能进面板）。
 *
 * - 底图锁定（左上角「背景已锁定」），不能拖动 / 缩放 / 旋转；
 * - 其他图层按 `bounding_box` 摆在底图上，可单独选中、拖动、四角缩放、旋转、翻转、隐藏；
 * - 画面（底图 + 可见图层）一律用**缩略图**显示，进入视口附近才加载；
 *   「合并」「拆回节点」「改字」等需要像素的操作仍然读原图。
 */
export function LayerGroupNode({ id, data, selected }: NodeProps<StudioNode>) {
  const layers = data.layers ?? [];
  const baseWidth = data.baseWidth ?? 1024;
  const baseHeight = data.baseHeight ?? 1024;
  const scale = DISPLAY_WIDTH / baseWidth;
  const displayHeight = Math.round(baseHeight * scale);

  const editing = useLayerEditorStore((s) => s.nodeId === id);
  const toEditing = useLayerEditorStore((s) => s.toEditing);
  const updateLayer = useCanvasStore((s) => s.updateLayer);
  const updateGroup = useCanvasStore((s) => s.updateGroup);
  const activeLayerId = data.activeLayerId;

  const base = layers.find((l) => l.isBase);
  const baseThumb = useLazyThumb(base?.assetHash ?? data.baseHash, STAGE_THUMB);
  /** 底图也能隐藏：面板里点「显 / 隐」要真的生效（合并时同样跳过隐藏的底图） */
  const baseVisible = base ? base.visible : true;

  const stageRef = useRef<HTMLDivElement>(null);
  const { begin } = useLayerDrag(id, scale, () => useCanvasStore.getState().viewport.zoom || 1);

  return (
    <div className="relative w-[320px] overflow-visible">
      {/* 标签：节点上方 */}
      <div
        data-role="node-label"
        className="absolute -top-[26px] left-0 flex max-w-[320px] items-center gap-1.5 text-[12px] leading-[16px]"
        style={{ color: "var(--text-secondary)" }}
      >
        <Layers size={13} aria-hidden style={{ color: "var(--text-tertiary)" }} />
        <span className="truncate">{data.title}</span>
        <span style={{ color: "var(--text-tertiary)" }}>· {layers.length} 层</span>
      </div>

      <div
        ref={baseThumb.ref}
        data-role="node-card"
        className="relative overflow-hidden"
        style={{
          background: "var(--canvas-node-bg)",
          border: `1px solid ${selected ? "var(--canvas-selection)" : "var(--canvas-node-border)"}`,
        }}
        onDoubleClick={(e) => {
          if (editing) return;
          e.stopPropagation();
          toEditing(id);
        }}
      >
        {/* 舞台：底图 + 图层按 z_index 叠放 */}
        <div
          ref={stageRef}
          className="relative overflow-hidden"
          style={{
            width: DISPLAY_WIDTH,
            height: displayHeight,
            // 透明区域用棋盘格表示
            background:
              "repeating-conic-gradient(var(--surface-control) 0% 25%, transparent 0% 50%) 50% / 16px 16px",
          }}
        >
          {baseThumb.thumb && baseVisible ? (
            <img
              src={baseThumb.thumb.url}
              alt="底图"
              draggable={false}
              decoding="async"
              className="pointer-events-none absolute inset-0 h-full w-full object-contain"
            />
          ) : baseThumb.thumb ? (
            <div
              className="pointer-events-none absolute inset-0 flex items-center justify-center text-[11px] leading-[14px]"
              style={{ color: "var(--text-tertiary)" }}
            >
              底图已隐藏
            </div>
          ) : (
            <div className="flex h-full items-center justify-center" style={{ color: "var(--text-tertiary)" }}>
              <Loader2 size={18} className="animate-spin" aria-hidden />
            </div>
          )}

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
                active={editing && activeLayerId === layer.id}
                editable={editing}
                onSelect={() => updateGroup(id, { activeLayerId: layer.id })}
                onEditText={(text) => {
                  // 第一次改动前压一次撤销栈（updateLayer 本身不入栈）
                  if (!isTextEdited(layer)) useCanvasStore.getState().pushHistory();
                  updateLayer(id, layer.id, { edited: { ...layer.edited, text } });
                }}
                onStartDrag={(mode, e) =>
                  begin(layer, mode, e, stageRef.current?.getBoundingClientRect())
                }
              />
            ))}
        </div>

        {/* 图层结构一直保留：卡片内「编辑图层」入口（双击卡片也行） */}
        {!editing && (
          <button
            type="button"
            data-role="layer-edit-entry"
            aria-label="编辑图层"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              toEditing(id);
            }}
            className="nodrag absolute top-2 left-2 flex h-[24px] items-center gap-1 rounded-[6px] px-1.5 text-[11px] leading-[14px]"
            style={{
              background: "var(--surface-raised)",
              border: "0.5px solid var(--border-strong)",
              color: "var(--text-primary)",
            }}
          >
            <Layers size={11} aria-hidden />
            编辑图层
          </button>
        )}
      </div>

      <Handle type="target" position={Position.Left} className="studio-handle" style={{ left: -13 }} aria-label="连入这个节点">
        <Plus size={12} aria-hidden />
      </Handle>
      <Handle type="source" position={Position.Right} className="studio-handle" style={{ right: -13 }} aria-label="从这组图拖出引用">
        <Plus size={12} aria-hidden />
      </Handle>
    </div>
  );
}
