import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
import "./styles/theme.css";
import App from "./App";
import { bootstrapProviders } from "./providers";
import { applyTheme, useSettingsStore } from "./store/settings";
import { useCanvasStore } from "./store/canvas";
import { useCatalogStore } from "./store/catalog";
import { useCredentialsStore } from "./store/credentials";
import { ipc, isDesktop } from "./lib/ipc";

/*
 * 仅开发模式：把画布 store 挂到 `window.__canvasStore` 上，给浏览器自动化验收
 * （`scripts/browser-check.mjs`）造数据用 —— web 模式没有 Tauri IPC、写不了资产，
 * 需要一张「有图的节点」才能验收拖线菜单与连线（没有图的节点不允许连出）。
 * 生产构建里 `import.meta.env.DEV` 为 false，这段会被静态替换掉、不进包。
 * （放在 main.tsx 而不是 store 里：`pnpm verify:*` 用 `--module commonjs` 编译 src，`import.meta` 会报错。）
 */
if (import.meta.env.DEV && typeof window !== "undefined") {
  (window as unknown as { __canvasStore?: typeof useCanvasStore }).__canvasStore = useCanvasStore;
}

bootstrapProviders();
applyTheme(useSettingsStore.getState().theme);

// 启动：读取持久化设置 + 加载模型 catalog（内置默认 + 覆盖文件 + 用户自定义层）+ 密钥摘要
if (isDesktop()) {
  void ipc
    .settingAll()
    .then((values) => useSettingsStore.getState().hydrate(values))
    .catch(() => undefined);
}
void useCatalogStore.getState().load();
void useCredentialsStore.getState().load();

const container = document.getElementById("root");
if (!container) throw new Error("找不到 #root 挂载点");

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
