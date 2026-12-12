import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { useCredentialsStore } from "../../store/credentials";
import { useCatalogStore } from "../../store/catalog";
import { getImageModel, getLlmModel, getProvider } from "../../models/catalog";
import { describeNetError } from "../../lib/providerFetch";
import { Card, GhostButton, Notice, PrimaryButton } from "./shared";
import { ipc, type CredentialScope, type CredentialSummary } from "../../lib/ipc";

function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes(),
  )}`;
}

function scopeName(scope: CredentialScope, scopeId: string): string {
  if (scope === "provider") return getProvider(scopeId)?.displayName ?? scopeId;
  return getImageModel(scopeId)?.displayName ?? getLlmModel(scopeId)?.displayName ?? scopeId;
}

const SCOPE_LABEL: Record<CredentialScope, string> = {
  provider: "供应商密钥",
  model: "模型级覆盖",
};

export function CredentialsSection() {
  // 订阅 catalog，使作用域名称随用户自定义变化
  useCatalogStore((s) => s.effective);

  const items = useCredentialsStore((s) => s.items);
  const error = useCredentialsStore((s) => s.error);
  const load = useCredentialsStore((s) => s.load);
  const deleteKey = useCredentialsStore((s) => s.deleteKey);

  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "danger" | "info"; text: string } | null>(
    null,
  );
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    void load();
  }, [load]);

  void test; // 校验入口按钮暂时收起（见列表里被注释的按钮），实现保留

  const providers = items.filter((c) => c.scope === "provider");
  const models = items.filter((c) => c.scope === "model");

  /** 真实探测：向该供应商的 baseUrl 发一次最小请求，确认连通性与鉴权
   *  （2026-12-12 入口按钮已注释收起，实现保留待启用：取消下方 `void test` 即可） */
  async function test(c: CredentialSummary) {
    const providerId =
      c.scope === "provider"
        ? c.scope_id
        : (getImageModel(c.scope_id)?.providerId ?? getLlmModel(c.scope_id)?.providerId ?? "");
    const provider = getProvider(providerId);
    if (!provider) {
      setMessage({ tone: "danger", text: "找不到对应的供应商，请检查模型配置" });
      return;
    }

    setBusy(true);
    setMessage(null);
    try {
      const r = await ipc.netTest(
        provider.id,
        c.scope === "model" ? c.scope_id : null,
        provider.baseUrl,
        provider.authStyle,
      );
      setMessage({
        tone: r.ok ? "success" : "danger",
        text: `${r.message}${r.latency_ms > 0 ? ` · ${r.latency_ms}ms` : ""}`,
      });
    } catch (e) {
      setMessage({ tone: "danger", text: describeNetError(e) });
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setBusy(true);
    const err = await deleteKey(id);
    setBusy(false);
    setConfirmDeleteId(null);
    setMessage(err ? { tone: "danger", text: err } : { tone: "success", text: "已删除，密文已从数据库擦除" });
  }

  function renderGroup(title: string, desc: string, list: typeof items) {
    return (
      <Card title={title} desc={desc}>
        <div className="flex flex-col gap-2">
          {list.length === 0 ? (
            <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
              还没有密钥。
            </span>
          ) : (
            list.map((c) => (
              <div
                key={c.id}
                className="flex items-center justify-between gap-2 rounded-[8px] p-2"
                style={{
                  background: "var(--surface-control)",
                  border: "0.5px solid var(--border-subtle)",
                }}
              >
                <div className="min-w-0">
                  <div className="text-[13px] leading-[18px]">
                    {scopeName(c.scope, c.scope_id)}
                    <span
                      className="ml-2 text-[12px] leading-[16px]"
                      style={{ color: "var(--text-tertiary)" }}
                    >
                      {SCOPE_LABEL[c.scope]}
                    </span>
                  </div>
                  <div
                    className="text-[12px] leading-[16px]"
                    style={{ color: "var(--text-tertiary)", fontFamily: "var(--font-mono)" }}
                  >
                    {c.masked} · 更新于 {formatTime(c.updated_at)}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {/* <GhostButton onClick={() => void test(c)} disabled={busy}>
                    <span className="flex items-center gap-1">
                      <ShieldCheck size={14} aria-hidden />
                      校验
                    </span>
                  </GhostButton> */}

                  {confirmDeleteId === c.id ? (
                    <>
                      <PrimaryButton onClick={() => void remove(c.id)} disabled={busy}>
                        确认删除
                      </PrimaryButton>
                      <GhostButton onClick={() => setConfirmDeleteId(null)} disabled={busy}>
                        取消
                      </GhostButton>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(c.id)}
                      disabled={busy}
                      aria-label={`删除 ${scopeName(c.scope, c.scope_id)} 的密钥`}
                      className="flex h-[32px] w-[32px] items-center justify-center rounded-[8px]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      <Trash2 size={15} aria-hidden />
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <Notice tone="info">
        供应商密钥供该供应商下所有模型共用，模型级密钥用于覆盖（例如某个模型走另一家中转）。
      </Notice>

      {error && <Notice tone="danger">{error}</Notice>}
      {message && <Notice tone={message.tone}>{message.text}</Notice>}

      {renderGroup(
        "供应商密钥",
        "该供应商下所有模型默认共用；只需填这一把就能用内置模型。",
        providers,
      )}
      {renderGroup(
        "模型级覆盖密钥",
        "只对单个模型生效，优先于供应商密钥。",
        models,
      )}

      <Card title="安全说明">
        <ul
          className="flex flex-col gap-1 text-[12px] leading-[16px]"
          style={{ color: "var(--text-secondary)" }}
        >
          <li>· 密钥以 AES-256-GCM 加密后存于本地数据库。</li>
          <li>· 密钥永不下发前端：本页只显示掩码与存在性。</li>
          <li>· 删除为硬删除，密文立即从数据库擦除。</li>
        </ul>
      </Card>
    </div>
  );
}
