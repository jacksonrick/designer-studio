/**
 * 文字图层的属性字段：内容 / 字体族（可搜索）/ 字号 / 字重 / 斜体 / 下划线 / 删除线 / 颜色 /
 * 字间距 / 行高 / 对齐 / 阴影 / 溢出三选一（照 Lovart「编辑元素」）。
 *
 * **只管字段、不管落点**：内嵌在图层面板（`LayerPanel`，贴在节点右侧）里用。
 * 写进图层的 `edited`；舞台上实时预览（`LayerGroupNode`），合并时 `layerMerge` 按同一份布局导出。
 */

import { useEffect, useMemo, useState } from "react";
import { Info } from "lucide-react";
import { findNode, useCanvasStore, type StudioLayer } from "../store/canvas";
import {
  DEFAULT_RENDER_FAMILY,
  fontFamilyNames,
  fontLabel,
  fontSearchText,
  matchFontFamily,
  prepareFamilies,
  resolveRenderFamily,
  useFontsStore,
  weightsOf,
} from "../lib/fonts";
import { isTextEdited } from "../lib/textLayout";
import { SearchableSelect } from "../components/ui/SearchableSelect";
import { Tooltip } from "../components/ui/Tooltip";

const FIELD = "h-[32px] rounded-[8px] px-2 text-[12px] leading-[16px]";

export function TextLayerFields({ nodeId, layerId }: { nodeId: string; layerId: string }) {
  const node = useCanvasStore((s) => findNode(s.nodes, nodeId));
  const updateLayer = useCanvasStore((s) => s.updateLayer);
  const families = useFontsStore((s) => s.families);
  const fontsLoaded = useFontsStore((s) => s.loaded);
  const refreshFonts = useFontsStore((s) => s.refresh);
  /** 字体在 WebView 里是不是真的能画（按需下载字体要先喂字节给 FontFace） */
  const availability = useFontsStore((s) => s.availability);
  const loadingFamilies = useFontsStore((s) => s.loadingFamilies);
  const [cjkOnly, setCjkOnly] = useState(true);

  useEffect(() => {
    if (!fontsLoaded) void refreshFonts();
  }, [fontsLoaded, refreshFonts]);

  const layer = node?.data.layers?.find((l) => l.id === layerId);
  const recognition = layer?.textRecognition;
  const editedFontFamily = layer?.edited?.fontFamily;
  const ocrFontFamily = recognition?.lines[0]?.runs[0]?.style?.similar_font_family;

  /**
   * 这个图层用到的字体先准备好（2026-12-12）：macOS 按需下载字体不喂字节给 `FontFace` 的话
   * WebView 会悄悄回退成默认黑体，舞台预览与合并导出都会变样。
   * 系统已经认得的字体立刻返回，不会有额外开销。
   */
  useEffect(() => {
    void prepareFamilies([editedFontFamily, ocrFontFamily]);
  }, [editedFontFamily, ocrFontFamily]);

  if (!node || !layer || !recognition) return null;

  const ocrStyle = recognition.lines[0]?.runs[0]?.style ?? {};
  const edited = layer.edited ?? {};
  const text = edited.text ?? recognition.text;
  const color = edited.color ?? ocrStyle.foreground_color ?? "#000000";
  /** OCR 给的近似字体能否在本机找到 */
  const matched = matchFontFamily(ocrStyle.similar_font_family, families);
  /**
   * **渲染用族名**：用户选的 > 本机匹配到的 > 默认中文字体。
   * 绝不原样用 OCR 给的名字 —— 本机没有时会悄悄回退成黑体（2026-12-09 用户反馈「选楷体却是黑体」）。
   */
  const family =
    resolveRenderFamily(edited.fontFamily ?? ocrStyle.similar_font_family) ??
    edited.fontFamily ??
    matched ??
    DEFAULT_RENDER_FAMILY;
  const approximate = edited.fontFamily === undefined && !matched;
  /** 正在拉字节注册 / 试过确实用不了（`undefined` = 还没试） */
  const familyLoading = !!loadingFamilies[family];
  const familyUnavailable = availability[family] === false;
  const weightChoices = weightsOf(family, families);
  const fontWeight = edited.fontWeight ?? ((edited.bold ?? ocrStyle.bold ?? false) ? 700 : 400);
  const italic = edited.italic ?? ocrStyle.italic ?? false;
  const underline = edited.underline ?? ocrStyle.underline ?? false;
  const strikethrough = edited.strikethrough ?? ocrStyle.strikethrough ?? false;
  const shadow = edited.shadow ?? ocrStyle.shadow ?? false;
  const align = edited.align ?? "left";
  const fit = edited.fit ?? "overflow";

  /**
   * 字体候选：默认只看带中文字形的（「英文字体几百个根本找不到」）；
   * 当前值永远留在列表里（OCR 给的名字可能不在候选里）。搜索在下拉里实时过滤。
   */
  const cjkNames = families.filter((f) => f.cjk).map((f) => f.family);
  const pool = cjkOnly
    ? [...new Set(cjkNames)].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"))
    : fontFamilyNames(families);
  const familyOptions = [...new Set([family, ...pool])];
  const labelOf = useMemo(() => (name: string) => fontLabel(name, families), [families]);
  const searchOf = useMemo(() => (name: string) => fontSearchText(name, families), [families]);
  /** 试过确实用不了的字体在下拉里标一下（选中后会自动尝试加载） */
  const hintOf = useMemo(
    () => (name: string) => (availability[name] === false ? "不可用" : undefined),
    [availability],
  );

  function patch(next: Partial<NonNullable<StudioLayer["edited"]>>) {
    // 第一次改动前压一次撤销栈（`updateLayer` 本身不入栈，否则拖动会刷爆历史）
    if (!isTextEdited(layer!)) useCanvasStore.getState().pushHistory();
    updateLayer(nodeId, layerId, { edited: { ...edited, ...next } });
  }

  return (
    <div className="flex flex-col gap-1.5">

      <textarea
        value={text}
        onChange={(e) => patch({ text: e.target.value })}
        rows={2}
        aria-label="文字内容"
        className="w-full resize-none rounded-[8px] px-2 py-1 text-[13px] leading-[20px] outline-none"
        style={{ background: "var(--surface-raised)" }}
      />

      {/* 字体：可搜索下拉（列表顶部输入框实时过滤）+ 只看中文字体 + 字体目录提示 */}
      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1">
          <SearchableSelect
            value={family}
            options={familyOptions}
            onChange={(next) => patch({ fontFamily: next })}
            ariaLabel="字体"
            searchPlaceholder="搜索字体（中文名 / 英文名）"
            emptyText="没有匹配的字体"
            labelOf={labelOf}
            searchOf={searchOf}
            hintOf={hintOf}
          />
        </div>
        <Tooltip
          placement="right"
          content="把字体文件（.ttf / .otf / .ttc）放到 ~/.design-studio/fonts 目录下，重启软件后自动出现在列表里"
        >
          <button
            type="button"
            aria-label="如何添加字体"
            className="flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-[8px]"
            style={{ color: "var(--text-tertiary)" }}
          >
            <Info size={14} aria-hidden />
          </button>
        </Tooltip>
      </div>
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1 text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
          <input type="checkbox" checked={cjkOnly} onChange={(e) => setCjkOnly(e.target.checked)} />
          只看中文字体
        </label>
        <span
          className="min-w-0 flex-1 truncate text-[11px] leading-[14px]"
          style={{ color: "var(--text-tertiary)" }}
          title={
            familyUnavailable
              ? `「${family}」在当前环境用不了（系统未启用、也读不到字体文件），预览与合并都用默认中文字体`
              : "系统未启用的「按需下载」字体（楷体、华文仿宋、报隶等）选中后会自动加载；也可以把字体文件放进 ~/.design-studio/fonts"
          }
        >
          {familyLoading
            ? `正在加载「${family}」…`
            : familyUnavailable
              ? `「${family}」在当前环境不可用，已回退到默认字体`
              : approximate
                ? `识别为「${ocrStyle.similar_font_family ?? "未知"}」，本机没有同名字体，已用默认中文字体`
                : `${pool.length} 个已安装${cjkOnly ? "中文" : ""}字体`}
        </span>
      </div>

      {/* 字号 / 字重 / 颜色 */}
      <div className="flex flex-wrap items-center gap-1.5">
        <label className="flex items-center gap-1 text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
          字号
          <input
            type="number"
            min={8}
            max={2000}
            step={1}
            value={edited.fontSize ?? ""}
            placeholder="自动"
            aria-label="字号"
            onChange={(e) =>
              patch({ fontSize: e.target.value === "" ? undefined : Math.max(8, Number(e.target.value)) })
            }
            className={`w-[72px] ${FIELD}`}
            style={{ background: "var(--surface-raised)" }}
          />
        </label>
        <label className="flex items-center gap-1 text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
          字重
          <select
            value={String(fontWeight)}
            aria-label="字重"
            onChange={(e) => patch({ fontWeight: Number(e.target.value), bold: Number(e.target.value) >= 600 })}
            className={FIELD}
            style={{ background: "var(--surface-raised)" }}
          >
            {[...new Set([fontWeight, ...weightChoices])]
              .sort((a, b) => a - b)
              .map((w) => (
                <option key={w} value={String(w)}>
                  {w}
                </option>
              ))}
          </select>
        </label>
        <label className="flex items-center gap-1 text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
          颜色
          <input
            type="color"
            value={color}
            aria-label="文字颜色"
            onChange={(e) => patch({ color: e.target.value })}
            className="h-[22px] w-[28px] rounded-[4px] border-0 bg-transparent p-0"
          />
        </label>
      </div>

      {/* 字间距 / 行高 / 对齐 / 溢出 */}
      <div className="flex flex-wrap items-center gap-1.5">
        <label className="flex items-center gap-1 text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
          间距
          <input
            type="number"
            step={0.5}
            value={edited.letterSpacing ?? 0}
            aria-label="字间距"
            onChange={(e) => patch({ letterSpacing: Number(e.target.value) || 0 })}
            className={`w-[64px] ${FIELD}`}
            style={{ background: "var(--surface-raised)" }}
          />
        </label>
        <label className="flex items-center gap-1 text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
          行高
          <input
            type="number"
            min={0.5}
            max={4}
            step={0.1}
            value={edited.lineHeight ?? ""}
            placeholder="自动"
            aria-label="行高"
            onChange={(e) =>
              patch({ lineHeight: e.target.value === "" ? undefined : Number(e.target.value) || undefined })
            }
            className={`w-[64px] ${FIELD}`}
            style={{ background: "var(--surface-raised)" }}
          />
        </label>
        <div className="flex items-center gap-1" role="group" aria-label="对齐">
          {(["left", "center", "right"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={align === value}
              onClick={() => patch({ align: value })}
              className={`h-[32px] px-2 ${FIELD}`}
              style={{
                background: "var(--surface-raised)",
                border: align === value ? "1px solid var(--text-primary)" : "0.5px solid var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            >
              {value === "left" ? "左" : value === "center" ? "中" : "右"}
            </button>
          ))}
        </div>
        <label className="flex items-center gap-1 text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
          溢出
          <select
            value={fit}
            aria-label="文字超出原框时"
            onChange={(e) => patch({ fit: e.target.value as "shrink" | "wrap" | "overflow" })}
            className={FIELD}
            style={{ background: "var(--surface-raised)" }}
          >
            <option value="shrink">缩字号</option>
            <option value="wrap">换行</option>
            <option value="overflow">允许溢出</option>
          </select>
        </label>
      </div>

      {/* 装饰 + 恢复原样 */}
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1 text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
          <input type="checkbox" checked={italic} onChange={(e) => patch({ italic: e.target.checked })} />
          斜体
        </label>
        <label className="flex items-center gap-1 text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
          <input type="checkbox" checked={underline} onChange={(e) => patch({ underline: e.target.checked })} />
          下划线
        </label>
        <label className="flex items-center gap-1 text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
          <input type="checkbox" checked={strikethrough} onChange={(e) => patch({ strikethrough: e.target.checked })} />
          删除线
        </label>
        <label className="flex items-center gap-1 text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
          <input type="checkbox" checked={shadow} onChange={(e) => patch({ shadow: e.target.checked })} />
          阴影
        </label>
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => {
            // 恢复原样：回到原位图（像素级保真）
            if (isTextEdited(layer)) useCanvasStore.getState().pushHistory();
            updateLayer(nodeId, layerId, { edited: undefined });
          }}
          className="rounded-[6px] px-2 py-0.5 text-[12px] leading-[16px]"
          style={{ color: "var(--text-secondary)" }}
        >
          恢复原样
        </button>
      </div>
    </div>
  );
}

