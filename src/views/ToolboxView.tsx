import { useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen, Loader2, Upload, X } from "lucide-react";
import { registry } from "../providers";
import type { ToolInputField, ToolSpec } from "../providers/types";
import { ipc, isDesktop, type AssetInfo } from "../lib/ipc";
import { assetDataUrl, markAssetsInternal, putAsset } from "../lib/assets";
import { useSettingsStore } from "../store/settings";
import { AssetThumb } from "../canvas/AssetThumb";
import { formatDuration } from "../lib/util";
import { assetLabel, formatBytes, formatOf } from "../lib/format";
import { AssetPickerModal } from "./assets/AssetPickerModal";
import { readLocalImages, useNativeFileDrop, type NativeDropPoint } from "../lib/nativeFileDrop";
import { ButtonGroup } from "../components/ui/ButtonGroup";
import { Slider } from "../components/ui/Slider";
import { ToolPreview } from "./toolbox/ToolPreview";
import { clampCropRect, computeResizeTarget, readCropRect, resizeBounds } from "./toolbox/previewMath";

const INPUT_STYLE: React.CSSProperties = {
  background: "var(--surface-control)",
  color: "var(--text-primary)",
  border: "0.5px solid var(--border-subtle)",
};

/** 带实时预览区的工具（预览都只取第一张已选图片；调整大小不预览，只显示输出尺寸） */
const PREVIEW_TOOLS = new Set(["crop", "rotate", "watermark", "color-adjust"]);
const CROP_BOX_KEYS = new Set(["x", "y", "width", "height"]);
const CROP_BOX_LABELS: Record<string, string> = { x: "X", y: "Y", width: "宽", height: "高" };

/** 已选文件（工具箱里的展示单元） */
interface PickedFile {
  hash: string;
  name: string;
  bytes: number;
  mime: string;
}

function numOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function numOrEmpty(value: unknown): number | "" {
  return typeof value === "number" && Number.isFinite(value) ? value : "";
}

function defaultInput(tool: ToolSpec): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of tool.inputs) {
    if (f.default !== undefined) out[f.key] = f.default;
    else if (f.type === "assets") out[f.key] = [];
    else if (f.type === "boolean") out[f.key] = false;
    else out[f.key] = "";
  }
  return out;
}

function toPicked(info: AssetInfo, fallbackName?: string): PickedFile {
  return {
    hash: info.hash,
    name: info.name?.trim() || fallbackName || assetLabel(info),
    bytes: info.bytes,
    mime: info.mime,
  };
}

/**
 * 工具箱：只放纯本地图像处理（转换 / 压缩 / 缩放 / 裁剪 / 旋转 / 色彩 / 水印）。
 * AI 能力不在这里——它们在画布的节点工具条、拖线菜单与底部输入框上。
 *
 * - 参数控件统一用按钮组（`ButtonGroup`，单选按钮样式，不用下拉）与滑块（`Slider`）；
 * - 裁剪 / 旋转翻转 / 水印 / 色彩调整右侧带实时预览区（只预览第一张），参数与预览各占 50%；
 * - 调整大小不带预览区，参数区显示输出尺寸；
 * - 裁剪在预览里用鼠标拖动手柄 / 拖动整个框完成，支持任意大小与方向。
 * - 每个小工具共用同一套文件选择：拖入 / 导入本地文件，或从素材库模态窗多选；
 *   **多选即批处理**（逐个文件跑同一工具），所以不再有单独的「批量处理」工具。
 */
export function ToolboxView() {
  const tools = useMemo(
    () => registry.allTools().filter((t) => t.category === "image-ops"),
    [],
  );
  const [selectedId, setSelectedId] = useState<string>(tools[0]?.id ?? "");
  const [inputs, setInputs] = useState<Record<string, unknown>>(() =>
    tools[0] ? defaultInput(tools[0]) : {},
  );
  const [picked, setPicked] = useState<PickedFile[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  /** 第一张原图的自然尺寸（调整大小的滑块上限与宽高缺省 / 裁剪夹紧 / 水印排版用） */
  const [firstSize, setFirstSize] = useState<{ width: number; height: number } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  /** 文件拖放区：桌面端拖放走原生事件，用它判断落点是否在区内 */
  const zoneRef = useRef<HTMLDivElement>(null);

  const tool = tools.find((t) => t.id === selectedId) ?? null;
  const first = picked[0] ?? null;
  const previewable = !!tool && PREVIEW_TOOLS.has(tool.id);

  /** 输出目录：处理结果必须落到用户指定的位置 */
  const downloadDir = useSettingsStore((s) => s.downloadDir);

  /* 第一张原图的自然尺寸：调整大小没有预览区，尺寸由这里自己读（其余工具预览也会用同一尺寸） */
  useEffect(() => {
    const hash = first?.hash;
    setFirstSize(null);
    if (!hash) return;
    let cancelled = false;
    void assetDataUrl(hash)
      .then((url) => {
        if (cancelled) return;
        const image = new Image();
        image.decoding = "async";
        image.onload = () => {
          if (cancelled) return;
          if (image.naturalWidth > 0 && image.naturalHeight > 0) {
            setFirstSize({ width: image.naturalWidth, height: image.naturalHeight });
          }
        };
        image.src = url;
      })
      .catch(() => {
        /* 读不出尺寸时保持空：滑块走兜底上限，提交像素模式由后端兜底 */
      });
    return () => {
      cancelled = true;
    };
  }, [first?.hash]);

  function selectTool(id: string) {
    const t = tools.find((x) => x.id === id);
    if (!t) return;
    setSelectedId(id);
    // 只重置参数；已选文件跨工具保留（同一个文件常要连着跑几步）
    setInputs(defaultInput(t));
    setResult(null);
  }

  /** 预览把鼠标交互的结果（裁剪框 / 像素默认宽高）写回参数 */
  function patchInputs(patch: Record<string, unknown>) {
    setInputs((prev) => ({ ...prev, ...patch }));
  }

  /** 更新单个参数；切换调整大小的「方式」时把数值重置为对应的合理默认 */
  function updateField(key: string, value: unknown) {
    setInputs((prev) => {
      const next: Record<string, unknown> = { ...prev, [key]: value };
      if (tool?.id === "resize" && key === "mode") {
        if (value === "scale") next.value = 50;
        else if (value === "longest") next.value = 1920;
        else if (value === "pixel" && firstSize) {
          // 按像素模式：宽高缺省时用原图尺寸（没有预览区，不能依赖预览回填）
          if (typeof next.width !== "number" || next.width < 1) next.width = firstSize.width;
          if (typeof next.height !== "number" || next.height < 1) next.height = firstSize.height;
        }
      }
      return next;
    });
  }

  /* 调整大小·按像素：宽高还没填时用第一张原图的尺寸补上 */
  useEffect(() => {
    if (tool?.id !== "resize" || String(inputs.mode ?? "longest") !== "pixel" || !firstSize) return;
    const hasW = typeof inputs.width === "number" && inputs.width >= 1;
    const hasH = typeof inputs.height === "number" && inputs.height >= 1;
    if (hasW && hasH) return;
    setInputs((prev) => ({
      ...prev,
      width: typeof prev.width === "number" && prev.width >= 1 ? prev.width : firstSize.width,
      height: typeof prev.height === "number" && prev.height >= 1 ? prev.height : firstSize.height,
    }));
  }, [tool?.id, inputs.mode, inputs.width, inputs.height, firstSize]);

  /** 裁剪框数值输入：夹回图片范围内（位置 ≥ 0、宽高 ≥ 1） */
  function updateCropNumber(key: "x" | "y" | "width" | "height", raw: string) {
    if (raw.trim() === "") return;
    const n = Number(raw);
    if (!Number.isFinite(n)) return;
    setInputs((prev) => {
      if (!firstSize) {
        const min = key === "x" || key === "y" ? 0 : 1;
        return { ...prev, [key]: Math.max(min, Math.round(n)) };
      }
      const rect = readCropRect(prev, firstSize.width, firstSize.height);
      const clamped = clampCropRect({ ...rect, [key]: n }, firstSize.width, firstSize.height);
      return { ...prev, x: clamped.x, y: clamped.y, width: clamped.width, height: clamped.height };
    });
  }

  /** 导入本地文件（按钮或拖入），写入素材库后加入已选 */
  async function importFiles(files: FileList | File[] | null) {
    if (!files) return;
    const list = [...files].filter((f) => f.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(f.name));
    if (list.length === 0) return;

    setImporting(true);
    setResult(null);
    try {
      const added: PickedFile[] = [];
      const failed: string[] = [];
      for (const file of list) {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const info = await putAsset(bytes, file.type || "image/png", file.name);
          added.push(toPicked(info, file.name));
        } catch (e) {
          failed.push(`${file.name}：${e instanceof Error ? e.message : String(e)}`);
        }
      }
      setPicked((prev) => {
        const seen = new Set(prev.map((p) => p.hash));
        return [...prev, ...added.filter((a) => !seen.has(a.hash))];
      });
      if (failed.length > 0) {
        setResult({ ok: false, text: `有 ${failed.length} 个文件导入失败：${failed.join("；")}` });
      }
    } finally {
      setImporting(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  const pointInZone = (point: NativeDropPoint) => {
    const rect = zoneRef.current?.getBoundingClientRect();
    if (!rect) return false;
    return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
  };

  // 桌面端：文件被原生层接管，WebView 收不到 DOM 拖放事件，这里按路径读文件再走同一套导入
  useNativeFileDrop({
    onOver: (point) => setDragging(pointInZone(point)),
    onLeave: () => setDragging(false),
    onDrop: (paths, point) => {
      setDragging(false);
      if (!pointInZone(point)) return;
      void (async () => {
        try {
          const local = await readLocalImages(paths);
          if (local.files.length === 0) {
            setResult({
              ok: false,
              text:
                local.errors.length > 0
                  ? `导入失败：${local.errors.join("；")}`
                  : "只支持图片文件（PNG / JPG / WebP / GIF / SVG 等）",
            });
            return;
          }
          await importFiles(local.files);
          if (local.skipped > 0 || local.errors.length > 0) {
            setResult({
              ok: false,
              text: `已导入 ${local.files.length} 张图片；跳过 ${local.skipped} 个条目${local.errors.length > 0 ? `：${local.errors.join("；")}` : ""}`,
            });
          }
        } catch (e) {
          setResult({ ok: false, text: `导入失败：${e instanceof Error ? e.message : String(e)}` });
        }
      })();
    },
  });

  async function run() {
    if (!tool) return;
    const executor = registry.findToolExecutor(tool.id);
    if (!executor) {
      setResult({ ok: false, text: `找不到能执行「${tool.displayName}」的 Provider` });
      return;
    }
    if (picked.length === 0) {
      setResult({ ok: false, text: "先导入或从素材库选择至少一个文件" });
      return;
    }
    // 裁剪始终按「像素框」提交：比例锁定只是预览里的交互约束，用户拖过的位置要被采纳
    let payloadInputs: Record<string, unknown> = { ...inputs };
    if (tool.id === "crop") {
      if (!firstSize) {
        setResult({ ok: false, text: "预览图还在加载，请稍候再运行" });
        return;
      }
      const rect = clampCropRect(readCropRect(inputs, firstSize.width, firstSize.height), firstSize.width, firstSize.height);
      payloadInputs = { ...payloadInputs, ratio: "free", ...rect };
    }
    if (tool.id === "resize" && String(inputs.mode ?? "longest") === "pixel") {
      const w = numOr(inputs.width, firstSize?.width ?? 0);
      const h = numOr(inputs.height, firstSize?.height ?? 0);
      if (w >= 1 && h >= 1) payloadInputs = { ...payloadInputs, width: w, height: h };
    }
    const dir = downloadDir || (await ipc.defaultDownloadDir());
    if (!dir) {
      setResult({ ok: false, text: "请在设置中配置默认下载路径" });
      return;
    }
    setRunning(true);
    setResult(null);
    setProgress(null);
    try {
      const r = await executor.execute(
        tool.id,
        {
          ...payloadInputs,
          files: picked.map((p) => p.hash),
          // 只用来给产物起可读文件名（`原文件名-工具名.扩展名`），不参与处理参数
          fileNames: picked.map((p) => p.name),
        },
        {
          onProgress: (p) => setProgress(`${p.step}（${p.percent}%）`),
        },
      );
      if (!r.ok) {
        setResult({ ok: false, text: `${r.message} · ${formatDuration(r.elapsedMs)}` });
        return;
      }
      // 工具箱的产物是**中间产物**：导出到用户指定的目录就算交付，不进素材库
      // （2026-12-08 用户要求：工具箱产出的图片不进素材库）。导出按 hash 读文件，不受标记影响。
      await markAssetsInternal(r.outputAssets);
      let exported = 0;
      const failed: string[] = [];
      for (const hash of r.outputAssets) {
        setProgress(`写出第 ${exported + failed.length + 1}/${r.outputAssets.length} 个文件`);
        try {
          await ipc.assetExport(hash, dir);
          exported += 1;
        } catch (e) {
          failed.push(e instanceof Error ? e.message : String(e));
        }
      }
      const tail = failed.length > 0 ? `；有 ${failed.length} 个写出失败：${failed.join("；")}` : "";
      setResult({
        ok: failed.length === 0,
        text: `${r.message} · 已输出 ${exported} 个文件到 ${dir}${tail} · ${formatDuration(r.elapsedMs)}`,
      });
    } catch (err) {
      setResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunning(false);
      setProgress(null);
    }
  }

  /** 字段标签：调整大小 / 裁剪按当前模式给更直白的名字 */
  function fieldLabel(field: ToolInputField): string {
    if (tool?.id === "resize" && field.key === "value") {
      return String(inputs.mode ?? "longest") === "scale" ? "缩放比例" : "最长边";
    }
    return field.label;
  }

  /** 按工具过滤掉当前模式用不到的字段（调整大小：像素模式不要「数值」，其它模式不要宽高） */
  function visibleFields(): ToolInputField[] {
    if (!tool) return [];
    const fields = tool.inputs.filter((f) => f.type !== "assets");
    if (tool.id === "resize") {
      const mode = String(inputs.mode ?? "longest");
      return fields.filter((f) => {
        if (f.key === "width" || f.key === "height") return mode === "pixel";
        if (f.key === "value") return mode !== "pixel";
        return true;
      });
    }
    return fields;
  }

  function renderField(field: ToolInputField) {
    if (!tool) return null;
    const value = inputs[field.key];
    const common = {
      className: "rounded-[8px] px-2 text-[13px] leading-[18px]",
      style: INPUT_STYLE,
    };

    /* 下拉统一改成 Button 样式的单选按钮组 */
    if (field.type === "select") {
      return (
        <ButtonGroup
          ariaLabel={field.label}
          dataRole={`field-${field.key}`}
          options={(field.options ?? []).map((o) => ({ label: o.label, value: o.value }))}
          value={typeof value === "string" ? value : String(field.default ?? "")}
          onChange={(v) => updateField(field.key, v)}
        />
      );
    }

    /* 格式转换 / 压缩：质量用滑块 */
    if ((tool.id === "convert" || tool.id === "compress") && field.key === "quality") {
      return (
        <Slider
          ariaLabel={field.label}
          dataRole="field-quality"
          min={1}
          max={100}
          step={1}
          value={numOr(value, 70)}
          onChange={(v) => updateField("quality", v)}
        />
      );
    }

    /* 调整大小：数值 / 宽 / 高全部用滑块 */
    if (tool.id === "resize") {
      const bounds = resizeBounds(firstSize?.width ?? 1024, firstSize?.height ?? 1024);
      if (field.key === "value") {
        const isScale = String(inputs.mode ?? "longest") === "scale";
        return (
          <Slider
            ariaLabel={fieldLabel(field)}
            dataRole="field-value"
            min={1}
            max={isScale ? 800 : bounds.longestMax}
            step={1}
            value={numOr(value, isScale ? 50 : 1920)}
            unit={isScale ? "%" : "px"}
            onChange={(v) => updateField("value", v)}
          />
        );
      }
      if (field.key === "width" || field.key === "height") {
        const isWidth = field.key === "width";
        return (
          <Slider
            ariaLabel={fieldLabel(field)}
            dataRole={`field-${field.key}`}
            min={1}
            max={isWidth ? bounds.widthMax : bounds.heightMax}
            step={1}
            value={numOr(value, isWidth ? firstSize?.width ?? 1024 : firstSize?.height ?? 1024)}
            unit="px"
            onChange={(v) => updateField(field.key, v)}
          />
        );
      }
    }

    /* 水印：不透明度用滑块 */
    if (tool.id === "watermark" && field.key === "opacity") {
      return (
        <Slider
          ariaLabel={field.label}
          dataRole="field-opacity"
          min={0}
          max={100}
          step={1}
          value={numOr(value, 40)}
          unit="%"
          onChange={(v) => updateField("opacity", v)}
        />
      );
    }

    /* 色彩调整：四个参数全部用滑块 */
    if (tool.id === "color-adjust" && field.type === "number") {
      return (
        <Slider
          ariaLabel={field.label}
          dataRole={`field-${field.key}`}
          min={-100}
          max={100}
          step={1}
          value={numOr(value, 0)}
          onChange={(v) => updateField(field.key, v)}
        />
      );
    }

    switch (field.type) {
      case "longtext":
        return (
          <textarea
            rows={2}
            value={typeof value === "string" ? value : ""}
            placeholder={field.placeholder}
            onChange={(e) => updateField(field.key, e.target.value)}
            {...common}
            className={`${common.className} py-1.5`}
          />
        );
      case "number":
        return (
          <input
            type="number"
            min={field.min}
            max={field.max}
            step={field.step}
            value={typeof value === "number" ? value : ""}
            onChange={(e) => updateField(field.key, e.target.value === "" ? "" : Number(e.target.value))}
            {...common}
          />
        );
      default:
        return (
          <input
            type="text"
            value={typeof value === "string" ? value : ""}
            placeholder={field.placeholder}
            onChange={(e) => updateField(field.key, e.target.value)}
            {...common}
          />
        );
    }
  }

  /** 裁剪框的 4 个数值（与预览里的拖动实时同步） */
  function renderCropBox() {
    const keys = ["x", "y", "width", "height"] as const;
    return (
      <div className="mt-1.5 flex flex-col gap-1.5">
        <div className="grid grid-cols-4 gap-2">
          {keys.map((k) => (
            <label key={k} className="flex min-w-0 flex-col gap-1">
              <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                {CROP_BOX_LABELS[k]}
              </span>
              <input
                type="number"
                min={k === "x" || k === "y" ? 0 : 1}
                step={1}
                value={numOrEmpty(inputs[k])}
                placeholder={k === "x" || k === "y" ? "0" : "自动"}
                aria-label={`裁剪框 ${CROP_BOX_LABELS[k]}`}
                data-role={`crop-field-${k}`}
                onChange={(e) => updateCropNumber(k, e.target.value)}
                className="w-full rounded-[8px] px-1.5 text-center text-[12px] leading-[16px] tabular-nums"
                style={INPUT_STYLE}
              />
            </label>
          ))}
        </div>
        <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          拖动框内移动，拖动手柄调整大小；选「自由」可裁成任意尺寸与方向。
        </p>
      </div>
    );
  }

  const pickedHashes = useMemo(() => picked.map((p) => p.hash), [picked]);

  /** 调整大小没有预览区，在参数区显示目标输出尺寸 */
  const resizeTarget =
    tool?.id === "resize" && firstSize
      ? computeResizeTarget(
          firstSize.width,
          firstSize.height,
          String(inputs.mode ?? "longest"),
          inputs.value,
          inputs.width,
          inputs.height,
        )
      : null;

  return (
    <div className="flex h-full w-full">
      <div
        className="w-[160px] shrink-0 overflow-y-auto border-r p-3"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div className="mb-2 px-2 text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          图像处理工具
        </div>
        <div className="flex flex-col gap-0.5">
          {tools.map((t) => {
            const active = t.id === selectedId;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => selectTool(t.id)}
                className="rounded-[8px] px-2 py-2 text-left text-[13px] leading-[18px]"
                style={{
                  background: active ? "var(--surface-selected)" : "transparent",
                  color: active ? "var(--text-primary)" : "var(--text-secondary)",
                  fontWeight: active ? 500 : 400,
                }}
              >
                {t.displayName}
              </button>
            );
          })}
        </div>
      </div>

      <div className="min-w-0 flex-1 overflow-y-auto p-4">
        {tool && (
          <div className={`flex w-full flex-col gap-4 ${previewable ? "" : "max-w-[680px]"}`}>
            <header>
              <h2 className="text-[17px] leading-[22px] font-semibold">{tool.displayName}</h2>
              <p className="mt-1 text-[13px] leading-[18px]" style={{ color: "var(--text-secondary)" }}>
                {tool.description}
              </p>
            </header>

            {/* 文件选择：所有小工具共用，多选即批处理 */}
            <section
              className="rounded-[12px] p-3"
              style={{
                background: "var(--surface-raised)",
                border: "0.5px solid var(--border-subtle)",
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] leading-[18px]">
                  文件
                  <span style={{ color: "var(--status-danger)" }} aria-hidden>
                    {" "}
                    *
                  </span>
                </span>
                <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                  已选 {picked.length} 个{picked.length > 1 ? "（批量处理）" : ""}
                </span>
              </div>

              <div
                ref={zoneRef}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  void importFiles(e.dataTransfer.files);
                }}
                className="mt-2 flex flex-col items-center gap-2 rounded-[10px] p-4 text-center"
                style={{
                  background: dragging ? "var(--surface-selected)" : "var(--surface-control)",
                  border: `1px dashed ${dragging ? "var(--canvas-selection)" : "var(--border-strong)"}`,
                }}
              >
                <p className="text-[13px] leading-[18px]" style={{ color: "var(--text-secondary)" }}>
                  把图片拖到这里，或
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <input
                    ref={fileRef}
                    type="file"
                    accept="image/*"
                    multiple
                    className="hidden"
                    onChange={(e) => void importFiles(e.target.files)}
                  />
                  <button
                    type="button"
                    disabled={importing}
                    onClick={() => fileRef.current?.click()}
                    className="flex h-[32px] items-center gap-1.5 rounded-[8px] px-2.5 text-[13px] leading-[18px] disabled:opacity-40"
                    style={INPUT_STYLE}
                  >
                    {importing ? (
                      <Loader2 size={14} className="animate-spin" aria-hidden />
                    ) : (
                      <Upload size={14} aria-hidden />
                    )}
                    <span>导入本地文件</span>
                  </button>
                  <button
                    type="button"
                    disabled={!isDesktop()}
                    onClick={() => setPickerOpen(true)}
                    className="flex h-[32px] items-center gap-1.5 rounded-[8px] px-2.5 text-[13px] leading-[18px] disabled:opacity-40"
                    style={INPUT_STYLE}
                  >
                    <FolderOpen size={14} aria-hidden />
                    <span>从素材库选择</span>
                  </button>
                </div>
                <p className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                  支持 PNG / JPG / WebP / GIF，可多选；多选时逐个文件按同一参数处理。
                </p>
              </div>

              {picked.length > 0 && (
                <div className="mt-3 flex flex-col gap-2">
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {picked.map((file) => (
                      <div
                        key={file.hash}
                        className="flex items-center gap-2 overflow-hidden rounded-[10px] p-2"
                        style={{ background: "var(--surface-control)" }}
                      >
                        <AssetThumb
                          hash={file.hash}
                          size={48}
                          style={{ width: 48, height: 48, flexShrink: 0 }}
                        />
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate text-[12px] leading-[16px]" title={file.name}>
                            {file.name}
                          </span>
                          <span
                            className="truncate text-[12px] leading-[16px]"
                            style={{ color: "var(--text-tertiary)" }}
                          >
                            {file.mime ? formatOf(file.mime) : "未知格式"}
                            {file.bytes > 0 ? ` · ${formatBytes(file.bytes)}` : ""}
                          </span>
                        </div>
                        <button
                          type="button"
                          aria-label={`移除 ${file.name}`}
                          title="移除"
                          onClick={() => setPicked((prev) => prev.filter((p) => p.hash !== file.hash))}
                          className="flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-[6px]"
                          style={{ color: "var(--text-tertiary)" }}
                        >
                          <X size={13} aria-hidden />
                        </button>
                      </div>
                    ))}
                  </div>
                  <div className="flex items-center justify-end">
                    <button
                      type="button"
                      onClick={() => setPicked([])}
                      className="text-[12px] leading-[16px]"
                      style={{ color: "var(--text-tertiary)" }}
                    >
                      清空已选
                    </button>
                  </div>
                </div>
              )}
            </section>

            {/* 参数 + 预览（预览工具：左参数右预览，各占 50%；其余单列） */}
            <div
              className={
                previewable
                  ? "grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"
                  : "flex flex-col gap-4"
              }
            >
              {/* 工具参数 */}
              <section
                className="min-w-0 rounded-[12px] p-3"
                style={{
                  background: "var(--surface-raised)",
                  border: "0.5px solid var(--border-subtle)",
                }}
              >
                <div className="flex flex-col gap-3">
                  {visibleFields().map((field) => {
                    if (tool.id === "crop" && CROP_BOX_KEYS.has(field.key)) return null;
                    return (
                      <div key={field.key} className="flex flex-col gap-1">
                        <label className="text-[13px] leading-[18px]">
                          {fieldLabel(field)}
                          {field.required && (
                            <span style={{ color: "var(--status-danger)" }} aria-hidden>
                              {" "}
                              *
                            </span>
                          )}
                        </label>
                        {renderField(field)}
                        {tool.id === "crop" && field.key === "ratio" && renderCropBox()}
                        {field.hint && (
                          <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                            {field.hint}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>

                {resizeTarget && firstSize && (
                  <p
                    className="mt-3 text-[12px] leading-[16px]"
                    data-role="resize-output"
                    style={{ color: "var(--text-tertiary)" }}
                  >
                    输出尺寸：{resizeTarget.width} × {resizeTarget.height} px（原图 {firstSize.width} ×{" "}
                    {firstSize.height}）
                  </p>
                )}

                <div className="mt-3 flex items-center justify-end gap-3">
                  {progress && (
                    <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                      {progress}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => void run()}
                    disabled={running || picked.length === 0 || !downloadDir}
                    title={downloadDir ? undefined : "请在设置中配置默认下载路径"}
                    className="flex h-[32px] items-center gap-1.5 rounded-[8px] px-3 text-[13px] font-medium disabled:opacity-40"
                    style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                  >
                    {running && <Loader2 size={15} className="animate-spin" aria-hidden />}
                    <span>
                      {running
                        ? "处理中…"
                        : !downloadDir
                          ? "先设置下载路径"
                          : picked.length > 1
                            ? `批量处理 ${picked.length} 个文件`
                            : "运行"}
                    </span>
                  </button>
                </div>

                {result && (
                  <p
                    className="mt-3 text-[12px] leading-[16px]"
                    style={{ color: result.ok ? "var(--status-success)" : "var(--status-danger)" }}
                  >
                    {result.text}
                  </p>
                )}
              </section>

              {previewable && (
                <ToolPreview
                  toolId={tool.id}
                  first={first ? { hash: first.hash, name: first.name } : null}
                  inputs={inputs}
                  onPatch={patchInputs}
                />
              )}
            </div>
          </div>
        )}
      </div>

      <AssetPickerModal
        open={pickerOpen}
        selected={pickedHashes}
        onClose={() => setPickerOpen(false)}
        onConfirm={(assets) => {
          setPickerOpen(false);
          // 弹窗里的勾选结果就是最终选择（导入的本地文件也在素材库里，会一并列出来）
          setPicked(assets.map((info) => toPicked(info)));
        }}
      />
    </div>
  );
}
