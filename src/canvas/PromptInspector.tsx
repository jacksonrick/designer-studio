/**
 * 提示词节点的参数面板（选中提示词节点后长在它正下方，和图片节点同一套）。
 *
 * 节点本身**只显示提示词文本**；要改东西就选中它，在这里做：
 * - 一句话需求 → 让语言模型写成完整提示词（流式贴回节点）；
 * - 选语言模型（默认跟「设置 → 默认模型」的 LLM 默认模型）；
 * - 提示词正文也可以直接改。
 *
 * 提示词节点**只能被引用**（没有左侧抓手）：连到图片节点上，正文会拼进那个节点的提示词。
 */

import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, Sparkles } from "lucide-react";
import { availableLlmModels } from "../agent/intent";
import { providerLabel } from "../models/catalog";
import { useCanvasStore, type StudioNode } from "../store/canvas";
import { useChatStore } from "../store/chat";
import { useCredentialsStore } from "../store/credentials";
import { useSettingsStore } from "../store/settings";
import { generatePromptText } from "./promptJob";
import { PANEL_WIDTH, inspectorLayer, useInspectorPosition } from "./inspectorPosition";

const CONTROL: React.CSSProperties = {
  background: "var(--surface-control)",
  color: "var(--text-primary)",
  border: "0.5px solid var(--border-subtle)",
};

export function PromptInspector({ node }: { node: StudioNode }) {
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  const defaultLlmModelId = useSettingsStore((s) => s.defaultLlmModelId);
  const keys = useCredentialsStore((s) => s.items);

  const [requirement, setRequirement] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const streamed = useRef("");

  const { pos, panelRef } = useInspectorPosition(
    node.id,
    `${node.position.x}|${node.position.y}|${busy ? 1 : 0}`,
  );

  const models = useMemo(() => availableLlmModels(), [keys]);
  const grouped = useMemo(() => {
    const groups = new Map<string, typeof models>();
    for (const m of models) {
      const label = providerLabel(m.providerId);
      const list = groups.get(label);
      if (list) list.push(m);
      else groups.set(label, [m]);
    }
    return [...groups.entries()].map(([label, list]) => ({ label, models: list }));
  }, [models]);

  // 节点自己选过就用节点的；没选过先看「设置 → 默认模型」的 LLM 默认模型；都没有才取第一个可用的
  const modelId =
    models.find((m) => m.id === node.data.modelId)?.id ??
    models.find((m) => m.id === defaultLlmModelId)?.id ??
    models[0]?.id ??
    "";

  const prompt = node.data.prompt ?? "";
  const canRun = !busy && !!modelId && (requirement.trim().length > 0 || prompt.trim().length > 0);

  async function generate() {
    if (!canRun) return;
    const instruction = requirement.trim() || prompt.trim();
    setBusy(true);
    setError(null);
    setMessage(null);
    streamed.current = "";
    const result = await generatePromptText({
      nodeId: node.id,
      instruction,
      llmModelId: modelId || null,
      // 思考强度跟 Agent 面板一致
      effort: useChatStore.getState().effort,
      onDelta: (delta) => {
        // 流式：边写边贴到节点上
        streamed.current += delta;
        updateNodeData(node.id, { prompt: streamed.current });
      },
    });
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    updateNodeData(node.id, { prompt: result.text });
    setRequirement("");
    setMessage(result.message);
  }

  const layer = typeof document === "undefined" ? null : inspectorLayer();
  if (!layer) return null;

  return createPortal(
    <div
      ref={panelRef}
      data-role="prompt-inspector"
      className="chrome nodrag nowheel absolute flex flex-col rounded-[14px] border"
      style={{
        borderColor: "var(--border-subtle)",
        width: PANEL_WIDTH,
        left: pos?.left ?? 0,
        top: pos?.top ?? 0,
        transform: "translateX(-50%)",
        pointerEvents: "auto",
        // 首次测量前先不显示，避免闪一下在左上角
        visibility: pos ? "visible" : "hidden",
      }}
      role="group"
      aria-label="提示词节点参数"
      onPointerDown={(e) => e.stopPropagation()}
    >
      {/* 内容区：按内容自然全高（不限高、不滚动） */}
      <div className="flex flex-col gap-1.5 p-2 [&>*]:shrink-0">
        <span className="text-[13px] leading-[18px]" style={{ color: "var(--text-secondary)" }}>
          提示词正文
        </span>
        <textarea
          data-role="prompt-input"
          aria-label="提示词正文"
          value={prompt}
          rows={4}
          placeholder="连到图片节点上会拼进它的提示词"
          onChange={(e) => updateNodeData(node.id, { prompt: e.target.value })}
          className="w-full resize-y rounded-[8px] px-2 py-1.5 text-[13px] leading-[20px] outline-none"
          style={{ ...CONTROL, minHeight: 88 }}
        />

        <span className="text-[13px] leading-[18px]" style={{ color: "var(--text-secondary)" }}>
          一句话需求
        </span>
        <textarea
          rows={2}
          data-role="prompt-requirement"
          aria-label="一句话需求"
          value={requirement}
          placeholder="写一句需求，让模型写成完整提示词（留空则扩写上面的正文）"
          onChange={(e) => setRequirement(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void generate();
            }
          }}
          className={`w-full resize-y rounded-[8px] px-2 py-1.5 text-[13px] leading-[20px] outline-none`}
          style={CONTROL}
        />

        {message && (
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
            {message}
          </p>
        )}
        {error && (
          <p className="text-[12px] leading-[16px]" style={{ color: "var(--status-danger)" }}>
            {error}
          </p>
        )}
      </div>

      {/* 底栏：语言模型 + 生成（固定，不参与滚动） */}
      <div
        className="flex shrink-0 items-center gap-1.5 border-t p-2"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <select
          value={modelId}
          aria-label="语言模型"
          data-role="prompt-llm-model"
          onChange={(e) => updateNodeData(node.id, { modelId: e.target.value || undefined })}
          className={`min-w-0 flex-1 truncate h-[32px] rounded-[8px] px-2 text-[12px] leading-[16px]`}
          style={CONTROL}
        >
          {models.length === 0 && <option value="">没有可用的语言模型</option>}
          {grouped.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                  {m.id === defaultLlmModelId ? "（默认）" : ""}
                </option>
              ))}
            </optgroup>
          ))}
        </select>

        <button
          type="button"
          data-role="prompt-generate"
          onClick={() => void generate()}
          disabled={!canRun}
          className="flex h-[32px] shrink-0 items-center gap-1.5 rounded-[8px] px-3 text-[13px] leading-[18px] font-medium disabled:opacity-40"
          style={{ background: "var(--accent)", color: "var(--accent-text)" }}
        >
          {busy ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Sparkles size={14} aria-hidden />}
          <span>{busy ? "生成中" : "生成"}</span>
        </button>
      </div>
    </div>,
    layer,
  );
}
