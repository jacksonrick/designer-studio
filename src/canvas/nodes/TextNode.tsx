import { useEffect, useRef, useState } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { Type as TypeIcon } from "lucide-react";
import { findNode, selectedCountOf, useCanvasStore, type StudioNode } from "../../store/canvas";
import { PromptInspector } from "../PromptInspector";

/**
 * 提示词节点。
 *
 * - 节点本身**只显示提示词文本**；要写需求、选模型、点生成，就选中它，在下方弹出的面板里做
 *   （和图片节点同一套交互，见 `PromptInspector`）；
 * - **只能被引用**：没有左侧抓手，只能从右侧拖出去连到别的节点上 —— 连上之后，
 *   它的正文会**拼进那个节点的提示词**（连线关系 = prompt）。
 */
export function TextNode({ id, data, selected }: NodeProps<StudioNode>) {
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  /** 参数面板只在「单选 + 没在拖动」时出现（与图片节点一致） */
  const soloSelected = useCanvasStore(
    (s) => selected === true && !s.dragging && selectedCountOf(s.nodes) === 1,
  );
  // 只有「唯一选中且没在拖」才需要这个节点对象（参数面板）；否则连查都不查
  const node = useCanvasStore((s) =>
    s.dragging || !soloSelected ? undefined : findNode(s.nodes, id),
  );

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

  const prompt = (data.prompt ?? "").trim();

  return (
    <div className="relative w-[260px]">
      {/* 标签：节点上方，左对齐；双击改名 */}
      <div
        data-role="node-label"
        className="absolute -top-[26px] left-0 flex max-w-[260px] items-center gap-1.5 text-[12px] leading-[16px]"
        style={{ color: "var(--text-secondary)" }}
      >
        <TypeIcon size={13} aria-hidden style={{ color: "var(--text-tertiary)" }} />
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
        data-role="node-card"
        className="flex flex-col gap-1.5 rounded-[12px] p-2"
        style={{
          background: "var(--canvas-node-bg)",
          border: `1px solid ${selected ? "var(--canvas-selection)" : "var(--canvas-node-border)"}`,
        }}
      >
        {/* 只显示提示词文本；编辑与生成都在下方参数面板里 */}
        <div
          data-role="prompt-text"
          className="max-h-[160px] min-h-[68px] overflow-hidden rounded-[8px] text-[13px] leading-[20px] whitespace-pre-wrap break-words"
          style={{
            color: prompt ? "var(--text-primary)" : "var(--text-tertiary)",
          }}
          title={prompt || undefined}
        >
          {prompt || "选中这个节点，在下方写一句需求让模型写提示词"}
        </div>
      </div>

      {/* 只有右侧抓手：提示词节点只能被引用，不能连入 */}
      <Handle
        type="source"
        position={Position.Right}
        className="studio-handle"
        style={{ right: -13 }}
        aria-label="把这个提示词连到别的节点"
      />

      {soloSelected && node && <PromptInspector node={node} />}
    </div>
  );
}
