import { useState } from "react";
import { findKey, useCredentialsStore } from "../../../store/credentials";
import { GhostButton, PrimaryButton, inputStyle } from "../shared";
import type { CredentialScope } from "../../../lib/ipc";

interface Props {
  scope: CredentialScope;
  scopeId: string;
  label: string;
  hint?: string;
}

/**
 * 作用域密钥编辑器：供应商级或模型级。
 * 前端只显示掩码与存在性；明文提交后立即加密落 SQLite，不回显。
 */
export function KeyEditor({ scope, scopeId, label, hint }: Props) {
  const items = useCredentialsStore((s) => s.items);
  const setKey = useCredentialsStore((s) => s.setKey);
  const deleteKey = useCredentialsStore((s) => s.deleteKey);
  const existing = findKey(items, scope, scopeId);

  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string } | null>(
    null,
  );
  const [confirmDelete, setConfirmDelete] = useState(false);

  async function save() {
    setBusy(true);
    setMessage(null);
    const err = await setKey(scope, scopeId, value);
    setBusy(false);
    if (err) {
      setMessage({ tone: "danger", text: err });
      return;
    }
    setValue("");
    setMessage({ tone: "success", text: "已加密保存" });
  }

  async function remove() {
    if (!existing) return;
    setBusy(true);
    setMessage(null);
    const err = await deleteKey(existing.id);
    setBusy(false);
    setConfirmDelete(false);
    setMessage(err ? { tone: "danger", text: err } : { tone: "success", text: "已删除" });
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] leading-[18px]">{label}</span>
        <span
          className="text-[12px] leading-[16px]"
          style={{
            color: existing ? "var(--status-success)" : "var(--text-tertiary)",
            fontFamily: existing ? "var(--font-mono)" : undefined,
          }}
        >
          {existing ? `已配置 · ${existing.masked}` : "未配置"}
        </span>
      </div>

      <div className="flex items-center gap-1.5">
        <input
          type="password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={existing ? "输入新密钥以覆盖" : "粘贴密钥"}
          autoComplete="off"
          spellCheck={false}
          aria-label={label}
          className="min-w-0 flex-1 rounded-[8px] px-2.5 text-[13px] leading-[18px]"
          style={{ ...inputStyle, fontFamily: "var(--font-mono)" }}
        />
        <PrimaryButton onClick={() => void save()} disabled={busy || !value.trim()}>
          保存
        </PrimaryButton>
        {existing &&
          (confirmDelete ? (
            <>
              <PrimaryButton onClick={() => void remove()} disabled={busy}>
                确认删除
              </PrimaryButton>
              <GhostButton onClick={() => setConfirmDelete(false)} disabled={busy}>
                取消
              </GhostButton>
            </>
          ) : (
            <GhostButton onClick={() => setConfirmDelete(true)} disabled={busy}>
              删除
            </GhostButton>
          ))}
      </div>

      {hint && (
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          {hint}
        </span>
      )}
      {message && (
        <span
          className="text-[12px] leading-[16px]"
          style={{
            color: message.tone === "success" ? "var(--status-success)" : "var(--status-danger)",
          }}
        >
          {message.text}
        </span>
      )}
    </div>
  );
}
