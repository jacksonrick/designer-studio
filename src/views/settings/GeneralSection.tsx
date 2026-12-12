import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { SETTING_KEYS, ipc, isDesktop, saveSetting, type CacheInfo, type StorageInfo } from "../../lib/ipc";
import { clearAssetCaches } from "../../lib/assets";
import { formatBytes } from "../../lib/format";
import { useSettingsStore, type ThemeMode } from "../../store/settings";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import { Card, Field, GhostButton, Notice, inputStyle } from "./shared";

const THEME_OPTIONS: { label: string; value: ThemeMode }[] = [
  { label: "深色（基线）", value: "dark" },
  { label: "浅色", value: "light" },
  { label: "跟随系统", value: "system" },
];

const NETWORK_DEFAULTS = {
  timeoutMs: 120000,
  retries: 2,
};

function DownloadDirField() {
  const downloadDir = useSettingsStore((s) => s.downloadDir);
  const setDownloadDir = useSettingsStore((s) => s.setDownloadDir);
  const [defaultDir, setDefaultDir] = useState<string | null>(null);

  useEffect(() => {
    if (!isDesktop()) return;
    void ipc.defaultDownloadDir().then(setDefaultDir);
  }, []);

  const displayPath = downloadDir || defaultDir || "未知";

  async function pick() {
    if (!isDesktop()) return;
    try {
      const picked = await ipc.pickFolder("选择下载路径");
      if (picked) setDownloadDir(picked);
    } catch (e) {
      console.error(e);
    }
  }

  return (
    <Field label="下载路径" hint="画布「下载原图」、素材库下载时的保存位置。默认为系统下载目录。">
      <div className="flex items-center gap-2">
        <input
          type="text"
          readOnly
          value={displayPath}
          className="min-w-0 flex-1 px-2 text-[13px] leading-[18px] outline-none"
          style={{ ...inputStyle, color: downloadDir ? "var(--text-primary)" : "var(--text-tertiary)" }}
        />
        <GhostButton onClick={() => void pick()}>更改…</GhostButton>
        {downloadDir && (
          <button
            type="button"
            onClick={() => setDownloadDir(null)}
            className="text-[12px] hover:underline"
            style={{ color: "var(--text-secondary)" }}
          >
            恢复默认
          </button>
        )}
      </div>
    </Field>
  );
}

export function GeneralSection() {
  const theme = useSettingsStore((s) => s.theme);
  const setTheme = useSettingsStore((s) => s.setTheme);
  const [storage, setStorage] = useState<StorageInfo | null>(null);

  const [timeoutMs, setTimeoutMs] = useState(NETWORK_DEFAULTS.timeoutMs);
  const [retries, setRetries] = useState(NETWORK_DEFAULTS.retries);
  const [networkLoaded, setNetworkLoaded] = useState(false);

  /* ---------- 缓存清理 ---------- */
  /** 最近一次统计结果（弹窗里展示）；null = 还没统计 */
  const [cacheInfo, setCacheInfo] = useState<CacheInfo | null>(null);
  const [measuring, setMeasuring] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [cacheNotice, setCacheNotice] = useState<{ tone: "success" | "danger"; text: string } | null>(
    null,
  );

  useEffect(() => {
    if (!isDesktop()) {
      setNetworkLoaded(true);
      return;
    }
    void ipc
      .settingAll()
      .then((values) => {
        const t = Number(values[SETTING_KEYS.timeoutMs]);
        if (Number.isFinite(t) && t > 0) setTimeoutMs(t);
        const r = Number(values[SETTING_KEYS.retries]);
        if (Number.isFinite(r) && r >= 0) setRetries(r);
      })
      .catch(() => undefined)
      .finally(() => setNetworkLoaded(true));
  }, []);

  useEffect(() => {
    if (!isDesktop()) return;
    void ipc
      .storageInfo()
      .then(setStorage)
      .catch(() => setStorage(null));
  }, []);

  /** 先统计占用，再弹窗二次确认 */
  async function measureCache() {
    setMeasuring(true);
    setCacheNotice(null);
    try {
      setCacheInfo(await ipc.cacheInfo());
    } catch (e: unknown) {
      setCacheNotice({ tone: "danger", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setMeasuring(false);
    }
  }

  async function clearCache() {
    setClearing(true);
    try {
      const freed = await ipc.cacheClear();
      // 内存里的缩略图 / data URL 缓存一并清掉，之后按需从磁盘重新读
      clearAssetCaches();
      setCacheInfo(null);
      setCacheNotice({
        tone: "success",
        text:
          freed.total_bytes > 0
            ? `已清理 ${formatBytes(freed.total_bytes)}（缩略图缓存 ${formatBytes(freed.thumbs_bytes)}、临时文件 ${formatBytes(freed.temp_bytes)}）。`
            : "没有可清理的内容。",
      });
    } catch (e: unknown) {
      setCacheNotice({ tone: "danger", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setClearing(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <Card title="外观">
        <Field label="主题">
          <select
            value={theme}
            onChange={(e) => setTheme(e.target.value as ThemeMode)}
            className="px-2 text-[13px] leading-[18px]"
            style={inputStyle}
          >
            {THEME_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </Field>
      </Card>

      <Card
        title="网络设置"
        desc="代理直接沿用系统设置：在系统里开启代理即可，本应用不需要单独配置。"
      >
        {!networkLoaded ? (
          <span className="text-[12px]" style={{ color: "var(--text-tertiary)" }}>
            读取中…
          </span>
        ) : (
          <div className="flex flex-col gap-3">
            <Field label="超时（毫秒）">
              <input
                type="number"
                min={1000}
                max={600000}
                step={1000}
                value={timeoutMs}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setTimeoutMs(v);
                  if (Number.isFinite(v) && v > 0) {
                    void saveSetting(SETTING_KEYS.timeoutMs, String(v));
                  }
                }}
                className="px-2 text-[13px] leading-[18px]"
                style={inputStyle}
              />
            </Field>

            <Field label="重试次数" hint="仅对 429 / 5xx / 网络错误重试；鉴权失败不重试。">
              <input
                type="number"
                min={0}
                max={5}
                step={1}
                value={retries}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setRetries(v);
                  if (Number.isFinite(v) && v >= 0) {
                    void saveSetting(SETTING_KEYS.retries, String(v));
                  }
                }}
                className="px-2 text-[13px] leading-[18px]"
                style={inputStyle}
              />
            </Field>
          </div>
        )}
      </Card>

      <Card
        title="存储"
        desc="数据目录默认～/.design-studio，包括数据库、素材库、本地模型、技能包、缓存等。"
      >
        {storage ? (
          <div className="flex flex-col gap-3">
            <Field label="数据目录">
              <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)", fontFamily: "var(--font-mono)" }}>
                {storage.data_dir}
              </span>
            </Field>
            <DownloadDirField />
          </div>
        ) : (
          <Notice tone="warning">非桌面环境：无法读取存储信息。</Notice>
        )}
      </Card>

      <Card
        title="缓存清理"
        desc="清理缩略图缓存与临时文件（含未完成的模型下载分片）；不会动素材库、已下载的模型、技能包与数据库。"
      >
        {!isDesktop() ? (
          <Notice tone="warning">非桌面环境：没有可清理的本地缓存。</Notice>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <GhostButton onClick={() => void measureCache()} disabled={measuring || clearing}>
                <span className="flex items-center gap-1.5">
                  {measuring && <Loader2 size={14} className="animate-spin" aria-hidden />}
                  {measuring ? "统计中…" : "计算并清理"}
                </span>
              </GhostButton>
            </div>
            {cacheNotice && <Notice tone={cacheNotice.tone}>{cacheNotice.text}</Notice>}
          </div>
        )}
      </Card>

      <ConfirmDialog
        open={cacheInfo !== null}
        title="清理缓存？"
        danger
        busy={clearing}
        confirmLabel="确认清理"
        onConfirm={() => void clearCache()}
        onCancel={() => setCacheInfo(null)}
      >
        <div className="flex flex-col gap-2 text-[13px] leading-[18px]">
          <div
            className="flex flex-col gap-1 rounded-[8px] p-2.5 text-[12px] leading-[16px]"
            style={{ background: "var(--surface-control)" }}
          >
            <div className="flex items-center justify-between gap-3">
              <span style={{ color: "var(--text-secondary)" }}>缩略图缓存</span>
              <span>
                {formatBytes(cacheInfo?.thumbs_bytes ?? 0)}（{cacheInfo?.thumbs_files ?? 0} 个文件）
              </span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span style={{ color: "var(--text-secondary)" }}>临时文件</span>
              <span>
                {formatBytes(cacheInfo?.temp_bytes ?? 0)}（{cacheInfo?.temp_files ?? 0} 个文件）
              </span>
            </div>
            <div
              className="mt-1 flex items-center justify-between gap-3 border-t pt-1"
              style={{ borderColor: "var(--border-subtle)" }}
            >
              <span style={{ color: "var(--text-secondary)" }}>合计</span>
              <span className="font-medium">{formatBytes(cacheInfo?.total_bytes ?? 0)}</span>
            </div>
          </div>
          <p style={{ color: "var(--text-secondary)" }}>
            清理后缩略图会重新生成，未完成的模型下载需要重新下载。素材库里的图片不受影响。
          </p>
        </div>
      </ConfirmDialog>
    </div>
  );
}
