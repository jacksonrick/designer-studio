/**
 * 本地改文字面板（轨道 B）：**吸附在节点右侧的侧边面板**（2026-12-09 用户要求，不做弹窗）。
 *
 * 交互与「图层文字分离」的图层面板一致：
 * - 节点左上角「编辑文字」打开，面板贴在节点右侧、顶部与节点齐平，跟随节点移动 / 画布缩放；
 *   **不做自适应**（不检测遮挡、右侧放不下也不翻左侧），宽度 `PANEL_WIDTH`、高度夹在
 *   `SIDE_PANEL_MIN_HEIGHT` ~ `SIDE_PANEL_MAX_HEIGHT` 之间；
 * - **左图右列表**（2026-12-09 用户要求）：左列固定原图 + OCR 框预览（不随列表滚动，图片够大；
 *   点框跳到对应行，「放大查看」开大图），右列文字列表自己滚；
 * - **识别只跑一次**：OCR 行框与每行的编辑状态存在**会话拥有者**（点「编辑文字」的那个节点）的 `data.textReplace` 里
 *   （随项目持久化），下次打开直接用；面板左下角「重新识别」才会重跑；
 *   **一个原图连多个「本地改文字」节点时各有一套会话与落点**（2026-12-09 用户反馈「点一个却在另一个节点打开面板」）；
 * - **逐行「应用」**：点一行就立刻看到效果 —— 把这一行连同其它已应用的行一起，从原图重新擦除 + 重渲染，
 *   结果写进会话记的结果节点（任务节点 = 它自己；原图节点 = 没有就新建到它右侧），**原图永远不动**；关掉面板效果也不会丢；
 * - 行右上角「删除」= 移除这一条识别结果（已应用的效果一起消失）。
 *
 * 排版 / 渲染与图层文字共用同一份（`lib/textLayout` + `lib/textRender`），两处规则必须一致。
 * **行高 / 对齐 / 多行不做**（AI6-b）：它们要动到擦除蒙版范围，会破坏「文字以外的像素不动」。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Info, Loader2, Maximize2, RefreshCw, Trash2, X } from "lucide-react";
import { assetDataUrl } from "../lib/assets";
import {
  autoFontSize,
  DEFAULT_TEXT_FAMILY,
  detectTextColor,
  drawReplacements,
  overflowScaleFor,
  prepareTextReplacements,
  sampleBoxBackground,
  scaleBox,
  type TextReplacement,
} from "../lib/localAi";
import { clampFontSize } from "../lib/textLayout";
import {
  fontFamilyNames,
  fontLabel,
  fontSearchText,
  prepareFamilies,
  resolveRenderFamily,
  useFontsStore,
  weightsOf,
} from "../lib/fonts";
import { useCanvasStore } from "../store/canvas";
import { SearchableSelect } from "../components/ui/SearchableSelect";
import { Tooltip } from "../components/ui/Tooltip";
import { ImageLightbox } from "./ImageLightbox";
import {
  SIDE_PANEL_MAX_HEIGHT,
  SIDE_PANEL_MIN_HEIGHT,
  inspectorLayer,
  useSideInspectorPosition,
} from "./inspectorPosition";
import { useTextReplaceStore } from "./textReplaceStore";
import {
  applyAllTextReplaceRows,
  applyTextReplaceRow,
  deleteTextReplaceRow,
  recognizeTextReplace,
} from "./textReplaceJob";
import {
  isRowApplied,
  isRowEdited,
  previewReplacement,
  type TextReplaceRow,
} from "./textReplaceSession";

/**
 * 面板宽度：**左图右列表**（2026-12-09 用户要求）—— 图片不跟着列表滚、也够大看得清元素。
 * 左侧预览列固定 `PREVIEW_COL`，右侧文字列表自己滚。
 */
const PANEL_WIDTH = 760;
/** 左侧预览列宽度 */
const PREVIEW_COL = 340;
/** 预览区最小高度（面板高度由内容撑开，太矮图片就看不清了） */
const PREVIEW_MIN_H = 280;

const FIELD = "h-[32px] rounded-[8px] px-2 text-[12px] leading-[16px]";

/** 字体数量那行小字的说明 */
const NOTE =
  "系统未启用的「按需下载」字体（楷体、华文仿宋、报隶等）选中后会自动加载；读不到字体文件的会如实提示并退回默认中文字体。也可以把字体文件放进 ~/.design-studio/fonts";

/** 折叠态下的一行样式摘要 */
function styleSummary(row: TextReplaceRow, autoSize: number): string {
  const parts = [row.fontFamily || DEFAULT_TEXT_FAMILY, `${row.fontSize ?? autoSize}px`];
  if (row.fontWeight !== 400) parts.push(String(row.fontWeight));
  if (row.italic) parts.push("斜体");
  if (row.underline) parts.push("下划线");
  if (row.strikethrough) parts.push("删除线");
  if (row.shadow) parts.push("阴影");
  if (row.letterSpacing !== 0) parts.push(`间距 ${row.letterSpacing}`);
  if (row.color) parts.push(row.color);
  return parts.join(" · ");
}

export function TextReplacePanel() {
  const ownerId = useTextReplaceStore((s) => s.ownerId);
  const anchorId = useTextReplaceStore((s) => s.anchorId);
  const close = useTextReplaceStore((s) => s.closeTextReplace);
  const nodes = useCanvasStore((s) => s.nodes);
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  const families = useFontsStore((s) => s.families);
  const fontsLoaded = useFontsStore((s) => s.loaded);
  const refreshFonts = useFontsStore((s) => s.refresh);
  /** 字体在 WebView 里是不是真的能画（按需下载字体要先喂字节给 FontFace） */
  const availability = useFontsStore((s) => s.availability);
  const loadingFamilies = useFontsStore((s) => s.loadingFamilies);

  const [imageUrl, setImageUrl] = useState<string | null>(null);
  /** 实时预览画布（原图 + 已改动行的即时重渲染）+ 原图像素（取色 / 取背景色用） */
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const sourceCanvasRef = useRef<HTMLCanvasElement | null>(null);
  /** 上一次「原图底图」画的是哪张图（没有改动行时避免重复整图重绘） */
  const baseDrawnRef = useRef<string | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [active, setActive] = useState(0);
  const [cjkOnly, setCjkOnly] = useState(true);
  const [recognizing, setRecognizing] = useState(false);
  const [busyRow, setBusyRow] = useState<number | null>(null);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /**
   * 会话拥有者 = 点「编辑文字」的那个节点（一个原图连多个本地改文字节点时，各有各的会话与落点）；
   * OCR / 擦除读的是它指向的**原图**。
   */
  const owner = ownerId ? nodes.find((n) => n.id === ownerId) : undefined;
  const session = owner?.data.textReplace;
  const sourceId = session?.sourceId ?? owner?.data.textReplaceSourceId ?? ownerId ?? "";
  const source = nodes.find((n) => n.id === sourceId);
  const hash = source?.data.assetHash;
  const rows = session?.rows ?? [];

  /** 面板吸附在**被点击的那个节点**右侧（点哪个就在哪个旁边，不跑到别的节点上去） */
  const anchor = nodes.find((n) => n.id === (anchorId ?? ownerId ?? ""));

  const { pos, panelRef } = useSideInspectorPosition(
    anchor?.id ?? "",
    `${anchor?.id}|${anchor?.position.x}|${anchor?.position.y}|${anchor?.measured?.width}|${anchor?.measured?.height}`,
  );

  useEffect(() => {
    if (!fontsLoaded) void refreshFonts();
  }, [fontsLoaded, refreshFonts]);

  /** 预览图（原图；文字以外的像素不动，所以永远看原图） */
  useEffect(() => {
    if (!hash) {
      setImageUrl(null);
      setNatural(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const url = await assetDataUrl(hash);
        const img = new Image();
        img.src = url;
        await img.decode().catch(() => undefined);
        if (cancelled) return;
        setImageUrl(url);
        // 读不到尺寸就如实报错：不能编一个 1024×1024（OCR 框按真实尺寸画，编错会对不上位置）
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        if (!w || !h) {
          setError("读不到原图尺寸，无法改文字：请重新导入这张图片后再试");
          return;
        }
        imageRef.current = img;
        // 原图像素单独留一份：预览画布会被反复覆盖，取色 / 取背景色必须读干净的原图
        const sourceCanvas = document.createElement("canvas");
        sourceCanvas.width = w;
        sourceCanvas.height = h;
        sourceCanvas.getContext("2d")?.drawImage(img, 0, 0, w, h);
        sourceCanvasRef.current = sourceCanvas;
        setNatural({ w, h });
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hash]);

  /** 换会话就清掉上一轮的提示 / 选中行（必须排在识别 effect 之前声明） */
  useEffect(() => {
    setError(null);
    setMessage(null);
    setActive(0);
    setRecognizing(false);
  }, [ownerId]);

  /** 识别只跑一次：已有会话就直接用，没有才跑 OCR */
  useEffect(() => {
    if (!ownerId || !hash) return;
    if (session) {
      setRecognizing(false);
      return;
    }
    let cancelled = false;
    setRecognizing(true);
    setError(null);
    void recognizeTextReplace(ownerId).then((result) => {
      if (cancelled) return;
      setRecognizing(false);
      if (!result.ok) setError(result.message);
      else setMessage(result.message);
    });
    return () => {
      cancelled = true;
    };
  }, [ownerId, hash, session]);

  useEffect(() => {
    if (!ownerId) return;
    const onKey = (e: KeyboardEvent) => {
      // 放大查看开着的时候 Esc 先关大图（它自己会处理），别把面板一起关了
      if (e.key === "Escape" && !zoomOpen) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ownerId, close, zoomOpen]);

  /**
   * **实时预览**（2026-12-09 用户要求「改完样式实时生效」，不用点应用、不用等 LaMa）：
   * 原图上把「已改动的行」用框外一圈的背景色盖掉原文字，再按**当前**文案 / 样式原位重画。
   * 排版 / 渲染与真正出图共用 `drawReplacements`（同源），所以预览和「应用」后的结果一致；
   * 区别只是背景：预览用采样底色近似，真正的擦除补全仍然由 LaMa 在「应用」时完成。
   *
   * 2026-12-12：**画之前必须先把字体准备好**（`prepareTextReplacements`）—— macOS 按需下载字体
   * 不喂字节给 `FontFace` 的话 WebView 会悄悄回退成默认黑体，预览和出图就对不上了。
   */
  useEffect(() => {
    const canvas = canvasRef.current;
    const img = imageRef.current;
    if (!canvas || !img || !natural) return;
    let cancelled = false;
    const baseKey = `${imageUrl}|${natural.w}x${natural.h}`;
    const srcCtx = sourceCanvasRef.current?.getContext("2d") ?? null;

    // 先同步算出要画哪些行（字体加载可能要几百毫秒，别把原图盖住又等）
    const items: TextReplacement[] = [];
    const explicitColor = new Map<TextReplacement, string>();
    /** 盖掉原文字用的多边形与放大倍数（字号调大时遮盖范围跟着放大） */
    const covers: { row: TextReplaceRow; scale: number }[] = [];
    for (const row of rows) {
      const item = previewReplacement(row);
      if (!item) continue;
      items.push(item);
      explicitColor.set(item, row.color.trim() || row.autoColor || "");
      // 用户把字号调得比框大 → 遮盖范围跟着放大（与擦除蒙版同一个 `overflowScaleFor`，三处同源）
      covers.push({ row, scale: overflowScaleFor(item) });
    }

    if (items.length === 0) {
      // 没有改动过的行：原图只画一次（面板每次渲染都会走到这里，别重复整图重绘）
      if (baseDrawnRef.current === baseKey) return;
      canvas.width = natural.w;
      canvas.height = natural.h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.clearRect(0, 0, natural.w, natural.h);
      ctx.drawImage(img, 0, 0, natural.w, natural.h);
      baseDrawnRef.current = baseKey;
      return;
    }

    void (async () => {
      await prepareTextReplacements(items);
      if (cancelled) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      canvas.width = natural.w;
      canvas.height = natural.h;
      ctx.clearRect(0, 0, natural.w, natural.h);
      ctx.drawImage(img, 0, 0, natural.w, natural.h);

      for (const { row, scale } of covers) {
        const [x1, y1, x2, y2] = scaleBox(row.line.box.bbox, scale);
        const background = srcCtx
          ? sampleBoxBackground(srcCtx, x1, y1, x2 - x1, y2 - y1)
          : "#ffffff";
        const [bx1, by1, bx2, by2] = row.line.box.bbox;
        const cx = (bx1 + bx2) / 2;
        const cy = (by1 + by2) / 2;
        ctx.save();
        ctx.fillStyle = background;
        ctx.strokeStyle = background;
        ctx.lineWidth = 2;
        ctx.beginPath();
        row.line.box.points.forEach((p, i) => {
          const px = cx + (p[0] - cx) * scale;
          const py = cy + (p[1] - cy) * scale;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }

      drawReplacements(ctx, items, {
        sourceCtx: srcCtx,
        colorOf: (item, box) => {
          const explicit = explicitColor.get(item);
          if (explicit) return explicit;
          return srcCtx ? detectTextColor(srcCtx, box.x, box.y, box.w, box.h) : "#111111";
        },
      });
      baseDrawnRef.current = baseKey;
    })();

    return () => {
      cancelled = true;
    };
    // `availability` 变了要重画（字体刚加载完）
  }, [rows, natural, imageUrl, availability]);

  /** 每行用到的字体都先准备好（系统认得就立刻返回；按需下载字体要拉字节注册） */
  useEffect(() => {
    void prepareFamilies(rows.map((row) => row.fontFamily || DEFAULT_TEXT_FAMILY));
  }, [rows]);

  /** 字体下拉的显示名 / 搜索文本（中文名 + 英文名都能搜） */
  const fontLabelOf = useMemo(() => (name: string) => fontLabel(name, families), [families]);
  const fontSearchOf = useMemo(() => (name: string) => fontSearchText(name, families), [families]);
  /** 试过确实用不了的字体在下拉里标一下（选中后会自动尝试加载） */
  const fontHintOf = useMemo(
    () => (name: string) => (availability[name] === false ? "不可用" : undefined),
    [availability],
  );

  /** 每行的自动字号：字形高度对齐 OCR 框高（面板占位 / 滑杆起点，与渲染同源） */
  const autoSizes = useMemo(
    () =>
      rows.map((row) =>
        autoFontSize(row.line, {
          fontFamily: resolveRenderFamily(row.fontFamily || DEFAULT_TEXT_FAMILY) ??
            row.fontFamily ??
            DEFAULT_TEXT_FAMILY,
          fontWeight: row.fontWeight,
          italic: row.italic,
        }),
      ),
    // `availability` 变了说明字体刚加载完 / 判定不可用，自动字号要跟着重算
    [rows, availability],
  );

  const layerEl = typeof document === "undefined" ? null : inspectorLayer();
  if (!ownerId || !owner || !layerEl) return null;

  const patchRow = (index: number, patch: Partial<TextReplaceRow>) => {
    if (!session) return;
    updateNodeData(ownerId, {
      textReplace: {
        ...session,
        rows: session.rows.map((r, i) => (i === index ? { ...r, ...patch } : r)),
      },
    });
  };

  const applyRow = async (index: number) => {
    setBusyRow(index);
    setError(null);
    const result = await applyTextReplaceRow(ownerId, index);
    setBusyRow(null);
    if (!result.ok) setError(result.message);
    else setMessage(result.message);
  };

  /** 还没应用的改动行数（「一键应用」按钮上的数字 / 置灰依据） */
  const pendingCount = rows.filter(
    (row) => isRowEdited(row) && row.text.trim() !== "" && !isRowApplied(row),
  ).length;

  const applyAll = async () => {
    setBusyRow(-1);
    setError(null);
    const result = await applyAllTextReplaceRows(ownerId);
    setBusyRow(null);
    if (!result.ok) setError(result.message);
    else setMessage(result.message);
  };

  const deleteRow = async (index: number) => {
    setBusyRow(index);
    setError(null);
    const result = await deleteTextReplaceRow(ownerId, index);
    setBusyRow(null);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setMessage(result.message);
    setActive((prev) => Math.min(prev, Math.max(0, rows.length - 2)));
  };

  const rerecognize = async () => {
    setRecognizing(true);
    setError(null);
    setMessage(null);
    const result = await recognizeTextReplace(ownerId, { force: true });
    setRecognizing(false);
    if (!result.ok) setError(result.message);
    else {
      setMessage(result.message);
      setActive(0);
    }
  };

  return createPortal(
    <>
      <div
        ref={panelRef}
        data-role="text-replace-panel"
        className="chrome nodrag nowheel absolute flex w-[760px] flex-col gap-2 rounded-[14px] border p-3"
        style={{
          borderColor: "var(--border-subtle)",
          background: "var(--surface-raised)",
          width: PANEL_WIDTH,
          minHeight: SIDE_PANEL_MIN_HEIGHT,
          maxHeight: SIDE_PANEL_MAX_HEIGHT,
          left: pos?.left ?? 0,
          top: pos?.top ?? 0,
          pointerEvents: "auto",
          visibility: pos ? "visible" : "hidden",
        }}
        role="group"
        aria-label="编辑文字"
        onPointerDown={(e) => e.stopPropagation()}
      >
        {/* 头部 */}
        <div className="flex shrink-0 items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[13px] leading-[18px] font-medium">编辑文字</div>
            <div
              className="truncate text-[11px] leading-[14px]"
              style={{ color: "var(--text-tertiary)" }}
              title="本地 OCR 定位 → 擦除补全背景 → 原位重渲染；文字以外的像素不动，原图不动"
            >
              本地识别 → 擦除 → 原位重渲染；文字以外的像素不动
            </div>
          </div>
          <span className="shrink-0 text-[11px] leading-[14px]" style={{ color: "var(--text-tertiary)" }}>
            识别到 {rows.length} 块文字
          </span>
        </div>

        {/* 主体：左图右列表 —— 图片不跟着列表滚，列表自己滚；底栏按钮始终可见 */}
        <div className="flex min-h-0 flex-1 gap-3">
          {/* 左：原图预览 + OCR 框（蓝 = 未应用、橙 = 已应用、白边 = 当前行；点框跳到对应行） */}
          <div className="flex min-h-0 shrink-0 flex-col gap-2" style={{ width: PREVIEW_COL }}>
            <div className="flex shrink-0 items-center justify-between gap-2">
              <span
                className="min-w-0 truncate text-[11px] leading-[14px]"
                style={{ color: "var(--text-tertiary)" }}
              >
                原图 · 点框跳到对应行
              </span>
              <button
                type="button"
                data-role="text-preview-zoom"
                aria-label="放大查看原图"
                title="放大查看原图（看清细节）"
                disabled={!hash}
                onClick={() => setZoomOpen(true)}
                className="flex h-[24px] shrink-0 items-center gap-1 rounded-[6px] px-1.5 text-[11px] leading-[14px] disabled:opacity-40"
                style={{ color: "var(--text-secondary)" }}
              >
                <Maximize2 size={12} aria-hidden /> 放大查看
              </button>
            </div>
            {imageUrl && natural ? (
              <div
                className="relative min-h-0 flex-1 overflow-hidden rounded-[10px]"
                style={{ background: "var(--surface-control)", minHeight: PREVIEW_MIN_H }}
              >
                <canvas
                  ref={canvasRef}
                  aria-label="原图与实时预览"
                  className="absolute inset-0 h-full w-full select-none"
                  style={{ objectFit: "contain" }}
                />
                {/* 与 img 的 object-contain 同一套留白几何，框才不会错位 */}
                <svg
                  className="pointer-events-none absolute inset-0 h-full w-full"
                  viewBox={`0 0 ${natural.w} ${natural.h}`}
                  preserveAspectRatio="xMidYMid meet"
                >
                  {rows.map((row, i) => (
                    <polygon
                      key={i}
                      points={row.line.box.points.map((p) => `${p[0]},${p[1]}`).join(" ")}
                      // 描边不随缩放变粗变细（预览被缩小时也要看得清）
                      vectorEffect="non-scaling-stroke"
                      style={{
                        fill: isRowApplied(row) ? "var(--status-warning)" : "var(--accent)",
                        fillOpacity: 0.16,
                        stroke:
                          i === active
                            ? "var(--text-primary)"
                            : isRowApplied(row)
                              ? "var(--status-warning)"
                              : "var(--accent)",
                        strokeWidth: i === active ? 2.5 : 1.5,
                        pointerEvents: "auto",
                        cursor: "pointer",
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        setActive(i);
                        document
                          .querySelector(`[data-role="text-line-${i}"]`)
                          ?.scrollIntoView({ block: "nearest" });
                      }}
                    />
                  ))}
                </svg>
              </div>
            ) : (
              <div
                className="flex min-h-0 flex-1 items-center justify-center rounded-[10px]"
                style={{ background: "var(--surface-control)", minHeight: PREVIEW_MIN_H }}
              >
                <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                  {hash ? "加载原图…" : "原图节点还没有图片，无法识别文字"}
                </span>
              </div>
            )}

            {/* 状态提示放图片下面（列表再长也看得到） */}
            {busyRow !== null && (
              <span
                className="flex items-center gap-1.5 text-[12px] leading-[16px]"
                style={{ color: "var(--text-secondary)" }}
              >
                <Loader2 size={13} aria-hidden className="animate-spin" />
                正在本地擦除并重渲染…（LaMa 推理，需要几秒）
              </span>
            )}
            {error && (
              <p className="text-[12px] leading-[16px]" style={{ color: "var(--status-danger)" }}>
                {error}
              </p>
            )}
            {!error && message && (
              <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                {message}
              </p>
            )}
            {recognizing && (
              <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                正在本地识别文字…
              </span>
            )}
          </div>

          {/* 右：文字列表（自己滚） */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-auto">
            {!recognizing && rows.length === 0 && !error && (
              <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                {message ?? "没有检测到文字"}
              </span>
            )}

            {rows.map((row, i) => {
              const applied = isRowApplied(row);
              const edited = isRowEdited(row);
              const auto = autoSizes[i] ?? 8;
              const family = row.fontFamily || DEFAULT_TEXT_FAMILY;
              /** 真正拿去渲染的族名（试过确实画不出来 / 匹配不到 → 落到默认中文字体，绝不悄悄回退） */
              const renderFamily = resolveRenderFamily(family) ?? family;
              /** 这一行的字体正在拉字节注册（按需下载字体） */
              const familyLoading = !!loadingFamilies[family] || !!loadingFamilies[renderFamily];
              /** 试过之后确实用不了（`undefined` = 还没试） */
              const familyUnavailable = availability[renderFamily] === false;
              const weightChoices = weightsOf(renderFamily, families);
              /** 该字体实际装了哪些字重（读不到就当不知道，不瞎说） */
              const installed = families.find((f) => f.family === renderFamily)?.weights ?? [];
              const synthetic = installed.length > 0 && !installed.includes(row.fontWeight);
              const sliderMax = Math.max(200, Math.round(auto * 3));
              /** 字体候选：默认只看带中文字形的；当前值永远留在列表里 */
              const cjkNames = families.filter((f) => f.cjk).map((f) => f.family);
              const pool = cjkOnly
                ? [...new Set(cjkNames)].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"))
                : fontFamilyNames(families);
              const familyOptions = [...new Set([family, ...pool])];

              return (
                <div
                  key={i}
                  className="flex flex-col gap-2 rounded-[10px] p-2"
                  data-role={`text-line-${i}`}
                  onClick={() => setActive(i)}
                  style={{
                    background: "var(--surface-control)",
                    border:
                      i === active ? "0.5px solid var(--accent)" : "0.5px solid var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="truncate text-[11px] leading-[14px]"
                      style={{ color: "var(--text-tertiary)" }}
                      title={`识别置信度 ${(row.line.confidence * 100).toFixed(0)}%`}
                    >
                      第 {i + 1} 行 · 置信度 {(row.line.confidence * 100).toFixed(0)}%
                      {applied ? " · 已应用" : row.applied ? " · 有改动未应用" : edited ? " · 已改动" : ""}
                    </span>
                    <button
                      type="button"
                      data-role={`text-line-delete-${i}`}
                      aria-label="删除这一条识别结果"
                      title="删除这一条识别结果（已经应用的效果也会一起消失）"
                      disabled={busyRow !== null}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        void deleteRow(i);
                      }}
                      className="flex h-[24px] shrink-0 items-center gap-1 rounded-[6px] px-1.5 text-[11px] leading-[14px] disabled:opacity-40"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      <Trash2 size={12} aria-hidden /> 删除
                    </button>
                  </div>

                  <div
                    className="truncate text-[11px] leading-[14px]"
                    style={{ color: "var(--text-tertiary)" }}
                    title={row.line.text}
                  >
                    原文：{row.line.text}
                  </div>

                  <input
                    type="text"
                    value={row.text}
                    aria-label={`第 ${i + 1} 行的新文字`}
                    onChange={(e) => patchRow(i, { text: e.target.value })}
                    placeholder="改成什么文字"
                    className="w-full"
                  />

                  {i === active ? (
                    <>
                      {/* 字体：可搜索下拉（列表顶部输入框实时过滤）+ 字体目录提示 */}
                      <div className="flex items-center gap-1.5">
                        <div className="min-w-0 flex-1">
                          <SearchableSelect
                            value={family}
                            options={familyOptions}
                            onChange={(next) =>
                              patchRow(i, { fontFamily: next === DEFAULT_TEXT_FAMILY ? "" : next })
                            }
                            ariaLabel="字体"
                            searchPlaceholder="搜索字体（中文名 / 英文名）"
                            emptyText="没有匹配的字体"
                            labelOf={fontLabelOf}
                            searchOf={fontSearchOf}
                            hintOf={fontHintOf}
                          />
                        </div>
                        <Tooltip
                          placement="left"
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
                        <label
                          className="flex items-center gap-1 text-[12px] leading-[16px]"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          <input
                            type="checkbox"
                            checked={cjkOnly}
                            onChange={(e) => setCjkOnly(e.target.checked)}
                          />
                          只看中文字体
                        </label>
                        <span
                          className="min-w-0 flex-1 truncate text-[11px] leading-[14px]"
                          style={{ color: "var(--text-tertiary)" }}
                          title={
                            familyUnavailable
                              ? `「${family}」在当前环境用不了（系统未启用、也读不到字体文件），预览与出图都用默认中文字体`
                              : NOTE
                          }
                        >
                          {familyLoading
                            ? `正在加载「${family}」…`
                            : familyUnavailable
                              ? `「${family}」本机不可用，已用默认中文字体`
                              : `${pool.length} 个已安装${cjkOnly ? "中文" : ""}字体`}
                        </span>
                      </div>

                      {/* 字号：px 输入 + 连续滑杆；留空 = 自动（字形高度对齐 OCR 框高） */}
                      <div className="flex items-center gap-1.5">
                        <span
                          className="text-[12px] leading-[16px]"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          字号
                        </span>
                        <input
                          type="number"
                          min={8}
                          max={2000}
                          step={1}
                          value={row.fontSize ?? ""}
                          placeholder={`自动 ${auto}`}
                          aria-label="字号"
                          onChange={(e) =>
                            patchRow(i, {
                              fontSize:
                                e.target.value === "" ? null : clampFontSize(Number(e.target.value)),
                            })
                          }
                          className={`w-[84px] ${FIELD}`}
                          style={{ background: "var(--surface-raised)" }}
                        />
                        <input
                          type="range"
                          min={8}
                          max={sliderMax}
                          step={1}
                          value={row.fontSize ?? auto}
                          aria-label="字号滑杆"
                          onChange={(e) => patchRow(i, { fontSize: Number(e.target.value) })}
                          className="min-w-0 flex-1"
                        />
                        {row.fontSize !== null && (
                          <button
                            type="button"
                            className="h-[32px] rounded-[8px] px-2 text-[12px]"
                            style={{
                              border: "0.5px solid var(--border-strong)",
                              color: "var(--text-secondary)",
                            }}
                            title={`恢复自动字号（${auto}px）`}
                            onClick={() => patchRow(i, { fontSize: null })}
                          >
                            自动
                          </button>
                        )}
                      </div>

                      {/* 字重 / 字间距 / 颜色 */}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <label
                          className="flex items-center gap-1 text-[12px] leading-[16px]"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          字重
                          <select
                            value={String(row.fontWeight)}
                            aria-label="字重"
                            onChange={(e) => patchRow(i, { fontWeight: Number(e.target.value) })}
                            className={FIELD}
                            style={{ background: "var(--surface-raised)" }}
                          >
                            {[...new Set([row.fontWeight, ...weightChoices])]
                              .sort((a, b) => a - b)
                              .map((w) => (
                                <option key={w} value={String(w)}>
                                  {w}
                                </option>
                              ))}
                          </select>
                        </label>
                        <label
                          className="flex items-center gap-1 text-[12px] leading-[16px]"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          间距
                          <input
                            type="number"
                            step={0.5}
                            value={row.letterSpacing}
                            aria-label="字间距"
                            onChange={(e) =>
                              patchRow(i, { letterSpacing: Number(e.target.value) || 0 })
                            }
                            className={`w-[64px] ${FIELD}`}
                            style={{ background: "var(--surface-raised)" }}
                          />
                        </label>
                        <label
                          className="flex items-center gap-1 text-[12px] leading-[16px]"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          颜色
                          <input
                            type="color"
                            value={row.color || row.autoColor || "#111111"}
                            onChange={(e) => patchRow(i, { color: e.target.value })}
                            title={
                              row.color
                                ? `文字颜色：${row.color}（点「自动」恢复识别值）`
                                : `文字颜色：自动识别为 ${row.autoColor ?? "#111111"}（取笔画本身的颜色，不是背景色）`
                            }
                            className="h-[22px] w-[28px] rounded-[4px] border-0 bg-transparent p-0"
                          />
                        </label>
                        {row.color && (
                          <button
                            type="button"
                            className="h-[32px] rounded-[8px] px-2 text-[12px]"
                            style={{
                              border: "0.5px solid var(--border-strong)",
                              color: "var(--text-secondary)",
                            }}
                            title="恢复自动识别的颜色"
                            onClick={() => patchRow(i, { color: "" })}
                          >
                            自动
                          </button>
                        )}
                      </div>
                      {synthetic && (
                        <span
                          className="text-[11px] leading-[14px]"
                          style={{ color: "var(--text-tertiary)" }}
                        >
                          该字体只装了 {installed.join(" / ")} 字重，{row.fontWeight} 由系统合成（与真实字重略有差异）
                        </span>
                      )}

                      {/* 装饰 */}
                      <div className="flex flex-wrap items-center gap-3">
                        {(
                          [
                            ["italic", "斜体"],
                            ["underline", "下划线"],
                            ["strikethrough", "删除线"],
                            ["shadow", "阴影"],
                          ] as const
                        ).map(([key, label]) => (
                          <label
                            key={key}
                            className="flex items-center gap-1 text-[12px] leading-[16px]"
                            style={{ color: "var(--text-secondary)" }}
                          >
                            <input
                              type="checkbox"
                              checked={row[key]}
                              onChange={(e) => patchRow(i, { [key]: e.target.checked })}
                            />
                            {label}
                          </label>
                        ))}
                      </div>
                    </>
                  ) : (
                    <div
                      className="truncate text-[11px] leading-[14px]"
                      style={{ color: "var(--text-tertiary)" }}
                      title="点这一行展开字体 / 字号 / 字重 / 颜色等样式"
                    >
                      {styleSummary(row, auto)}
                    </div>
                  )}

                  {/* 逐行应用：点一下立刻在结果节点上看到效果（其它已应用的行保持不变） */}
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      data-role={`text-line-apply-${i}`}
                      className="h-[24px] shrink-0 rounded-[8px] px-2 text-[12px] leading-[16px] font-medium disabled:opacity-40"
                      style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                      disabled={busyRow !== null || !row.text.trim() || applied}
                      onClick={(e) => {
                        e.stopPropagation();
                        void applyRow(i);
                      }}
                    >
                      {busyRow === i ? "处理中…" : applied ? "已应用" : row.applied ? "重新应用" : "应用"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* 底栏：左下角「重新识别」+ 右下角「退出编辑」 */}
        <div className="flex shrink-0 items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-role="text-re-recognize"
              aria-label="重新识别"
              title="清空识别结果并重新跑一次本地 OCR（已经应用的效果会还原成原图）"
              disabled={recognizing || !hash}
              onClick={() => void rerecognize()}
              className="flex h-[32px] shrink-0 items-center gap-1 rounded-[8px] px-2 text-[12px] leading-[16px] disabled:opacity-40"
              style={{ border: "0.5px solid var(--border-strong)", color: "var(--text-secondary)" }}
            >
              <RefreshCw size={13} aria-hidden /> 重新识别
            </button>
            <button
              type="button"
              data-role="text-edit-exit"
              aria-label="退出编辑"
              title="关闭面板（已经应用的效果留在结果节点上，之后点节点左上角「编辑文字」再进来）"
              onClick={close}
              className="flex h-[32px] shrink-0 items-center justify-center gap-1 rounded-[8px] px-2 text-[12px] leading-[16px]"
              style={{ border: "0.5px solid var(--border-strong)", color: "var(--text-secondary)" }}
            >
              <X size={14} aria-hidden /> 退出编辑
            </button>
          </div>
          <button
            type="button"
            data-role="text-apply-all"
            aria-label="一键应用"
            title="把所有「改过但还没应用」的行一次性应用（只跑一次擦除 + 重渲染，比一个个点快）"
            disabled={busyRow !== null || recognizing || pendingCount === 0}
            onClick={() => void applyAll()}
            className="flex h-[32px] shrink-0 items-center gap-1 rounded-[8px] px-3 text-[12px] leading-[16px] font-medium disabled:opacity-40"
            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
          >
            {busyRow === -1 ? "处理中…" : pendingCount > 0 ? `一键应用（${pendingCount}）` : "一键应用"}
          </button>
        </div>
      </div>
      {/* 放大查看原图（复用节点工具栏那套大图浮层） */}
      {zoomOpen && <ImageLightbox nodeId={sourceId} title="原图" onClose={() => setZoomOpen(false)} />}
    </>,
    layerEl,
  );
}
