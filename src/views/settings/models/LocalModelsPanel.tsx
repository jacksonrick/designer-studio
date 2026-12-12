import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  ipc,
  isDesktop,
  LOCAL_MODEL_PROGRESS_EVENT,
  type LocalModelInfo,
  type LocalModelProgress,
  type VariantInfo,
} from "../../../lib/ipc";
import { Card, GhostButton, Notice } from "../shared";

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

interface ProgressState {
  percent: number;
  file: string;
  downloaded: number;
  total: number;
}

/**
 * 本地模型：按需下载（SHA-256 校验）、可删除；零 API 成本，断网可用。
 *
 * 下载进度通过 Rust 侧事件推送；「取消」只是停止传输，未完成的分片会丢弃，
 * 下次下载会跳过已完整的文件。
 */
export function LocalModelsPanel() {
  const [localModels, setLocalModels] = useState<LocalModelInfo[]>([]);
  const [variant, setVariant] = useState<VariantInfo | null>(null);
  const [desktop, setDesktop] = useState(isDesktop());
  const [progress, setProgress] = useState<Record<string, ProgressState>>({});
  const [busy, setBusy] = useState<Record<string, "install" | "remove">>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const mounted = useRef(true);

  const reload = useCallback(async () => {
    if (!isDesktop()) return;
    try {
      const list = await ipc.localModels();
      if (mounted.current) setLocalModels(list);
    } catch {
      if (mounted.current) setLocalModels([]);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    setDesktop(isDesktop());
    if (!isDesktop()) {
      return () => {
        mounted.current = false;
      };
    }

    void reload();
    void ipc
      .localModelVariant()
      .then((v) => {
        if (mounted.current) setVariant(v);
      })
      .catch(() => {
        if (mounted.current) setVariant(null);
      });

    const unlisten = listen<LocalModelProgress>(LOCAL_MODEL_PROGRESS_EVENT, (event) => {
      if (!mounted.current) return;
      const p = event.payload;
      if (p.state === "downloading") {
        setProgress((prev) => ({
          ...prev,
          [p.id]: {
            percent: p.percent,
            file: p.file,
            downloaded: p.downloaded,
            total: p.total,
          },
        }));
        return;
      }

      setProgress((prev) => {
        const next = { ...prev };
        delete next[p.id];
        return next;
      });
      setBusy((prev) => {
        const next = { ...prev };
        delete next[p.id];
        return next;
      });
      if (p.state === "error" && p.message) {
        setErrors((prev) => ({ ...prev, [p.id]: p.message ?? "" }));
      } else {
        setErrors((prev) => {
          const next = { ...prev };
          delete next[p.id];
          return next;
        });
      }
      void reload();
    });

    return () => {
      mounted.current = false;
      void unlisten.then((fn) => fn());
    };
  }, [reload]);

  const install = async (id: string) => {
    setErrors((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setBusy((prev) => ({ ...prev, [id]: "install" }));
    try {
      await ipc.localModelInstall(id);
    } catch (e) {
      setErrors((prev) => ({ ...prev, [id]: e instanceof Error ? e.message : String(e) }));
      setBusy((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  };

  const cancel = async (id: string) => {
    await ipc.localModelCancel(id).catch(() => undefined);
  };

  const remove = async (id: string) => {
    setBusy((prev) => ({ ...prev, [id]: "remove" }));
    try {
      await ipc.localModelRemove(id);
    } catch (e) {
      setErrors((prev) => ({ ...prev, [id]: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      void reload();
    }
  };

  return (
    <Card
      title="本地模型"
      desc="按需下载，零 API 成本，断网可用。"
    >
      {!desktop ? (
        <Notice tone="warning">非桌面环境：无法读取本地模型状态。</Notice>
      ) : (
        <div className="flex flex-col gap-2">
          {variant && (
            <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-secondary)" }}>
              当前系统：{variant.os} / {variant.arch} → {variant.backend}
            </span>
          )}

          {localModels.map((m) => {
            const p = progress[m.id];
            const state = busy[m.id];
            const err = errors[m.id];
            return (
              <div
                key={m.id}
                className="flex flex-col gap-2 rounded-[8px] p-2"
                data-role={`local-model-${m.id}`}
                style={{
                  background: "var(--surface-control)",
                  border: "0.5px solid var(--border-subtle)",
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[13px] leading-[18px]">{m.display_name}</div>
                    <div
                      className="text-[12px] leading-[16px]"
                      style={{ color: "var(--text-tertiary)" }}
                    >
                      {m.purpose} · 约 {m.approx_mb} MB · {m.license}
                    </div>
                    <div
                      className="truncate text-[11px] leading-[15px]"
                      style={{ color: "var(--text-tertiary)" }}
                      title={m.source}
                    >
                      来源：{m.source}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {m.installed ? (
                      <>
                        <span
                          className="text-[12px] leading-[16px]"
                          style={{ color: "var(--status-success)" }}
                        >
                          已安装（{formatBytes(m.installed_bytes)}）
                        </span>
                        <GhostButton
                          disabled={state === "remove"}
                          onClick={() => void remove(m.id)}
                        >
                          {state === "remove" ? "删除中…" : "删除"}
                        </GhostButton>
                      </>
                    ) : state === "install" ? (
                      <GhostButton onClick={() => void cancel(m.id)}>取消</GhostButton>
                    ) : (
                      <GhostButton onClick={() => void install(m.id)}>下载</GhostButton>
                    )}
                  </div>
                </div>

                {p && (
                  <div className="flex flex-col gap-1">
                    <div
                      className="h-[4px] w-full overflow-hidden rounded-full"
                      style={{ background: "var(--border-subtle)" }}
                    >
                      <div
                        className="h-full transition-[width] duration-150"
                        style={{ width: `${p.percent}%`, background: "var(--accent)" }}
                      />
                    </div>
                    <span
                      className="text-[11px] leading-[14px]"
                      style={{ color: "var(--text-tertiary)" }}
                    >
                      {p.file} · {formatBytes(p.downloaded)} / {formatBytes(p.total)} · {p.percent}%
                    </span>
                  </div>
                )}

                {!m.installed && !p && m.missing.length > 0 && (
                  <span
                    className="text-[11px] leading-[14px]"
                    style={{ color: "var(--text-tertiary)" }}
                  >
                    缺：{m.missing.join("、")}
                  </span>
                )}

                {err && (
                  <span
                    className="text-[12px] leading-[16px]"
                    style={{ color: "var(--status-error)" }}
                  >
                    {err}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}
