/**
 * 关窗前把没落盘的内容写完。
 *
 * 自动保存是 800ms 防抖，`beforeunload` 里做异步保存来不及（WebView 立刻就销毁了），
 * 所以走 Tauri 的 `onCloseRequested`：先 `preventDefault`，保存完再真正关窗。
 *
 * 四条底线：
 * - 只有真的「改过没落盘」才拦（`hasPendingSave()`），没改动直接关；
 * - 保存失败 / 超时也放行 —— 不能把用户锁死在「关不掉的窗口」里（错误已写进 `project.error`）；
 * - 关窗动作本身被拒（权限、平台限制）不抛未捕获异常；
 * - **关窗一定关得掉**：`close()` 被 ACL 拒绝时退到 `destroy()` 强关。
 *   （`core:window:allow-close` / `core:window:allow-destroy` 两个权限在
 *   `src-tauri/capabilities/default.json` 里显式声明 —— `core:default` 不包含它们，
 *   漏掉就会出现「点了关闭没反应、窗口关不掉」。）
 */

import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isDesktop } from "../lib/ipc";
import { hasPendingSave, useProjectStore } from "../store/projects";

/** 关窗时最多等这么久：磁盘卡住也不能让窗口关不掉 */
const CLOSE_SAVE_TIMEOUT_MS = 8_000;

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function useSaveOnClose(): void {
  useEffect(() => {
    if (!isDesktop()) return;

    let unlisten: (() => void) | null = null;
    let disposed = false;
    /** 保存完主动关窗会再次触发本回调：标记后直接放行（不 preventDefault） */
    let closing = false;
    /** 保存进行中用户又点了关闭：继续拦住窗口，别叠第二次保存 */
    let inFlight = false;

    void (async () => {
      try {
        const win = getCurrentWindow();
        const off = await win.onCloseRequested(async (event) => {
          if (closing) return;
          if (!useProjectStore.getState().currentId) return;
          if (inFlight) {
            // 上一次保存还没结束：继续拦着窗口，等它走完统一定夺
            event.preventDefault();
            return;
          }
          if (!hasPendingSave()) return;

          event.preventDefault();
          inFlight = true;
          const saved = await Promise.race([
            useProjectStore.getState().saveNow(),
            new Promise<boolean>((resolve) => {
              setTimeout(() => resolve(false), CLOSE_SAVE_TIMEOUT_MS);
            }),
          ]);
          inFlight = false;
          if (!saved) {
            console.warn("[close] 关窗前保存未完成（超时或失败），仍然关闭窗口");
          }

          closing = true;
          try {
            await win.close();
            return;
          } catch (e) {
            console.warn("[close] close() 被拒，改用 destroy() 强关：", errText(e));
          }
          try {
            await win.destroy();
          } catch (e) {
            // 两个都失败：放开标记，让用户还能再点一次 / 手动退出进程
            closing = false;
            console.error(
              "[close] 关闭窗口失败，请检查 src-tauri/capabilities/default.json 是否包含 core:window:allow-close 与 core:window:allow-destroy：",
              errText(e),
            );
          }
        });
        if (disposed) off();
        else unlisten = off;
      } catch (e) {
        // 钩子注册失败不该影响使用：退化成原来的行为（可能丢最后 0.8s 的改动）
        console.warn("[close] 注册关窗保存钩子失败：", errText(e));
      }
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}
