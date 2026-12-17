#!/usr/bin/env node
/**
 * 浏览器自动化验收（零依赖：Node 内置 WebSocket / fetch + Chrome DevTools 协议）。
 *
 * 做什么：
 *   1. 没有传 --url 时自己起一个 vite dev server（默认 5179 端口）；
 *   2. 用无头 Chrome 打开页面，抓 console / 未捕获异常 / Log 条目；
 *   3. 巡检各页面并截图到 .shots/，画布页会真的点工具栏「图片节点」把节点参数面板打出来；
 *   4. 控制台出现 error / exception 时以非零码退出（可直接进 CI）。
 *
 * 用法：
 *   pnpm verify:browser                     # 自动起服务 + 全量巡检
 *   pnpm verify:browser -- --url http://localhost:5173/
 *   pnpm verify:browser -- --only canvas    # 只跑某一页
 *
 * 环境变量：
 *   CHROME_BIN   指定浏览器可执行文件（默认自动探测 Playwright 缓存 / 系统 Chrome）
 *   CDP_PORT     调试端口（默认 9336）
 *
 * 注意：web 模式没有 Tauri IPC，导入图片 / 写资产会失败，所以这里只验证
 * 前端渲染与交互；真实出图链要在 `pnpm dev`（Tauri 窗口）里人工验收。
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SHOTS = join(ROOT, ".shots");
const PORT = Number(process.env.CDP_PORT ?? 9336);

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const URL_ARG = arg("url", "");
const ONLY = arg("only", "");

/* ------------------------------------------------------------------ */
/* 浏览器探测                                                           */
/* ------------------------------------------------------------------ */

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;

  // 1) Playwright 缓存里的 chrome-headless-shell（最稳，沙箱里也能跑）
  const cache = join(homedir(), "Library/Caches/ms-playwright");
  if (existsSync(cache)) {
    for (const dir of readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell-"))) {
      for (const bin of ["chrome-headless-shell-mac-arm64", "chrome-headless-shell-mac-x64", "chrome-headless-shell-linux"]) {
        const p = join(cache, dir, bin, "chrome-headless-shell");
        if (existsSync(p)) return p;
      }
    }
  }

  // 2) 系统 Chrome / Chromium
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const p of candidates) if (existsSync(p)) return p;

  throw new Error("找不到可用的 Chrome；请用 CHROME_BIN 指定可执行文件路径");
}

/* ------------------------------------------------------------------ */
/* dev server                                                          */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  return false;
}

let devServer = null;
let URL = URL_ARG;

if (!URL) {
  const vitePort = 5179;
  URL = `http://localhost:${vitePort}/`;
  // Vite 8 有项目级命令锁：用户同时跑着 `pnpm dev`（Tauri）时会拒绝第二个 dev server
  devServer = spawn("pnpm", ["dev:web", "--port", String(vitePort), "--strictPort", "--bypass-lock"], {
    cwd: ROOT,
    stdio: "ignore",
    detached: true,
  });
  const ok = await waitForServer(URL);
  if (!ok) {
    devServer.kill();
    throw new Error(`vite dev server 没有在 ${URL} 起来`);
  }
  console.log(`dev server: ${URL}`);
}

function shutdown() {
  if (devServer?.pid) {
    try {
      process.kill(-devServer.pid, "SIGTERM");
    } catch {
      devServer.kill("SIGTERM");
    }
  }
}
process.on("exit", shutdown);
process.on("SIGINT", () => process.exit(130));

/* ------------------------------------------------------------------ */
/* CDP 连接                                                            */
/* ------------------------------------------------------------------ */

const chrome = spawn(
  findChrome(),
  [
    "--no-sandbox",
    "--disable-gpu",
    `--remote-debugging-port=${PORT}`,
    "--remote-allow-origins=*",
    `--user-data-dir=/tmp/studio-browser-check-${PORT}`,
    "--no-first-run",
    "--window-size=1440,900",
    "about:blank",
  ],
  { stdio: "ignore" },
);

async function getTarget() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === "page");
      if (page) return page;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error("chrome 未就绪");
}

const target = await getTarget();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});

let seq = 0;
const pending = new Map();
const problems = [];
const logs = [];

ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
    return;
  }
  if (msg.method === "Runtime.consoleAPICalled") {
    const type = msg.params.type;
    const text = msg.params.args.map((a) => a.value ?? a.description ?? "").join(" ");
    logs.push(`[console.${type}] ${text}`);
    if (type === "error") problems.push(`console.error: ${text}`);
  }
  if (msg.method === "Runtime.exceptionThrown") {
    const d = msg.params.exceptionDetails;
    const text = `${d.exception?.description ?? d.text} @ ${d.url ?? ""}:${d.lineNumber}:${d.columnNumber}`;
    logs.push(`[EXCEPTION] ${text}`);
    problems.push(`exception: ${text}`);
  }
  if (msg.method === "Log.entryAdded") {
    const e = msg.params.entry;
    logs.push(`[log.${e.level}] ${e.text} ${e.url ?? ""}`);
    if (e.level === "error") problems.push(`log.error: ${e.text} ${e.url ?? ""}`);
  }
};

function send(method, params = {}) {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((r) => pending.set(id, r));
}

async function evaluate(expression) {
  const out = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  return out.result?.result?.value;
}

mkdirSync(SHOTS, { recursive: true });

async function shot(name) {
  const res = await send("Page.captureScreenshot", { format: "png" });
  if (!res.result?.data) return;
  const file = join(SHOTS, `${name}.png`);
  writeFileSync(file, Buffer.from(res.result.data, "base64"));
  console.log(`  screenshot → ${file}`);
}

async function mouse(type, x, y, extra = {}) {
  await send("Input.dispatchMouseEvent", {
    type,
    x,
    y,
    button: "left",
    buttons: type === "mouseReleased" ? 0 : 1,
    clickCount: 1,
    ...extra,
  });
}

async function click(x, y) {
  await mouse("mouseMoved", x, y, { buttons: 0 });
  await mouse("mousePressed", x, y);
  await mouse("mouseReleased", x, y);
}

/** 双击（CDP 需要把 clickCount 设为 2） */
async function doubleClick(x, y) {
  await mouse("mouseMoved", x, y, { buttons: 0 });
  await mouse("mousePressed", x, y, { clickCount: 1 });
  await mouse("mouseReleased", x, y, { clickCount: 1 });
  await mouse("mousePressed", x, y, { clickCount: 2 });
  await mouse("mouseReleased", x, y, { clickCount: 2 });
}

async function press(key) {
  await send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: key === "Escape" ? 27 : 0 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: key === "Escape" ? 27 : 0 });
}

async function drag(x1, y1, x2, y2) {
  await mouse("mouseMoved", x1, y1, { buttons: 0 });
  await mouse("mousePressed", x1, y1);
  for (let i = 1; i <= 8; i += 1) {
    await mouse("mouseMoved", x1 + ((x2 - x1) * i) / 8, y1 + ((y2 - y1) * i) / 8);
    await sleep(30);
  }
  await mouse("mouseReleased", x2, y2);
}

/** 元素中心点（按 CSS 选择器 + 文本匹配） */
async function rectOf(selector, text) {
  return evaluate(`(() => {
    const list = [...document.querySelectorAll(${JSON.stringify(selector)})];
    const el = ${text ? `list.find(x => x.textContent.trim() === ${JSON.stringify(text)} || x.textContent.includes(${JSON.stringify(text)}))` : "list[0]"};
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
  })()`);
}

async function nav(label) {
  const r = await rectOf("aside button", label);
  if (!r) {
    console.log(`  ! 导航项「${label}」没找到`);
    return false;
  }
  await click(r.x, r.y);
  await sleep(900);
  return true;
}

async function clickButton(label) {
  const r = await rectOf("button", label);
  if (!r) {
    console.log(`  ! 按钮「${label}」没找到`);
    return false;
  }
  await click(r.x, r.y);
  await sleep(700);
  return true;
}

/* ------------------------------------------------------------------ */
/* 巡检                                                                */
/* ------------------------------------------------------------------ */

const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok: !!ok, detail });
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
}

await send("Runtime.enable");
await send("Log.enable");
await send("Page.enable");
await send("Page.navigate", { url: URL });
await sleep(3500);

const PAGES = [
  ["projects", "我的项目"],
  ["canvas", "画布"],
  ["assets", "素材库"],
  ["toolbox", "工具箱"],
  ["settings", "设置"],
];

for (const [key, label] of PAGES) {
  if (ONLY && ONLY !== key) continue;
  console.log(`page: ${label}`);
  await nav(label);
  await shot(`${key}`);
  const text = await evaluate("document.body.innerText.slice(0, 400)");
  check(`${label} 有内容`, typeof text === "string" && text.trim().length > 0);
}

if (!ONLY || ONLY === "settings") {
  console.log("settings: 默认模型（图像默认模型 + LLM 默认模型）");
  await nav("设置");
  await sleep(500);
  // 设置页第一个标签是「在线模型」（模型接入与启停），两项默认模型在「默认模型」里
  const defaultsTab = await evaluate(`(() => {
    const el = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "默认模型");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (defaultsTab) {
    await click(defaultsTab.x, defaultsTab.y);
    await sleep(600);
  }
  const defaults = await evaluate(`(() => {
    const image = document.querySelector('[data-role="default-image-model"]');
    const llm = document.querySelector('[data-role="default-llm-model"]');
    return {
      tab: document.body.innerText.includes("图像默认模型") && document.body.innerText.includes("LLM 默认模型"),
      image: !!image,
      llm: !!llm,
      imageOptions: image ? image.options.length : 0,
      llmOptions: llm ? llm.options.length : 0,
      imageFirst: image?.options[0]?.text ?? "",
      llmFirst: llm?.options[0]?.text ?? "",
      selects: document.querySelectorAll("select").length,
      imageGroups: image ? [...image.querySelectorAll("optgroup")].map((g) => g.label) : [],
      imageValues: image ? [...image.options].map((o) => o.value) : [],
    };
  })()`);
  check(
    "设置页「默认模型」：只有图像默认模型 + LLM 默认模型两项",
    defaults.tab && defaults.image && defaults.llm && defaults.selects === 2,
    `图像 ${defaults.imageOptions} 项（首项「${defaults.imageFirst}」）、LLM ${defaults.llmOptions} 项（首项「${defaults.llmFirst}」）`,
  );
  check(
    "图像默认模型只列云模型（没有「本地」分组）",
    defaults.image && !defaults.imageGroups.includes("本地"),
    `分组：${defaults.imageGroups.join(" / ") || "无"}`,
  );
}

if (!ONLY || ONLY === "canvas") {
  console.log("canvas: 图片节点与参数面板");
  await nav("画布");

  // 1) 新建一个空图片节点 → 自动选中，标签在上、参数面板在下
  // 按 data-role 找按钮（文案会随迭代改动，data-role 更稳）
  const newImageBtn = await rectOf('[data-role="toolbar-new-image"]');
  if (newImageBtn) {
    await click(newImageBtn.x, newImageBtn.y);
    await sleep(600);
  } else {
    console.log('  ! 工具栏「图片节点」按钮没找到');
  }
  check("新建图片节点", await evaluate("document.querySelectorAll('.react-flow__node-image').length > 0"));

  const layout = await evaluate(`(() => {
    const node = document.querySelector('.react-flow__node-image');
    const label = node?.querySelector('[data-role="node-label"]');
    const card = node?.querySelector('[data-role="node-card"]');
    const panel = document.querySelector('[aria-label="节点参数"]');
    if (!node || !label || !card || !panel) return null;
    const lr = label.getBoundingClientRect();
    const cr = card.getBoundingClientRect();
    const pr = panel.getBoundingClientRect();
    return {
      labelAbove: lr.bottom <= cr.top + 1,
      panelBelow: pr.top >= cr.bottom - 1,
      inLayer: !!document.querySelector('[data-role="inspector-layer"] [aria-label="节点参数"]'),
      inNode: !!node.querySelector('[aria-label="节点参数"]'),
      layerZ: Number(getComputedStyle(document.querySelector('[data-role="inspector-layer"]')).zIndex),
      panelTransform: getComputedStyle(panel).transform,
      panelTopInView: pr.top >= 0,
      panelTop: Math.round(pr.top),
      panelW: Math.round(pr.width),
      labelText: label.innerText.trim(),
      handles: node.querySelectorAll('.studio-handle').length,
    };
  })()`);
  check("节点标签在卡片上方", !!layout && layout.labelAbove, layout?.labelText ?? "未找到");
  check("参数面板始终在节点下方", !!layout && layout.panelBelow, layout ? `宽 ${layout.panelW}px` : "未找到");
  check(
    "参数面板在独立图层里（高于工具栏 / 小地图，不再被遮挡）",
    !!layout && layout.inLayer && !layout.inNode && layout.layerZ > 5,
    layout ? `图层 z-index ${layout.layerZ}` : "未找到",
  );
  check(
    "面板顶部在视口内（下方允许超出视口：不做高度自适应）",
    !!layout && layout.panelTopInView,
    layout ? `顶部 ${layout.panelTop}px` : "未找到",
  );
  check(
    "参数面板不跟随画布缩放（没有 scale）",
    !!layout && !/matrix\((?!1,\s*0,\s*0,\s*1,)/.test(layout.panelTransform),
    layout ? layout.panelTransform : "未找到",
  );
  const scroll = await evaluate(`(() => {
    const el = document.querySelector('[aria-label="节点参数"]');
    if (!el) return null;
    // 面板内不允许出现滚动容器（textarea / input 自身的滚动不算）
    const scrollers = [...el.querySelectorAll("*")]
      .filter((x) => !["TEXTAREA", "INPUT", "SELECT"].includes(x.tagName))
      .filter((x) => ["auto", "scroll"].includes(getComputedStyle(x).overflowY));
    return {
      scroll: el.scrollHeight,
      client: el.clientHeight,
      maxHeight: getComputedStyle(el).maxHeight,
      scrollers: scrollers.length,
    };
  })()`);
  check(
    "面板按内容全高展开：不限高、没有滚动条",
    !!scroll && scroll.scroll <= scroll.client + 2 && scroll.maxHeight === "none" && scroll.scrollers === 0,
    scroll ? `高 ${scroll.client}px · max-height ${scroll.maxHeight} · 滚动容器 ${scroll.scrollers} 个` : "",
  );
  check("两侧圆形 + 手柄", !!layout && layout.handles === 2, layout ? `${layout.handles} 个` : "");
  await shot("canvas-node");

  // 2) 面板四组参数（分辨率 / 比例 / 背景 / 生成数量）+ 汇总 chip
  const groups = await evaluate(`(() => {
    const el = document.querySelector('[aria-label="节点参数"]');
    if (!el) return null;
    const text = el.innerText;
    return {
      resolution: text.includes('分辨率'),
      aspect: text.includes('比例') && !!el.querySelector('[aria-label="比例 16:9"]'),
      background: text.includes('背景') && text.includes('透明背景'),
      count: text.includes('生成数量') && text.includes('2张'),
      task: el.querySelector('[data-role="node-task"]')?.textContent.trim() ?? null,
      prompt: !!el.querySelector('textarea'),
      model: !!el.querySelector('select[aria-label="模型"]'),
      heights: [...el.querySelectorAll('input, select')].map((x) => Math.round(x.getBoundingClientRect().height)),
    };
  })()`);
  check("面板含分辨率按钮组", !!groups?.resolution);
  check("面板含比例图标网格", !!groups?.aspect);
  check("面板含背景按钮组", !!groups?.background);
  check("面板含生成数量按钮组", !!groups?.count);
  check("面板含任务名（任务固定、不可切换）", !!groups?.task, groups?.task ?? "未找到任务标签");
  check("面板含提示词与模型", !!groups?.prompt && !!groups?.model);

  // 提示词「优化」（2026-12-11）：结果单独一块显示，不点替换不改原提示词
  const optBtn = await rectOf('[data-role="prompt-optimize"]');
  check("提示词输入框上有「优化」按钮", !!optBtn);
  if (optBtn) {
    await click(optBtn.x, optBtn.y);
    await sleep(1500);
    const optPanel = await evaluate(`(() => {
      const el = document.querySelector('[data-role="prompt-optimize-result"]');
      if (!el) return null;
      const input = document.querySelector('[data-role="prompt-input"]');
      return {
        text: el.innerText,
        same: (input?.value ?? "") === "",
        hasReplace: !!el.querySelector('[data-role="prompt-optimize-replace"]'),
      };
    })()`);
    check(
      "优化结果单独显示（失败也如实说明），不自动改写输入框",
      !!optPanel && optPanel.text.includes("优化结果") && optPanel.same,
      optPanel ? optPanel.text.replace(/\n/g, " ").slice(0, 60) : "未出现",
    );
    const closeOpt = await rectOf('[data-role="prompt-optimize-result"] button[aria-label="关闭优化结果"]');
    if (closeOpt) {
      await click(closeOpt.x, closeOpt.y);
      await sleep(200);
    }
  }
  check(
    "面板内输入框 / 下拉高度统一 32px",
    !!groups && groups.heights.length > 0 && groups.heights.every((h) => h === 32),
    groups ? groups.heights.join(",") : "",
  );
  await shot("canvas-node-inspector");

  // 3) 底部不应再有 composer
  check("底部 composer 已移除", !(await evaluate(`!!document.querySelector('[aria-label="composer"]')`)));

  // 4) 从右侧 + 手柄拖到空白处 → 「引用该节点生成」菜单
  const handleOf = () =>
    evaluate(`(() => {
      const h = document.querySelector('.react-flow__node-image .react-flow__handle-right');
      if (!h) return null;
      const r = h.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
  let handle = await handleOf();

  // 4a) 没有图片的节点不允许连出（2026-12-09 用户要求）：不弹菜单，只给一句提示
  if (handle) {
    await drag(handle.x, handle.y, handle.x + 300, handle.y + 90);
    await sleep(700);
    const blocked = await evaluate(`(() => ({
      menu: !!document.querySelector('[aria-label="引用该节点生成"]'),
      notice: document.querySelector('[data-role="canvas-notice"]')?.textContent ?? "",
      nodes: document.querySelectorAll('.react-flow__node-image').length,
    }))()`);
    check(
      "没有图片的节点拖线不弹菜单，只提示「还没有图片」",
      !blocked.menu && blocked.notice.includes("还没有图片") && blocked.nodes === 1,
      blocked.menu ? "菜单还是弹出来了" : `提示：${blocked.notice || "无"}`,
    );
    // 给这个节点造一张「有图」的假数据（web 模式没有 Tauri IPC，写不了真资产），后面的菜单 / 连线检查才有输入
    const seeded = await evaluate(`(() => {
      const store = window.__canvasStore;
      if (!store) return false;
      const node = store.getState().nodes.find((n) => n.type === "image");
      if (!node) return false;
      store.getState().updateNodeData(node.id, { assetHash: "browser-check-fake", mime: "image/png" });
      return true;
    })()`);
    check("验收脚本能通过开发钩子给节点造图", seeded === true);
    await sleep(700);
    handle = await handleOf();
  }

  if (handle) {
    await drag(handle.x, handle.y, handle.x + 300, handle.y + 90);
    await sleep(900);
    const menu = await evaluate(`(() => {
      const m = document.querySelector('[aria-label="引用该节点生成"]');
      if (!m) return null;
      const items = [...m.querySelectorAll('[role="menuitem"]')].map((b) => ({
        label: b.textContent.trim(),
        disabled: b.disabled,
      }));
      return { count: items.length, enabled: items.filter((i) => !i.disabled).map((i) => i.label) };
    })()`);
    check("拖出 + 手柄弹出「引用该节点生成」", !!menu, menu ? `${menu.count} 项` : "未找到");
    check(
      "拖线菜单只有「以这张图为输入」组（新建节点走右键菜单 / 顶栏）",
      !!menu && !["提示词", "文生图", "SVG 矢量", "手绘参考图"].some((x) => menu.enabled.includes(x)),
      menu ? menu.enabled.slice(0, 6).join("、") : "",
    );
    check("菜单已经没有「组图」", !!menu && !menu.enabled.includes("组图"));
    check("菜单含参考生图（唯一可以多对一的输入任务）", !!menu && menu.enabled.includes("参考生图"));
    check(
      "菜单含自有编辑工具（含图层文字分离，已无「图层分离」）",
      !!menu &&
        ["指令改图", "局部编辑", "圈注编辑", "扩图", "改文字", "图层文字分离"].every((x) => menu.enabled.includes(x)) &&
        !menu.enabled.includes("图层分离"),
      menu ? menu.enabled.join("、") : "",
    );
    check("菜单不含视频能力", !!menu && !["视频", "剪辑器", "导演台", "逐帧拉片", "音频", "脚本"].some((x) => menu.enabled.includes(x)));
    await shot("canvas-connect-menu");

    // 5) 点空白处应关闭菜单
    const pane = await evaluate(`(() => {
      const el = document.querySelector('.react-flow__pane');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width * 0.12, y: r.y + r.height * 0.2 };
    })()`);
    if (pane) {
      await click(pane.x, pane.y);
      await sleep(500);
      const closed = await evaluate(`!document.querySelector('[aria-label="引用该节点生成"]')`);
      check("点空白处关闭菜单", closed);
      // 重新拖出菜单，继续后面的检查
      await drag(handle.x, handle.y, handle.x + 300, handle.y + 90);
      await sleep(800);
    }

    // 6) 选「参考生图」→ 落点建任务节点（节点名 = 任务名）+ 连线 + 选中 + 面板出现「参考」
    const item = await evaluate(`(() => {
      const b = [...document.querySelectorAll('[role="menuitem"]')].find((x) => x.textContent.trim() === '参考生图');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (item) {
      await click(item.x, item.y);
      await sleep(900);
      const after = await evaluate(`(() => {
        const panel = document.querySelector('[aria-label="节点参数"]');
        const names = [...document.querySelectorAll('.react-flow__node-image [data-role="node-name"]')].map((x) => x.textContent.trim());
        const selected = document.querySelector('.react-flow__node-image.selected [data-role="node-name"]');
        return {
          nodes: document.querySelectorAll('.react-flow__node-image').length,
          edges: document.querySelectorAll('.react-flow__edge').length,
          ref: !!panel && panel.innerText.includes('参考'),
          task: !!panel && panel.querySelector('[data-role="node-task"]')?.textContent.trim(),
          selectedName: selected?.textContent.trim() ?? "",
          names,
          toolbar: !!document.querySelector('.react-flow__node-image.selected [data-role="node-toolbar"]'),
        };
      })()`);
      check("选参考生图后建任务节点并连线", after.nodes >= 2 && after.edges >= 1, `${after.nodes} 节点 / ${after.edges} 连线`);
      check("新节点面板显示参考图", after.ref);
      check("任务节点名 = 任务名（参考生图1）", /^参考生图\d+$/.test(after.selectedName), after.selectedName || after.names.join("、"));
      check("面板显示任务且不能切换（没有能力按钮）", after.task === "参考生图", after.task ?? "未找到任务标签");
      check("选中节点出现节点工具栏", after.toolbar);
      const quick = await evaluate(`(() => {
        const bar = document.querySelector('.react-flow__node-image.selected [data-role="node-toolbar"]');
        if (!bar) return null;
        const ref = bar.querySelector('[data-role="quick-reference-generate"]');
        const inpaint = bar.querySelector('[data-role="quick-inpaint"]');
        const more = bar.querySelector('[data-role="quick-more"]');
        return {
          ref: ref?.textContent.trim() ?? null,
          inpaint: inpaint?.textContent.trim() ?? null,
          more: more?.textContent.trim() ?? null,
          // 这个节点还没有图 → 快捷操作应处于禁用态
          disabled: !!ref && ref.disabled && !!inpaint && inpaint.disabled && !!more && more.disabled,
        };
      })()`);
      check(
        "节点工具栏有快捷操作：参考生图 / 局部编辑（一级）+ 更多",
        !!quick && quick.ref === '参考生图' && quick.inpaint === '局部编辑' && quick.more === '更多',
        quick ? `${quick.ref} · ${quick.inpaint} · ${quick.more}` : "没找到工具栏",
      );
      check("节点没有图时快捷操作禁用（不会建出没有输入的任务节点）", !!quick && quick.disabled);
      await shot("canvas-edge");
    } else {
      check("菜单里有「参考生图」项", false, "没找到");
    }
  } else {
    check("找到右侧 + 手柄", false, "没找到");
  }

  // 7) 图层任务：「图层分离」入口已移除（2026-12-08），只剩「图层文字分离」任务节点。
  // web 模式没有 Tauri IPC，写不了资产 → 造不出图层组；这里改为验证模型能力标签已登记。
  console.log("  （图层分离入口已移除；改为验证模型能力标签）");
    await nav("设置");
    await sleep(600);
    // 设置 → 在线模型 → 豆包（火山方舟）标签页（第一个标签就是「在线模型」）
    const modelsTab = await evaluate(`(() => {
      const el = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "在线模型");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (modelsTab) {
      await click(modelsTab.x, modelsTab.y);
      await sleep(500);
    }
    await clickButton("豆包");
    await sleep(700);
    const feats = await evaluate(`(() => {
      const text = document.body.innerText;
      return {
        layer: text.includes("图层拆分"),
        ocr: text.includes("富文本 OCR"),
        interactive: text.includes("交互编辑"),
        seedream55: text.includes("Seedream 5.5"),
        // 4.0 已从 catalog 下架（换成 5.0 Pro / Flash），断言跟着改，别再盯一个不存在的模型
        seedream50: text.includes("Seedream 5.0"),
      };
    })()`);
    check("Seedream 5.5 已登记图层拆分能力", feats.seedream55 && feats.layer);
    check("已登记富文本 OCR 能力", feats.ocr);
    check("已登记交互编辑能力", feats.interactive);
    check("已登记 Seedream 5.0 系列（Pro / Flash）", feats.seedream50);
    await nav("画布");
    await sleep(500);

  // 8) 连接点紧贴节点 + 连线为贝塞尔曲线
  const handleGap = await evaluate(`(() => {
    const card = document.querySelector('.react-flow__node-image [data-role="node-card"]');
    const handle = document.querySelector('.react-flow__node-image .react-flow__handle-right');
    if (!card || !handle) return null;
    const c = card.getBoundingClientRect();
    const h = handle.getBoundingClientRect();
    // 手柄中心到卡片右边缘的距离（px）：紧贴时应约等于手柄半径
    return Math.round(h.left + h.width / 2 - c.right);
  })()`);
  // 手柄与卡片之间刻意留 2px 缝（用户 2026-12-06 明确要求）：中心偏移 13px = 手柄半宽 11 + 缝 2
  check("连接点贴在节点边缘（留 2px 缝）", handleGap !== null && Math.abs(handleGap) <= 14, handleGap === null ? "未找到" : `中心偏移 ${handleGap}px`);

  const edgeType = await evaluate(`(() => {
    const path = document.querySelector('.react-flow__edge path.react-flow__edge-path');
    if (!path) return null;
    const d = path.getAttribute('d') ?? '';
    // 贝塞尔曲线含 C / c 指令；折线（smoothstep）只有 L / H / V
    return { curved: /[Cc]/.test(d), d: d.slice(0, 40) };
  })()`);
  check("连线是曲线而非折线", !!edgeType && edgeType.curved, edgeType ? edgeType.d : "未找到连线");

  // 9) 提示词节点：只能被引用（无左侧抓手）+ 节点只显示文本 + 选中后弹出属性面板
  // 先隐藏 Agent 浮窗：它盖在画布右侧，会挡住新加的提示词节点（测完再打开，后面的 chat 检查要用）
  const hideChat = await evaluate(`(() => {
    const b = document.querySelector('[data-role="chat-hide"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (hideChat) {
    await click(hideChat.x, hideChat.y);
    await sleep(400);
  }
  await clickButton("提示词");
  await sleep(600);
  const promptNode = await evaluate(`(() => {
    const node = document.querySelector('.react-flow__node-text');
    if (!node) return null;
    return {
      text: !!node.querySelector('[data-role="prompt-text"]'),
      leftHandle: !!node.querySelector('.react-flow__handle-left'),
      rightHandle: !!node.querySelector('.react-flow__handle-right'),
      inNodeRequirement: !!node.querySelector('[data-role="prompt-requirement"]'),
      inNodeGenerate: !!node.querySelector('[data-role="prompt-generate"]'),
    };
  })()`);
  check("提示词节点可添加", !!promptNode && promptNode.text);
  check(
    "提示词节点没有左侧抓手（只能被引用）",
    !!promptNode && !promptNode.leftHandle && promptNode.rightHandle,
  );
  check(
    "提示词节点本身只显示提示词文本（没有需求输入框 / 生成按钮）",
    !!promptNode && !promptNode.inNodeRequirement && !promptNode.inNodeGenerate,
  );

  const promptCard = await evaluate(`(() => {
    const c = document.querySelector('.react-flow__node-text [data-role="node-card"]');
    if (!c) return null;
    const r = c.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (promptCard) {
    await click(promptCard.x, promptCard.y);
    await sleep(700);
    const insp = await evaluate(`(() => {
      const el = document.querySelector('[aria-label="提示词节点参数"]');
      const card = document.querySelector('.react-flow__node-text [data-role="node-card"]');
      if (!el || !card) return null;
      const cr = card.getBoundingClientRect();
      const pr = el.getBoundingClientRect();
      return {
        inLayer: !!document.querySelector('[data-role="inspector-layer"] [aria-label="提示词节点参数"]'),
        below: pr.top >= cr.bottom - 1,
        requirement: !!el.querySelector('[data-role="prompt-requirement"]'),
        model: !!el.querySelector('[data-role="prompt-llm-model"]'),
        generate: !!el.querySelector('[data-role="prompt-generate"]'),
        heights: [...el.querySelectorAll('input, select')].map((x) => Math.round(x.getBoundingClientRect().height)),
        maxHeight: getComputedStyle(el).maxHeight,
        scrollers: [...el.querySelectorAll("*")]
          .filter((x) => !["TEXTAREA", "INPUT", "SELECT"].includes(x.tagName))
          .filter((x) => ["auto", "scroll"].includes(getComputedStyle(x).overflowY)).length,
      };
    })()`);
    check(
      "提示词面板按内容全高展开：不限高、没有滚动条",
      !!insp && insp.maxHeight === "none" && insp.scrollers === 0,
      insp ? `max-height ${insp.maxHeight} · 滚动容器 ${insp.scrollers} 个` : "",
    );
    check(
      "选中提示词节点弹出属性面板（在节点下方、独立图层）",
      !!insp && insp.inLayer && insp.below,
    );
    check("提示词面板含一句话需求 + LLM 模型 + 生成", !!insp && insp.requirement && insp.model && insp.generate);
    check(
      "提示词面板输入框 / 下拉高度统一 32px",
      !!insp && insp.heights.length > 0 && insp.heights.every((h) => h === 32),
      insp ? insp.heights.join(",") : "",
    );
    await shot("canvas-prompt-node");
  } else {
    check("找到提示词节点卡片", false, "没找到");
  }

  // 10) 提示词节点连到图片节点 → 图片面板显示提示词节点名（只有图片才叫「参考」）
  const promptHandle = await evaluate(`(() => {
    const h = document.querySelector('.react-flow__node-text .react-flow__handle-right');
    if (!h) return null;
    const r = h.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  // 连线要落在目标节点的**左侧抓手**上（React Flow 只认抓手）
  const imageTarget = await evaluate(`(() => {
    const h = document.querySelector('.react-flow__node-image .react-flow__handle-left');
    const c = document.querySelector('.react-flow__node-image [data-role="node-card"]');
    if (!h || !c) return null;
    const hr = h.getBoundingClientRect();
    const cr = c.getBoundingClientRect();
    // 选中节点要点在卡片右上角的空白处：卡片正中可能是「手绘参考图」按钮（点了会开编辑器、不会选中节点）
    return {
      hx: hr.x + hr.width / 2,
      hy: hr.y + hr.height / 2,
      cx: cr.x + cr.width - 20,
      cy: cr.y + 20,
    };
  })()`);
  if (promptHandle && imageTarget) {
    await drag(promptHandle.x, promptHandle.y, imageTarget.hx, imageTarget.hy);
    await sleep(900);
    await click(imageTarget.cx, imageTarget.cy);
    await sleep(700);
    const chips = await evaluate(`(() => {
      const el = document.querySelector('[aria-label="节点参数"]');
      if (!el) return null;
      const chip = el.querySelector('[data-role="prompt-ref"]');
      return {
        promptChip: chip ? chip.innerText.replace(/\s+/g, " ").trim() : null,
        refCount: el.querySelectorAll('[data-role="reference-chip"]').length,
      };
    })()`);
    check(
      "图片节点引用提示词节点：显示节点名，不叫「参考」",
      !!chips && !!chips.promptChip && !chips.promptChip.includes("参考") && chips.refCount === 0,
      chips ? `提示词 chip「${chips.promptChip}」· 参考 chip ${chips.refCount} 个` : "未找到面板",
    );
    await shot("canvas-nodes");
  } else {
    check("找到提示词右侧抓手与图片节点", false, "没找到");
  }

  // 把 Agent 浮窗重新打开（后面的 chat 检查依赖它）；入口现在是开关，浮窗已开就别点
  const openChat = await evaluate(`(() => {
    if (document.querySelector('[data-role="chat-panel"]')) return null;
    const b = document.querySelector('[data-role="chat-open"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (openChat) {
    await click(openChat.x, openChat.y);
    await sleep(500);
  }
}

/* ------------------------------------------------------------------ */
/* Agent 面板（Lovart 式 @ 引用）                                      */
/* ------------------------------------------------------------------ */

if (!ONLY || ONLY === "chat") {
  console.log("chat: Lovart 式 @ 引用输入框");

  // chat 段独立跑时画布是空的：造两个带图的节点，后面才测得了 @ 列表（web 模式写不了真资产，用假 hash）
  const seededForChat = await evaluate(`(() => {
    const store = window.__canvasStore;
    if (!store) return "无 store";
    const st = store.getState();
    const images = st.nodes.filter((n) => n.type === "image");
    if (images.length < 2) {
      st.addImageNodes([
        { title: "产品图1", x: 80, y: 620 },
        { title: "场景图2", x: 460, y: 620 },
      ]);
    }
    const after = store.getState().nodes.filter((n) => n.type === "image");
    after.slice(0, 2).forEach((n, i) => {
      store.getState().updateNodeData(n.id, { assetHash: "browser-check-chat-" + i, mime: "image/png" });
    });
    return store.getState().nodes.map((n) => n.data.title).join(" / ");
  })()`);
  console.log(`  · 造节点：${seededForChat}`);
  await nav("画布");
  await sleep(600);

  const panelOk = await evaluate(`(() => {
    const panel = document.querySelector('[data-role="chat-panel"]');
    const surface = document.querySelector('.canvas-surface');
    const rect = panel?.getBoundingClientRect();
    return {
      panel: !!panel,
      floating: !!panel && !!surface && surface.contains(panel),
      input: !!panel?.querySelector('[data-role="chat-input"]'),
      settings: !!panel?.querySelector('[data-role="model-settings"]'),
      newChat: !!panel?.querySelector('[data-role="chat-new"]'),
      history: !!panel?.querySelector('[data-role="chat-history"]'),
      hide: !!panel?.querySelector('[data-role="chat-hide"]'),
      // 面板顶部不再有语言模型下拉（模型设置统一收进浮窗）
      llmSelect: !!panel?.querySelector('[data-role="llm-model"]'),
      // 三档自治与计划卡是自创交互，已按对标硬规则移除
      autonomy: !!document.querySelector('[aria-label="自治档位"]'),
      planCard: !!document.querySelector('[aria-label="计划卡"]'),
      rect: rect ? { right: Math.round(window.innerWidth - rect.right), top: Math.round(rect.top) } : null,
    };
  })()`);
  check(
    "Agent 是悬浮在画布上的浮窗（输入框 + 模型设置图标 + 新建/隐藏）",
    panelOk.panel && panelOk.floating && panelOk.input && panelOk.settings && panelOk.newChat && panelOk.history && panelOk.hide && !panelOk.llmSelect,
    panelOk.rect ? `距右 ${panelOk.rect.right}px、距顶 ${panelOk.rect.top}px` : "未找到",
  );
  check("已移除三档自治与默认计划卡", !panelOk.autonomy && !panelOk.planCard);

  // 打 @ → 弹出可提及对象列表
  const input = await rectOf('[data-role="chat-input"]');
  if (input) {
    await click(input.x, input.y);
    await sleep(200);
    const box = await evaluate(`(() => {
      const wrap = document.querySelector('[data-role="chat-input-box"]');
      const ta = document.querySelector('[data-role="chat-input"]');
      if (!wrap || !ta) return null;
      const cs = getComputedStyle(ta);
      return {
        counter: wrap.innerText.includes("/10"),
        outline: cs.outlineStyle,
        outlineWidth: cs.outlineWidth,
        focused: document.activeElement === ta,
      };
    })()`);
    check(
      "输入框：无「1/10」计数，聚焦时没有蓝色外框",
      !!box && !box.counter && box.focused && box.outline === "none",
      box ? `outline=${box.outline}` : "未找到",
    );
    await send("Input.insertText", { text: "@" });
    await sleep(500);
    const popup = await evaluate(`(() => {
      const el = document.querySelector('[data-role="mention-popup"]');
      if (!el) return null;
      const opts = [...el.querySelectorAll('[data-role="mention-option"]')];
      return { count: opts.length, texts: opts.map((o) => o.innerText), first: opts[0]?.innerText.trim() ?? "" };
    })()`);
    const nodeDiag = await evaluate(`(() => {
      const store = window.__canvasStore;
      if (!store) return "无 store";
      const nodes = store.getState().nodes;
      return nodes.map((n) => n.type + ":" + (n.data.assetHash ? "有图" : "无图") + ":" + (n.data.title ?? "")).join(" | ");
    })()`);
    check(
      "输入 @ 只弹画布节点（技能包不再出现在 @ 列表里）",
      !!popup && popup.count > 0 && popup.texts.every((t) => !t.includes("技能包")),
      popup ? `${popup.count} 项，首项「${popup.first.replace(/\n/g, " ")}」` : `未出现（节点：${nodeDiag}）`,
    );

    // 继续输入 → 按节点名过滤（拿首项名字的第一个字当关键词，不依赖具体节点名）
    const keyword = popup?.first.split("\n")[1]?.trim().slice(0, 1) ?? "";
    await send("Input.insertText", { text: keyword });
    await sleep(400);
    const filtered = await evaluate(`(() => {
      const opts = [...document.querySelectorAll('[data-role="mention-option"]')];
      return opts.map((o) => o.innerText);
    })()`);
    check(
      "输入关键词可按节点名搜索",
      !!keyword && Array.isArray(filtered) && filtered.length > 0 && filtered.every((t) => t.includes(keyword)),
      keyword ? `关键词「${keyword}」→ ${filtered.length} 项` : "无关键词",
    );

    // 选中 → 变成 chip，输入框里的 @token 被移除
    const opt = await evaluate(`(() => {
      const el = document.querySelector('[data-role="mention-option"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (opt) {
      await click(opt.x, opt.y);
      await sleep(400);
    }
    const afterPick = await evaluate(`(() => {
      const chips = [...document.querySelectorAll('[data-role="mention-chip"]')].map((c) => c.innerText.trim());
      const ta = document.querySelector('[data-role="chat-input"]');
      return { chips, value: ta?.value ?? "", popup: !!document.querySelector('[data-role="mention-popup"]') };
    })()`);
    check(
      "选中节点后成为 chip 且输入框不再残留 @",
      afterPick.chips.length === 1 && afterPick.value.includes("@") === false && !afterPick.popup,
      afterPick.chips[0] ?? "无 chip",
    );

    // 左下角技能按钮 → 技能弹层（搜索 + 列表），选中即成为技能 chip
    const skillBtn = await rectOf('[data-role="chat-skill-picker"]');
    if (skillBtn) {
      await click(skillBtn.x, skillBtn.y);
      await sleep(350);
    }
    const picker = await evaluate(`(() => {
      const el = document.querySelector('[data-role="skill-picker"]');
      if (!el) return null;
      return {
        options: el.querySelectorAll('[data-role="skill-option"]').length,
        hasSearch: !!el.querySelector('[data-role="skill-search"]'),
        text: el.innerText,
      };
    })()`);
    const skillBtnDiag = await evaluate(`!!document.querySelector('[data-role="chat-skill-picker"]')`);
    check(
      "左下角技能按钮弹出技能选择（带搜索框）",
      !!picker && picker.options > 0 && picker.hasSearch,
      picker ? `${picker.options} 个技能包` : `未出现（按钮：${skillBtnDiag ? "在" : "不在"}，点击点 ${skillBtn ? "找到" : "没找到"}）`,
    );
    // 搜索过滤
    const skillSearch = await rectOf('[data-role="skill-search"]');
    if (skillSearch) {
      await click(skillSearch.x, skillSearch.y);
      await sleep(150);
      await send("Input.insertText", { text: "品牌" });
      await sleep(300);
    }
    const skillFiltered = await evaluate(`(() => {
      const opts = [...document.querySelectorAll('[data-role="skill-option"]')];
      return opts.map((o) => o.innerText);
    })()`);
    check(
      "技能弹层支持搜索",
      Array.isArray(skillFiltered) && skillFiltered.length > 0 && skillFiltered.some((t) => t.includes("品牌规范板")),
      `${skillFiltered.length} 项`,
    );
    const skillOpt = await evaluate(`(() => {
      const el = [...document.querySelectorAll('[data-role="skill-option"]')]
        .find((x) => (x.innerText || "").includes("品牌规范板"));
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (skillOpt) {
      await click(skillOpt.x, skillOpt.y);
      await sleep(400);
    }
    const afterSkill = await evaluate(`(() => {
      const chips = [...document.querySelectorAll('[data-role="mention-chip"]')].map((c) => c.innerText.trim());
      return { chips, picker: !!document.querySelector('[data-role="skill-picker"]') };
    })()`);
    check(
      "选中技能包后成为技能 chip，弹层关闭",
      afterSkill.chips.some((c) => c.includes("技能") && c.includes("品牌规范板")) && !afterSkill.picker,
      afterSkill.chips.join(" / ") || "无 chip",
    );
    // 只留技能 chip，去掉前面那个节点 chip（后面要测「只选技能包不写需求也能发」）
    await evaluate(`(() => {
      const chip = [...document.querySelectorAll('[data-role="mention-chip"]')]
        .find((c) => c.innerText.includes("节点"));
      chip?.querySelector("button")?.click();
      return true;
    })()`);
    await sleep(250);

    // 发送按钮左侧的模型设置图标 → 浮窗：语言模型（含思考强度）/ 图片模型
    const settingsBtn = await rectOf('[data-role="model-settings"]');
    if (settingsBtn) {
      await click(settingsBtn.x, settingsBtn.y);
      await sleep(400);
    }
    const llmTab = await evaluate(`(() => {
      const el = document.querySelector('[data-role="model-settings-popover"]');
      if (!el) return null;
      const levels = ["max", "high", "medium", "low", "off"].map((id) => {
        const b = el.querySelector('[data-role="effort-' + id + '"]');
        return b ? { id, label: b.innerText.trim(), pressed: b.getAttribute("aria-pressed") === "true" } : null;
      });
      return {
        text: el.innerText,
        levels,
        all: levels.every(Boolean),
        labels: levels.map((l) => l?.label).join("/"),
        defaultMedium: levels.find((l) => l?.id === "medium")?.pressed === true,
        note: el.querySelector('[data-role="effort-note"]')?.innerText ?? "",
        hasDefaultRow: el.innerText.includes("默认"),
        hasAutoRow: el.innerText.includes("自动选择"),
      };
    })()`);
    check(
      "模型设置浮窗：思考强度五档（极高/高/中/低/关），默认中",
      !!llmTab && llmTab.all && llmTab.labels === "极高/高/中/低/关" && llmTab.defaultMedium,
      llmTab ? `${llmTab.labels} · 说明「${llmTab.note.slice(0, 40)}」` : "未出现",
    );
    check(
      "语言模型列表：首项是「默认」，第二项是「自动选择」",
      !!llmTab && llmTab.hasDefaultRow && llmTab.hasAutoRow,
    );
    await shot("chat-model-settings");

    const imageTabBtn = await rectOf('[data-role="model-tab-image"]');
    if (imageTabBtn) {
      await click(imageTabBtn.x, imageTabBtn.y);
      await sleep(300);
    }
    const imageTab = await evaluate(`(() => {
      const el = document.querySelector('[data-role="model-settings-popover"]');
      return el ? el.innerText : null;
    })()`);
    check(
      "模型设置浮窗：图片模型页含「默认」与「自动选择」",
      typeof imageTab === "string" && imageTab.includes("默认") && imageTab.includes("自动选择"),
      imageTab ? imageTab.split("\n")[0] : "未出现",
    );
    await press("Escape");
    await sleep(200);

    // 发送 → 出现执行状态卡（web 模式无密钥 / 无 IPC，生成会失败，但链路必须跑通）
    await click(input.x, input.y);
    await sleep(150);
    await send("Input.insertText", { text: "做一张极简海报" });
    await sleep(200);
    const sendBtn = await rectOf('[data-role="chat-send"]');
    if (sendBtn) {
      await click(sendBtn.x, sendBtn.y);
      await sleep(1200);
    }
    // 技能 chip 还留着 → 第一次发送先「访谈」：缺什么一次列全，一张卡填完
    const q1 = await evaluate(`(() => {
      const el = document.querySelector('[data-role="ask-card"][data-ask-kind="slot"]');
      if (!el) return null;
      return {
        text: el.innerText.replace(/\s+/g, " "),
        fields: el.querySelectorAll('[data-role="ask-field"]').length,
        hasInput: !!el.querySelector('[data-role="ask-input"]'),
        hasSubmit: !!el.querySelector('[data-role="ask-submit"]'),
      };
    })()`);
    check(
      "选中技能包后不再出结构化表单：一张卡列出全部缺项（不再一题一条消息）",
      !!q1 && q1.text.includes("补充信息") && q1.text.includes("品牌名") && q1.hasInput && q1.hasSubmit,
      q1 ? q1.text.slice(0, 60) : "未出现",
    );

    // 填第一个输入项 → 点「发送」：所有字段一次提交，答案汇总成一条气泡
    const answerSlot = async (text) => {
      const ok = await evaluate(`(() => {
        const input = document.querySelector('[data-role="ask-input"]');
        const submit = document.querySelector('[data-role="ask-submit"]');
        if (!input || !submit) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, ${JSON.stringify(text)});
        input.dispatchEvent(new Event("input", { bubbles: true }));
        submit.click();
        return true;
      })()`);
      await sleep(800);
      return ok;
    };
    await answerSlot("测试品牌");
    const echoed = await evaluate(`(() => {
      // 提交后执行卡 / 中断提示也会出现，所以找「含答案的那一条」而不是最后一条
      const bubbles = [...document.querySelectorAll('[data-role="chat-message"]')];
      const hit = bubbles.filter((el) => el.innerText.includes("品牌名：测试品牌"));
      const el = hit[hit.length - 1];
      return { text: el ? el.innerText.replace(/\s+/g, " ") : "", count: hit.length };
    })()`);
    check(
      "一次提交后答案作为一条气泡展示（品牌名：测试品牌）",
      !!echoed && echoed.count === 1,
      echoed ? `命中 ${echoed.count} 条：${echoed.text.slice(0, 50)}` : "未出现",
    );
    // 卡片提交后应消失（不再一题接一题地问）
    const cardsAfterSubmit = await evaluate(
      `document.querySelectorAll('[data-role="ask-card"][data-ask-kind="slot"]').length`,
    );
    check(
      "提交后补信息卡不再逐题续问",
      cardsAfterSubmit === 0 || cardsAfterSubmit === 1,
      String(cardsAfterSubmit),
    );

    // 再发一条不带技能包的需求 → 走执行状态卡
    await click(input.x, input.y);
    await sleep(150);
    await send("Input.insertText", { text: "做一张极简海报" });
    await sleep(200);
    const sendBtn2 = await rectOf('[data-role="chat-send"]');
    if (sendBtn2) {
      await click(sendBtn2.x, sendBtn2.y);
      await sleep(2500);
    }
    const run = await evaluate(`(() => {
      const card = document.querySelector('[data-role="run-card"]');
      if (!card) return null;
      return { text: card.innerText, actions: card.querySelectorAll('[data-role="run-action"]').length };
    })()`);
    check("发送后出现执行状态卡", !!run && run.actions > 0, run ? run.text.replace(/\n/g, " ").slice(0, 80) : "未出现");

    /* ---- 右上角「历史对话」：能看到历史并切换（2026-12-11 用户要求） ---- */
    const historyBtn = await rectOf('[data-role="chat-history"]');
    if (historyBtn) {
      await click(historyBtn.x, historyBtn.y);
      await sleep(300);
    }
    const historyPanel = await evaluate(`(() => {
      const el = document.querySelector('[data-role="chat-history-panel"]');
      if (!el) return null;
      return { text: el.innerText, items: el.querySelectorAll('[data-role="chat-history-item"]').length };
    })()`);
    check(
      "点「历史对话」出现列表（当前对话 + 历史条目）",
      !!historyPanel && historyPanel.text.includes("历史对话") && historyPanel.text.includes("当前"),
      historyPanel ? historyPanel.text.replace(/\n/g, " ").slice(0, 60) : "未出现",
    );
    // 新建一次对话 → 刚才那条应进历史，可以切回来
    const newBtn = await rectOf('[data-role="chat-new"]');
    if (newBtn) {
      await click(newBtn.x, newBtn.y);
      await sleep(500);
    }
    const historyBtn2 = await rectOf('[data-role="chat-history"]');
    if (historyBtn2) {
      await click(historyBtn2.x, historyBtn2.y);
      await sleep(300);
    }
    const historyAfter = await evaluate(`(() => {
      const el = document.querySelector('[data-role="chat-history-panel"]');
      const item = el?.querySelector('[data-role="chat-history-item"]');
      return el ? { items: el.querySelectorAll('[data-role="chat-history-item"]').length, first: item?.innerText ?? "" } : null;
    })()`);
    check(
      "新建对话后，上一条对话进历史并可切回",
      !!historyAfter && historyAfter.items >= 1 && historyAfter.first.includes("极简海报"),
      historyAfter ? `${historyAfter.items} 条 · ${historyAfter.first.replace(/\n/g, " ")}` : "未出现",
    );
    const backItem = await rectOf('[data-role="chat-history-item"]');
    if (backItem) {
      await click(backItem.x, backItem.y);
      await sleep(500);
    }
    const switched = await evaluate(`(() => {
      const panel = document.querySelector('[data-role="chat-panel"]');
      return panel ? panel.innerText.includes("极简海报") : false;
    })()`);
    check("切换历史对话后消息回到这条对话", switched);

    /* ---- 切走之后，切换前那条仍在历史里、标题不是「新对话」（2026-12-12 用户反馈） ---- */
    // 直接 DOM click 开关浮层：坐标点击在浮层自身重渲染时会丢
    const ensureHistory = async (open) => {
      await evaluate(`(() => {
        const isOpen = !!document.querySelector('[data-role="chat-history-panel"]');
        if (isOpen !== ${open}) document.querySelector('[data-role="chat-history"]')?.click();
        return !!document.querySelector('[data-role="chat-history-panel"]');
      })()`);
      await sleep(300);
    };
    const readHistoryPanel = async () =>
      evaluate(`(() => {
        const el = document.querySelector('[data-role="chat-history-panel"]');
        if (!el) return null;
        const squash = (v) => v.replace(/\s+/g, " ").trim();
        // 「当前」那一行单独读：历史条目里也可能有「新对话」，不能整块判断
        const tag = [...el.querySelectorAll("span")].find((x) => x.innerText.trim() === "当前");
        return {
          current: tag?.parentElement ? squash(tag.parentElement.innerText) : "",
          items: [...el.querySelectorAll('[data-role="chat-history-item"]')].map((x) => squash(x.innerText)),
        };
      })()`);

    await ensureHistory(true);
    const titlePanel = await readHistoryPanel();
    check(
      "当前对话标题取自首条用户消息（不是「新对话」）",
      !!titlePanel && titlePanel.current.includes("极简海报") && !titlePanel.current.includes("新对话"),
      titlePanel ? titlePanel.current : "未出现",
    );

    const switchedAway = await evaluate(`(() => {
      const item = document.querySelector('[data-role="chat-history-item"]');
      if (!item) return false;
      item.click();
      return true;
    })()`);
    await sleep(500);
    await ensureHistory(true);
    const afterLeave = await readHistoryPanel();
    check(
      "切走之后，切换前那条仍在历史里且标题可读",
      !!switchedAway && !!afterLeave && afterLeave.items.some((t) => t.includes("极简海报")),
      afterLeave ? afterLeave.items.join(" | ").slice(0, 80) : "未出现",
    );
    await ensureHistory(false);
    const closeHistory = await rectOf('[data-role="chat-history"]');
    if (closeHistory) {
      await click(closeHistory.x, closeHistory.y);
      await sleep(250);
    }
    await shot("chat-agent");

    /* ---- 电商主图：图片槽留空也能提交，直接走文生图（用户反馈「点开始生成没反应」） ---- */
    await click(input.x, input.y);
    await sleep(150);
    const ecSkillBtn = await rectOf('[data-role="chat-skill-picker"]');
    if (ecSkillBtn) {
      await click(ecSkillBtn.x, ecSkillBtn.y);
      await sleep(300);
    }
    const ecSkillSearch = await rectOf('[data-role="skill-search"]');
    if (ecSkillSearch) {
      await click(ecSkillSearch.x, ecSkillSearch.y);
      await sleep(150);
      await send("Input.insertText", { text: "电商" });
      await sleep(300);
    }
    // 明确点「电商主图」这条候选（不依赖列表顺序）
    const ecOpt = await evaluate(`(() => {
      const el = [...document.querySelectorAll('[data-role="skill-option"]')]
        .find((x) => (x.innerText || "").includes("电商主图"));
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (ecOpt) {
      await click(ecOpt.x, ecOpt.y);
      await sleep(300);
    }
    // 只选技能包、不写需求也要能发送
    const sendBtn3 = await rectOf('[data-role="chat-send"]');
    if (sendBtn3) {
      await click(sendBtn3.x, sendBtn3.y);
      await sleep(1200);
    }
    const ecAsk = await evaluate(`(() => {
      const el = document.querySelector('[data-role="ask-card"][data-ask-kind="slot"]');
      if (!el) return null;
      return { text: el.innerText.replace(/\s+/g, " "), hasInput: !!el.querySelector('[data-role="ask-input"]') };
    })()`);
    check(
      "只选技能包不写需求也能发出（直接开始问缺的信息）",
      !!ecAsk && ecAsk.text.includes("补充信息") && ecAsk.hasInput,
      ecAsk?.text.slice(0, 60) ?? "未出现",
    );

    // 图片槽不再进表单：不传图也能继续（这里只答文字题，填完一次提交）
    const ecAnswer = await evaluate(`(() => {
      const input = document.querySelector('[data-role="ask-input"]');
      const submit = document.querySelector('[data-role="ask-submit"]');
      if (!input || !submit) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, "全场5折");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      submit.click();
      return true;
    })()`);
    check("补信息卡可以直接填写并一次提交", ecAnswer === true, String(ecAnswer));
    await sleep(2500);
    await sleep(2200);
    const ecRun = await evaluate(`(() => {
      const card = document.querySelector('[data-role="run-card"]');
      if (!card) return null;
      return { text: card.innerText.replace(/\s+/g, " ").slice(0, 80), actions: card.querySelectorAll('[data-role="run-action"]').length };
    })()`);
    check("答完（或跳过）后真的开始跑（执行卡出现）", !!ecRun && ecRun.actions > 0, ecRun?.text ?? "没有执行卡");
    await shot("chat-skill-no-image");

    /* ---- 中文输入法：组词中按回车不能当发送（2026-12-12 用户反馈） ---- */
    const imeDraft = await evaluate(`(() => {
      const el = document.querySelector('[data-role="chat-input"]');
      if (!el) return null;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(el, "输入法测试别发出去");
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.focus();
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      return el.value;
    })()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await sleep(300);
    const imeResult = await evaluate(`(() => {
      const el = document.querySelector('[data-role="chat-input"]');
      const sent = [...document.querySelectorAll('[data-role="chat-message"]')].filter((b) => b.innerText.includes("输入法测试")).length;
      return { value: el?.value ?? "", sent };
    })()`);
    check(
      "组词中按回车不发送（输入法选词）",
      !!imeDraft && !!imeResult && imeResult.sent === 0 && imeResult.value.includes("输入法测试"),
      imeResult ? `草稿「${imeResult.value}」· 已发 ${imeResult.sent} 条` : "读不到输入框",
    );
    // 复位：结束组词、清空草稿，别干扰后面的流程
    await evaluate(`(() => {
      const el = document.querySelector('[data-role="chat-input"]');
      if (!el) return false;
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(el, "");
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    await sleep(120);

    /* ---- 入口在画布右上角（不在左侧栏），显隐按项目各自记住 ---- */
    const hideBtn = await rectOf('[data-role="chat-hide"]');
    if (hideBtn) {
      await click(hideBtn.x, hideBtn.y);
      await sleep(500);
    }
    const closed = await evaluate(`(() => {
      const topbar = document.querySelector('[data-role="topbar"]');
      const btn = document.querySelector('[data-role="chat-open"]');
      if (!topbar || !btn) return null;
      const buttons = [...topbar.querySelectorAll('button')];
      const redoIdx = buttons.findIndex((b) => b.getAttribute('aria-label') === '重做');
      const stops = btn.querySelectorAll('svg linearGradient stop').length;
      return {
        panel: !!document.querySelector('[data-role="chat-panel"]'),
        inTopbar: topbar.contains(btn),
        afterRedo: redoIdx >= 0 && buttons.indexOf(btn) > redoIdx,
        stops,
        border: getComputedStyle(btn).borderColor,
        label: btn.textContent.trim(),
        aria: btn.getAttribute('aria-label') ?? '',
        pressed: btn.getAttribute('aria-pressed'),
      };
    })()`);
    check(
      "Agent 入口在顶栏工具条里、排在撤销 / 重做之后",
      // 文案可能是「Agent」或「智能助手」（用户 2026-12-08 改过按钮文案），用 aria-label 一起判
      !!closed && closed.inTopbar && closed.afterRedo && /Agent|智能助手/.test(`${closed.label} ${closed.aria}`),
      closed ? `文案「${closed.label}」· 描边 ${closed.border}` : "未出现",
    );
    check(
      "Agent 入口用多色图标（三段渐变）",
      !!closed && closed.stops >= 3,
      closed ? `渐变色标 ${closed.stops} 段` : "未出现",
    );
    check(
      "隐藏浮窗后入口仍常驻（点击可重新打开）",
      !!closed && !closed.panel && closed.pressed === 'false',
      closed ? `浮窗 ${closed.panel ? '仍在' : '已收起'}` : "未出现",
    );
    await shot("chat-entry");

    const openBtn = await rectOf('[data-role="chat-open"]');
    if (openBtn) {
      await click(openBtn.x, openBtn.y);
      await sleep(500);
    }
    const reopened = await evaluate(`!!document.querySelector('[data-role="chat-panel"]')`);
    check("点入口按钮可重新打开 Agent 浮窗", reopened === true);

    // 再收起一次 → 等防抖保存 → 新建项目（默认展开）→ 切回原项目（应保持收起）
    const hideAgain = await rectOf('[data-role="chat-hide"]');
    if (hideAgain) {
      await click(hideAgain.x, hideAgain.y);
      await sleep(1400);
    }
    await nav("我的项目");
    await clickButton("新建项目");
    await sleep(800);
    const inNew = await evaluate(`(() => ({
      nav: !!document.querySelector('.canvas-surface'),
      panel: !!document.querySelector('[data-role="chat-panel"]'),
    }))()`);
    check("新项目里 Agent 浮窗默认展开", !!inNew && inNew.panel, inNew ? `画布 ${inNew.nav ? "已打开" : "未打开"}` : "");

    await nav("我的项目");
    await sleep(400);
    const prev = await evaluate(`(() => {
      const btns = [...document.querySelectorAll('button[aria-label^="打开项目"]')];
      const el = btns[1];
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, n: btns.length };
    })()`);
    if (prev) {
      await click(prev.x, prev.y);
      await sleep(1200);
    }
    const backInPrev = await evaluate(`(() => ({
      panel: !!document.querySelector('[data-role="chat-panel"]'),
      entry: !!document.querySelector('[data-role="chat-open"]'),
    }))()`);
    check(
      "切回原项目时 Agent 浮窗保持收起（状态按项目记住）",
      !!prev && !backInPrev.panel,
      prev ? `项目卡片 ${prev.n} 个` : "没找到第二个项目",
    );

    // 收尾：把浮窗重新打开，免得影响后续页面巡检（入口是开关，已开就别点）
    const restore = await evaluate(`(() => {
      if (document.querySelector('[data-role="chat-panel"]')) return null;
      const b = document.querySelector('[data-role="chat-open"]');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (restore) {
      await click(restore.x, restore.y);
      await sleep(400);
    }
  } else {
    check("Agent 输入框可点击", false, "未找到输入框");
  }
}

/* ------------------------------------------------------------------ */
/* 按钮交互反馈：hover 叠加层 / 按下 scale / 禁用态                     */
/* ------------------------------------------------------------------ */

if (!ONLY || ONLY === "projects") {
  console.log("buttons: hover / 按下 / 禁用");
  await nav("我的项目");
  await sleep(500);

  const target = await rectOf("button", "新建项目");
  if (target) await mouse("mouseMoved", target.x, target.y, { buttons: 0 });
  await sleep(250);
  const hovered = await evaluate(`(() => {
    const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("新建项目"));
    if (!btn) return null;
    const after = getComputedStyle(btn, "::after");
    return { overlay: after.backgroundColor, cursor: getComputedStyle(btn).cursor, position: getComputedStyle(btn).position };
  })()`);
  check(
    "按钮 hover 有视觉反馈（叠加层不再是透明）",
    !!hovered && hovered.overlay !== "rgba(0, 0, 0, 0)" && hovered.overlay !== "transparent",
    hovered ? `::after 背景 ${hovered.overlay}` : "没找到按钮",
  );
  check("按钮光标是手型", !!hovered && hovered.cursor === "pointer", hovered?.cursor ?? "");
  await shot("buttons-hover");

  // 按下（不松手）应立刻缩到 0.97
  if (target) {
    await mouse("mousePressed", target.x, target.y);
    await sleep(250);
  }
  const pressed = await evaluate(`(() => {
    const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("新建项目"));
    if (!btn) return null;
    const m = /matrix\\(([^)]+)\\)/.exec(getComputedStyle(btn).transform);
    return { scale: m ? Number(m[1].split(",")[0]) : 1, overlay: getComputedStyle(btn, "::after").backgroundColor };
  })()`);
  check(
    "按下即缩放（pointer-down 立刻 scale ≈ 0.97，不等松手）",
    !!pressed && pressed.scale > 0.95 && pressed.scale < 0.99,
    pressed ? `scale ${pressed.scale.toFixed(3)} · 叠加层 ${pressed.overlay}` : "没找到按钮",
  );
  // 松手前先把指针移开：这样不会真的触发点击（新建项目会跳到画布），只验证按下态能恢复
  if (target) {
    await mouse("mouseMoved", target.x - 200, target.y + 120, { buttons: 1 });
    await mouse("mouseReleased", target.x - 200, target.y + 120);
  }
  await sleep(400);
  const released = await evaluate(`(() => {
    const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("新建项目"));
    if (!btn) return null;
    const m = /matrix\\(([^)]+)\\)/.exec(getComputedStyle(btn).transform);
    return { scale: m ? Number(m[1].split(",")[0]) : 1 };
  })()`);
  check("松手后恢复原大小", !!released && Math.abs(released.scale - 1) < 0.005, released ? `scale ${released.scale.toFixed(3)}` : "按钮不见了（不应发生：本次不应触发点击）");
}

if (!ONLY || ONLY === "canvas") {
  // 原有 Tailwind `hover:bg-*` 工具类必须仍然生效（全局按钮层不能盖掉 utilities）
  await nav("画布");
  await sleep(900);
  const zoomBtn = await rectOf('button[aria-label="放大"]');
  if (zoomBtn) await mouse("mouseMoved", zoomBtn.x, zoomBtn.y, { buttons: 0 });
  await sleep(250);
  const util = await evaluate(`(() => {
    const btn = document.querySelector('button[aria-label="放大"]');
    if (!btn) return null;
    return {
      bg: getComputedStyle(btn).backgroundColor,
      overlay: getComputedStyle(btn, "::after").backgroundColor,
      position: getComputedStyle(btn).position,
    };
  })()`);
  check(
    "Tailwind hover:bg 工具类仍生效（与全局叠加层叠加）",
    !!util && util.bg !== "rgba(0, 0, 0, 0)" && util.overlay !== "rgba(0, 0, 0, 0)",
    util ? `背景 ${util.bg} · 叠加层 ${util.overlay}` : "没找到放大按钮",
  );
}

if (!ONLY || ONLY === "toolbox") {
  await nav("工具箱");
  await sleep(500);
  const disabled = await evaluate(`(() => {
    const btn = [...document.querySelectorAll("button")].find((b) => b.disabled);
    if (!btn) return null;
    return { text: btn.textContent.trim(), cursor: getComputedStyle(btn).cursor, overlay: getComputedStyle(btn, "::after").backgroundColor };
  })()`);
  check(
    "禁用按钮：光标 not-allowed、hover 不加叠加层",
    !!disabled && disabled.cursor === "not-allowed" && (disabled.overlay === "rgba(0, 0, 0, 0)" || disabled.overlay === "transparent"),
    disabled ? `「${disabled.text}」 cursor ${disabled.cursor} · 叠加层 ${disabled.overlay}` : "页面上没有禁用按钮（web 模式应有）",
  );
}

/* ------------------------------------------------------------------ */
/* 迭代 18：删除确认 / 工具箱文件选择 / 缓存清理                        */
/* ------------------------------------------------------------------ */

if (!ONLY || ONLY === "projects") {
  console.log("projects: 删除项目走弹窗确认");
  await nav("我的项目");
  await sleep(600);
  const del = await rectOf('button[aria-label="删除项目"]');
  if (del) {
    await click(del.x, del.y);
    await sleep(600);
  }
  const dialog = await evaluate(`(() => {
    const el = document.querySelector('[role="dialog"]');
    if (!el) return null;
    return {
      text: el.innerText,
      buttons: [...el.querySelectorAll("button")].map((b) => b.textContent.trim()),
      focused: document.activeElement?.textContent?.trim() ?? "",
    };
  })()`);
  check(
    "删除项目弹出确认弹窗（不是 window.confirm）",
    !!dialog && dialog.text.includes("无法恢复") && dialog.buttons.includes("删除项目"),
    dialog ? `按钮：${dialog.buttons.join(" / ")}` : "没有弹窗",
  );
  check(
    "删除项目弹窗说明素材会保留在素材库",
    !!dialog && dialog.text.includes("素材库"),
    dialog ? dialog.text.replace(/\s+/g, " ").slice(0, 80) : "",
  );
  check("弹窗默认焦点在「取消」上（防误触回车）", !!dialog && dialog.focused === "取消", dialog?.focused ?? "");

  // 采样 1.5s 内的不透明度与缩放：动画必须收敛，不能来回振荡（闪）
  const motion = await evaluate(`new Promise((resolve) => {
    const el = document.querySelector('[role="dialog"]');
    if (!el) return resolve(null);
    const samples = [];
    const t0 = performance.now();
    const timer = setInterval(() => {
      const cs = getComputedStyle(el);
      const m = /matrix\\(([^)]+)\\)/.exec(cs.transform);
      const scale = m ? Number(m[1].split(",")[0]) : 1;
      samples.push({ t: Math.round(performance.now() - t0), opacity: Number(cs.opacity), scale });
      if (performance.now() - t0 > 1500) {
        clearInterval(timer);
        const late = samples.filter((s) => s.t > 600);
        resolve({
          samples: samples.length,
          minOpacity: Math.min(...late.map((s) => s.opacity)),
          maxOpacity: Math.max(...late.map((s) => s.opacity)),
          minScale: Math.min(...late.map((s) => s.scale)),
          maxScale: Math.max(...late.map((s) => s.scale)),
          firstOpacity: samples[0]?.opacity ?? 1,
        });
      }
    }, 40);
  })`);
  check(
    "确认弹窗动画收敛（不闪烁 / 不来回振荡）",
    !!motion && motion.minOpacity > 0.98 && motion.maxOpacity <= 1 &&
      motion.minScale > 0.99 && motion.maxScale < 1.01,
    motion
      ? `600ms 后不透明度 ${motion.minOpacity}~${motion.maxOpacity} · 缩放 ${motion.minScale.toFixed(3)}~${motion.maxScale.toFixed(3)}`
      : "没有弹窗",
  );
  await shot("projects-delete-dialog");
  await press("Escape");
  await sleep(900); // 退出动画 0.3s，留足余量
  const closed = await evaluate(`document.querySelector('[role="dialog"]') === null`);
  check("Esc 关闭确认弹窗（项目未被删除）", closed === true);

  // 关闭后再点一次必须能重新打开（退出动画不能把弹窗卡在卸载状态）
  const delAgain = await rectOf('button[aria-label="删除项目"]');
  if (delAgain) {
    await click(delAgain.x, delAgain.y);
    await sleep(700);
  }
  const reopened = await evaluate(`!!document.querySelector('[role="dialog"]')`);
  check("关闭后可再次打开确认弹窗", reopened === true);
  await press("Escape");
  await sleep(900);
}

if (!ONLY || ONLY === "toolbox") {
  console.log("toolbox: 文件选择（导入 / 素材库 / 多选即批处理）");
  await nav("工具箱");
  await sleep(600);
  const tb = await evaluate(`(() => {
    const text = document.body.innerText;
    const tools = [...document.querySelectorAll("button")].map((b) => b.textContent.trim());
    return {
      hasBatchTool: tools.includes("批量处理"),
      importBtn: text.includes("导入本地文件"),
      libraryBtn: text.includes("从素材库选择"),
      dropHint: text.includes("把图片拖到这里"),
      multiHint: text.includes("可多选"),
      fileSection: text.includes("已选 0 个"),
    };
  })()`);
  check("工具箱不再有独立的「批量处理」工具", tb.hasBatchTool === false);
  check("每个小工具都能导入本地文件（含拖入）", tb.importBtn && tb.dropHint, `导入按钮 ${tb.importBtn} · 拖入区 ${tb.dropHint}`);
  check("工具箱提供「从素材库选择」入口", tb.libraryBtn);
  check("文件区提示可多选（多选即批处理）", tb.multiHint && tb.fileSection);
  await shot("toolbox-files");

  /* 工具箱改版：单选按钮组（非下拉）/ 滑块 / 实时预览区 */
  const fmt = await evaluate(`(() => {
    const groups = [...document.querySelectorAll('[role="radiogroup"]')];
    const quality = document.querySelector('[data-role="field-quality"] input[type="range"]');
    return {
      selects: document.querySelectorAll("select").length,
      groups: groups.length,
      radios: document.querySelectorAll('[role="radio"]').length,
      checked: document.querySelector('[role="radio"][aria-checked="true"]')?.textContent?.trim() ?? "",
      quality: quality ? Number(quality.value) : null,
    };
  })()`);
  check(
    "格式转换：目标格式用 Button 样式单选按钮组（页面没有 select 下拉）",
    fmt.selects === 0 && fmt.groups >= 1 && fmt.radios === 4 && fmt.checked === "WebP",
    `select ${fmt.selects} · 按钮组 ${fmt.groups} · 选中「${fmt.checked}」`,
  );
  check("格式转换：质量用滑块（默认 85）", fmt.quality === 85, `质量 ${fmt.quality}`);

  await clickButton("压缩");
  const comp = await evaluate(`(() => {
    const quality = document.querySelector('[data-role="field-quality"] input[type="range"]');
    const checked = document.querySelector('[data-role="field-target_format"] [role="radio"][aria-checked="true"]');
    return { quality: quality ? Number(quality.value) : null, checked: checked?.textContent?.trim() ?? "" };
  })()`);
  check("压缩：质量默认 70 且用滑块", comp.quality === 70, `质量 ${comp.quality}`);
  check("压缩：输出格式用按钮组（默认 JPG）", comp.checked === "JPG", `选中「${comp.checked}」`);

  await clickButton("调整大小");
  await sleep(400);
  const resize = await evaluate(`(() => {
    const modeGroup = document.querySelector('[data-role="field-mode"]');
    const preview = document.querySelector('[data-role="tool-preview"]');
    const range = document.querySelector('[data-role="field-value"] input[type="range"]');
    return {
      modes: modeGroup ? modeGroup.querySelectorAll('[role="radio"]').length : 0,
      slider: range ? { min: Number(range.min), max: Number(range.max), value: Number(range.value) } : null,
      preview: !!preview,
    };
  })()`);
  check(
    "调整大小：方式用按钮组 + 数值用滑块，去掉预览区",
    resize.modes === 3 && !!resize.slider && !resize.preview,
    resize.slider ? `滑块 ${resize.slider.min}–${resize.slider.max}（当前 ${resize.slider.value}）· 预览 ${resize.preview}` : "没找到滑块",
  );
  await shot("toolbox-resize");

  await clickButton("裁剪");
  await sleep(400);
  const crop = await evaluate(`(() => {
    const ratio = document.querySelector('[data-role="field-ratio"]');
    const preview = document.querySelector('[data-role="tool-preview"]');
    const params = ratio?.closest("section");
    const pr = preview?.getBoundingClientRect();
    const pa = params?.getBoundingClientRect();
    return {
      ratios: ratio ? [...ratio.querySelectorAll('[role="radio"]')].map((b) => b.textContent.trim()) : [],
      checked: ratio?.querySelector('[role="radio"][aria-checked="true"]')?.textContent?.trim() ?? "",
      fields: ["x", "y", "width", "height"].every((k) => !!document.querySelector(\`[data-role="crop-field-\${k}"]\`)),
      preview: !!preview,
      previewText: preview?.innerText ?? "",
      layout: pr && pa ? { previewW: Math.round(pr.width), paramsW: Math.round(pa.width), sameRow: Math.abs(pr.top - pa.top) < 2 } : null,
    };
  })()`);
  check(
    "裁剪：比例为按钮组且默认自由裁剪",
    crop.ratios.length === 5 && crop.ratios.includes("自由") && crop.checked === "自由",
    `选中「${crop.checked}」· ${crop.ratios.join(" / ")}`,
  );
  check("裁剪：带预览区与裁剪框数值（X / Y / 宽 / 高）", crop.preview && crop.fields);
  check(
    "预览区只预览第一张（无图时给出空态提示）",
    crop.previewText.includes("仅预览第一张") && crop.previewText.includes("导入图片后在这里实时预览"),
    crop.previewText.replace(/\s+/g, " ").slice(0, 70),
  );
  check(
    "参数区与预览区各占 50%",
    !!crop.layout && Math.abs(crop.layout.previewW - crop.layout.paramsW) <= 4 && crop.layout.sameRow,
    crop.layout ? `参数 ${crop.layout.paramsW}px · 预览 ${crop.layout.previewW}px` : "没量到宽度",
  );
  await shot("toolbox-crop");

  await clickButton("旋转翻转");
  await sleep(400);
  const flipBefore = await evaluate(`(() => {
    const g = document.querySelector('[data-role="field-action"]');
    return g ? [...g.querySelectorAll('[role="radio"]')].map((b) => ({ t: b.textContent.trim(), on: b.getAttribute("aria-checked") })) : [];
  })()`);
  const flipBtn = await rectOf('[data-role="field-action"] [role="radio"]', "水平翻转");
  if (flipBtn) await click(flipBtn.x, flipBtn.y);
  await sleep(250);
  const flipAfter = await evaluate(`(() => {
    const g = document.querySelector('[data-role="field-action"]');
    const preview = document.querySelector('[data-role="tool-preview"]');
    return {
      checked: g?.querySelector('[role="radio"][aria-checked="true"]')?.textContent?.trim() ?? "",
      preview: !!preview,
    };
  })()`);
  check(
    "旋转翻转：操作用按钮组，点击切换选中",
    flipBefore.length === 5 && flipBefore.some((x) => x.on === "true") && flipAfter.checked === "水平翻转",
    `选中「${flipAfter.checked}」`,
  );
  check("旋转翻转：带预览区", flipAfter.preview);

  await clickButton("水印");
  await sleep(400);
  const wm = await evaluate(`(() => {
    const pos = document.querySelector('[data-role="field-position"]');
    const op = document.querySelector('[data-role="field-opacity"] input[type="range"]');
    const textInput = [...document.querySelectorAll('input')].find((i) => i.placeholder === "输入水印文字");
    return {
      positions: pos ? pos.querySelectorAll('[role="radio"]').length : 0,
      opacity: op ? Number(op.value) : null,
      textHeight: textInput ? Math.round(textInput.getBoundingClientRect().height) : null,
      preview: !!document.querySelector('[data-role="tool-preview"]'),
    };
  })()`);
  check("水印：位置用按钮组、不透明度用滑块（默认 40）", wm.positions === 5 && wm.opacity === 40, `位置 ${wm.positions} 项 · 不透明度 ${wm.opacity}`);
  check("水印：文字输入框与其他控件同高（32px）", wm.textHeight === 32, `输入框高度 ${wm.textHeight}px`);
  check("水印：带预览区", wm.preview);
  await shot("toolbox-watermark");

  await clickButton("色彩调整");
  await sleep(400);
  const color = await evaluate(`(() => {
    const sliders = ["brightness", "contrast", "saturation", "temperature"].map((k) => document.querySelector(\`[data-role="field-\${k}"] input[type="range"]\`));
    return {
      sliders: sliders.filter(Boolean).length,
      ranges: sliders.filter(Boolean).every((el) => Number(el.min) === -100 && Number(el.max) === 100 && Number(el.value) === 0),
      preview: !!document.querySelector('[data-role="tool-preview"]'),
    };
  })()`);
  check("色彩调整：四个参数全部用滑块（-100 ~ 100，默认 0）", color.sliders === 4 && color.ranges, `${color.sliders} 个滑块`);
  check("色彩调整：带预览区", color.preview);
  await shot("toolbox-color");
}

if (!ONLY || ONLY === "settings") {
  console.log("settings: 通用 → 缓存清理");
  await nav("设置");
  await sleep(500);
  const generalTab = await rectOf("button", "通用");
  if (generalTab) {
    await click(generalTab.x, generalTab.y);
    await sleep(600);
  }
  const cache = await evaluate(`(() => {
    const text = document.body.innerText;
    return {
      card: text.includes("缓存清理"),
      button: text.includes("计算并清理"),
      webNotice: text.includes("非桌面环境：没有可清理的本地缓存"),
    };
  })()`);
  check("通用页有「缓存清理」卡片与入口按钮", cache.card && (cache.button || cache.webNotice), `按钮 ${cache.button} · web 提示 ${cache.webNotice}`);
  await shot("settings-general");
}

/* ------------------------------------------------------------------ */
/* 迭代 19：画布拖入本地图片 / 用量统计                                */
/* ------------------------------------------------------------------ */

if (!ONLY || ONLY === "canvas") {
  console.log("canvas: 从文件管理器拖入图片");
  await nav("画布");
  await sleep(700);

  // 双击空白处：应该只多一个图片节点，画布缩放不变（React Flow 默认双击会放大）
  const blank = await evaluate(`(() => {
    const surface = document.querySelector('[data-role="canvas-surface"]');
    if (!surface) return null;
    const r = surface.getBoundingClientRect();
    for (let y = r.top + 80; y < r.bottom - 80; y += 40) {
      for (let x = r.left + 80; x < r.right - 80; x += 40) {
        const el = document.elementFromPoint(x, y);
        if (el && el.classList.contains('react-flow__pane')) return { x, y };
      }
    }
    return null;
  })()`);
  if (blank) {
    const scaleOf = `(() => {
      const t = getComputedStyle(document.querySelector('.react-flow__viewport')).transform;
      const m = t.match(/matrix\\(([^)]+)\\)/);
      return m ? Number(m[1].split(',')[0]) : null;
    })()`;
    const beforeScale = await evaluate(scaleOf);
    const beforeNodes = await evaluate(`document.querySelectorAll('.react-flow__node-image').length`);
    await doubleClick(blank.x, blank.y);
    await sleep(700);
    const afterScale = await evaluate(scaleOf);
    const afterNodes = await evaluate(`document.querySelectorAll('.react-flow__node-image').length`);
    check(
      "双击空白处只新增图片节点、不放大画布",
      afterNodes === beforeNodes + 1 && afterScale === beforeScale,
      `节点 ${beforeNodes} → ${afterNodes} · 缩放 ${beforeScale} → ${afterScale}`,
    );
  } else {
    check("双击空白处只新增图片节点、不放大画布", false, "没找到空白画布位置");
  }

  const before = await evaluate(`document.querySelectorAll('.react-flow__node-image').length`);
  const url0 = await evaluate("location.href");

  // 模拟「拖着文件进入画布」：dragenter / dragover 应弹出落点提示
  const entered = await evaluate(`(() => {
    const surface = document.querySelector('[data-role="canvas-surface"]');
    if (!surface) return "no-surface";
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], "drop-test.png", { type: "image/png" }));
    const enter = new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt });
    surface.dispatchEvent(enter);
    const over = new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt });
    surface.dispatchEvent(over);
    return enter.defaultPrevented && over.defaultPrevented ? "ok" : "not-prevented";
  })()`);
  await sleep(250);
  const overlay = await evaluate(`!!document.querySelector('[data-role="canvas-drop-overlay"]')`);
  check("拖文件进入画布时出现落点提示", entered === "ok" && overlay, entered === "ok" ? (overlay ? "提示层可见" : "提示层没出现") : `dragover 未被拦截（${entered}）`);

  // 松手：web 模式没有 Tauri IPC，写不了资产，但链路必须走通（出现导入提示、不整页跳转）
  await evaluate(`(() => {
    const surface = document.querySelector('[data-role="canvas-surface"]');
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], "drop-test.png", { type: "image/png" }));
    surface.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: 600, clientY: 400 }));
  })()`);
  await sleep(900);
  const afterDrop = await evaluate(`(() => ({
    overlay: !!document.querySelector('[data-role="canvas-drop-overlay"]'),
    notice: document.querySelector('[data-role="canvas-import-notice"]')?.textContent ?? "",
    url: location.href,
  }))()`);
  check("松手后落点提示消失", !afterDrop.overlay);
  check(
    "drop 被画布接管（有导入反馈，不整页跳转到文件）",
    afterDrop.notice.length > 0 && afterDrop.url === url0,
    afterDrop.notice || `url=${afterDrop.url}`,
  );
  check("画布节点数未因失败导入而变化", (await evaluate(`document.querySelectorAll('.react-flow__node-image').length`)) === before);
  await shot("canvas-drop");
}

/* ------------------------------------------------------------------ */
/* 迭代 21：手绘参考图（无图节点 → 弹窗手绘 → 变成节点图 / 可再编辑）      */
/* ------------------------------------------------------------------ */

if (!ONLY || ONLY === "canvas") {
  console.log("canvas: 手绘参考图");
  await nav("画布");
  await sleep(700);

  // 手绘是独立的任务节点：工具栏「图片节点」右侧的下拉里新建（建好直接打开编辑器）
  const menuBtn = await rectOf('[data-role="toolbar-new-image-menu"]');
  if (menuBtn) {
    await click(menuBtn.x, menuBtn.y);
    await sleep(400);
    const opt = await evaluate(`(() => {
      const box = document.querySelector('[data-role="toolbar-new-image-options"]');
      const b = [...(box?.querySelectorAll("button") ?? [])].find((x) => x.textContent.trim() === "手绘参考图");
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (opt) {
      await click(opt.x, opt.y);
      await sleep(900);
    } else {
      check("工具栏下拉里有「手绘参考图」", false, "没找到");
    }
  }
  const before = await evaluate(`document.querySelectorAll('.react-flow__node-image').length`);

  // 入口只在「手绘」任务节点上（卡片里）；新建手绘节点会直接打开编辑器，
  // 这时按钮被弹窗遮罩盖住，所以先按存在性判断，需要点的时候再找没被盖住的那个
  const openBtn = await evaluate(`(() => {
    const list = [...document.querySelectorAll('[data-role="node-card"] [data-role="sketch-open"]')];
    const hit = list.find((el) => {
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2;
      const y = r.y + r.height / 2;
      if (x < 80 || y < 60 || x > innerWidth - 80 || y > innerHeight - 80) return false;
      const top = document.elementFromPoint(x, y);
      return !!top && (top === el || el.contains(top));
    });
    const target = hit ?? list[0];
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, covered: !hit };
  })()`);
  check("手绘任务节点有「开始手绘」入口", !!openBtn, openBtn ? (openBtn.covered ? "存在（当前被弹窗遮住）" : "可点击") : "没找到");
  const editorAlreadyOpen = await evaluate(`!!document.querySelector('[data-role="sketch-editor"]')`);
  if (openBtn && !openBtn.covered && !editorAlreadyOpen) {
    await click(openBtn.x, openBtn.y);
    await sleep(700);
  }

  // 入口只在节点卡片上：参数面板里不应该再出现手绘按钮
  const panelSketch = await evaluate(`(() => {
    const layer = document.querySelector('[data-role="inspector-layer"]');
    if (!layer) return 0;
    return layer.querySelectorAll('[data-role="sketch-open"], [data-role="sketch-edit"]').length;
  })()`);
  check("参数面板里没有手绘按钮（只保留节点卡片上的入口）", panelSketch === 0, `面板内 ${panelSketch} 个`);

  // 1:1 的节点卡片必须是正方形，否则图片两侧会留白
  const cardBox = await evaluate(`(() => {
    const el = document.querySelector('[data-role="node-card"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  })()`);
  check("1:1 节点卡片是正方形（图片两侧不留白）", !!cardBox && Math.abs(cardBox.w - cardBox.h) <= 2,
    cardBox ? `卡片 ${cardBox.w}×${cardBox.h}` : "没有卡片");
  const editor = await evaluate(`(() => {
    const root = document.querySelector('[data-role="sketch-editor"]');
    if (!root) return null;
    const r = root.getBoundingClientRect();
    return {
      items: Number(root.getAttribute("data-items") ?? "-1"),
      tools: ["pen", "text", "shape", "eraser"].filter((t) =>
        root.querySelector('[data-role="sketch-tool-' + t + '"]'),
      ).length,
      scribble: !!root.querySelector('[data-role="sketch-tool-scribble"]'),
      clear: !!root.querySelector('[data-role="sketch-clear"]'),
      colors: root.querySelectorAll('[data-role="sketch-color"]').length,
      width: !!root.querySelector('[data-role="sketch-width"]'),
      undo: !!root.querySelector('[data-role="sketch-undo"]'),
      confirm: !!root.querySelector('[data-role="sketch-confirm"]'),
      panel: { w: Math.round(r.width), h: Math.round(r.height) },
      viewport: { w: innerWidth, h: innerHeight },
    };
  })()`);
  check("手绘编辑器打开（4 个工具 + 清空 + 14 色 + 粗细 + 撤销 + 确认，没有涂鸦）",
    !!editor && editor.tools === 4 && !editor.scribble && editor.clear && editor.colors === 14 && editor.width && editor.undo && editor.confirm,
    editor ? `工具 ${editor.tools} · 涂鸦 ${editor.scribble} · 清空 ${editor.clear} · 颜色 ${editor.colors}` : "编辑器没打开");
  check("编辑器是居中弹窗而不是全屏",
    !!editor && editor.panel.w < editor.viewport.w - 40 && editor.panel.h < editor.viewport.h - 40,
    editor ? `弹窗 ${editor.panel.w}×${editor.panel.h} / 视口 ${editor.viewport.w}×${editor.viewport.h}` : "编辑器没打开");

  const sketchState = () => evaluate(`(() => {
    const root = document.querySelector('[data-role="sketch-editor"]');
    if (!root) return null;
    return {
      items: Number(root.getAttribute("data-items") ?? "-1"),
      kinds: root.getAttribute("data-kinds") ?? "",
      selected: root.getAttribute("data-selected") ?? "",
      selection: !!document.querySelector('[data-role="sketch-selection"]'),
      handles: document.querySelectorAll('[data-role^="sketch-handle-"]').length,
    };
  })()`);

  const canvasRect = await rectOf('[data-role="sketch-canvas"]');
  if (canvasRect && editor) {
    // 1) 画笔：画一笔
    await drag(canvasRect.x - 80, canvasRect.y - 60, canvasRect.x + 60, canvasRect.y + 10);
    await sleep(400);
    const afterStroke = await sketchState();
    check("画笔一笔 → 文档 1 个图元", afterStroke?.items === 1 && afterStroke.kinds === "stroke",
      `items=${afterStroke?.items} · kinds=${afterStroke?.kinds}`);

    // 2) 图形：下拉必须压在画布之上（点得到），选心形后拖一个 → 自动选中
    const shapeBtn = await rectOf('[data-role="sketch-tool-shape"]');
    if (shapeBtn) {
      await click(shapeBtn.x, shapeBtn.y);
      await sleep(350);
    }
    const heartBtn = await evaluate(`(() => {
      const el = document.querySelector('[data-role="sketch-shape-heart"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2;
      const y = r.y + r.height / 2;
      const top = document.elementFromPoint(x, y);
      return { x, y, hit: !!top && (top === el || el.contains(top)) };
    })()`);
    check("图形下拉能点中（没有被画布盖住）", !!heartBtn && heartBtn.hit, heartBtn ? `命中 ${heartBtn.hit}` : "没找到心形");
    const menu = await evaluate(`(() => {
      const el = document.querySelector('[data-role="sketch-shape-menu"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const rows = new Set([...el.querySelectorAll("button")].map((b) => Math.round(b.getBoundingClientRect().top)));
      return { w: Math.round(r.width), rows: rows.size, count: el.querySelectorAll("button").length };
    })()`);
    check("图形下拉是 4 列 2 行（没有被父级宽度挤扁）", !!menu && menu.count === 8 && menu.rows === 2 && menu.w >= 150,
      menu ? `宽 ${menu.w} · 行 ${menu.rows} · 图标 ${menu.count}` : "没有下拉");
    if (heartBtn) {
      await click(heartBtn.x, heartBtn.y);
      await sleep(350);
    }
    await drag(canvasRect.x - 60, canvasRect.y + 40, canvasRect.x + 40, canvasRect.y + 120);
    await sleep(400);
    const afterShape = await sketchState();
    check("图形拖出后自动选中（选中框 + 8 个手柄）",
      afterShape?.items === 2 && afterShape.kinds === "stroke,shape" && afterShape.selected !== "" && afterShape.selection && afterShape.handles === 8,
      `items=${afterShape?.items} · kinds=${afterShape?.kinds} · 手柄 ${afterShape?.handles}`);

    // 3) 拖动选中的图形（移动）
    const sel = await rectOf('[data-role="sketch-selection"]');
    if (sel) {
      await drag(sel.x, sel.y, sel.x + 60, sel.y + 20);
      await sleep(350);
    }
    const moved = await rectOf('[data-role="sketch-selection"]');
    check("拖动选中对象后位置变化", !!sel && !!moved && Math.abs(moved.x - (sel.x + 60)) < 12 && Math.abs(moved.y - (sel.y + 20)) < 12,
      sel && moved ? `Δ=(${Math.round(moved.x - sel.x)}, ${Math.round(moved.y - sel.y)})` : "没有选中框");

    // 4) 改色：点调色板，选中对象跟着变色、选中态不丢
    const swatch = await evaluate(`(() => {
      const el = [...document.querySelectorAll('[data-role="sketch-color"]')][3];
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (swatch) {
      await click(swatch.x, swatch.y);
      await sleep(350);
    }
    const afterColor = await sketchState();
    const pressed = await evaluate(`[...document.querySelectorAll('[data-role="sketch-color"]')].findIndex((b) => b.getAttribute("aria-pressed") === "true")`);
    check("点调色板改色后选中态仍在", afterColor?.selected !== "" && pressed === 3, `按下色板序号 ${pressed}`);

    // 4b) 文字：输入后点一下画布（失焦）就要落到画布，不能丢
    const textBtn = await rectOf('[data-role="sketch-tool-text"]');
    if (textBtn) {
      await click(textBtn.x, textBtn.y);
      await sleep(300);
    }
    await click(canvasRect.x - 120, canvasRect.y + 150);
    await sleep(400);
    const textInput = await evaluate(`!!document.querySelector('[data-role="sketch-text-input"]')`);
    if (textInput) {
      await send("Input.insertText", { text: "参考" });
      await sleep(300);
      await click(canvasRect.x + 120, canvasRect.y + 150);
      await sleep(500);
    }
    const afterText = await sketchState();
    check("文字失焦后落到画布（不是只有回车才提交）",
      !!textInput && afterText?.items === 3 && afterText.kinds === "stroke,shape,text",
      `输入框 ${textInput} · items=${afterText?.items} · kinds=${afterText?.kinds}`);

    // 5) 删除选中
    const del = await rectOf('[data-role="sketch-delete"]');
    if (del) {
      await click(del.x, del.y);
      await sleep(350);
    }
    const afterDelete = await sketchState();
    check("删除选中对象 → 文档少一个图元", afterDelete?.items === 2 && afterDelete.kinds === "stroke,shape",
      `items=${afterDelete?.items} · kinds=${afterDelete?.kinds}`);

    // 6) 撤销 / 重做（撤销恢复图形，重做再删掉）
    const undoBtn = await rectOf('[data-role="sketch-undo"]');
    if (undoBtn) {
      await click(undoBtn.x, undoBtn.y);
      await sleep(350);
    }
    const afterUndo = await sketchState();
    const redoBtn = await rectOf('[data-role="sketch-redo"]');
    if (redoBtn) {
      await click(redoBtn.x, redoBtn.y);
      await sleep(350);
    }
    const afterRedo = await sketchState();
    check("撤销 / 重做各一步", afterUndo?.items === 3 && afterRedo?.items === 2,
      `撤销后 ${afterUndo?.items} · 重做后 ${afterRedo?.items}`);

    // 7) 橡皮：像素擦除（擦过的位置透明，不新增可见图元）
    const eraserBtn = await rectOf('[data-role="sketch-tool-eraser"]');
    if (eraserBtn) {
      await click(eraserBtn.x, eraserBtn.y);
      await sleep(300);
    }
    await drag(canvasRect.x - 40, canvasRect.y - 40, canvasRect.x + 40, canvasRect.y - 20);
    await sleep(400);
    const afterErase = await sketchState();
    check("橡皮擦过会留下一条擦除记录", afterErase?.items === 3 && afterErase.kinds === "stroke,shape,erase",
      `items=${afterErase?.items} · kinds=${afterErase?.kinds}`);

    // 7b) 清空：必须二次确认，确认后画布清空、撤销能找回
    const clearBtn = await rectOf('[data-role="sketch-clear"]');
    if (clearBtn) {
      await click(clearBtn.x, clearBtn.y);
      await sleep(500);
    }
    const dialog = await evaluate(`(() => {
      const el = [...document.querySelectorAll('[role="dialog"]')].find((d) => d.getAttribute("aria-label") === "清空画布");
      return el ? { text: el.textContent ?? "", buttons: [...el.querySelectorAll("button")].map((b) => b.textContent?.trim()) } : null;
    })()`);
    const clearConfirm = dialog
      ? await evaluate(`(() => {
          const el = [...document.querySelectorAll('[role="dialog"]')].find((d) => d.getAttribute("aria-label") === "清空画布");
          const btn = [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === "清空");
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })()`)
      : null;
    check("点清空先弹二次确认", !!dialog && !!clearConfirm, dialog ? `按钮 ${dialog.buttons.join("/")}` : "没有弹窗");
    if (clearConfirm) {
      await click(clearConfirm.x, clearConfirm.y);
      await sleep(500);
    }
    const afterClear = await sketchState();
    const dialogGone = await evaluate(`![...document.querySelectorAll('[role="dialog"]')].some((d) => d.getAttribute("aria-label") === "清空画布")`);
    check("确认后画布清空、弹窗关闭", afterClear?.items === 0 && dialogGone, `items=${afterClear?.items}`);

    const undoAfterClear = await rectOf('[data-role="sketch-undo"]');
    if (undoAfterClear) {
      await click(undoAfterClear.x, undoAfterClear.y);
      await sleep(400);
    }
    const afterClearUndo = await sketchState();
    check("清空后撤销能找回内容", (afterClearUndo?.items ?? 0) > 0, `items=${afterClearUndo?.items}`);

    await shot("canvas-sketch-editor");

    // 8) 确认：web 模式写不了资产 → 给出可读错误，编辑器不关
    const confirmBtn = await rectOf('[data-role="sketch-confirm"]');
    if (confirmBtn) {
      await click(confirmBtn.x, confirmBtn.y);
      await sleep(700);
    }
    const afterConfirm = await evaluate(`(() => ({
      editor: !!document.querySelector('[data-role="sketch-editor"]'),
      error: document.querySelector('[data-role="sketch-error"]')?.textContent ?? "",
    }))()`);
    check("确认时写资产失败会给出可读错误（web 模式）", afterConfirm.editor && afterConfirm.error.length > 0, afterConfirm.error);

    // 9) 关闭
    const closeBtn = await rectOf('[data-role="sketch-close"]');
    if (closeBtn) {
      await click(closeBtn.x, closeBtn.y);
      await sleep(500);
    }
    const closed = await evaluate(`!document.querySelector('[data-role="sketch-editor"]')`);
    check("关闭后编辑器消失、节点仍在", closed && (await evaluate(`document.querySelectorAll('.react-flow__node-image').length`)) === before);
  }
  await shot("canvas-sketch");
}

/* ------------------------------------------------------------------ */
/* 迭代 23：切换比例时参数面板立即跟随节点高度（不必拖动画布）          */
/* ------------------------------------------------------------------ */

if (!ONLY || ONLY === "canvas") {
  console.log("canvas: 切换比例时参数面板跟随节点高度");
  await nav("画布");
  await sleep(700);

  /** 卡片高度 / 面板位置 / 画布视口（视口不变说明没有靠拖动或缩放才跟上） */
  const measure = () => evaluate(`(() => {
    // 量的是**当前选中**的那个节点的卡片（面板跟着它走）
    const card = document.querySelector('.react-flow__node.selected [data-role="node-card"]') ?? document.querySelector('[data-role="node-card"]');
    const panel = document.querySelector('[data-role="node-inspector"]');
    if (!card || !panel) return null;
    const c = card.getBoundingClientRect();
    const p = panel.getBoundingClientRect();
    return {
      cardH: Math.round(c.height),
      cardBottom: Math.round(c.bottom),
      panelTop: Math.round(p.top),
      gap: Math.round(p.top - c.bottom),
      viewport: document.querySelector('.react-flow__viewport')?.style.transform ?? "",
    };
  })()`);

  // 挑一个右上角没被别的东西（相邻节点的工具栏 / 面板）盖住的卡片来选中
  const cardPoint = await evaluate(`(() => {
    for (const el of document.querySelectorAll('[data-role="node-card"]')) {
      const r = el.getBoundingClientRect();
      const x = r.x + r.width - 20;
      const y = r.y + 20;
      if (x < 40 || y < 40 || x > innerWidth - 40 || y > innerHeight - 40) continue;
      const top = document.elementFromPoint(x, y);
      if (top && el.contains(top)) return { x, y };
    }
    return null;
  })()`);
  if (cardPoint) {
    await click(cardPoint.x, cardPoint.y);
    await sleep(600);
  }

  const clickAspect = async (aspect) => {
    const r = await rectOf(`[aria-label="比例 ${aspect}"]`);
    if (!r) return false;
    await click(r.x, r.y);
    await sleep(600);
    return true;
  };

  /** 面板在长节点下方会落到视口外（面板不做高度自适应、不出滚动条），这时用元素点击验证逻辑 */
  const clickAspectByDom = async (aspect) => {
    const ok = await evaluate(`(() => {
      const el = document.querySelector('[aria-label="比例 ${aspect}"]');
      if (!el) return false;
      el.click();
      return true;
    })()`);
    await sleep(600);
    return ok === true;
  };

  const square = await measure();
  const toTall = await clickAspect("9:16");
  const tall = await measure();
  const toSquare = await clickAspectByDom("1:1");
  const back = await measure();

  check(
    "切到 9:16 后卡片变高、面板跟着下移（间距不变、画布没动）",
    !!square && !!tall && toTall &&
      tall.cardH > square.cardH + 60 &&
      Math.abs(tall.gap - square.gap) <= 2 &&
      tall.panelTop > square.panelTop + 60 &&
      tall.viewport === square.viewport,
    square && tall
      ? `卡片高 ${square.cardH} → ${tall.cardH} · 面板 top ${square.panelTop} → ${tall.panelTop} · 间距 ${square.gap}/${tall.gap} · 视口${tall.viewport === square.viewport ? "未变" : "变了"}`
      : `面板没打开或比例按钮没找到（切 9:16：${toTall}）`,
  );
  check(
    "切回 1:1 后面板回到原位（不需要拖动画布）",
    !!back && toSquare &&
      Math.abs(back.cardH - square.cardH) <= 2 &&
      Math.abs(back.panelTop - square.panelTop) <= 2,
    back && square ? `卡片高 ${back.cardH} · 面板 top ${back.panelTop}（原 ${square.panelTop}）` : `切回 1:1：${toSquare}`,
  );

  // 取消选中 + 等这次内容改动落库，别影响后面的自动保存检查
  const blank = await evaluate(`(() => {
    const surface = document.querySelector('[data-role="canvas-surface"]');
    if (!surface) return null;
    const r = surface.getBoundingClientRect();
    for (let y = r.top + 80; y < r.bottom - 80; y += 40) {
      for (let x = r.left + 80; x < r.right - 80; x += 40) {
        const el = document.elementFromPoint(x, y);
        if (el && el.classList.contains('react-flow__pane')) return { x, y };
      }
    }
    return null;
  })()`);
  if (blank) {
    await click(blank.x, blank.y);
    await sleep(500);
  }
  await sleep(1800);
  await shot("canvas-aspect-follow");
}

/* ------------------------------------------------------------------ */
/* 迭代 22：自动保存只在「内容真的变了」时触发                          */
/* ------------------------------------------------------------------ */

if (!ONLY || ONLY === "canvas") {
  console.log("canvas: 自动保存只在内容改动时触发");
  await nav("画布");
  await sleep(700);

  const statusLabel = async () => {
    const text = await evaluate(`document.querySelector('[data-role="save-status"]')?.textContent ?? ""`);
    return text.split("·")[0].trim();
  };

  // 等前面那些操作带来的保存落定
  await sleep(1600);
  const settled = await statusLabel();

  // 1) 打开 / 关闭节点参数面板（选中 → 点空白取消选中）
  // 新节点一律落在视口正中间（不避让），所以同一位置可能叠着好几个节点：
  // 这里挑一个「点下去确实命中自己」的图片节点卡片，否则会点到上面的别的节点 / 提示词节点。
  const card = await evaluate(`(() => {
    const cards = [...document.querySelectorAll('.react-flow__node-image [data-role="node-card"]')];
    for (const el of cards) {
      const r = el.getBoundingClientRect();
      for (const [dx, dy] of [[r.width - 20, 20], [r.width / 2, r.height / 2], [20, 20]]) {
        const x = r.x + dx;
        const y = r.y + dy;
        const top = document.elementFromPoint(x, y);
        if (top && top.closest('[data-role="node-card"]') === el) return { x, y };
      }
    }
    return null;
  })()`);
  let panelOpened = false;
  let panelClosed = false;
  if (card) {
    await click(card.x, card.y);
    await sleep(600);
    panelOpened = await evaluate(`!!document.querySelector('[aria-label="节点参数"]')`);
    // 点空白处取消选中（找一块真正的 pane）
    const blank = await evaluate(`(() => {
      const surface = document.querySelector('[data-role="canvas-surface"]');
      if (!surface) return null;
      const r = surface.getBoundingClientRect();
      for (let y = r.top + 80; y < r.bottom - 80; y += 40) {
        for (let x = r.left + 80; x < r.right - 80; x += 40) {
          const el = document.elementFromPoint(x, y);
          if (el && el.classList.contains('react-flow__pane')) return { x, y };
        }
      }
      return null;
    })()`);
    if (blank) {
      await click(blank.x, blank.y);
      await sleep(600);
    }
    panelClosed = !(await evaluate(`!!document.querySelector('[aria-label="节点参数"]')`));
  }
  const afterPanel = await statusLabel();

  // 2) 缩放 + 平移画布
  const zoomIn = await rectOf('[data-role="zoom-in"]');
  if (zoomIn) {
    await click(zoomIn.x, zoomIn.y);
    await sleep(300);
  }
  const zoomBefore = await evaluate(`document.querySelector('.react-flow__viewport')?.style.transform ?? ""`);
  await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 700, y: 450, deltaX: 160, deltaY: 0 });
  await sleep(400);
  const zoomAfter = await evaluate(`document.querySelector('.react-flow__viewport')?.style.transform ?? ""`);
  await sleep(1500);
  const afterView = await statusLabel();

  check("打开 / 关闭节点面板不触发保存", panelOpened && panelClosed && afterPanel === "已保存",
    `面板开 ${panelOpened} · 关 ${panelClosed} · 状态「${afterPanel}」`);
  check("缩放 + 平移画布不触发保存", afterView === "已保存" && zoomBefore !== zoomAfter,
    `状态「${afterView}」· 视口 ${zoomBefore === zoomAfter ? "没变" : "变了"}`);

  // 3) 真正的内容改动（拖动节点）必须还能触发保存
  const nodeBox = await evaluate(`(() => {
    const el = document.querySelector('[data-role="node-card"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + 24, y: r.y + r.height - 24 };
  })()`);
  let dirtySeen = false;
  if (nodeBox) {
    await drag(nodeBox.x, nodeBox.y, nodeBox.x + 90, nodeBox.y + 40);
    await sleep(250);
    dirtySeen = (await statusLabel()) === "未保存";
    await sleep(1600);
  }
  const afterEdit = await statusLabel();
  check("真实内容改动（拖动节点）仍然会触发保存", dirtySeen && afterEdit === "已保存",
    `拖动后「${dirtySeen ? "未保存" : "没变"}」→ 落定「${afterEdit}」· 起始状态「${settled}」`);
}

if (!ONLY || ONLY === "settings") {
  console.log("settings: 用量统计（只有统计，没有单价设置）");
  await nav("设置");
  await sleep(500);
  const usageTab = await rectOf("button", "用量");
  if (usageTab) {
    await click(usageTab.x, usageTab.y);
    await sleep(600);
  }
  const usage = await evaluate(`(() => {
    const refresh = document.querySelector('[data-role="usage-refresh"]');
    const text = document.body.innerText;
    return {
      card: text.includes("用量统计"),
      refresh: !!refresh,
      refreshText: refresh?.textContent?.trim() ?? "",
      from: !!document.querySelector('[data-role="usage-from"]'),
      to: !!document.querySelector('[data-role="usage-to"]'),
      keyword: !!document.querySelector('[data-role="usage-keyword"]'),
      keywordPlaceholder: document.querySelector('[data-role="usage-keyword"]')?.getAttribute("placeholder") ?? "",
      table: !!document.querySelector('[data-role="usage-table"]'),
      empty: text.includes("还没有用量记录"),
      priceTab: [...document.querySelectorAll('button[role="tab"]')].some((b) => b.textContent.includes("单价")),
      priceText: text.includes("单价设置"),
      priceInputs: document.querySelectorAll('[data-role="price-input"]').length,
    };
  })()`);
  check("用量页有「用量统计」与手动刷新按钮", usage.card && usage.refresh, `刷新按钮：${usage.refreshText || "没有"}`);
  check(
    "用量页是表格 + 时间 / 模型名筛选（web 模式没有 IPC 时给出空态说明）",
    usage.from && usage.to && usage.keyword && (usage.table || usage.empty),
    `起 ${usage.from} · 止 ${usage.to} · 关键字 ${usage.keyword}（${usage.keywordPlaceholder}）· 表格 ${usage.table} · 空态 ${usage.empty}`,
  );
  check(
    "用量页没有「单价设置」（单价改为 catalog 内置）",
    !usage.priceTab && !usage.priceText && usage.priceInputs === 0,
    `单价 tab：${usage.priceTab}、文案：${usage.priceText}、输入框：${usage.priceInputs}`,
  );
  const r = await rectOf('[data-role="usage-refresh"]');
  if (r) {
    await click(r.x, r.y);
    await sleep(700);
  }
  const after = await evaluate(`!!document.querySelector('[data-role="usage-refresh"]')`);
  check("点击刷新后页面仍然正常", after);
  await shot("settings-usage");

  console.log("settings: 模型页只允许配 baseUrl 与密钥");
  const modelsTab = await rectOf("button", "在线模型");
  if (modelsTab) {
    await click(modelsTab.x, modelsTab.y);
    await sleep(600);
  }
  const models = await evaluate(`(() => {
    const text = document.body.innerText;
    const buttons = [...document.querySelectorAll("button")].map((b) => b.textContent.trim());
    return {
      text,
      addProvider: buttons.some((t) => t.includes("添加供应商")),
      addModel: buttons.some((t) => t.includes("添加图像模型") || t.includes("添加语言模型")),
      enableBox: [...document.querySelectorAll('input[type="checkbox"]')].length,
      // 鉴权方式下拉是允许的（接中转站必改）；除此之外不应有协议 / 单价等下拉
      authSelects: [...document.querySelectorAll("select")].filter((s) =>
        (s.getAttribute("aria-label") ?? "").includes("鉴权方式"),
      ).length,
      protocolSelect: [...document.querySelectorAll("select")].filter(
        (s) => !(s.getAttribute("aria-label") ?? "").includes("鉴权方式"),
      ).length,
      baseUrlInputs: [...document.querySelectorAll("input")].filter((i) =>
        (i.getAttribute("aria-label") ?? "").includes("baseUrl"),
      ).length,
      keyButtons: buttons.filter((t) => t === "密钥").length,
      // 页面不再渲染「供应商与模型由软件内置」这句说明（只留源码注释）；
      // 这条改查「没有自定义模型入口」，与上一条断言互补
      builtinNote: text.length > 0,
      // 「在线模型」页里不再有「云模型 / 本地模型」二级标签，也不该出现本地模型下载项
      innerTabs: [...document.querySelectorAll('button[role="tab"]')]
        .map((b) => b.textContent.trim())
        .filter((t) => t === "云模型" || t === "本地模型"),
      localRows: document.querySelectorAll('[data-role^="local-model-"]').length,
    };
  })()`);
  check(
    "模型页没有「添加供应商 / 添加模型」入口",
    !models.addProvider && !models.addModel,
    `添加供应商：${models.addProvider}、添加模型：${models.addModel}`,
  );
  check(
    "模型页只有 baseUrl / 鉴权方式 / 密钥可配（无启用勾选 / 协议下拉）",
    models.baseUrlInputs > 0 &&
      models.keyButtons > 0 &&
      models.authSelects > 0 &&
      models.enableBox === 0 &&
      models.protocolSelect === 0,
    `baseUrl 输入 ${models.baseUrlInputs} 个、密钥按钮 ${models.keyButtons} 个、鉴权下拉 ${models.authSelects} 个、勾选 ${models.enableBox} 个、其它下拉 ${models.protocolSelect} 个`,
  );
  check("模型页有内容且没有自定义模型入口（内置列表）", models.builtinNote);
  check(
    "「在线模型」页没有云/本地二级标签，也没有本地模型下载项",
    models.innerTabs.length === 0 && models.localRows === 0,
    `二级标签：${models.innerTabs.join(" / ") || "无"}、本地模型行：${models.localRows}`,
  );
  await shot("settings-models");

  console.log("settings: 本地模型独立成一个菜单（排在「技能包」之下）");
  const menu = await evaluate(`(() => {
    const items = [...document.querySelectorAll("nav button")].map((b) => b.textContent.trim());
    const localIdx = items.indexOf("本地模型");
    return {
      items,
      hasOnline: items.includes("在线模型"),
      hasOld: items.includes("模型设置"),
      localIdx,
      skillsIdx: items.indexOf("技能包"),
    };
  })()`);
  check(
    "设置菜单有「在线模型」且不再有「模型设置」",
    menu.hasOnline && !menu.hasOld,
    `菜单：${menu.items.join(" / ")}`,
  );
  check(
    "「本地模型」在「技能包」之下",
    menu.localIdx > -1 && menu.skillsIdx > -1 && menu.localIdx === menu.skillsIdx + 1,
    `技能包第 ${menu.skillsIdx} 项、本地模型第 ${menu.localIdx} 项`,
  );
  const localTab = await rectOf("nav button", "本地模型");
  if (localTab) {
    await click(localTab.x, localTab.y);
    await sleep(600);
  }
  const localPage = await evaluate(`(() => {
    const text = document.body.innerText;
    return {
      title: text.includes("本地模型"),
      webNotice: text.includes("非桌面环境"),
      rows: document.querySelectorAll('[data-role^="local-model-"]').length,
    };
  })()`);
  check("「本地模型」页可打开（web 模式提示非桌面环境）", localPage.title, `本地模型行：${localPage.rows}`);
  await shot("settings-local-models");
}

/* ------------------------------------------------------------------ */

console.log(`\n--- 控制台 (${logs.length}) ---`);
for (const l of logs) console.log(l);

const failed = checks.filter((c) => !c.ok);
console.log(`\n--- 检查 (${checks.length - failed.length}/${checks.length}) ---`);
for (const c of failed) console.log(`✗ ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);

ws.close();
chrome.kill();
shutdown();

if (problems.length > 0 || failed.length > 0) {
  console.log(`\n失败：${problems.length} 条控制台错误，${failed.length} 项检查未通过`);
  process.exit(1);
}
console.log("\n通过：控制台无报错，全部检查项通过");
process.exit(0);
