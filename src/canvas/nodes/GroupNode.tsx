import type { NodeProps } from "@xyflow/react";
import type { StudioNode } from "../../store/canvas";

export function GroupNode({ data, selected }: NodeProps<StudioNode>) {
  return (
    <div
      className="h-full w-full rounded-[16px] px-3 py-2"
      style={{
        border: `1px dashed ${selected ? "var(--canvas-selection)" : "var(--border-strong)"}`,
        background: "transparent",
      }}
    >
      <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
        {data.title}
      </span>
    </div>
  );
}
