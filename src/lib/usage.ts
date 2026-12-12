/**
 * 用量记录的参数组装（纯函数，不依赖 Tauri，便于验证脚本测试）。
 *
 * 背景：`usage_add` 命令的每个字段都是必填的，而图像调用只带 `images`、语言调用只带
 * token 数——缺字段时 Tauri 会直接拒绝整个调用，调用方又把错误静默吞掉，
 * 结果就是「设置 → 用量」永远没有数据。这里统一补齐默认值，保证任何调用都能落库。
 */

export interface UsageRecordInput {
  kind: "image" | "llm";
  providerId: string;
  modelId: string;
  toolId: string;
  images?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** 语言模型：命中提示缓存读取的 token 数 */
  cacheReadTokens?: number;
  /** 语言模型：写入提示缓存的 token 数 */
  cacheWriteTokens?: number;
  costCny?: number;
  note?: string;
  /** 这次请求实际发出的提示词（用量页每行后面的「详情」里看） */
  prompt?: string;
}

function int(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function money(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** 组装成 `usage_add` 的完整参数（字段名用 Tauri 期望的 camelCase） */
export function usagePayload(record: UsageRecordInput): Record<string, unknown> {
  return {
    kind: record.kind,
    providerId: record.providerId,
    modelId: record.modelId,
    toolId: record.toolId,
    images: int(record.images),
    inputTokens: int(record.inputTokens),
    outputTokens: int(record.outputTokens),
    cacheReadTokens: int(record.cacheReadTokens),
    cacheWriteTokens: int(record.cacheWriteTokens),
    costCny: money(record.costCny),
    note: record.note ?? "",
    prompt: record.prompt ?? "",
  };
}
