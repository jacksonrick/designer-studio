import { useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown,
  ArrowUp,
  ChevronsDown,
  ChevronsUp,
  Loader2,
  Merge,
  RefreshCw,
  Type as TypeIcon,
  Undo2,
  Ungroup,
  X,
} from "lucide-react";
import { useCanvasStore } from "../store/canvas";
import { canMove, sortedLayers } from "../store/layerOrder";
import { useLayerEditorStore } from "./layerStore";
import { mergeLayers } from "./layerMerge";
import { explodeLayerGroup } from "./layerExplode";
import { repaintLayer, restoreLayer } from "./layerRepaint";
import { TextLayerFields } from "./TextLayerFields";
import { LayerStage } from "./LayerStage";
import {
  LAYER_PANEL_WIDTH,
  SIDE_PANEL_MAX_HEIGHT,
  SIDE_PANEL_MIN_HEIGHT,
  inspectorLayer,
  useSideInspectorPosition,
} from "./inspectorPosition";
import { toast } from "../components/ui/Toast";

const CONTROL = {
  background: "var(--surface-control)",
  border: "0.5px solid var(--border-subtle)",
  color: "var(--text-primary)",
};

/** 左列预览宽度（与「本地改文字」左列一致） */
const STAGE_WIDTH = 340;

/**
 * 图层面板：**整个面板吸附在被编辑节点的右侧、顶部与节点齐平**，跟随节点移动 / 画布缩放
 * （2026-12-08 用户要求：不要固定在底部遮住画布，文字属性也一并内嵌在这里）。
 * 2026-12-09 用户要求：**不做自适应** —— 不检测遮挡、右侧放不下也不翻到左侧；宽度 `LAYER_PANEL_WIDTH`，
 * 高度夹在 `SIDE_PANEL_MIN_HEIGHT` ~ `SIDE_PANEL_MAX_HEIGHT` 之间，内容超出时内容区自己滚。
 *
 * 2026-12-12 用户要求：**与「本地改文字」一致 —— 左图右列表**
 * - 左列：图层**实时合成预览**（底图锁定；图层可直接拖动 / 右下角缩放 / 顶部旋转 / 双击文字原地改字）；
 * - 右列：图层清单（显隐 / 顺序 / 重绘）+ 文字图层 chips + 选中文字图层的属性字段；
 * - 底栏：「退出编辑」「分离到节点」「合并」（图片节点 = **合并并替换节点图**，旧图进「历史」）。
 *
 * 拆分入口已移除：拆分只能从「图层文字分离」任务节点发起，成功后任务节点直接转成图片节点并自动进入这里。
 *
 * 面板里的 X /「退出编辑」= **退出图层编辑**（撤销 / 重做走顶栏或 ⌘Z / ⌘⇧Z；再进来点节点上的「编辑图层」或双击卡片）。
 * 面板高度超过画布可用高度时**自己滚动**，底栏按钮始终可见。
 */
export function LayerPanel() {
  const nodeId = useLayerEditorStore((s) => s.nodeId);
  const error = useLayerEditorStore((s) => s.error);
  const exit = useLayerEditorStore((s) => s.exit);
  const setError = useLayerEditorStore((s) => s.setError);

  const nodes = useCanvasStore((s) => s.nodes);
  const updateLayer = useCanvasStore((s) => s.updateLayer);
  const updateGroup = useCanvasStore((s) => s.updateGroup);

  const [busy, setBusy] = useState(false);
  const [repaintId, setRepaintId] = useState<string | null>(null);
  const [repaintPrompt, setRepaintPrompt] = useState("");
  const [repainting, setRepainting] = useState(false);
  const reorderLayer = useCanvasStore((s) => s.reorderLayer);

  const node = nodeId ? nodes.find((n) => n.id === nodeId) : undefined;

  /** 落点跟着被编辑节点走（图层组 / 图片节点都适用）；节点被拖动时也要跟着挪 */
  const { pos, panelRef } = useSideInspectorPosition(
    nodeId ?? "",
    `${nodeId}|${node?.position.x}|${node?.position.y}|${node?.measured?.width}|${node?.measured?.height}`,
  );

  const layerEl = typeof document === "undefined" ? null : inspectorLayer();
  if (!nodeId || !node || !layerEl) return null;

  const layers = node.data.layers ?? [];
  const hasLayers = layers.length > 0;
  const textLayers = layers.filter((l) => l.textRecognition && !l.isBase);
  /** 选中的文字图层 → 字段直接长在本面板里（不再另开一块浮层，避免两块面板抢位置） */
  const activeText = layers.find((l) => l.id === node.data.activeLayerId && l.textRecognition);
  /** 老项目的图层组节点：合并仍是「另存新节点」；图片节点：合并直接替换节点图 */
  const isLegacyGroup = node.type === "layerGroup";

  /** 合并（图层结构一直保留，所以**不退出**面板，可以接着调、接着合并） */
  async function handleMerge() {
    setBusy(true);
    setError(null);
    const result = await mergeLayers(nodeId!);
    setBusy(false);
    if (!result.ok) setError(result.message);
    else toast.success(result.message);
  }

  return createPortal(
    <div
      ref={panelRef}
      data-role="layer-panel"
      className="chrome nodrag nowheel absolute flex w-[760px] flex-col gap-2 rounded-[14px] border p-3"
      style={{
        borderColor: "var(--border-subtle)",
        background: "var(--surface-raised)",
        width: LAYER_PANEL_WIDTH,
        minHeight: SIDE_PANEL_MIN_HEIGHT,
        maxHeight: SIDE_PANEL_MAX_HEIGHT,
        left: pos?.left ?? 0,
        top: pos?.top ?? 0,
        pointerEvents: "auto",
        visibility: pos ? "visible" : "hidden",
      }}
      role="group"
      aria-label="图层面板"
      onPointerDown={(e) => e.stopPropagation()}
    >
      {hasLayers && (
        <>
          {/* 左图右列表：左列预览固定（不随右列列表滚动），右列内容区自己滚；底栏按钮始终可见 */}
          <div className="flex min-h-0 flex-1 gap-3">
            <div
              className="flex shrink-0 flex-col overflow-auto"
              style={{ width: STAGE_WIDTH }}
              data-role="layer-stage-column"
            >
              <LayerStage nodeId={node.id} width={STAGE_WIDTH} />
            </div>

            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-auto">
              {/* 图层清单：顺序 / 显隐 / 重绘 / 还原 */}
              <div className="flex flex-col gap-1">
                <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                  全部图层
                </span>
                <div className="flex max-h-[240px] flex-col gap-1 overflow-auto">
                  {[...sortedLayers(layers)].reverse().map((layer) => {
                    const isActive = node.data.activeLayerId === layer.id;
                    return (
                      <div
                        key={layer.id}
                        className="flex cursor-pointer flex-col gap-1 rounded-[8px] px-2 py-1"
                        data-role={`layer-row-${layer.id}`}
                        data-active={isActive ? "true" : "false"}
                        /* 点哪一行就选中哪一层：预览里点图层，右侧这一行同步高亮（文字图层已有 chip 高亮） */
                        onClick={() => updateGroup(node.id, { activeLayerId: layer.id })}
                        style={{
                          ...CONTROL,
                          border: isActive ? "1px solid var(--text-primary)" : CONTROL.border,
                          background: isActive ? "var(--surface-raised)" : CONTROL.background,
                        }}
                      >
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              updateLayer(node.id, layer.id, { visible: !layer.visible });
                            }}
                            aria-label={layer.visible ? "隐藏图层" : "显示图层"}
                            className="rounded-[6px] p-1 text-[11px] leading-[14px]"
                            style={{
                              color: layer.visible ? "var(--text-secondary)" : "var(--text-tertiary)",
                            }}
                          >
                            {layer.visible ? "显" : "隐"}
                          </button>
                          <div
                            onClick={(e) => {
                              e.stopPropagation();
                              updateGroup(node.id, { activeLayerId: layer.id });
                            }}
                            className="min-w-0 flex-1 truncate text-left text-[12px] leading-[16px]"
                            style={{
                              color: layer.visible ? "var(--text-primary)" : "var(--text-tertiary)",
                            }}
                          >
                            {layer.isBase ? "底图（锁定）" : (layer.name ?? `图层 ${layer.zIndex}`)}
                          </div>

                          {!layer.isBase && (
                            <>
                              <button
                                type="button"
                                aria-label="置底"
                                disabled={!canMove(layers, layer.id, "bottom")}
                                onClick={() => reorderLayer(node.id, layer.id, "bottom")}
                                className="rounded-[6px] p-1 disabled:opacity-30"
                                style={{ color: "var(--text-secondary)" }}
                              >
                                <ChevronsDown size={13} aria-hidden />
                              </button>
                              <button
                                type="button"
                                aria-label="下移"
                                disabled={!canMove(layers, layer.id, "down")}
                                onClick={() => reorderLayer(node.id, layer.id, "down")}
                                className="rounded-[6px] p-1 disabled:opacity-30"
                                style={{ color: "var(--text-secondary)" }}
                              >
                                <ArrowDown size={13} aria-hidden />
                              </button>
                              <button
                                type="button"
                                aria-label="上移"
                                disabled={!canMove(layers, layer.id, "up")}
                                onClick={() => reorderLayer(node.id, layer.id, "up")}
                                className="rounded-[6px] p-1 disabled:opacity-30"
                                style={{ color: "var(--text-secondary)" }}
                              >
                                <ArrowUp size={13} aria-hidden />
                              </button>
                              <button
                                type="button"
                                aria-label="置顶"
                                disabled={!canMove(layers, layer.id, "top")}
                                onClick={() => reorderLayer(node.id, layer.id, "top")}
                                className="rounded-[6px] p-1 disabled:opacity-30"
                                style={{ color: "var(--text-secondary)" }}
                              >
                                <ChevronsUp size={13} aria-hidden />
                              </button>
                              <button
                                type="button"
                                aria-label="重绘这个图层"
                                onClick={() => {
                                  setRepaintId(repaintId === layer.id ? null : layer.id);
                                  setRepaintPrompt(layer.repaintPrompt ?? "");
                                }}
                                className="rounded-[6px] p-1"
                                style={{ color: "var(--text-secondary)" }}
                              >
                                <RefreshCw size={13} aria-hidden />
                              </button>
                              {layer.previousHash && (
                                <button
                                  type="button"
                                  aria-label="还原重绘前的图层"
                                  onClick={() => restoreLayer(node.id, layer.id)}
                                  className="rounded-[6px] p-1"
                                  style={{ color: "var(--text-secondary)" }}
                                >
                                  <Undo2 size={13} aria-hidden />
                                </button>
                              )}
                            </>
                          )}
                        </div>

                        {repaintId === layer.id && (
                          <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                            <input
                              type="text"
                              value={repaintPrompt}
                              onChange={(e) => setRepaintPrompt(e.target.value)}
                              placeholder="重绘说明，例如：换成木质纹理"
                              className="min-w-0 flex-1"
                            />
                            <button
                              type="button"
                              disabled={repainting || !repaintPrompt.trim()}
                              onClick={() => {
                                setRepainting(true);
                                setError(null);
                                void repaintLayer(node.id, layer.id, repaintPrompt).then((r) => {
                                  setRepainting(false);
                                  if (!r.ok) setError(r.message);
                                  else setRepaintId(null);
                                });
                              }}
                              className="h-[32px] shrink-0 rounded-[8px] px-2 text-[12px] disabled:opacity-40"
                              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                            >
                              {repainting ? "重绘中…" : "重绘"}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* 文字图层：点一下就在**本面板**里展开属性字段（`TextLayerFields`），双击图层也能原地改字 */}
              {textLayers.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                    文字图层
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {textLayers.map((layer) => (
                      <button
                        key={layer.id}
                        type="button"
                        aria-pressed={node.data.activeLayerId === layer.id}
                        onClick={() => updateGroup(node.id, { activeLayerId: layer.id })}
                        className="flex items-center gap-1 rounded-[8px] px-2 py-1 text-[12px] leading-[16px]"
                        style={{
                          ...CONTROL,
                          border:
                            node.data.activeLayerId === layer.id
                              ? "1px solid var(--text-primary)"
                              : CONTROL.border,
                        }}
                      >
                        <TypeIcon size={12} aria-hidden />
                        <span className="max-w-[120px] truncate">{layer.name ?? `图层 ${layer.zIndex}`}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* 选中文字图层 → 属性字段（与独立面板共用 `TextLayerFields`） */}
              {activeText && (
                <div
                  className="flex flex-col gap-1.5 rounded-[10px] border p-2"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center gap-1">
                    <span
                      className="min-w-0 flex-1 truncate text-[12px] leading-[16px]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {activeText.name ?? `图层 ${activeText.zIndex}`}
                    </span>
                    <button
                      type="button"
                      aria-label="收起文字属性"
                      onClick={() => updateGroup(node.id, { activeLayerId: undefined })}
                      className="flex h-[24px] w-[24px] items-center justify-center rounded-[6px]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      <X size={13} aria-hidden />
                    </button>
                  </div>
                  <TextLayerFields nodeId={node.id} layerId={activeText.id} />
                </div>
              )}

              {error && (
                <p className="text-[12px] leading-[16px]" style={{ color: "var(--status-danger)" }}>
                  {error}
                </p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center justify-between gap-2">
            <button
              type="button"
              aria-label="退出图层编辑"
              title="关闭并退出图层编辑（之后可点节点上的「编辑图层」或双击卡片再进来）"
              onClick={exit}
              className="flex h-[32px] shrink-0 items-center justify-center gap-1 rounded-[8px] px-2 text-[12px] leading-[16px]"
              style={{ border: "0.5px solid var(--border-strong)", color: "var(--text-secondary)" }}
            >
              <X size={14} aria-hidden /> 退出编辑
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  void explodeLayerGroup(node.id).then((result) => {
                    if (!result.ok) setError(result.message);
                    else exit();
                  });
                }}
                disabled={busy}
                className="flex h-[32px] items-center gap-1 rounded-[8px] px-2 text-[12px] leading-[16px] disabled:opacity-40"
                style={{ border: "0.5px solid var(--border-strong)", color: "var(--text-primary)" }}
              >
                <Ungroup size={13} aria-hidden />
                分离到节点
              </button>
              <button
                type="button"
                title={
                  isLegacyGroup
                    ? "合并成一张新图，落在图层组右侧"
                    : "合并并替换这个节点的图（旧图在「历史」里可切换）"
                }
                onClick={() => void handleMerge()}
                disabled={busy}
                className="flex h-[32px] items-center gap-1 rounded-[8px] px-2 text-[12px] leading-[16px] disabled:opacity-40"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
              >
                {busy ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <Merge size={13} aria-hidden />}
                {isLegacyGroup ? "合并到新节点" : "合并并替换"}
              </button>
            </div>
          </div>
        </>
      )}
    </div>,
    layerEl,
  );
}
