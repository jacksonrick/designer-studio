import { memo, useEffect, useRef, useState } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { AlertCircle, CheckCircle2, ImageSparkles, ImagePlus, Layers, PencilSparkles, Plus, Type as TypeIcon } from "lucide-react";
import {
  findNode,
  selectedCountOf,
  useCanvasStore,
  type NodeStatus,
  type StudioNode,
} from "../../store/canvas";
import { NodeInspector } from "../NodeInspector";
import { NodeToolbar } from "../NodeToolbar";
import { SKETCH_TASK_ID, taskOf } from "../tasks";
import { useSketchStore } from "../sketch/sketchStore";
import { useTextReplaceStore } from "../textReplaceStore";
import { resolveTextReplaceOwnerId } from "../textReplaceSession";
import { useLayerEditorStore } from "../layerStore";
import { useLazyThumb } from "../useLazyThumb";

const STATUS_COLOR: Record<NodeStatus, string> = {
  idle: "var(--border-subtle)",
  running: "var(--status-info)",
  success: "var(--status-success)",
  error: "var(--status-danger)",
};

/** 卡片宽度固定，高度按比例算 —— 否则 1:1 的图会被塞进 240×200 的框里、左右各留一条空白 */
const CARD_WIDTH = 240;
const CARD_MIN_HEIGHT = 90;
const CARD_MAX_HEIGHT = 480;
/** 节点卡片显示用缩略图的长边（像素）。放大查看原图走 `ImageLightbox`，与这里无关 */
const NODE_THUMB = 512;

function heightForRatio(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return CARD_WIDTH;
  return Math.min(CARD_MAX_HEIGHT, Math.max(CARD_MIN_HEIGHT, Math.round(CARD_WIDTH / ratio)));
}

function ratioOfAspect(aspect: string | undefined): number {
  const [w, h] = (aspect ?? "1:1").split(":").map(Number);
  if (!w || !h) return 1;
  return w / h;
}

/**
 * 图片节点：
 * - 标签在节点**上方**（图标 + 名称，双击改名），卡片本身只有画面；
 * - 左右两侧是圆形 `+` 手柄（在卡片外），拖出去就是「引用该节点生成」；
 * - 选中时下方长出参数面板（拖动期间不渲染，保证跟手）。
 *
 * 卡片画面一律用**缩略图**（`useLazyThumb`，进入视口附近才加载）；
 * 原图只在放大查看 / 涂抹 / 扩图 / 改文字 / 作为模型输入时读。
 */
function ImageNodeInner({ id, data, selected }: NodeProps<StudioNode>) {
  const status = data.status;
  // 节点上只显示**主图**（`data.assetHash`）；历史回看 / 设为主图在工具栏「历史」里
  const shownHash = data.assetHash;
  const shownMime = data.mime;
  const isVector = shownMime === "image/svg+xml";

  // 缩略图：进入视口附近才请求；卡片高度直接按它的宽高比算，不再等图片 onLoad 量尺寸
  const { ref: cardRef, thumb } = useLazyThumb(shownHash, NODE_THUMB);
  /** SVG 缩略图拿不到像素尺寸（后端原样返回），量一次自然尺寸兜底 */
  const [vectorRatio, setVectorRatio] = useState<number | null>(null);
  /** 缩略图解码失败（文件缺失 / 损坏）：退回占位 */
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setVectorRatio(null);
    setFailed(false);
  }, [shownHash]);

  const ratio =
    thumb && thumb.width > 0 && thumb.height > 0
      ? thumb.width / thumb.height
      : (vectorRatio ?? ratioOfAspect(data.aspect));
  /** 有缩略图时卡片高度 = 图片真实高度（不夹），与旧行为一致；没图时用夹过的占位高度防塌陷 */
  const height = thumb ? Math.round(CARD_WIDTH / ratio) : heightForRatio(ratio);
  const hasAsset = typeof data.assetHash === "string" && data.assetHash.length > 0;
  const task = taskOf(data.toolId);

  // 参数面板只在「单选 + 没在拖动」时出现：多选会互相遮挡，拖动时渲染它会明显卡顿
  const soloSelected = useCanvasStore(
    (s) => selected === true && !s.dragging && selectedCountOf(s.nodes) === 1,
  );
  const dragging = useCanvasStore((s) => s.dragging);
  // 参数面板只在「唯一选中且没在拖」时需要节点对象：其余情况不查，别让每个节点都全表扫
  const node = useCanvasStore((s) =>
    s.dragging || !soloSelected ? undefined : findNode(s.nodes, id),
  );
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  const openSketch = useSketchStore((s) => s.openSketch);
  const openTextReplace = useTextReplaceStore((s) => s.openTextReplace);
  const toEditingLayers = useLayerEditorStore((s) => s.toEditing);

  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(data.title);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editingName) {
      setNameDraft(data.title);
      requestAnimationFrame(() => {
        nameRef.current?.focus();
        nameRef.current?.select();
      });
    }
  }, [editingName, data.title]);

  function commitName() {
    const next = nameDraft.trim();
    setEditingName(false);
    if (next && next !== data.title) updateNodeData(id, { title: next });
  }

  return (
    <div className="relative overflow-visible" style={{ width: CARD_WIDTH }}>
      {/* 节点工具栏：激活（选中）时出现 —— 快捷操作 / 历史 / 放大查看 / 删除节点 */}
      {selected === true && !dragging && <NodeToolbar nodeId={id} />}

      {/* 标签：节点上方，左对齐；双击改名 */}
      <div
        data-role="node-label"
        className="absolute -top-[26px] left-0 flex max-w-full items-center gap-1.5 text-[12px] leading-[16px]"
        style={{ color: "var(--text-secondary)" }}
      >
        <ImagePlus size={13} aria-hidden style={{ color: "var(--text-tertiary)" }} />
        {editingName ? (
          <input
            ref={nameRef}
            data-role="node-name-input"
            aria-label="节点名"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitName();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setEditingName(false);
              }
            }}
            className="nodrag h-[22px] w-[160px] px-1 text-[12px] leading-[16px] rounded"
            style={{
              background: "var(--surface-control)",
              color: "var(--text-primary)",
              border: "0.5px solid var(--border-strong)",
            }}
          />
        ) : (
          <span
            data-role="node-name"
            className="truncate"
            onDoubleClick={(e) => {
              e.stopPropagation();
              setEditingName(true);
            }}
            title="双击改名"
          >
            {data.title}
          </span>
        )}
      </div>

      <div
        ref={cardRef}
        data-role="node-card"
        className="relative overflow-hidden"
        style={{
          background: "var(--canvas-node-bg)",
          border: `1px solid ${selected ? "var(--canvas-selection)" : "var(--canvas-node-border)"}`,
        }}
      >
        <div
          className="flex items-center justify-center overflow-hidden"
          style={{
            // 高度直接按缩略图的宽高比算（宽固定 240），不再等图片 onLoad 量尺寸，
            // 所以载入前后卡片高度不变、不会反复重排
            height,
            background: "var(--surface-control)",
            color: "var(--text-tertiary)",
          }}
        >
          {thumb && !failed ? (
            <img
              src={thumb.url}
              alt={data.title}
              draggable={false}
              decoding="async"
              onLoad={(e) => {
                // SVG 缩略图后端拿不到像素尺寸（原样返回），这里量一次自然尺寸兜底
                if (!isVector) return;
                const el = e.currentTarget;
                if (el.naturalWidth && el.naturalHeight) {
                  setVectorRatio(el.naturalWidth / el.naturalHeight);
                }
              }}
              onError={() => setFailed(true)}
              className="pointer-events-none block h-full w-full select-none"
              style={{
                //objectFit: "contain",
                background: isVector ? "var(--surface-control)" : "transparent",
              }}
            />
          ) : status === "running" ? null : status === "success" ? (
            <CheckCircle2 size={20} style={{ color: "var(--status-success)" }} aria-hidden />
          ) : status === "error" ? (
            <AlertCircle size={20} style={{ color: "var(--status-danger)" }} aria-hidden />
          ) : (
            <div className="flex flex-col items-center gap-2">
              <ImageSparkles size={22} aria-hidden />
              {task?.toolId === SKETCH_TASK_ID ? (
                <button
                  type="button"
                  data-role="sketch-open"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    openSketch(id);
                  }}
                  className="nodrag flex h-[28px] items-center gap-1 rounded-[8px] px-2 text-[12px] leading-[16px]"
                  style={{
                    background: "var(--surface-raised)",
                    border: "0.5px solid var(--border-strong)",
                    color: "var(--text-primary)",
                  }}
                >
                  <PencilSparkles size={12} aria-hidden />
                  开始手绘
                </button>
              ) : (
                <span className="text-[12px] leading-[16px]">{task?.label ?? ""}</span>
              )}
            </div>
          )}
        </div>

        {/* 生成中：整张卡片铺点阵流光（参考 ChatGPT「正在创建图像」），不再用底部进度条 —— 进度是估的，不准 */}
        {status === "running" && (
          <div
            data-role="node-generating"
            className="studio-gen-dots pointer-events-none absolute inset-0"
            aria-hidden
            style={
              thumb && !failed
                ? { backgroundColor: "color-mix(in srgb, var(--surface-canvas) 72%, transparent)" }
                : undefined
            }
          >
            <div className="studio-gen-dots-bright absolute inset-0" />
          </div>
        )}

        {/* 左上角入口：编辑图层（**只有带图层数据的节点才有** —— 「图层文字分离」成功后任务节点
            直接转成图片节点，图层数据挂在它上面，2026-12-12）/ 编辑文字（**只有「本地改文字」的
            任务节点 / 结果节点才有**，2026-12-09 用户要求）/ 回到手绘编辑器（只有手绘节点才有） */}
        {((data.layers?.length ?? 0) > 0 || data.textReplaceSourceId || (hasAsset && data.sketch)) && (
          <div className="nodrag absolute top-2 left-2 flex flex-col items-start gap-1">
            {(data.layers?.length ?? 0) > 0 && (
              <button
                type="button"
                data-role="layer-edit-entry"
                aria-label="编辑图层"
                title="图层清单与文字编辑都在右侧面板里（左图右列表）；「合并并替换」会替换这个节点的图，旧图在「历史」里"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  toEditingLayers(id);
                }}
                className="flex h-[24px] items-center gap-1 rounded-[6px] px-1.5 text-[11px] leading-[14px]"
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

            {data.textReplaceSourceId && (
              <button
                type="button"
                data-role="text-edit-entry"
                aria-label="编辑文字"
                title="本地识别图里的文字，逐行改文案 / 字体 / 字号 / 字重等，点「应用」立刻看效果（原图不动）"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  // 会话归**被点击的这个节点**（一个原图连多个本地改文字节点时各改各的）；
                  // 结果节点点进来则重开它所属的那个会话。面板永远贴在被点击的节点右侧。
                  const ownerId = resolveTextReplaceOwnerId(useCanvasStore.getState().nodes, id);
                  openTextReplace({ ownerId, anchorId: id });
                }}
                className="flex h-[24px] items-center gap-1 rounded-[6px] px-1.5 text-[11px] leading-[14px]"
                style={{
                  background: "var(--surface-raised)",
                  border: "0.5px solid var(--border-strong)",
                  color: "var(--text-primary)",
                }}
              >
                <TypeIcon size={11} aria-hidden />
                编辑文字
              </button>
            )}

            {hasAsset && data.sketch && (
              <button
                type="button"
                data-role="sketch-edit"
                aria-label="编辑手绘"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  openSketch(id);
                }}
                className="flex h-[24px] items-center gap-1 rounded-[6px] px-1.5 text-[11px] leading-[14px]"
                style={{
                  // 草图是白底：必须实底 + 主文字色，否则半透明底配次要文字色几乎看不见
                  background: "var(--surface-raised)",
                  border: "0.5px solid var(--border-strong)",
                  color: "var(--text-primary)",
                }}
              >
                <PencilSparkles size={11} aria-hidden />
                编辑手绘
              </button>
            )}
          </div>
        )}

        {/* 状态角标 */}
        {status !== "idle" && status !== "success" && (
          <span
            className="absolute top-2 right-2 rounded-[6px] px-1.5 py-0.5 text-[11px] leading-[14px]"
            style={{
              background: "color-mix(in srgb, var(--background) 70%, transparent)",
              color: STATUS_COLOR[status],
            }}
          >
            {status === "running" ? (data.step ?? "生成中") : "失败"}
          </span>
        )}

        {status === "error" && data.message && (
          <div
            className="absolute inset-x-2 bottom-2 rounded-[8px] px-2 py-1 text-[11px] leading-[12px]"
            style={{
              background: "color-mix(in srgb, var(--background) 78%, transparent)",
              color: "var(--status-danger)",
            }}
          >
            {data.message}
          </div>
        )}

      </div>

      {/* 两侧 + 手柄（在卡片外） */}
      <Handle
        type="target"
        position={Position.Left}
        className="studio-handle"
        style={{ left: -13 }}
        aria-label="连入这个节点"
      >
        <Plus size={12} aria-hidden />
      </Handle>
      <Handle
        type="source"
        position={Position.Right}
        className="studio-handle"
        style={{ right: -13 }}
        aria-label="从这张图拖出引用"
      >
        <Plus size={12} aria-hidden />
      </Handle>

      {soloSelected && node && <NodeInspector node={node} />}
    </div>
  );
}

/** memo：拖动其它节点时，本节点 props 不变就不重渲染 */
export const ImageNode = memo(ImageNodeInner);
