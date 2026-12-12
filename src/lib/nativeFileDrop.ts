/**
 * 桌面端「从文件管理器拖入文件」的前端接入。
 *
 * 为什么需要它：Tauri 默认在**原生层**接管文件拖放（wry 在 macOS 上覆写 `draggingEntered` /
 * `performDragOperation`，装了 handler 就不调用 super），WebView 收不到 DOM 的 drag / drop 事件，
 * 只会发出 `tauri://drag-enter / drag-over / drag-drop / drag-leave` 事件并给出**文件路径**。
 * 所以：
 * - 桌面模式（`isDesktop()`）走这里的原生事件 + 按路径读字节；
 * - web 模式没有这层拦截，组件里的 DOM `onDrop` 照常工作。
 * 两条路互斥，不会重复导入。
 */
import { useEffect, useRef } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { ipc, isDesktop } from "./ipc";
import { base64ToBytes } from "./assets";

export interface NativeDropPoint {
  x: number;
  y: number;
}

interface NativeDropPayload {
  paths?: string[];
  position?: { x: number; y: number };
}

export interface NativeFileDropHandlers {
  /** 拖着文件进入窗口 */
  onEnter?: (paths: string[], point: NativeDropPoint) => void;
  /** 在窗口内移动 */
  onOver?: (point: NativeDropPoint) => void;
  /** 拖离窗口 / 取消 */
  onLeave?: () => void;
  /** 松手：paths 是文件路径 */
  onDrop?: (paths: string[], point: NativeDropPoint) => void;
}

/**
 * 原生拖放坐标 → 页面 CSS 坐标。
 * macOS 上 wry 给的是**逻辑点**（已是 CSS 像素），Windows 上给的是物理像素；
 * 这里用「是否超出视口」判断，超出就按 devicePixelRatio 折算，最后夹在视口内。
 */
export function toCssPoint(position?: { x: number; y: number }): NativeDropPoint {
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (!position) return { x: w / 2, y: h / 2 };
  let { x, y } = position;
  const dpr = window.devicePixelRatio || 1;
  const outside = x > w + 4 || y > h + 4 || x < -4 || y < -4;
  if (outside && dpr > 1) {
    x /= dpr;
    y /= dpr;
  }
  return {
    x: Math.min(Math.max(x, 0), w),
    y: Math.min(Math.max(y, 0), h),
  };
}

/** 监听 Tauri 原生文件拖放事件；web 模式下什么都不做（各组件自己的 DOM 拖放照常工作） */
export function useNativeFileDrop(handlers: NativeFileDropHandlers): void {
  const ref = useRef(handlers);
  ref.current = handlers;

  useEffect(() => {
    if (!isDesktop()) return;

    let disposed = false;
    const unlisteners: UnlistenFn[] = [];

    const on = <T,>(event: string, fn: (payload: T) => void) => {
      listen<T>(event, (e) => {
        if (!disposed) fn(e.payload);
      })
        .then((un) => {
          if (disposed) un();
          else unlisteners.push(un);
        })
        .catch((e) => {
          // 监听失败必须留痕：否则拖放会「完全没有反应」，无从排查
          console.warn(`[drop] 监听 ${event} 失败：`, e instanceof Error ? e.message : String(e));
        });
    };

    on<NativeDropPayload>("tauri://drag-enter", (p) =>
      ref.current.onEnter?.(p.paths ?? [], toCssPoint(p.position)),
    );
    on<NativeDropPayload>("tauri://drag-over", (p) => ref.current.onOver?.(toCssPoint(p.position)));
    on<NativeDropPayload>("tauri://drag-leave", () => ref.current.onLeave?.());
    on<NativeDropPayload>("tauri://drag-drop", (p) =>
      ref.current.onDrop?.(p.paths ?? [], toCssPoint(p.position)),
    );

    return () => {
      disposed = true;
      for (const un of unlisteners) un();
      unlisteners.length = 0;
    };
  }, []);
}

export interface LocalImages {
  files: File[];
  /** 被跳过的条目数（非图片 / 目录 / 不存在 / 超限 / 读失败） */
  skipped: number;
  /** 可读的失败原因 */
  errors: string[];
}

/** 按路径读取拖进来的本地图片（只读图片；其余跳过并计数） */
export async function readLocalImages(paths: string[]): Promise<LocalImages> {
  if (!isDesktop()) throw new Error("非桌面环境：无法按路径读取本地文件");
  if (paths.length === 0) return { files: [], skipped: 0, errors: [] };
  const result = await ipc.localImagesRead(paths);
  const files = result.files.map((f) => {
    // 复制成新的 Uint8Array（ArrayBuffer 视图），才能作为 BlobPart 塞进 File
    const bytes = new Uint8Array(base64ToBytes(f.bytes_base64));
    return new File([bytes], f.name, { type: f.mime });
  });
  return { files, skipped: result.skipped, errors: result.errors };
}
