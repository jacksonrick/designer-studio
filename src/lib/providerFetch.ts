/**
 * 供应商出网桥接：把 `fetch` 请求交给 Rust 侧发出。
 *
 * 为什么需要它：
 * - pi-ai 与图像适配器都以 `fetch` 形式发请求；
 * - 密钥必须在 Rust 侧（前端只拿掩码），所以请求不能走浏览器 `fetch`；
 * - Rust 侧统一处理超时与重试（代理沿用系统设置），并剥离前端鉴权头后注入真实密钥。
 *
 * 因此这里给 JS 侧一个「假的 fetch」：签名与浏览器一致，底层走 IPC。
 *
 * 两种模式：
 * - 默认（`stream: false`）：Rust 整包返回后再交给调用方；
 * - `stream: true`：Rust 拿到响应头就返回，body 通过事件分块推送，
 *   这里把事件转成 `ReadableStream` 交给调用方（LLM 的 SSE 增量输出走这条）。
 */

import { listen } from "@tauri-apps/api/event";
import {
  ipc,
  NET_STREAM_CHUNK_EVENT,
  NET_STREAM_END_EVENT,
  type NetAuthStyle,
  type NetErrorPayload,
  type NetRequest,
  type NetStreamChunk,
  type NetStreamEnd,
} from "./ipc";

export interface ProviderFetchOptions {
  providerId: string;
  /** 传模型 id 时优先使用模型级密钥 */
  modelId?: string;
  /** 密钥注入方式；缺省 bearer */
  auth?: NetAuthStyle;
  /** 走流式（body 分块推送）；默认整包 */
  stream?: boolean;
  /**
   * 这次请求的超时（毫秒）；不传沿用网络设置里的值。
   * 图像生成传更长的值（4K / 多参考一张可能要几分钟）。
   */
  timeoutMs?: number;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** 无响应体的状态码（Response 构造时不允许带 body） */
const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

async function toNetRequest(req: Request, timeoutMs: number | undefined): Promise<NetRequest> {
  const headers: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    headers[key] = value;
  });

  const request: NetRequest = { url: req.url, method: req.method, headers };
  if (timeoutMs && timeoutMs > 0) request.timeout_ms = Math.round(timeoutMs);
  if (req.method !== "GET" && req.method !== "HEAD") {
    const buf = new Uint8Array(await req.arrayBuffer());
    if (buf.byteLength > 0) request.body_base64 = toBase64(buf);
  }
  return request;
}

/**
 * 让 IPC 调用能被 abort「提前结束」（Rust 侧的请求仍会跑完，服务端该算的还是算了）。
 *
 * 目的只有一个：用户点「停止」/ 切走项目后，前端**立刻**脱离等待、把界面还给用户，
 * 而不是死死挂在一个几分钟才回来的 invoke 上。
 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(new DOMException("已取消", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      // 结果已经没有意义了：吞掉后到的成功 / 失败，避免未捕获拒绝
      void promise.catch(() => undefined);
      reject(new DOMException("已取消", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** 流式：把 Rust 侧的分块事件转成 ReadableStream */
async function streamingFetch(
  providerId: string,
  modelId: string | null,
  auth: NetAuthStyle,
  request: NetRequest,
  signal: AbortSignal | undefined,
): Promise<Response> {
  // id 由前端生成：先注册监听，再发起请求，保证不丢块
  const id = `stream_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let ended = false;
  /** 早于 controller 就绪到达的分块先排队 */
  const pending: Uint8Array[] = [];
  let streamError: string | null = null;
  /** 已经给 controller 收尾（close / error）过：之后再来的分块一律丢掉 */
  let settled = false;

  const settle = (error: string | null) => {
    if (settled) return;
    settled = true;
    ended = true;
    streamError = error;
    if (!controllerRef) return; // 还没就绪：start() 里会按 ended / streamError 收尾
    try {
      if (error) controllerRef.error(new Error(error));
      else controllerRef.close();
    } catch {
      // controller 已经被取消 / 关闭：忽略
    }
  };

  const push = (bytes: Uint8Array) => {
    if (ended) return;
    if (!controllerRef) {
      pending.push(bytes);
      return;
    }
    try {
      controllerRef.enqueue(bytes);
    } catch {
      // 读端已经不要了（取消 / 关闭）：停掉后续写入
      ended = true;
    }
  };

  const unlistenChunk = await listen<NetStreamChunk>(NET_STREAM_CHUNK_EVENT, (event) => {
    if (event.payload.id !== id) return;
    push(fromBase64(event.payload.data_base64));
  });
  const unlistenEnd = await listen<NetStreamEnd>(NET_STREAM_END_EVENT, (event) => {
    if (event.payload.id !== id) return;
    settle(event.payload.ok ? null : (event.payload.error ?? "流式响应中断"));
  });

  const cleanup = () => {
    void unlistenChunk();
    void unlistenEnd();
  };

  let head;
  try {
    head = await ipc.netStreamStart({ id, providerId, modelId, auth, request });
  } catch (e) {
    cleanup();
    throw e;
  }

  if (signal) {
    if (signal.aborted) {
      cleanup();
      void ipc.netStreamCancel(id).catch(() => undefined);
      throw new DOMException("已取消", "AbortError");
    }
    signal.addEventListener(
      "abort",
      () => {
        void ipc.netStreamCancel(id).catch(() => undefined);
        /**
         * abort 时必须**先把流的收尾做掉**再摘监听。
         * 原来只 `cleanup()`：Rust 侧的 end 事件再没人接，ReadableStream 既不 close 也不 error，
         * 调用方的 `for await` 会一直挂着（取消之后卡死）。
         */
        settle("已取消");
        cleanup();
      },
      { once: true },
    );
  }

  if (NULL_BODY_STATUS.has(head.status)) {
    settle(null);
    cleanup();
    return new Response(null, { status: head.status, headers: head.headers });
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      for (const chunk of pending) controller.enqueue(chunk);
      pending.length = 0;
      if (ended) {
        if (streamError) controller.error(new Error(streamError));
        else controller.close();
      }
    },
    cancel() {
      settle(null);
      cleanup();
      void ipc.netStreamCancel(id).catch(() => undefined);
    },
  });

  return new Response(body, { status: head.status, headers: head.headers });
}

export function createProviderFetch(options: ProviderFetchOptions): typeof globalThis.fetch {
  const { providerId, modelId, auth = "bearer", stream = false, timeoutMs } = options;

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input as RequestInfo, init);
    const request = await toNetRequest(req, timeoutMs);
    const signal = init?.signal ?? req.signal ?? undefined;

    if (stream) {
      return streamingFetch(providerId, modelId ?? null, auth, request, signal);
    }

    const res = await raceAbort(ipc.netFetch(providerId, modelId ?? null, auth, request), signal);

    if (NULL_BODY_STATUS.has(res.status)) {
      return new Response(null, { status: res.status, headers: res.headers });
    }

    // 复制到独立的 ArrayBuffer 再交给 Response：TS 6 下 Uint8Array<ArrayBufferLike>
    // 不能直接作为 BodyInit，ArrayBuffer 可以，且避免额外类型断言。
    const bytes = fromBase64(res.body_base64);
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    return new Response(buffer, { status: res.status, headers: res.headers });
  };
}

/** 判断异常是不是「用户主动取消」引起的（AbortSignal / DOMException AbortError） */
export function isAbortError(e: unknown): boolean {
  if (!e) return false;
  if (typeof DOMException !== "undefined" && e instanceof DOMException) {
    return e.name === "AbortError";
  }
  return (e as { name?: unknown }).name === "AbortError";
}

/** 把 Rust 侧的结构化出网错误转成可读文案 */
export function describeNetError(e: unknown): string {
  const payload = e as Partial<NetErrorPayload> | undefined;
  const kind = payload?.kind;
  const detail = payload?.message;

  switch (kind) {
    case "timeout":
      return "请求超时：检查网络与系统代理，或到「设置 → 通用 → 网络设置」调大超时";
    case "network":
      return `网络不可达：${detail ?? "检查网络、系统代理或 baseUrl"}`;
    case "key":
      return `密钥不可用：${detail ?? "请重新配置密钥"}`;
    case "invalid-request":
      return `请求不合法：${detail ?? ""}`;
    case "internal":
      return `内部错误：${detail ?? ""}`;
    default:
      return e instanceof Error ? e.message : String(e);
  }
}
