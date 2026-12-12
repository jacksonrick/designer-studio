import { Fragment, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { ipc, isDesktop, type UsageRecord } from "../../lib/ipc";
import { formatCny } from "../../lib/util";
import { getImageModel, getLlmModel, providerLabel } from "../../models/catalog";
import { hasLlmPrice, hasPrice } from "../../models/pricing";
import { useCatalogStore } from "../../store/catalog";
import { Card, Notice, inputStyle } from "./shared";

/** 每页条数（默认 20） */
const PAGE_SIZE = 20;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `yyyy-mm-dd` → 当天 00:00 的毫秒时间戳（本地时区）；非法输入返回 undefined */
function startOfDay(date: string): number | undefined {
  const m = DATE_RE.exec(date);
  if (!m) return undefined;
  const ts = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  return Number.isFinite(ts) ? ts : undefined;
}

/** `yyyy-mm-dd` → 次日 00:00 的毫秒时间戳（区间右开：结束日期当天整天都算） */
function endOfDayExclusive(date: string): number | undefined {
  const m = DATE_RE.exec(date);
  if (!m) return undefined;
  const ts = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1).getTime();
  return Number.isFinite(ts) ? ts : undefined;
}

function kindLabel(kind: string): string {
  if (kind === "image") return "图像";
  if (kind === "llm") return "语言";
  return kind;
}

/** 模型显示名（catalog 里没有就退回 id） */
function modelLabel(kind: string, modelId: string): string {
  if (kind === "llm") return getLlmModel(modelId)?.displayName ?? modelId;
  return getImageModel(modelId)?.displayName ?? modelId;
}

/** 该模型是否内置了单价；没有就不能给出数字，只能标「未内置单价」 */
function priceKnown(kind: string, modelId: string): boolean {
  if (kind === "llm") {
    const spec = getLlmModel(modelId);
    return spec ? hasLlmPrice(spec) : false;
  }
  const spec = getImageModel(modelId);
  if (!spec) return false;
  return spec.kind === "local" || hasPrice(spec.pricing.estimateUsd);
}

function num(n: number): string {
  return n.toLocaleString("zh-CN");
}

function timeLabel(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", { hour12: false });
}

/** 「刷新」按钮（数据只在打开 / 筛选变化 / 翻页 / 点击时读取） */
function RefreshButton({ onClick, busy }: { onClick: () => void; busy: boolean }) {
  return (
    <button
      type="button"
      data-role="usage-refresh"
      onClick={onClick}
      disabled={busy}
      className="h-[32px] rounded-[8px] px-2.5 text-[12px] leading-[16px] disabled:opacity-40"
      style={{
        background: "var(--surface-control)",
        border: "0.5px solid var(--border-strong)",
        color: "var(--text-secondary)",
      }}
    >
      {busy ? "读取中…" : "刷新"}
    </button>
  );
}

/** 分页按钮（与筛选区的按钮同高） */
function PageButton({
  label,
  onClick,
  disabled,
  role,
}: {
  label: string;
  onClick: () => void;
  disabled: boolean;
  role: string;
}) {
  return (
    <button
      type="button"
      data-role={role}
      onClick={onClick}
      disabled={disabled}
      className="h-[32px] rounded-[8px] px-2.5 text-[12px] leading-[16px] disabled:opacity-40"
      style={{
        border: "0.5px solid var(--border-strong)",
        color: "var(--text-primary)",
      }}
    >
      {label}
    </button>
  );
}

const cellBase = "px-2 py-1.5 text-[12px] leading-[16px] whitespace-nowrap";
const headBase =
  "px-2 py-1.5 text-left text-[12px] leading-[16px] font-medium whitespace-nowrap";
const numCell = `${cellBase} text-right tabular-nums`;

/**
 * 单条用量记录的「请求详情」：主要是**这次请求实际发出的提示词**（2026-12-08 用户要求）。
 *
 * 提示词是调用时原样落库的（图像取 preflight 之后的提示词，语言取发出去的用户提示词）；
 * 这个功能之前产生的旧记录没有提示词，如实说明而不是留空。
 */
function UsageDetailDialog({ record, onClose }: { record: UsageRecord; onClose: () => void }) {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const prompt = record.prompt?.trim() ?? "";
  const meta: [string, string][] = [
    ["记录时间", timeLabel(record.ts)],
    ["类型", kindLabel(record.kind)],
    ["供应商", providerLabel(record.provider_id)],
    ["模型", `${modelLabel(record.kind, record.model_id)}（${record.model_id}）`],
    ["工具", record.tool_id || "—"],
    [
      "Tokens",
      `输入 ${num(record.input_tokens)} · 输出 ${num(record.output_tokens)} · 缓存读 ${num(record.cache_read_tokens)}`,
    ],
    ["预估价格", priceKnown(record.kind, record.model_id) ? formatCny(record.cost_cny) : "未内置单价"],
  ];
  if (record.note) meta.push(["备注", record.note]);

  return createPortal(
    <div
      data-role="usage-detail"
      className="fixed inset-0 z-[90] flex items-center justify-center p-6"
      style={{ background: "var(--scrim)" }}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="flex max-h-[80vh] w-[min(720px,90vw)] flex-col overflow-hidden rounded-[12px]"
        style={{
          background: "var(--surface-raised)",
          border: "0.5px solid var(--border-subtle)",
          color: "var(--text-primary)",
        }}
      >
        <div
          className="flex items-center justify-between gap-2 px-4 py-3"
          style={{ borderBottom: "0.5px solid var(--border-subtle)" }}
        >
          <span className="text-[13px] leading-[18px] font-medium">请求详情</span>
          <button
            type="button"
            aria-label="关闭"
            data-role="usage-detail-close"
            onClick={onClose}
            className="flex h-[28px] w-[28px] items-center justify-center rounded-[8px]"
            style={{ background: "var(--surface-control)" }}
          >
            <X size={15} aria-hidden />
          </button>
        </div>

        <div className="flex flex-col gap-3 overflow-auto px-4 py-3">
          <dl className="grid grid-cols-[72px_1fr] gap-x-3 gap-y-1 text-[12px] leading-[16px]">
            {meta.map(([label, value]) => (
              <Fragment key={label}>
                <dt style={{ color: "var(--text-tertiary)" }}>{label}</dt>
                <dd className="break-words">{value}</dd>
              </Fragment>
            ))}
          </dl>

          <div className="flex flex-col gap-1">
            <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
              请求提示词
            </span>
            {prompt ? (
              <pre
                data-role="usage-detail-prompt"
                className="max-h-[40vh] overflow-auto rounded-[8px] px-3 py-2 text-[12px] leading-[18px] whitespace-pre-wrap break-words select-text"
                style={{
                  background: "var(--surface-control)",
                  fontFamily: "var(--font-mono)",
                }}
              >
                {prompt}
              </pre>
            ) : (
              <Notice tone="info">
                这条记录没有保存提示词。
              </Notice>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * 用量表格：时间 / 类型 / 供应商 / 模型 / 输入 / 输出 / 缓存读 / 预估价格 + 每行一个「详情」按钮。
 *
 * **不展示「图片张数」**（2026-12-08 用户要求）：我们每次请求都是 1 张（多张是并发发多个请求），
 * 张数没有信息量，图层文字分离还会把「底图 + N 个图层」算成 N 张。图像按「一次请求 = 1 张」计价。
 */
function UsageTable() {
  const [rows, setRows] = useState<UsageRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [firstLoad, setFirstLoad] = useState(true);
  const [querying, setQuerying] = useState(false);
  const [tick, setTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [keyword, setKeyword] = useState("");
  const [kind, setKind] = useState("");
  /** 点「详情」后展示请求提示词的那条记录（null = 不展示） */
  const [detail, setDetail] = useState<UsageRecord | null>(null);

  // 生效 catalog 变化时重渲染：供应商 / 模型显示名与「未内置单价」都跟着 catalog 走
  useCatalogStore((s) => s.effective);

  const startTs = startOfDay(from);
  const endTs = endOfDayExclusive(to);
  const trimmed = keyword.trim();
  const filtered = from !== "" || to !== "" || trimmed !== "" || kind !== "";
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  useEffect(() => {
    if (!isDesktop()) {
      setFirstLoad(false);
      return;
    }
    let cancelled = false;
    setQuerying(true);
    const query = {
      startTs,
      endTs,
      keyword: trimmed || undefined,
      kind: kind || undefined,
    };
    void Promise.all([
      ipc.usageList({ ...query, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }),
      ipc.usageCount(query),
    ])
      .then(([list, count]) => {
        if (cancelled) return;
        setRows(list);
        setTotal(count);
        setError(null);
        // 记录变少导致当前页越界时回到最后一页
        const lastPage = Math.max(1, Math.ceil(count / PAGE_SIZE));
        if (page > lastPage) setPage(lastPage);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) {
          setFirstLoad(false);
          setQuerying(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [tick, startTs, endTs, trimmed, kind, page]);

  /** 筛选条件变化后回到第一页（否则可能停在超出范围的空页） */
  function applyFilter(change: () => void) {
    setPage(1);
    change();
  }

  /** 手动刷新：统计页打开期间新增的调用，点一下就能看到，不必来回切标签 */
  function refresh() {
    setTick((t) => t + 1);
  }

  function reset() {
    setPage(1);
    setFrom("");
    setTo("");
    setKeyword("");
    setKind("");
  }

  const filters = (
    <div className="flex flex-wrap items-end gap-2">
      <label className="flex flex-col gap-1">
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          起始日期
        </span>
        <input
          type="date"
          data-role="usage-from"
          value={from}
          max={to || undefined}
          onChange={(e) => applyFilter(() => setFrom(e.target.value))}
          className="px-2"
          style={inputStyle}
        />
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          结束日期
        </span>
        <input
          type="date"
          data-role="usage-to"
          value={to}
          min={from || undefined}
          onChange={(e) => applyFilter(() => setTo(e.target.value))}
          className="px-2"
          style={inputStyle}
        />
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          类型
        </span>
        <select
          data-role="usage-kind"
          value={kind}
          onChange={(e) => applyFilter(() => setKind(e.target.value))}
          className="px-2"
          style={inputStyle}
        >
          <option value="">全部</option>
          <option value="image">图像</option>
          <option value="llm">语言</option>
        </select>
      </label>
      <label className="flex min-w-[180px] flex-1 flex-col gap-1">
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          模型名 / 供应商
        </span>
        <input
          type="search"
          data-role="usage-keyword"
          placeholder="搜索模型名或供应商"
          value={keyword}
          onChange={(e) => applyFilter(() => setKeyword(e.target.value))}
          className="px-2"
          style={inputStyle}
        />
      </label>
      {filtered && (
        <button
          type="button"
          data-role="usage-reset"
          onClick={reset}
          className="h-[32px] rounded-[8px] px-2.5 text-[12px] leading-[16px]"
          style={{ border: "0.5px solid var(--border-strong)", color: "var(--text-primary)" }}
        >
          重置
        </button>
      )}
      <RefreshButton onClick={refresh} busy={querying} />
    </div>
  );

  if (firstLoad) {
    return (
      <div className="flex flex-col gap-3">
        {filters}
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          读取中…
        </span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col gap-3">
        {filters}
        <Notice tone="danger">读取用量失败：{error}</Notice>
      </div>
    );
  }

  if (total === 0) {
    return (
      <div className="flex flex-col gap-3">
        {filters}
        <Notice tone="info">
          {filtered
            ? "没有符合筛选条件的记录。"
            : "还没有用量记录。真实调用一次图像模型或语言模型后，这里会按时间列出每次调用的模型、token 与按内置参考单价算出的预估费用。"}
        </Notice>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {filters}

      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          共 {num(total)} 条{filtered ? "（已筛选）" : ""}
        </span>
      </div>

      <div className="overflow-auto rounded-[8px]" style={{ border: "0.5px solid var(--border-subtle)" }}>
        <table className="w-full border-collapse" data-role="usage-table">
          <thead>
            <tr style={{ background: "var(--surface-control)", color: "var(--text-tertiary)" }}>
              <th className={headBase}>记录时间</th>
              <th className={headBase}>类型</th>
              <th className={headBase}>供应商</th>
              <th className={headBase}>模型</th>
              <th className={`${headBase} text-right`}>输入Tokens</th>
              <th className={`${headBase} text-right`}>输出Tokens</th>
              <th className={`${headBase} text-right`}>缓存读</th>
              <th className={`${headBase} text-right`}>预估价格</th>
              <th className={`${headBase} text-right`}>提示词</th>
            </tr>
          </thead>
          <tbody data-role="usage-rows">
            {rows.map((r) => (
              <tr
                key={r.id}
                style={{ borderTop: "0.5px solid var(--border-subtle)" }}
                title={r.note || undefined}
              >
                <td className={cellBase} style={{ color: "var(--text-secondary)" }}>
                  {timeLabel(r.ts)}
                </td>
                <td className={cellBase}>{kindLabel(r.kind)}</td>
                <td className={cellBase}>{providerLabel(r.provider_id)}</td>
                <td className={`${cellBase} max-w-[220px]`}>
                  <div className="truncate">{modelLabel(r.kind, r.model_id)}</div>
                  <div
                    className="truncate text-[11px] leading-[14px]"
                    style={{ color: "var(--text-tertiary)", fontFamily: "var(--font-mono)" }}
                  >
                    {r.model_id}
                  </div>
                </td>
                <td className={numCell}>{r.input_tokens > 0 ? num(r.input_tokens) : "—"}</td>
                <td className={numCell}>{r.output_tokens > 0 ? num(r.output_tokens) : "—"}</td>
                <td className={numCell}>{r.cache_read_tokens > 0 ? num(r.cache_read_tokens) : "—"}</td>
                <td className={numCell}>
                  {priceKnown(r.kind, r.model_id) ? (
                    formatCny(r.cost_cny)
                  ) : (
                    <span style={{ color: "var(--text-tertiary)" }}>未内置单价</span>
                  )}
                </td>
                <td className={`${cellBase} text-right`}>
                  <button
                    type="button"
                    data-role="usage-detail-open"
                    onClick={() => setDetail(r)}
                    className="h-[24px] rounded-[6px] px-2 text-[12px] leading-[16px]"
                    style={{
                      border: "0.5px solid var(--border-strong)",
                      color: "var(--text-primary)",
                    }}
                  >
                    详情
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-between gap-2" data-role="usage-pagination">
        <span className="text-[12px] leading-[16px]" style={{ color: "var(--text-tertiary)" }}>
          第 {page} / {totalPages} 页 · 每页 {PAGE_SIZE} 条
        </span>
        <div className="flex items-center gap-2">
          <PageButton
            role="usage-prev"
            label="上一页"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
          />
          <PageButton
            role="usage-next"
            label="下一页"
            disabled={page >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
          />
        </div>
      </div>

      {detail && <UsageDetailDialog record={detail} onClose={() => setDetail(null)} />}
    </div>
  );
}

/**
 * 用量：明细表格 + 按时间 / 类型 / 模型名筛选 + 分页（每页 20 条）。
 * 单价是 catalog 里的内置参考价（图像「元 / 张」，语言「元 / 百万输入 / 输出 token」），
 * 由软件维护，用户不需要（也不能）在这里设置；缓存 token 只展示，不计入预估。
 * **图像按「一次请求 = 1 张」计价**（每次请求都是 1 张，多张是并发发多个请求），所以不展示张数。
 */
export function UsageSection() {
  return (
    <Card
      title="用量统计"
      desc="每次真实调用一行：记录时间、模型类型（图像 / 语言）、供应商与模型、输入 / 输出 / 缓存 token、按内置参考单价算出的预估费用（图像按「一次请求 1 张」计价、不展示张数；语言「元 / 百万输入 / 输出 token」；不区分档位，缓存 token 不计入预估）。实际账单以供应商为准。"
    >
      <UsageTable />
    </Card>
  );
}
