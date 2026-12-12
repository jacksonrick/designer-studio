/**
 * 节点工具栏：节点被激活（选中）时出现在标签上方。
 *
 * 功能（2026-12-08 用户要求，2026-12-09 调整）：
 * - **快捷操作**：常用的「参考生图」「局部编辑」放一级，其余任务收进「更多」下拉
 *   （拖线菜单不方便时，从这里直接建任务节点；内容与落点逻辑见 `taskMenu.ts`）；
 * - **历史**：打开 `HistoryModal` —— 大图 + 左右切换 + 文件名 / 格式 / 生成时间 + 设为主图
 *   （原来的「左右切换 / 设为主图」按钮已按用户要求从工具栏去掉，统一收进历史）；
 * - 放大查看（点开大图浮层）/ 下载原图 / 删除节点。
 *
 * 只在选中且没在拖动时渲染；所有按钮都 `nodrag` + 阻止指针冒泡，避免误拖节点 / 取消选中。
 */

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Download, History, Maximize2, Trash2 } from "lucide-react";
import { findNode, useCanvasStore } from "../store/canvas";
import { useSettingsStore } from "../store/settings";
import { ipc, isDesktop } from "../lib/ipc";
import { toast } from "../components/ui/Toast";
import { Tooltip } from "../components/ui/Tooltip";
import { ImageLightbox } from "./ImageLightbox";
import { HistoryModal } from "./HistoryModal";
import { historyOf } from "./history";
import {
  INPUT_ITEMS,
  PRIMARY_INPUT_KEYS,
  inputItem,
  pickTask,
  type TaskMenuItem,
} from "./taskMenu";
import { nodeHasImage, taskOf } from "./tasks";

const PRIMARY_ITEMS = PRIMARY_INPUT_KEYS.map((key) => inputItem(key)).filter(
  (x): x is TaskMenuItem => !!x,
);
const MORE_ITEMS = INPUT_ITEMS.filter(
  (item) => !(PRIMARY_INPUT_KEYS as readonly string[]).includes(item.key),
);

export function NodeToolbar({ nodeId }: { nodeId: string }) {
  const data = useCanvasStore((s) => findNode(s.nodes, nodeId)?.data);
  const removeNodes = useCanvasStore((s) => s.removeNodes);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [moreAt, setMoreAt] = useState<{ x: number; y: number } | null>(null);
  const moreRef = useRef<HTMLButtonElement>(null);

  /** 节点上显示的那张（主图）；历史里至少有一条才算有「历史」可看 */
  const current = data?.assetHash
    ? { hash: data.assetHash, mime: data.mime ?? "image/png" }
    : null;
  const historyCount = data ? historyOf(data, data.title).length : 0;

  // 删掉节点时把大图浮层 / 历史 / 下拉一起关掉
  useEffect(() => {
    if (!data) {
      setZoomOpen(false);
      setHistoryOpen(false);
      setMoreAt(null);
    }
  }, [data]);

  if (!data) return null;
  /** 快捷操作需要这张图有内容（没图时建出来的任务节点没有输入；与连线规则共用同一个判断） */
  const canAct = nodeHasImage({ data });

  function run(item: TaskMenuItem) {
    setMoreAt(null);
    pickTask({ sourceId: nodeId, sourceType: "image", toolId: item.toolId });
  }

  function openMore() {
    const r = moreRef.current?.getBoundingClientRect();
    if (!r) return;
    setMoreAt({ x: r.left, y: r.bottom + 6 });
  }

  async function downloadCurrent() {
    if (!current) return;
    if (!isDesktop()) {
      toast.error("网页版不支持直接下载", {
        description: "请使用客户端版本"
      });
      return;
    }
    try {
      const { downloadDir } = useSettingsStore.getState();
      const defaultDir = await ipc.defaultDownloadDir();
      const dir = downloadDir || defaultDir;
      if (!dir) {
        toast.warn("无法获取下载路径", { description: "请在设置中手动配置下载路径" });
        return;
      }
      const res = await ipc.assetExport(current.hash, dir);
      toast.success("已保存到本地", { description: res.path });
    } catch (e) {
      toast.error("下载失败", { description: e instanceof Error ? e.message : String(e) });
    }
  }

  return (
    <>
      <div
        data-role="node-toolbar"
        className="nodrag nowheel absolute -top-[66px] left-1/2 z-10 flex -translate-x-1/2 items-center gap-0.5 whitespace-nowrap rounded-[10px] border px-1 py-1"
        style={{
          background: "var(--surface-raised)",
          borderColor: "var(--border-subtle)",
        }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 快捷操作：常用的一级，其余进「更多」 */}
        {PRIMARY_ITEMS.map((item) => (
          <ToolbarButton
            key={item.key}
            data-role={`quick-${item.key}`}
            label={canAct ? item.label : `${item.label}（这个节点还没有图）`}
            disabled={!canAct}
            onClick={() => run(item)}
            icon={<item.icon size={14} aria-hidden />}
            text={item.label}
          />
        ))}
        <ToolbarButton
          ref={moreRef}
          data-role="quick-more"
          label="更多任务"
          disabled={!canAct}
          active={moreAt !== null}
          onClick={openMore}
          icon={<ChevronDown size={14} aria-hidden />}
          text="更多"
        />
        <Divider />

        <ToolbarButton
          data-role="history-open"
          label={historyCount > 1 ? `历史（${historyCount} 张）` : "历史"}
          disabled={historyCount === 0}
          active={historyOpen}
          onClick={() => setHistoryOpen(true)}
          icon={<History size={14} aria-hidden />}
          text="历史"
        />
        <ToolbarButton
          label="放大查看"
          disabled={!current}
          onClick={() => setZoomOpen(true)}
          icon={<Maximize2 size={14} aria-hidden />}
          text="查看"
        />
        <ToolbarButton
          label="下载原图"
          disabled={!current}
          onClick={() => void downloadCurrent()}
          icon={<Download size={14} aria-hidden />}
          text="下载原图"
        />
        <Divider />
        <ToolbarButton
          label="删除节点"
          danger
          onClick={() => removeNodes([nodeId])}
          icon={<Trash2 size={14} aria-hidden />}
        />
      </div>

      {moreAt && <MoreMenu at={moreAt} onPick={run} onClose={() => setMoreAt(null)} />}

      {zoomOpen && current && (
        <ImageLightbox nodeId={nodeId} title={data.title} onClose={() => setZoomOpen(false)} />
      )}

      {historyOpen && <HistoryModal nodeId={nodeId} onClose={() => setHistoryOpen(false)} />}
    </>
  );
}

/** 「更多」下拉：其余以这张图为输入的任务（点外面 / Esc 关闭） */
function MoreMenu({
  at,
  onPick,
  onClose,
}: {
  at: { x: number; y: number };
  onPick: (item: TaskMenuItem) => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: at.x, top: at.y });

  useEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    setPos({
      left: Math.min(Math.max(margin, at.x), window.innerWidth - rect.width - margin),
      top: Math.min(Math.max(margin, at.y), window.innerHeight - rect.height - margin),
    });
  }, [at]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    function onPointerDown(e: PointerEvent) {
      if (menuRef.current?.contains(e.target as Node)) return;
      onClose();
    }
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [onClose]);

  return createPortal(
    <div
      ref={menuRef}
      data-role="node-quick-menu"
      className="chrome fixed z-[60] flex max-h-[calc(100vh-32px)] w-[220px] flex-col gap-0.5 overflow-y-auto rounded-[14px] border p-1.5"
      style={{
        left: pos.left,
        top: pos.top,
        borderColor: "var(--border-subtle)",
        background: "var(--surface-raised)",
      }}
      role="menu"
      aria-label="更多任务"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="px-2 py-1 text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
        以这张图为输入
      </div>
      {MORE_ITEMS.map((item) => {
        const Icon = item.icon;
        const local = taskOf(item.toolId)?.local === true;
        return (
          <Tooltip key={item.key} content={item.hint} placement="right" fullWidth>
            <button
              type="button"
              role="menuitem"
              onClick={() => onPick(item)}
              className="flex w-full items-center gap-2.5 rounded-[8px] px-2 py-1.5 text-left text-[13px] leading-[18px] hover:bg-[var(--surface-control)]"
              style={{ color: "var(--text-primary)" }}
            >
              <Icon size={15} aria-hidden style={{ color: "var(--text-secondary)" }} />
              <span className="flex-1">{item.label}</span>
              {local && (
                <span
                  className="rounded-[5px] px-1.5 py-0.5 text-[10px] leading-[12px]"
                  style={{ background: "var(--surface-control)", color: "var(--text-tertiary)" }}
                >
                  本地
                </span>
              )}
            </button>
          </Tooltip>
        );
      })}
    </div>,
    document.body,
  );
}

function Divider() {
  return (
    <span
      className="mx-0.5 h-[16px] w-[0.5px] shrink-0"
      style={{ background: "var(--border-subtle)" }}
      aria-hidden
    />
  );
}

function ToolbarButton({
  ref,
  label,
  icon,
  text,
  onClick,
  disabled,
  active,
  danger,
  "data-role": dataRole,
}: {
  ref?: React.Ref<HTMLButtonElement>;
  label: string;
  icon: React.ReactNode;
  text?: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  danger?: boolean;
  "data-role"?: string;
}) {
  return (
    <button
      ref={ref}
      type="button"
      data-role={dataRole}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="flex h-[26px] items-center gap-1 rounded-[7px] px-1.5 text-[12px] leading-[16px] disabled:opacity-40"
      style={{
        color: danger
          ? "var(--status-danger)"
          : active
            ? "var(--accent)"
            : "var(--text-primary)",
        background: active ? "var(--surface-selected)" : "transparent",
      }}
    >
      {icon}
      {text && <span>{text}</span>}
    </button>
  );
}
