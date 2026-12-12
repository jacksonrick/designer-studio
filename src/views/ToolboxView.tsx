import { useMemo, useRef, useState } from "react";
import { FolderOpen, Loader2, Upload, X } from "lucide-react";
import { registry } from "../providers";
import type { ToolInputField, ToolSpec } from "../providers/types";
import { ipc, isDesktop, type AssetInfo } from "../lib/ipc";
import { markAssetsInternal, putAsset } from "../lib/assets";
import { useSettingsStore } from "../store/settings";
import { AssetThumb } from "../canvas/AssetThumb";
import { formatDuration } from "../lib/util";
import { assetLabel, formatBytes, formatOf } from "../lib/format";
import { AssetPickerModal } from "./assets/AssetPickerModal";
import { readLocalImages, useNativeFileDrop, type NativeDropPoint } from "../lib/nativeFileDrop";

const INPUT_STYLE: React.CSSProperties = {
  background: "var(--surface-control)",
  color: "var(--text-primary)",
  border: "0.5px solid var(--border-subtle)",
};

/** 已选文件（工具箱里的展示单元） */
interface PickedFile {
  hash: string;
  name: string;
  bytes: number;
  mime: string;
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
 * 每个小工具共用同一套文件选择：拖入 / 导入本地文件，或从素材库模态窗多选；
 * **多选即批处理**（逐个文件跑同一工具），所以不再有单独的「批量处理」工具。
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
  const fileRef = useRef<HTMLInputElement>(null);
  /** 文件拖放区：桌面端拖放走原生事件，用它判断落点是否在区内 */
  const zoneRef = useRef<HTMLDivElement>(null);

  const tool = tools.find((t) => t.id === selectedId) ?? null;

  /** 输出目录：处理结果必须落到用户指定的位置 */
  const downloadDir = useSettingsStore((s) => s.downloadDir);

  function selectTool(id: string) {
    const t = tools.find((x) => x.id === id);
    if (!t) return;
    setSelectedId(id);
    // 只重置参数；已选文件跨工具保留（同一个文件常要连着跑几步）
    setInputs(defaultInput(t));
    setResult(null);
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
          ...inputs,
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

  function renderField(field: ToolInputField) {
    const value = inputs[field.key];
    const common = {
      className: "rounded-[8px] px-2 py-1.5 text-[13px] leading-[18px]",
      style: INPUT_STYLE,
    };

    switch (field.type) {
      case "longtext":
        return (
          <textarea
            rows={2}
            value={typeof value === "string" ? value : ""}
            placeholder={field.placeholder}
            onChange={(e) => setInputs((s) => ({ ...s, [field.key]: e.target.value }))}
            {...common}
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
            onChange={(e) =>
              setInputs((s) => ({ ...s, [field.key]: e.target.value === "" ? "" : Number(e.target.value) }))
            }
            {...common}
          />
        );
      case "select":
        return (
          <select
            value={typeof value === "string" ? value : ""}
            onChange={(e) => setInputs((s) => ({ ...s, [field.key]: e.target.value }))}
            {...common}
          >
            {(field.options ?? []).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        );
      default:
        return (
          <input
            value={typeof value === "string" ? value : ""}
            placeholder={field.placeholder}
            onChange={(e) => setInputs((s) => ({ ...s, [field.key]: e.target.value }))}
            {...common}
          />
        );
    }
  }

  const pickedHashes = useMemo(() => picked.map((p) => p.hash), [picked]);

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
          <div className="flex max-w-[680px] flex-col gap-4">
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

            {/* 工具参数 */}
            <section
              className="rounded-[12px] p-3"
              style={{
                background: "var(--surface-raised)",
                border: "0.5px solid var(--border-subtle)",
              }}
            >
              <div className="flex flex-col gap-3">
                {tool.inputs
                  .filter((field) => field.type !== "assets")
                  .map((field) => (
                    <div key={field.key} className="flex flex-col gap-1">
                      <label className="text-[13px] leading-[18px]">
                        {field.label}
                        {field.required && (
                          <span style={{ color: "var(--status-danger)" }} aria-hidden>
                            {" "}
                            *
                          </span>
                        )}
                      </label>
                      {renderField(field)}
                      {field.hint && (
                        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
                          {field.hint}
                        </span>
                      )}
                    </div>
                  ))}
              </div>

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
