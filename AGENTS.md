# AGENTS.md · Studio（设计师本地 AI 视觉工作台）

> 本文件是**所有 AI 编码助手与人类开发者**在本仓库工作时的唯一规范入口。
> 产品需求以 `docs/PRD.md` 为准；本文件只讲「概要 + 怎么写代码」。
> 两者冲突时，以 `docs/PRD.md` 为准，并回来修正本文件。

---

## 1. 项目一句话

面向设计师的**本地 AI 视觉生产力工作台**：左菜单 + 右内容，交互为「对话」与「无限画布」双模态且可结合，Agent 以「会停下来提问的同事」方式协作。纯本地运行（素材不出本机）、BYOK（用户自带 API Key）、本地算法零边际成本、派生关系可复现。

---

## 2. 功能概要

### 2.1 信息架构

```
工作台
├── 我的项目 Projects      一个项目 = 一张画布（节点 / 连线 / 视口 / 对话）
├── 画布 Canvas           无限画布主视图 + Agent 面板
│   ├── 节点标签           在节点**上方**（图标 + 名称）；卡片本身只有画面
│   ├── 两侧 + 手柄        圆形「+」贴在卡片左右外侧；右侧拖到空白 → 「引用该节点生成」菜单
│   ├── 节点内「尝试:」     选中且有图时出现：图生图 / 图片高清（**没有「图层分离」**，图层任务统一走「图层文字分离」节点）
│   ├── 带图层的图片节点   「图层文字分离」产物（2026-12-12 起）：任务节点**直接转成图片节点** —— 主图 = 原图，图层数据（`layers` / `baseHash` / `baseWidth` / `baseHeight`）挂在它上面；
│   │                      **图层结构常驻**（随项目持久化）：卡片**左上角**的「编辑图层」按钮（位置 / 样式与「编辑文字」一致，非编辑态常显）
│   │                      （老项目里的 `layerGroup` 节点继续兼容：卡片左上角「编辑图层」或双击卡片进面板）
│   └── 图层编辑模式       **没有顶部浮层**；面板**贴在节点右侧**（不是底部）、**左图右列表**（与「本地改文字」一致）：
│                          左列 = 图层**实时合成预览**（底图锁定；图层可直接拖动 / 右下角缩放 / 顶部旋转 / 双击文字原地改字），右列 = 图层清单 + 文字图层 chips + 文字属性，底栏常驻
│                          （**拆分入口已移除**，拆分只能从「图层文字分离」任务节点发起）；面板底部的 X = **退出图层编辑**（撤销 / 重做走顶栏或 ⌘Z / ⌘⇧Z）
│                          **合并 = 替换该节点的主图**（图片节点）：图层结构保留，可反复调整再合并；**旧图与新图都记进 `data.history`**，节点工具栏「历史」可回看 / 设为主图
│                          （老 `layerGroup` 节点仍是「另存新节点」：固定在图层组**右侧 50px、顶部齐平**，不做避让 + 标题顺延编号）
│                          「分离到节点」保留；图层清单**自上而下**（第一行 = 最上层），↑ = 更靠前；行内「显 / 隐」来回切，不要再堆额外的恢复入口
│   └── 节点参数面板       选中节点后长在**下方**：提示词 / 分辨率 / 比例 / 背景 / 生成数量 / 模型 / 生成
├── 素材库 Assets          全局内容寻址，可按项目筛选
├── 工具箱 Toolbox         仅纯本地图像处理：格式转换 / 压缩 / 缩放 / 裁剪 / 旋转翻转 / 色彩调整 / 水印 / 批量
└── 设置 Settings
    ├── 在线模型           云模型（按供应商标签页；原名「模型设置」，2026-12-11 用户要求改名）
    ├── 默认模型           图像默认模型 / LLM 默认模型
    ├── 技能包             用户自建 / 导入的技能包（skill.yaml + SKILL.md）
    ├── 本地模型           平台变体与下载管理（2026-12-11 拆成独立菜单，排在「技能包」之下）
    ├── 密钥               API Key（本地 SQLite 加密存储）
    ├── 用量               用量统计 / 单价设置（按厂商 · 模型，人民币，仅预估；语言模型区分输入 / 输出）
    └── 通用               主题、网络设置（超时 / 重试）、语言、快捷键、存储路径、导出
```

> **对标硬规则（用户明确要求，2026-12-06）**：交互与功能实现**必须对标 Lovart 与 LibTV**——多数设计师已经习惯它们的操作，
> 所以**不许自创交互、也不许延续老旧交互模式**。任何新能力先问「Lovart / LibTV 里这件事怎么操作」，照着做；
> 确有差异（例如我们没有视频 / 音频）时，按它们的样子列出但禁用，而不是自己发明一套。
>
> **产品骨架（务必遵守）**：整个软件 = 无限画布 + Agent。AI 能力不做独立页面、不做「填表提交」；
> 技能包是 Agent 的能力包（对话里选中即按流程规划），不是表单页。
> **画布上没有全局输入框**：对话只在 Agent 浮窗里（悬浮在画布上），参数属于节点（点哪个节点就在它下方调）。

### 2.2 画布内核

- 节点类型：`image`（位图 / GIF / SVG）、`text`（**提示词节点**）、`group`、`layerGroup`（图层分离产物）
- **每个图片节点只做一件事**（2026-12-08 用户要求）：新节点只能是**生图**（文生图 / GIF / SVG）或**手绘**；其它任务节点由**拖动手柄菜单**创建，**节点名 = 任务名 + 序号**（扩图1、扩图2…），创建后**不能切换**（参数面板顶部只显示任务名）。任务表在 `src/canvas/tasks.ts`
- **文生图节点可以被引用 → 自动变图生图**（2026-12-08 用户要求）：从别的节点拖线进文生图节点是允许的；接上第一张图片入边后，节点任务与节点名一起换成「参考生图」（可多对一，最多 10 张）；图片入边全部断开 / 来源被删 → 变回文生图。提示词节点的入边不算图片引用。纯函数 `tasks.syncGenerateTasks(nodes, edges)`（幂等），在 `connect` / `disconnect` / `onEdgesChange` / `removeNodes` / `loadSnapshot` 里落地；SVG / 手绘仍然不接受图片输入
- **再次生成 = 替换当前节点的图**：结果永远落在**一个**节点里（传 `targetNodeId`），不再新建兄弟节点；替换前压一次撤销栈
- **生成历史 + 一次多张**（2026-12-09 用户要求）：① **再次生成不丢上一张** —— 每次结果追加一条 `data.history`（`{ hash, mime, ts, name, prompt?, modelId? }`，纯函数在 `canvas/history.ts`，最新的在末尾；同 hash 去重）；② **一次生成多张**（如选 4 张）—— 第一张留在节点上（`data.assetHash`），其余每张落成**独立的图片节点**（如同导入的图片：无 `toolId`、无参数面板），依次排在第一个节点右侧（间距 260，**不避让**已有节点），整批只压一次撤销栈（`store.addImageNodes`）；③ 老项目的 `data.variants` / `data.viewIndex` **不再写**，只保留读取兼容（`historyOf` 会把它们读成历史）
- **替换节点图一律记历史（2026-12-12 用户要求）**：图层「合并并替换」与「本地改文字」的每次应用 / 删除行后重渲染 / 还原成原图，都走 `canvas/replaceImage.ts` 的 `replaceNodeImage(nodeId, { hash, mime, message?, provenance? })` —— 旧主图与新图都追加进 `data.history`（`appendHistory` 按 hash 去重），节点工具栏「历史」里可回看 / 「设为主图」切换；**切换历史只换主图**，图层结构（`layers`）与改字会话（`textReplace`）一个字段都不动。调用方负责先 `pushHistory()` 压撤销栈
- **节点工具栏**（`NodeToolbar.tsx`，节点激活时出现在标签上方）：快捷操作（**参考生图 / 局部编辑** 一级 + 「更多」下拉，其余任务在下拉里；内容与落点逻辑在 `canvas/taskMenu.ts`，与拖线菜单共用）/ **历史**（`HistoryModal.tsx`：大图 + 左右切换 + 底部文件名 / 格式 / 生成时间 + 「设为主图」；**原来的左右切换 / 设为主图按钮已从工具栏移除**）/ 放大查看（`ImageLightbox.tsx`，只看主图）/ 下载原图 / 删除节点
- 连线表达关系（`reference` 参考 / `source` 原图 / `prompt` 提示词供给）；`connect()` 按任务**强制校验**：只有「参考生图」允许多张输入图（多对一），其余任务一张输入图、一个节点对多个下游；被拒时返回原因并弹提示
- **提示词节点**：`data.title` 是节点名、`data.prompt` 是正文；**节点本身只显示提示词文本**，选中后在正下方弹出 `canvas/PromptInspector.tsx`（提示词正文 + 一句话需求 + LLM 模型 + 生成，流式贴回节点；生成走 `canvas/promptJob.ts`）；**没有左侧抓手，只能被引用**；连到别的节点上时正文**拼进对方的提示词**（`composePrompt`，画布与 Agent 两条路径都生效），图片节点面板上显示**提示词节点名**（只有图片才叫「参考」）；Agent `@` 它时正文进上下文但**不会**被当成图片塞进 `inputs`
- **节点自带参数**：`toolId / prompt / modelId / params` 存在节点 data 里，随项目持久化；空节点执行填自己，有图的节点执行产出新节点
- **拖动必须跟手**：拖动期间 `store.dragging = true`，节点**不渲染**参数面板；`ImageNode` 用 `memo`；`.react-flow__node { will-change: transform }`；图片 `draggable={false}` + `decoding="async"` + `pointer-events-none`
- **自动对齐**：拖动时吸附到其它节点的边 / 中心并画参考线（`canvas/align.ts` 纯函数，**必须在 store 的 `onNodesChange` 里落地** —— 放在 `onNodeDrag` 里改位置会被 React Flow 下一帧顶回去并抖动）；阈值 `6px / zoom`；参考线在 `store.guides`，用 `<ViewportPortal>` 画
- **连线**：统一贝塞尔曲线（`type: "default"`）；`sanitizeEdges` 会把旧项目的 `smoothstep` 折线边升级成曲线
- **触控板**：`panOnScroll` + `zoomOnPinch` + `zoomOnScroll={false}` + `zoomActivationKeyCode="Control"`——双指滑动平移、双指捏合缩放；React Flow 无法从 wheel 事件区分触控板与鼠标滚轮，所以鼠标用户按住 Control 滚轮缩放
- **右键菜单**（`CanvasContextMenu.tsx`，2026-12-08 用户要求）：右键画布**空白 pane** 弹「新建节点」（文生图 / GIF 动图 / SVG 矢量 / 手绘参考图 / 提示词），点击后在**鼠标位置**建节点（`taskMenu.createFreshNode`：`text` → `addTextNode`，其余 → `addImageNode` + `nextTaskTitle`，手绘再 `openSketch`；不连输入线、建完选中）；只认 `.react-flow__pane` 上的右键，节点 / 面板 / 控件上不弹，沉浸模式期间不弹，右键拖动平移（位移 > 4px）不弹
- **连接点菜单**（`ConnectMenu.tsx`）：**内容是我们自己的任务**——只有「以这张图为输入」组（参考生图 / 指令改图 / 贴纸提取 / 局部编辑 / 圈注编辑 / 扩图 / 改文字 / GIF / 图层文字分离 / 智能消除 / 抠图 / 高清化 / 本地改文字）。**没有「组图」**，也**没有「新节点」组**（2026-12-08 用户改：新建节点走右键菜单 / 顶栏）。不列我们没有的视频 / 剪辑器 / 导演台 / 音频 / 脚本。点空白处（捕获阶段 pointerdown）或 Esc 关闭；位置自动修正不超出视口
- **表单控件统一高度**：全局 `--control-h: 32px`，`theme.css` 里统一 `select` / `input` 的高度、圆角、字号并自绘下拉箭头；组件里**不要**再用 `py-*` 撑高度
- **参数面板**：内容区可滚动 + **底栏固定**（模型 / 汇总 chip / 生成按钮始终可见）；提示词**最少 3 行**；模型下拉**按供应商分组**（`<optgroup>`，默认模型标「（默认）」）；面板以节点为中心，右侧放不下时自动左移（**按 Agent 浮窗的左沿避让**）
- **参数面板始终在节点正下方**（2026-12-06 用户要求：不做「放不下翻到上方」的自适应，高度一变就上下跳）；下方空间不够只限高、内容区自己滚动
- **参数面板不跟随画布缩放**（2026-12-07 用户要求：去掉反向放大，控件保持 1:1）；面板内所有输入框 / 下拉统一 32px 高
- **布尔字段渲染成下拉（是 / 否）**，不能让人手输 `true` / `false`（如「识别文字图层」）
- **参数面板渲染在独立图层**（`[data-role="inspector-layer"]`，`z-index: 20`，挂在 `.canvas-surface` 里、React Flow 之外）：层级高于 React Flow 的控件 / 小地图（`z-index: 5`），低于 Agent 浮窗（30）—— 面板不再被工具栏遮挡
- **顶栏**：项目名点击改名 + 「已保存 · 最近保存时间」；「新建图片 / 导入图片 / 提示词 / 撤销 / 重做」在**右上角**；工具条在 ReactFlowProvider 之外，坐标换算走 `canvas/flowPosition.ts`（**不要**用 `useReactFlow`）
- **左下角控件**（`CanvasControls.tsx`）：放大 / 缩小 / 居中 / **整理画布**（`canvas/tidy.ts`：按连线最长路径分层，孤立节点排最后）/ **移动↔抓手**（`settings.panMode`）；小地图在左下角（右下角被 Agent 浮窗占）
- 带图层数据的节点左上角「编辑图层」（老图层组节点也可双击卡片）进编辑模式（**没有顶部浮层，面板贴在节点右侧**）→ 底图锁定、图层可单独调 → 「合并并替换」替换节点图（不消耗）；面板里的「退出编辑」/ Esc 退出。**「图层分离」入口已移除（2026-12-08 用户要求）**：拆分只能从「图层文字分离」任务节点发起（成功后**自动进入图层编辑**），想只拆图层就把参数「识别文字图层」选「否」
- **图层文字分离（任务节点，2026-12-08 用户要求；2026-12-12 改落点）**：拖手柄菜单 / 节点工具栏「图层文字分离」→ 建任务节点（原图来自连线）→ 执行走 `canvas/layerJob.ts` 的 `runLayerTextSplit`（默认**强制 `rich_text_ocr` 模型**；参数「识别文字图层」选「否」则只拆图层、不要求该能力）→ **成功后任务节点直接转成图片节点**（`splitLayers` 的 `targetNodeId`）：主图 = 原图，图层数据挂在它上面，`toolId / params / prompt / modelId` 清掉（不再有参数面板），参数 / 提示词 / 模型记在它的 provenance 里；画布上只留「原图 + 带图层的图片节点」，**不再删任务节点、也不再新建图层组节点**；默认选中第一个文字图层并自动进入图层编辑
- **图层面板吸附在节点右侧、左图右列表（2026-12-08 用户要求：整个面板，不只是文字属性；2026-12-12 用户要求：与「本地改文字」一致）**：`LayerPanel` **贴在被编辑节点右侧、顶部与节点齐平**、**跟随节点移动 / 缩放**（`inspectorPosition.useSideInspectorPosition`，宽度 `LAYER_PANEL_WIDTH = 760`）；**左列 340 = `canvas/LayerStage.tsx` 实时合成预览**（与画布上的图层组舞台共用 `LayerSprite` + `useLayerDrag`，只是 `zoomOf()` 恒为 1），**右列 = 图层清单 / 文字图层 chips / `TextLayerFields`**，内容区自己滚动、底栏（退出编辑 / 分离到节点 / 合并）常驻。**不许再固定在底部**，也不许把预览搬回画布上的沉浸舞台。左列预览**四周留白 20px（`LayerStage.STAGE_PAD`）+ 垂直居中（`my-auto`）**——选中图层的缩放 / 旋转手柄在图层框**外侧**，贴边时不留白就点不到（2026-12-12 用户反馈）；舞台**不许 `overflow: hidden`**：文字允许溢出图层框，预览必须和合并结果一致
- **所有右侧吸附面板都不做自适应（2026-12-09 用户要求）**：`useSideInspectorPosition` **只做一件事** —— `left = 节点右边 + SIDE_PANEL_GAP`、`top = 节点顶部`；**不检测遮挡**（不避让 Agent 浮窗）、右侧放不下也**不翻到左侧**、上下**不夹取**。宽度由功能自己定（图层 `LAYER_PANEL_WIDTH = 760`、本地改文字 760），高度统一夹在 `SIDE_PANEL_MIN_HEIGHT = 280` ~ `SIDE_PANEL_MAX_HEIGHT = 640` 之间（内容超出时内容区自己滚、底栏常驻）。**新增右侧面板一律走这个 hook，不要自己写避让 / 翻转逻辑**
- **文字属性内嵌在图层面板里（`canvas/TextLayerFields.tsx`）**：**没有独立的文字浮层面板**（2026-12-08 用户要求，旧的 `LayerTextInspector` 已删）；点文字图层 chip / 图层 / 双击图层 → 字段长在图层面板内；收起 = 清掉 `activeLayerId`
- **文字图层双模态**：未编辑 = 原位图（像素级保真）；`layer.edited` 有值 → **实时 DOM 文本**（原位图隐藏），双击图层原地改字。排版是纯函数 `canvas/textLayout.ts`，**DOM 预览（`LayerGroupNode`）与 `layerMerge` 导出（`canvas/textRender.ts`）必须消费同一份布局**，否则「预览好看、合并走样」。属性面板 = 内容 / 字体族 / 字号 / 字重 / 斜体 / 下划线 / 删除线 / 颜色 / 字间距 / 行高 / 对齐 / 阴影 / 溢出（缩字号 · 换行 · 允许溢出）；**改了文案会把行内 `runs` 混排拍平**（对应关系不可恢复）；「恢复原样」= 清掉 `edited`。**合并 / 拆回节点时文字按「墨迹范围」渲染，不能按图层框裁**（2026-12-12 用户反馈「字体超出框外，合并后超出的文字不见了」）：`layerMerge.renderEditedTextLayer` 返回 `{ canvas, rect }` —— 画布覆盖 `图层框 ∪ 各行行框 ∪ 各段实际宽度` 再加一圈字号余量，`rect` 是它相对图层框左上角的偏移（可为负）；合并按 `rect` 贴图，`layerExplode` 用 `rect` 算新节点比例。**预览与出图必须一致：预览不裁，出图也不裁**
- **Windows 适配（2026-12-09）**：① 字体目录 `font_dirs()` Windows 分支 = `%SystemRoot%\Fonts`（`SystemRoot` → `WINDIR` → `C:\\Windows` 兜底）+ `%LOCALAPPDATA%\Microsoft\Windows\Fonts`（拿不到按 `%USERPROFILE%\AppData\Local\...` 拼），末尾统一**去重 + 丢弃不存在的目录**；没有 macOS 那种 AssetsV2 按需目录，注册表字体 / `.fon` 不收。② **默认兜底字体不许写死 macOS 的 `PingFang SC`**：统一走 `lib/fonts.defaultRenderFamily()`（Windows `Microsoft YaHei` / macOS `PingFang SC` / 其它 `Noto Sans CJK SC`），`DEFAULT_RENDER_FAMILY` / `localAi.DEFAULT_TEXT_FAMILY` / `TextLayerFields` 三处同源；`lib/textLayout` 兜底栈同时列 `PingFang SC, Microsoft YaHei, Noto Sans CJK SC`
- **跨平台（2026-12-09，只支持 macOS + Windows）**：① **数据目录**主目录兜底链 Tauri `home_dir()` → `USERPROFILE` → `HOME` → `%LOCALAPPDATA%`（解析不到不许启动失败）；`DESIGN_STUDIO_DATA_DIR` 给相对路径按主目录解析；路径比较一律走 `storage::same_path()`（canonicalize + Windows 忽略大小写），旧目录迁移用它判同目录并**拒绝互相嵌套**；复制目录用 `symlink_metadata` **不跟随符号链接 / junction**。② **模型下载**：`rename` 在 Windows 上目标已存在会报错（Unix 覆盖）→ 统一走 `inference::replace_file()`（先删旧文件 + 重试 5 次），`remove_model` 删除失败也重试。③ **路径校验 / 文件名**：`imageops::is_safe_relative_path` 把 `/` 与 `\` 都当分隔符，拒绝 POSIX 绝对路径 / 盘符 `C:\x` / UNC；`assets::export` 文件名去掉结尾点空格、避开 Windows 保留设备名（`CON`/`PRN`/`AUX`/`NUL`/`COM1-9`/`LPT1-9`）。④ **前端文案**用 `lib/platform.ts` 的 `shortcut()`（macOS `⌘Z`，Windows `Ctrl+Z`），不许写死 `⌘`。⑤ **发版**走 GitHub Actions（`.github/workflows/ci.yml` 校验、`release.yml` 打 tag 出 macOS arm64/x64 + Windows x64 安装包并发 Release）；`package.json` 的 `packageManager` 锁定 pnpm 版本，CI 不猜
- **本地字体**：WKWebView **没有** `window.queryLocalFonts()`（Chromium 独占），字体族名单必须走 Rust `fonts_list`（`src-tauri/src/fonts/`，自己解析 sfnt `name` / `OS/2` / **`cmap`（format 4 / 12 → `cjk` 标志）**，零新依赖、只读）。**族名分两个字段（2026-12-09 用户反馈「选楷体但页面是黑体」）**：`family` = **渲染用族名**（Rust 侧优先取英文 / 中性语言记录，因为本地化中文名在 WebKit 的 CSS / Canvas 匹配里经常解析不到、会**悄悄回退成系统默认黑体**），`display` = 展示用中文名（下拉显示「中文名（英文名）」、搜索中英文都能命中）。前端 `lib/fonts.ts` 统一走 `resolveRenderFamily()`（本机匹配不到 → `DEFAULT_RENDER_FAMILY`，**绝不原样用未匹配的名字**）并注入给 `lib/textLayout`（`setFontFamilyResolver`，图层 DOM 预览 / 合并导出 / 本地改文字三处同源）；`isFontAvailable()` 用量宽度判断字体是否真的生效，不可用要**如实提示**。**macOS 必须额外扫 `/System/Library/AssetsV2/com_apple_MobileAsset_Font*`（2026-12-09 用户反馈「楷体、华文仿宋明明有、WPS 也能看到」）**：macOS 15+ 的「按需下载」系统字体（楷體-簡/繁、報隸、標楷體、蘭亭黑、隸變、簡宋、华文仿宋 `STFangsong`、华文黑体 `STHeiti`、华文楷体 `STKaiti`、蘋方、行楷…）装在这里，**不在** `/System/Library/Fonts`、`Supplemental`、`/Library/Fonts`、`~/Library/Fonts` 里；Font Book 的「在访达中显示」是灰的（系统不让翻资产文件）但字体确实已装、CoreText 认。`has_cjk()` 按**样本码位**计数（4 个样本命中 ≥2），**不能按 cmap 子表数计数**（很多字体只有 1 个子表，会被整批漏掉）。字体下拉用 `components/ui/SearchableSelect.tsx`（**列表顶部内嵌输入框实时搜索**）且**默认只看中文字体**（`cjk` 为真），否则几百个英文字体没法找。**不做界面导入字体**（2026-12-08 用户要求）：把字体文件放进 `~/.design-studio/fonts/`（可用 `DESIGN_STUDIO_DATA_DIR` 覆盖），**重启软件**后自动出现在列表里（面板上有 tooltip 说明）
  - **在不在列表里 ≠ 能不能画（2026-12-12 实测，别再只信 Rust 列表）**：macOS「按需下载」字体（楷体 / 华文仿宋 / 报隶 / 兰亭黑 / 隶变 / 娃娃体 / 魏碑 / 行楷 / 圆体…）文件就在 AssetsV2 里，**但没有注册进系统字体数据库** —— 本机实测 79 个中文字体只有 24 个 WKWebView 真能画（Canvas 像素哈希与「不存在的字体」完全一致，DOM 同样），其余全是这批。所以可用性必须**单独测**（`useFontsStore.availability`，`isFontAvailable()` 量宽度），面板如实提示、下拉标「不可用」。
  - **解法 = 把字体文件字节喂给 WebView**：`fonts_face_bytes(family)`（Rust 侧按**自己枚举出的族名**查索引返回原始字节，`tauri::ipc::Response`，前端拿不到路径）→ `new FontFace(family, buffer, { weight: "100 900" })` → `document.fonts.add()`。实测 **整个 TTC（Kaiti.ttc 106MB）可直接加载**，不用拆 face。按需加载、只保留最近 3 个（`MAX_LOADED_FACES`，超了 `document.fonts.delete` 并清掉可用性），失败记 `false` 不反复拉。
  - **预览与出图必须在画之前 `await prepareFamilies()`**（`lib/fonts.ts`；`localAi.prepareTextReplacements` / `TextReplacePanel` 预览 / `layerMerge.renderEditedTextLayer` / `TextLayerFields` 各自 await）—— 否则 WebKit 会**悄悄回退**成默认黑体，出现「预览是 A、出图是 B」。`resolveRenderFamily()` 在「试过确实不可用」时**真的返回 `DEFAULT_RENDER_FAMILY`**，让提示与行为一致（以前匹配到就原样返回，提示说用默认其实只是悄悄回退）。
  - **展示名优先简体**：Apple 字体的 `name` 表里 **zh-TW(0x0404) 记录排在 zh-CN(0x0804) 前面**，排序必须**先看 languageID**（简体 `0x0804 / 0x1004` > 繁体 `0x0404 / 0x0C04` > 其它），否则列表全是繁体（宋體-簡）。Mac 平台（platform=1）的 CJK 编码（eid 1 / 2 / 3 / 25）按 latin1 解会变乱码（`»ªÎÄ¿¬Ìå`），**直接跳过这类记录**（Windows 平台的 UTF-16BE 记录够用），所以 STKaiti / STFangsong / STHeiti 没有中文展示名。
- **图层产物落在图片节点上（2026-12-12）**：新的「图层文字分离」把图层数据写在**图片节点**上（无 `toolId`，不走任务输入规则）；老项目的 `layerGroup` 节点继续兼容，`connect()` 里目标为 `layerGroup` 时只接受 `derive` 连线。`layerMerge` / `layerExplode` / `LayerPanel` 的守卫一律是「`node.type === "layerGroup"` **或** `data.layers?.length > 0`」，**不要只判类型**
- **参数面板**：`分辨率 / 比例 / 背景 / 生成数量` 四组按钮 + 底栏「模型 ▾ + 汇总 chip + 生成」；下方放不下时翻到节点上方并限高滚动
- **参数链路**：`resolution` / `background` 由工具声明进 `buildImageRequest`，再由调度层 `preflight` 归一化（方舟 → `size_tier`、Gemini → `image_size`、gpt-image-2.6 → 16 倍数 WxH；背景只有 OpenAI 协议支持，透明背景还要 `transparent_bg` 能力）
- **连线即参数**：入边 = 任务的输入图（`inputRole: source` → 原图，`reference` → 参考图）；**依赖图就是原图**，任务节点自己不需要先有图；执行统一走 `src/canvas/runJob.ts`
- **涂抹 / 圈注只有一个入口**（2026-12-08 用户要求）：局部编辑 / 圈注编辑 / 智能消除**创建节点时不弹窗**，先在任务节点的参数面板里配提示词 / 模型 / 参数（外扩、羽化等），
  面板底栏「生成」旁有「涂抹 / 圈注」按钮 → 打开 `MaskPainter`（**只负责画**：撤销 / 清空 / 取消 / 完成）→ 点「完成」把蒙版 / 标注层存成资产写进任务节点 `data.paint` 后关窗 →
  再点面板「生成」（`runJob` 由面板发起，提示词 / 模型 / **params** 都取任务节点；框选坐标在模型支持 `interactive_edit` 时追加 `<bbox>`）。
  未涂抹时「生成」置灰并提示；重新打开画笔会载入上一次的结果，「取消」不写回。扩图同理（见下条）。本地改文字是**吸附在节点右侧的侧边面板**（`TextReplacePanel`，2026-12-09 起不再弹窗）
- **扩图也是「弹窗调整 → 面板生成」**（2026-12-08 用户要求，和涂抹同一套）：面板底栏「生成」旁有「调整 / 重新调整」按钮 → 打开 `OutpaintDialog`（原图居中 + 四周虚线画框，**只负责拖**：重置 / 取消 / 完成）→ 点「完成」把画框（原图像素，`data.outpaintFrame`）与目标画幅（`params.target_size` = 原图 + 四边外扩吸附常用比例）写进任务节点后关窗 → 再点面板「生成」。未调整时「生成」置灰并提示；画布上**不再**挂画框（旧 `OutpaintFrame.tsx` 已删）；目标画幅下拉也从面板移除（只由弹窗写）。纯函数在 `canvas/outpaint.ts`
- **派生关系 Provenance**：每个结果节点记录 `sources[] / prompt / model / params / cost / timestamp`
- 撤销重做（命令模式，Agent 写入同样入栈）
- 画布随项目持久化：改动后防抖保存（`store/projects.ts`）

### 2.3 模型与 features 门控

- 图像模型通过 `features` 声明能力（`text_to_image` `image_to_image` `multi_reference` `sequential` `inpaint_mask` `markup_edit` `instruction_edit` `outpaint` `text_replace` `gif` `svg` `transparent_bg` `high_res_output` `text_render` `character_consistency` `local` `upscale`）
- **规则**：工具/技能包声明 `requires`；模型选择器只列满足者，不满足者置灰并说明缺少的能力；强行选择则工具入口禁用
- `features` 是**开放枚举**，未知值视为「不支持」（保守降级）
- 模型 catalog **配置驱动、可热更新**（新增/停用模型不发版）

### 2.4 Agent

- 基于 Pi：`@earendil-works/pi-agent-core`（循环）+ `@earendil-works/pi-ai`（多供应商）
- LLM：**Responses API 为主**（pi 内置 `openai-responses`），`openai-completions` 为兼容通道
- 图像模型**自建 catalog**（pi-ai 的 ImagesModels 仅 OpenRouter）
- **Lovart agent 模式（2026-12-06 用户明确，优先级最高）**：Agent **不读取、不操作整张画布**；只能通过 `@节点名` 引用某张图 → 生成新图节点
  - 输入框打 `@` **只弹画布节点**（带图的图 / 图层组 / 有正文的提示词节点），继续输入按**节点名搜索**（空格分词全部命中）；**每个 @ 都是一个引用，最多 10 个元素**
  - **技能包改由输入框左下角的「技能」按钮选**（2026-12-11 用户要求：`@` 不再列技能包）：点开是搜索 + 单选列表，选中即成为「技能」chip，选新的替换旧的
  - 模型**只看到被 `@` 的资源**（名称 / 尺寸；vision 模型附 ≤768px 缩略图），绝不喂整张画布
  - **提示词与参数由模型自动生成**（结构化 JSON + 二次校验：toolId 必须在 `AGENT_TOOL_IDS`、nodeId 必须在可引用集合、params 只保留声明过的字段）
  - **Agent 只做生图（2026-12-10 用户要求）**：工具表只有 `generate` / `reference-generate`；扩图 / 改字 / 抠图 / 高清 / 消除 / 图层分离 / GIF / SVG **不进 Agent**（用户自己在节点上操作），模型写了会被丢弃并提示「请到画布节点上操作」
  - **就地改图**：`targetNodeId`（只能是被 `@` 的图片节点）→ `runJob` 替换那张图、旧图进历史、不新增节点；不写就是新增
  - **对话记忆**：每轮带最近 8 条对话 + 上一轮产出的节点（可直接引用，「这张再亮一点」不用重新 `@`）；`store/chat.ts` 的 `recentNodeIds` 管这个
  - **纯文本回答**：问设计建议 / 配色 / 文案时 `actions` 为空、答案写 `reply`（这是正常结果，不是「没有可执行动作」的失败）
  - **方案确认（AskCard）**：技能包表单提交后先出 3 套视觉方向让用户选（详见 §2.5「方案确认」），选完再写终稿；追问卡（ask）与方向卡共用 `AskCard`，靠 `ask.kind` 区分
  - **上传入口**：输入框有上传按钮、也支持把图拖进输入框（`chat/uploadImages.ts`：写资产 → 建节点 → 自动 `@`）
  - 默认结果落**新节点**，紧跟最后一个被 `@` 节点右侧（同一行，多张向下排）并避让已有节点
  - 输入框右下角：模型偏好（Auto / 手动）+ Thinking / Fast；面板顶部：语言模型选择器
  - **三档自治与默认计划卡已移除**（自创交互，违反对标硬规则）；计划卡只在技能包声明 `approvalGates` 时出现
  - **Agent 是悬浮浮窗**（渲染在 `.canvas-surface` 内，`data-role="chat-panel"`）：右上角「新建对话 / 隐藏浮窗」；`@` 候选**只有节点**（不列技能包、不列模型）；回显标签**在输入框内**；**点击画布节点不会自动 @**（易误触）
  - **「Agent」入口在顶栏工具条里、撤销 / 重做之后**（`chat/ChatOpenButton.tsx`，`data-role="chat-open"`，2026-12-08 用户要求；常驻开关，多色渐变图标）——**左侧栏不放 Agent 入口**（左侧栏只有全局导航）；显隐状态**按项目各自记住**（存项目 chat JSON 的 `open`，切项目各自恢复）
  - **模型设置**统一为发送按钮左侧的小图标 → 浮窗（`chat/ModelSettingsPopover.tsx`）：语言模型（含**思考强度五档：极高 / 高 / 中 / 低 / 关，默认「中」**）+ 图片模型；面板顶部**没有**语言模型下拉
  - **思考强度按供应商映射**（`models/reasoning.ts`）：OpenAI `reasoning.effort`（none/low/medium/high，没有 max）、Gemini 3.x `thinkingConfig.thinkingLevel`（3.7/3.8 Flash 不支持 MINIMAL）、方舟 `thinking.type` + `reasoning_effort`、GLM `thinking.type` + `reasoning_effort`（5.3/5.4 不能关闭）、DeepSeek `reasoning.effort`（none/low/high/max，**没有 medium**；Chat 格式用 `thinking.type` + `reasoning_effort`，Anthropic 格式用 `output_config.effort`）、Anthropic `thinking.budget_tokens`（同时抬 `max_tokens`）。拿不到可靠映射就**不发参数**，只靠系统提示里的档位说明
  - **显式选中的模型不许被静默替换**（2026-12-11 用户反馈「我选 deepseek-v4.1-flash，报错却是 gpt-6.2-sol」）：
  `pickLlmModel()` 里「用户选的那个」只有在**供应商启用 + 有密钥**时才认，**不强制 `supportsToolCalling`**
  （自建 / 导入模型经常没声明这个字段，我们的结构化输出走纯文本 JSON，不依赖 provider tool calling）；
  选中不可用时退到**「设置 → 默认模型」的默认语言模型**，最后才退候选里的第一个。方案确认也必须用 `effectiveLlmModelId()`（曾误传 `get().llmModelId`，
  为 `null` 时绕过了设置里的默认模型，直接落到目录第一条 `gpt-6.2-sol`）。
- **「设置 → 默认模型」只有两项**：图像默认模型 + LLM 默认模型（`views/settings/ModelDefaultsSection.tsx`；设置页第一个标签「在线模型」是模型接入与启停，本地模型在独立菜单「本地模型」里）。所有用到模型的地方（节点面板下拉、Agent 浮窗、提示词节点生成、runJob 兜底）**首次都先勾默认模型**；手动选过之后保留其选择（Agent 浮窗里 `null` = 跟随默认，`"auto"` = 自动选择）
  - **图像默认模型只列云模型**：本地模型（消除 / 抠图 / 超分 / OCR）是图像处理算法，不能当默认模型；消费端统一走 `cloudDefaultImageModelId()`（`store/settings.ts`），误选成本地模型时按「自动」处理
- **追问机制**：信息不足必须问；问题带选项；一次最多 3 个；答复并入原始需求重新理解
- pi 官方**不做** plan mode / subagent → `@` 提及解析、意图结构化输出与二次校验、追问由我们自建
- **最小改动原则**：Agent 不得改动用户未提及的内容，不得引用未被 `@` 的节点，不得代替用户画蒙版

### 2.5 技能包

- 声明式文件包：`skills/<id>/skill.yaml` + `SKILL.md`（给 Agent 的补充说明）。
- **skill.yaml 只有 8 个字段，别再加回来（2026-12-11 用户要求「不需要搞这么多配置」）**：
  `id` `name` `category` `description` `trigger` `slots` `negative` `promptSpec`。
  槽位只认 `id / label / type / required / hint / placeholder / options / default / min / max / step / maxCount`。
  - **已删除**（老包仍能加载，值被忽略 / `never` 并入 `negative`）：`version` `requires` `requiresApp` `askWhen` `selfCheck` `never` `pipeline` `approvalGates` `defaults`，槽位上的 `maxLength` `accept` `filterByFeatures`。
  - 删它们的理由：审批门（计划卡早已移除）、追问清单 / 自检清单（已被访谈 + `SKILL.md` + 方案确认取代）、流程（没有执行器读）、技能级 defaults（和槽位 `default` 打架）、字长上限（表单已删，只在访谈里莫名报错）。
  - `normalizeSkillSpec` 对未知字段**一律容忍**，导入老包不会挂；`toSkillYaml` 只写新字段，导出即完成迁移。
- **全部目录化（2026-12-11 用户要求，标准布局）**：**一个包 = 一个目录**，目录里是 `skill.yaml` + `SKILL.md`（可选 `assets/`）。
  - 内置 5 个在仓库根 **`skills/<id>/`**（内容文件，改规范不改 TS；Vite 用 `import.meta.glob("?raw")` 打进包，`src/skills/builtinPacks.ts` 用 `src/lib/miniYaml.ts` 解析）；
  - 用户自建 / 导入的在数据目录 **`~/.design-studio/skills/<id>/`**（Rust `serde_yaml` 解析，`userSkills.load()` 读 `SKILL.md`）；
  - **启动一次性加载**：`bootstrapProviders()` 里 `setBuiltinPacks(parsePacks(builtinPackFiles()).packs)`，之后全走内存注册表（`builtinSkillSpecs()` / `skillMarkdownOf()`），**不许在渲染/每次对话里重读文件**；同 id 用户包覆盖内置包（便于就地改内置包）。
  - **`builtinPacks.ts` 不许被 `pnpm verify:*` 间接 import**（`--module commonjs` 下 `import.meta` 不可用）——verify 脚本自己用 fs 读同一批 `skills/*` 再 `setBuiltinPacks`，保证验的就是发出去的文件。
- 设置页「技能包」页：新建 / 编辑（表单或直接改 YAML）/ 导入 / 导出（单个 `.skill.json`）/ 删除
- **技能包 = 可填空的提示词规范（2026-12-11 升级为 Lovart 级八段）**：`promptSpec` 固定八段 ——
  ① 交付物（**画幅写具体像素**，如 3:4 → 1536×2048）+ 安全边距；② **身份真值 / 参考图锚点**（形状 / 颜色色号 / 材质 / 结构 / 包装文字不得改；没图就先钉死真值）；
  ③ **需求理解**（行业 / 受众 / 用途 / 只讲一个卖点，卖点靠场景讲不靠堆字）；④ 场景与构图（**只给约束不给死版式，要求按行业重新设计**）；
  ⑤ 光影与材质；⑥ 配色（**写死色号**，不写「高级灰」「中国红」）；⑦ **画面文字逐字渲染**（哪几段、锚点 x/y、字号占画幅比例、颜色对比）；
  ⑧ 禁止清单。
  + `trigger`（触发词）+ `negative`（负面清单）+ `SKILL.md`（**给 Agent 的思考顺序 / 何时追问 / 出稿自检**）。
- **别把版式写死（2026-12-11 用户反馈「约束太多太死，模型没有发挥空间」）**：规范管的是「不能动的东西」（真值、画幅、字、色号、禁止），
  场景与构图必须留给模型按行业与选定方向设计；**禁止**在规范里写「顶部 16% 利益点条 + 中部 64% + 底部 20%」这类模板分区。
  **文字排版同样不许写死锚点**（旧的「主标题 y=12%、价格 y=88%」已删）：改为给 2–3 种**可选文字块做法**（缎带横幅 / 立体描边艺术字 / 渐变色条），
  让模型选一种并写具体，只守「逐字文案、对比 ≥ 4.5:1、缩略图可读、不糊主体关键结构」这几条硬门槛。
- **别把商业设计手法当禁忌（2026-12-11 用户反馈「技能包出的主图太 low，不如文生图」）**：旧规范写「不要描边发光 / 不要 3D 立体字 / 不铺渐变衬底 /
  必须留干净文字区 / 至多 3 件道具 / 主体 50%–65%」，等于把电商主图的排版与氛围手法全禁掉，出图必然是「单品 + 大白底 + 裸字」。
  现行方向：**允许并鼓励**缎带 / 描边艺术字 / 渐变条 / 丰盛堆叠 / 热气油光等转化型手法；`negative` 只保留「改真值 / 错字乱码 / 多余文字与水印 /
  空荡构图 / 文字被裁切 / 廉价感（糊、脏色、塑料感、AI 涂抹）」。电商包标 **大促转化档 / 品质日常档**，先选档再设计，不许混档。
- **`SKILL.md` 会进 Agent 上下文**：`skillMarkdownOf(id)`（用户包优先、其次内置），系统提示里带上「怎么想 / 什么时候问 / 怎么自检」。
- **规范只进 system，绝不直接当图像提示词（2026-12-11 用户实测「技能包出图还不如直接文生图」后定的硬规则，别回退）**：
  `composeSkillPrompt()` 产出的基底是**给语言模型看的约束清单**（有 `## 一、交付物`、`不许 / 必须` 这类条文），只作为
  `skillBasePrompt` 进系统提示；`action.prompt` **必须**是模型按规范写出来的**画面描述**（构图 / 光位 / 材质高光 / 道具层次 / 文字块做法）。
  - 以前的「短于基底一半就 `appendDirection(base, prompt)`」**已删除** —— 那等于把说明书塞给图像模型，画面立刻变僵、变素。
  - 模型没写 prompt 时才用 `specToPrompt(base)`（去掉段名 / 编号 / 执行要求与禁止清单）兜底；note「模型没写提示词，已用技能包规范压成画面描述兜底」。
  - 模型漏写槽位里要求逐字出现的文案时，`appendTextLock(prompt, skill, values)` 只补缺的那几段（不重复、不改写），note「补上了规范里要求逐字出现的文案」。
  - 系统提示里明确写：「不要把段名、编号、『不许 / 必须』的条文抄进 action.prompt」「规范给的视觉手法要选一种写具体，不要降级成裸字 + 素背景」。
- **技能包一次只出一张图**（2026-12-11 用户反馈「怎么出了 2 张」）：模型偶尔返回两个 `generate` 动作 → `parseIntent` 只留第一个并记 note
  「技能包一次只出一张图，已忽略多余的生成动作」；`params.count` 由 `clampSkillCount` 收敛 —— 技能包没声明 `count` 数值槽就是 **1**，
  声明了（如 `style-transfer-series` 的 1–4 张）按用户填的来。
- **一次对话只允许一个技能包**：技能按钮里选第二个会替换前一个（`store/chat.ts` 的 `addMention`）；只说触发词也会自动选中（`skillByTrigger`，取最长命中）
- **消息回显只有一条主线（2026-12-11 用户反馈「消息回显非常乱，确认方案后消息是空的」）**：
  ① 回复正文由**执行卡**承载（`RunCard` 渲染 `data-role="run-reply"`），不再同时 push 一条同样的气泡——同一句话不许回声两遍；
  出图完成后只 push 一条短消息「已生成 N 个节点」（带 `nodeRefs`）；
  ② **方案确认不建执行卡**（那段只是「想方向」，`beginDirections` 只设 `busy` + `busyLabel`，结果交给 AskCard）——
  曾因建卡但卡片不渲染 `reply`，留下一张只有标题的空白卡；
  ③ 空的执行卡不渲染（无 reply / thinking / actions / notes 且不是 planning 就 `return null`）；
  ④ 过程提示统一用 `store` 的 `busyLabel`（面板底部一行：`data-role="chat-busy"`），不再各写一句话；
  ⑤ 技能包表单出现时不再 push「要先确认下面几项」，表单自己带标题与槽位；
  ⑥ `conversationHistory()` 把最近 3 条执行的 `reply + 动作标题` 补进上下文（回复不再进 `messages`，不能因此丢记忆）。
  ⑦ **执行卡随对话持久化（2026-12-11 用户反馈「回复刷新后就不见了，只剩已生成 1 个节点」）**：执行卡是 `messages` 表里
  `kind = "run"` 的一行（`id` 就是 `runId`，`content` 是回复正文，`meta` 是整条 run 的 JSON），`updateRun()` 落 `chat_update_message`，
  `rowsToState()` 用 `reviveRun()` 还原，把 `planning/running` 标成 `error` 并写明「页面刷新，这次执行已中断」，
  `recentNodeIds` 从最后一条有产出的 run 里恢复。流式那段 `updateRun(..., { save: false })`，只在最终状态写一次
  （逐字落盘会把 SQLite 打爆）。
- **对话数据层 = 标准两张表（2026-12-11 迭代 48，用户拍板，别退回 JSON）**：
  `conversations(id, project_id, title, settings, created_at, updated_at)` +
  `messages(id, conversation_id, seq, role, kind, content, mentions, meta, ts)`；
  `messages.kind` = `text`（气泡）/ `run`（执行卡），`seq` 由**库内一条 SQL** 算 `MAX(seq)+1`（同会话严格有序、无竞态），
  `role` 只认 `user / agent / system`，两条外键都是 `ON DELETE CASCADE`。`SCHEMA_VERSION = "8"`。
  - Rust 在 `src-tauri/src/chat/mod.rs`，命令 `chat_list_conversations` / `chat_create_conversation` /
    `chat_rename_conversation` / `chat_save_conversation_settings` / `chat_delete_conversation` / `chat_messages` /
    `chat_append_message` / `chat_update_message` / `chat_delete_message`。
  - 前端适配层 `src/lib/chatDb.ts`：桌面走 IPC，**web 模式（`pnpm dev:web` / 浏览器验收）走内存兜底**，调用方不写 `if (isDesktop())`；
    同一条对话的写入过 `enqueueChatWrite(key, task)` **串行队列**（append 与 update 是两次调用，不排队会命中「消息不存在」）。
  - `ChatConversation` 只剩 `{id,title,updatedAt,messageCount}`，正文按需去库里取；`projects.chat` 只存**项目级轻量设置**
    （`open / effort / llmModelId / imageModelId / conversationId`），保存项目时不再整段重写对话；
    `projects::delete` / `duplicate` 同步处理会话（删除级联、复制时重建 id）。
  - **老项目的 `projects.chat` 里那整段 messages/runs 不迁移**（用户明确「历史数据不兼容不迁移」），`hydrate()` 只读轻量设置。
  - 记忆层（摘要 / 向量召回）**先不做**：上下文仍是「最近 8 条对话 + 上一轮产出节点」，只是从表里取。
  - **会话标题 = 首条用户消息前 24 字，且必须在 `pushMessage("user", …)` 之前写库（2026-12-12 用户反馈「切换后切换前那条不见了」）**：
    `ensureConversationTitle()` 靠「还没有用户消息」判断是不是首条，先 push 再调判断恒为真 → 标题永远不落库，
    历史里全是「新对话」，切走之后两条看起来像同一条。`switchConversation` 切换前也要 `await chatDb.renameConversation()` 归档当前标题。
    写坏的库由 Rust `chat::backfill_titles()` 自愈（`list_conversations` 读之前跑一次，把 `''` / `新对话` 且有 user 消息的会话按首条正文回填，幂等）。
  - **切换对话 = 归档 + touch + 重新查列表**：`switchConversation` 先 `flushChatWrites()`，再归档当前标题，再
    `chatDb.touchConversation(id)`（Rust `chat::touch_conversation` → `chat_touch_conversation` 命令，`updated_at` 取
    `MAX(now, 表内最大 +1)`，同一毫秒切换也能稳定排到最前），然后重查列表；切换前那条若不在返回结果里，用内存标题 `unshift` 兜底，
    保证「切走之后仍能在历史里看到它」。恢复有内容的会话**不再前置欢迎语**（欢迎语只给空白对话）。
- **回车发送必须放过输入法（2026-12-12 用户反馈「中文输入法下回车会触发发送」）**：`chat/MentionInput.tsx` 的 Enter 一律先过
  `isComposingEnter()` —— `nativeEvent.isComposing` / `keyCode === 229` / `composingRef`（`onCompositionStart` / `onCompositionEnd` 维护）
  / 「`compositionend` 之后 30ms 内」四道都拦。WebKit 的时序不统一（有时 `compositionend` 先跑完再来一个干净的 Enter），
  只判 `isComposing` 会漏；`@` 候选列表的 Enter 确认同样要过这道判断。
- **消息列表滚动跟随（2026-12-11 用户反馈「流式追加时滚动条不跟」）**：`ChatPanel` 的消息容器 `listRef` + `stickRef` ——
  `onScroll` 里按「距底 < 48px」判断是否贴底，`useEffect([messages, runs, ask?.id, busy, busyLabel])` 里贴底才
  `scrollTop = scrollHeight`（用户手动往上翻时不拽回来）；新气泡 / 新执行卡出现时把 `stickRef` 重置为 true。
- **追问必须带上一轮的图（2026-12-11 用户反馈「追问没有以原图为参考，而是新的文生图节点」）**：`runPlan` 里
  `looksLikeFollowUp(text)` 且这一轮没 `@` 图 → 把 `recentNodeIds` 里仍在画布的图追加成 `node` 提及（`usedMentions`），
  技能包图片槽空着就用 `defaultSlotValues()` 填进去（`planValues`）；规划结果若仍是 `generate` + 空 inputs，**确定性兜底**
  改成 `reference-generate` + 上一张图并记 note「延续上一轮：已把上一张图作为参考」。`planIntent` 内部也会用
  `defaultSlotValues(skill, nodeMentions, ...)` 补图片槽，规范里就不会再写「本次没有提供图片」。
- **方案确认（2026-12-11 用户要求，对标 Lovart）**：槽位表单提交后先让 LLM 出 **3 套差异明显的视觉方向**
  （`agent/directions.ts` 的 `proposeDirections`，输出 `{name, summary, treatment}`，`toolId: "skill-directions"`）→ `AskCard`（`kind: "direction"`、标题「方案确认」、每项带一句做法）
  → 用户选一套 → `runPlan(..., direction)` → `appendDirection()` 把方向**接在规范基底后面**（先规范硬约束、后方向）再出图。
  **失败 / 没配语言模型就退回直接生成**（绝不能用确认环节卡住出图），但**必须把失败原因说出来**
  （`proposeDirections` 返回 `{ ok:false, error }`，`beginDirections` 撤掉进度卡后 push 一条「这次没能给你三套方向（原因），直接按规范出图」——
  只留一句空承诺比报错还糟，2026-12-11 用户反馈「说给三套方向却没给」）；选完方向**不许再弹槽位表单**（`answerAsk` 判 `kind === "direction"` 走 `runPlan`，不走 `send`）。
  方向解析**两条路**：优先 `{"directions":[…]}` JSON（容忍 ``` 围栏 / 前后脏文本），拿不到就按「1. 方向名 —— 做法」列表兜底（`parseDirectionLines`），
  两套以下才算没给；出方向超时 **60 秒**（规范本身长，25 秒太紧），超时同样落回直接生成。
- **访谈取代结构化表单（2026-12-11 用户要求，别回退）**：左下角选技能包 + 写需求（不写也行）→ 直接发送 → LLM 读 `SKILL.md` 与八段规范拆需求 → **缺什么用一张 AskCard 一次列全**（`ask.kind="slot"`、`Ask.fields`、标题「补充信息」），**全部填完点一次「发送」**（`store.answerSlots`），**答案汇总成一条气泡**（多行 `品牌名：xx`），然后直接进方案确认。**不许回到「一题一条消息、答完自动切下一题」**（会把消息流刷成一串小气泡，2026-12-11 用户反馈）。
  `chat/SkillFormCard.tsx` **已删除**；不许再回到「首轮把所有槽位摊成一张表单」。
  - 决策在 `agent/slotInterview.ts`：`planSlotQuestions`（LLM 决策，`toolId: "skill-slot-interview"`，失败退回 `fallbackSlotQuestions` —— 必填且没填的非图片槽，最多 3 题）；`parseSlotQuestions` 宽松解析 + 校验 slotId（丢掉 `image` / `images` / `model`）。
  - **判断「填没填」一律用 `skillPrompt.isEmptySlot`**：`defaultSlotValues` 会给没有默认值的槽位写 `null`，拿 `!== undefined` 当已填会让每题都不问、直接出图（踩过）。
  - 图片：`@` 的节点直接进图片槽（`replaceImages`）；一张都没有就走文生图（提示词里写【本次没有提供图片】）。**图片槽永不必填、永不追问。**
  - **用户的回答要发气泡，但只发一条**（`answerSlots` 把全部字段拼成多行一次 push），选定方向也一样把选项发出来 —— 用户要看得见自己说了什么，但不要一题一条。
  - **消息流必须是一条时间线**（2026-12-11 用户反馈「二次追问跑到上一次回复上面」）：`ChatMessage.ts` 与 `AgentRun.ts` 两边都带 `ts`，`ChatPanel` 用 `useMemo` 合并后按 `ts` 升序渲染；`reviveRuns(raw, afterTs)` 给没有 `ts` 的老数据按「最后一条消息之后」补齐。以前「先 map messages 再 map runs」是两条独立时间线，必然错位。
  - 答完 / 「跳过补充」→ `beginDirections` 三套方向 → 用户选一套 → `runPlan(..., direction)` 出图；**选完方向不许再弹槽位或表单**。
- **用户技能包的 `SKILL.md` 会进上下文**（`userSkills.load()` 里读出来；以前恒为空串是 bug）
- 槽位类型：`image` `images` `text` `longtext` `select` `multiselect` `number` `slider` `size` `color` `boolean` `brand_kit` `model`
- **槽位展示细节（2026-12-11 用户逐条验收后定稿，别回退）**：
  ① **单选 / 多选统一为平铺 button**（提问卡里也用同一套 chips：选中主色底 + `aria-pressed`），`select` 没有选项才退回输入框，开关是「是 / 否」两个按钮 —— **不许再用下拉**；
  ② **没有「模型」槽**：`missingRequiredSlots` / `defaultSlotValues` / `composeSkillPrompt` / 提交校验全部跳过 model；图像模型统一跟对话左下角的设置（`chat.ts` 没有 `skillModelId`）；
  ③ **输入框要比卡片深一档**（`--surface-app` + `0.5px` 描边），卡片是 `--surface-raised`，否则看不出输入区；
  ④ **hint 只留 label 后的 ⓘ 小图标**，用 `components/ui/Tooltip` 悬停说明（**不是 Toast**），不把说明常驻在卡片里；图片槽缺省「可以 @ 画布上的节点或上传；都不选就直接文生图」，多选槽缺省「可以多选」；
  ⑤ **图片槽可以留空**：留空时走文生图，**不要**说「需要产品图」；
  ⑥ **只选技能包不写需求也能发送**：`MentionInput` 与 `store.send` 都放行，空文本用技能包名字当需求；
  ⑦ **过程反馈只用面板底部一行**（`data-role="chat-busy"` + `busyLabel`），不要为了「有反应」再 push 说明气泡 —— 消息回显只许一条主线（执行卡的 `run-reply`）。
- **可拆开看**（非黑盒）、**可自进化**（用户纠正可一键写回）
- Schema 版本化 + `requires_app`；解析器**容忍未知字段**

### 2.6 改文字（亮点功能，双轨）

- 轨道 A：AI 生成图里的错字 → 云模型重绘（`markup_edit` / `inpaint_mask` + 提示词模板）
- 轨道 B（**已实现**）：成品图 → 本地 OCR 检测 → LaMa 擦除重建背景 → 按原框位置 / 字号 / 颜色重渲染合成；**文字以外的像素不动**
  - **面板形态（2026-12-09 用户要求，和「图层文字分离」的图层面板一致，不做弹窗）**：`canvas/TextReplacePanel.tsx`
    **吸附在节点右侧**（`inspectorPosition.useSideInspectorPosition` + `inspectorLayer()` + `createPortal`；贴节点右侧、顶部齐平、
    **不做自适应 / 不翻左侧**、高度夹在 280~640、内容区自己滚、底栏常驻）；**左图右列表**（宽 760：左列 340 固定原图 + OCR 框预览，不随列表滚动、
    点框跳到对应行、「放大查看」开 `ImageLightbox`；右列文字列表自己滚）；入口是**「本地改文字」节点左上角「编辑文字」**
    （`ImageNode` 的 `data-role="text-edit-entry"`，**只有 `data.textReplaceSourceId` 的节点才显示** —— 任务节点 / 结果节点；
    普通图片节点不显示，2026-12-09 用户要求「只有本地改文字才有」；新建入口是拖线菜单 / 节点工具栏「本地改文字」与任务节点参数面板「识别并改字」），
    拖线菜单「本地改文字」与参数面板「识别并改字」建的任务节点记下 `data.textReplaceSourceId` 后打开同一个面板；
    底栏左「重新识别」右「退出编辑」，Esc 关闭（大图开着时 Esc 先关大图）
  - **识别只跑一次**：OCR 行框 + 自动猜的颜色 + 每行编辑状态存**会话拥有者**（点「编辑文字」的那个节点）的 `data.textReplace`
    （`canvas/textReplaceSession.ts` 的 `TextReplaceSession` / `TextReplaceRow`，随项目持久化）；下次打开直接用，
    只有「重新识别」才清空重跑（并把结果节点还原成原图）。
    **一个原图连多个「本地改文字」节点时各有一套会话与落点**（2026-12-09 用户反馈「点一个却在另一个节点打开面板」）：
    面板永远吸附在**被点击的那个节点**右侧；会话归属由纯函数 `resolveTextReplaceOwnerId(nodes, clickedId)` 决定
    （这个节点是某个会话的落点 → 重开那个会话；否则归它自己）。OCR / 擦除读的是拥有者指向的**原图**（`session.sourceId ?? data.textReplaceSourceId ?? 自己`）
  - **改完样式实时生效**（2026-12-09 用户要求，和「图层文字分离」一致）：面板左列是**实时预览画布** ——
    改文案 / 字体 / 字号 / 字重 / 间距 / 颜色 / 下划线 / 删除线 / 阴影**立刻**在预览里看到（`drawReplacements` 与真正出图同源，
    背景用框外一圈采样色近似）；「应用」只负责 LaMa 擦除 + 重建背景并把结果写进结果节点
  - **逐行「应用」立刻看效果**（不是右下角一次性应用）：点某一行 → 把这一行连同其它已应用的行一起，从**原图**重新
    LaMa 擦除 + 重渲染，写进会话记的结果节点（没有就新建到原图右侧并连线）；**原图永远不动**；幂等、累积
  - **效果持久化**：每行存「已应用快照」`row.applied`（`snapshotOf`），结果节点图本身持久化；改了文案 / 样式后
    「已应用」变「有改动未应用」，点「重新应用」才更新；结果只用**已应用的快照**（`appliedReplacements`），
    没点应用的改动不混进结果
  - **行右上角是「删除」**（移除这一条识别结果，没有「参与」勾选）；该行若已应用，结果节点上它的效果一起消失
    （按剩下的已应用行重渲染；一行都不剩就把结果节点还原成原图）
  - 执行逻辑在 `canvas/textReplaceJob.ts`（`recognizeTextReplace` / `applyTextReplaceRow` / `deleteTextReplaceRow`）；
    落点合并按**行身份**（OCR 行对象引用）而不是下标，跑 LaMa 期间用户又改了别的行 / 删了行也不会被冲掉
  - **别白跑 LaMa**（2026-12-09 用户反馈「删除某一项会卡一会」）：慢的是 `eraseTextLines()`（LaMa 擦除，CPU 几秒），
    它只跟「擦哪些行」有关、**与文案 / 样式无关** → `textReplaceJob` 按「行框集合 + 原图 hash」缓存擦好的底图
    （最多 3 张），`replaceTextLocally(image, replacements, { erased })` 跳过擦除；**删掉没应用过的行不重跑任何东西**、
    只改文案 / 样式后「重新应用」秒回；只有**新增 / 删掉已应用的行**（行框集合变了）才必须重新擦，此时面板要有转圈提示
  - **行高 / 对齐 / 多行不做**（AI6-b）：要动到擦除蒙版范围，会破坏「文字以外像素不动」
- 三级降级：L1 本地重渲染 → L2 云重绘 → L3 手动框选
- 验收分阶段 M1~M5 逐步调优，V1 不一次性承诺保真度

### 2.7 本地模型

- 全部**按需下载**、SHA-256 校验、可取消、可删除、首启不阻塞；**推理前不自动下载**（未安装给可读错误并指向设置页）
- 统一走 **CPU EP**（`ort` 的 `download-binaries`，不引 CUDA / CoreML / DirectML），保证「纯本地、无系统依赖」
- 四个模型（地址与 SHA-256 在 `src-tauri/src/inference/mod.rs`）：
  - LaMa 消除（固定 512×512，image `[0,1]` / mask `{0,1}` / **输出 `[0,255]`**）
  - Real-ESRGAN（`realesr-general-x4v3-dynfix.onnx`，**必须用 dynfix 版**；固定 4×，2× 由 4× 缩回；大图分块 + 线性重叠混合）
  - BiRefNet lite（1024×1024 + ImageNet 归一化，输出是 **logits 需 sigmoid**）
  - PP-OCRv5（det 的 H/W **必须 32 倍数**；rec 高 48、**blank 下标 = 0**、其余下标直接查字典）
- 真实模型端到端验证：`STUDIO_TEST_MODELS=… STUDIO_TEST_IMAGE=… STUDIO_TEST_MASK=… cargo test --lib inference::live -- --ignored --nocapture`
- 平台策略：**macOS 优先（首发 arm64），同步适配 Windows x64**

---

## 3. 技术栈

| 层 | 选型 |
|---|---|
| 桌面壳 | Tauri 2 |
| 前端 | React 19 + TypeScript（strict）+ Vite |
| 状态 | Zustand（slice 模式） |
| 画布 | `@xyflow/react`（React Flow v13） |
| 动效 | framer-motion（弹簧） |
| 样式 | Tailwind CSS + CSS 变量主题（深色基线） |
| Agent | `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai` |
| 后端 | Rust（Tauri command） |
| 存储 | SQLite（`rusqlite`，WAL） |
| 推理 | ONNX Runtime（`ort 2.0.0-rc.15`，CPU EP） |
| 图像 | `image` / `gif` / `blake3` / `reqwest` / `aes-gcm` |

**包管理器：pnpm**（仓库已锁定，禁止混用 npm / yarn 产生锁文件冲突）。

---

## 4. 目录结构

```
design-studio/
├── AGENTS.md                  本文件
├── skills/                    ★ 内置技能包（一个包一个目录：skill.yaml + SKILL.md）
├── docs/
│   ├── PRD.md                 产品需求文档（唯一需求来源）
│   ├── todo.md                当前迭代待办（见 §8）
│   └── todos/                 已完成迭代归档
├── src/                       前端
│   ├── main.tsx / App.tsx
│   ├── app/                   应用壳：布局、菜单、路由
│   ├── canvas/                React Flow 画布：节点、能力条、参数面板、拖线菜单、画笔、runJob
│   ├── chat/                  对话面板：消息流、计划卡、追问卡、技能选择
│   ├── views/                 我的项目 / 素材库 / 工具箱（仅本地图像处理）/ 设置
│   ├── providers/             ★ 三个 Provider 接口与注册表
│   │   ├── types.ts           ModelProvider / ToolProvider / SkillProvider 契约
│   │   ├── registry.ts        注册、查找、能力解析
│   │   ├── model/             模型 Provider 实现
│   │   ├── tool/              工具 Provider 实现
│   │   └── skill/             技能包 Provider 实现
│   ├── models/                模型 catalog（供应商 / 图像 / 语言 / 本地）+ 用户覆盖层 + features 门控
│   ├── skills/                内置技能包（Agent 能力包声明）
│   ├── store/                 Zustand slices（projects / canvas / chat / settings / catalog / credentials）
│   ├── components/ui/         基础 UI 组件（不写业务）
│   ├── styles/                主题变量、全局样式
│   └── lib/                   纯函数工具、类型
├── src-tauri/                 Rust 后端
│   ├── src/
│   │   ├── main.rs / lib.rs
│   │   ├── commands/          Tauri 命令（前端唯一的后端入口）
│   │   ├── storage/           SQLite、assets、迁移
│   │   ├── crypto/            密钥加密（AES-256-GCM）
│   │   ├── credentials/       作用域密钥（供应商级 / 模型级）+ 旧表迁移
│   │   ├── catalog/           内置默认 catalog + 覆盖文件（热更新）
│   │   ├── modelcfg/          用户覆盖层（自定义供应商 / 模型、baseUrl / modelCode 覆盖）
│   │   ├── projects/          项目（= 一张画布）：graph / chat / viewport JSON 存取
│   │   ├── assets/            内容寻址资产（blake3）与素材列表
│   │   ├── imageops/          本地图像处理（不依赖模型）
│   │   ├── inference/         ONNX 推理与本地模型管理
│   │   └── net/               出网桥接、超时与重试（代理沿用系统设置）
│   ├── capabilities/          Tauri 权限配置
│   └── icons/
└── scripts/                   纯逻辑验证脚本（verify-catalog.ts）
```

**数据目录**：`~/.design-studio/`（`studio.db` / `master.key` / `assets` / `models` / `skills` / `catalog` / `cache`），
可用环境变量 `DESIGN_STUDIO_DATA_DIR` 覆盖；首次启动会把旧的系统应用数据目录整体复制过来（旧目录保留）。

---

## 5. 开发规范

### 5.1 命令

```bash
pnpm install          # 安装依赖
pnpm dev              # 启动 Tauri 开发模式（前端 + Rust）
pnpm dev:web          # 仅前端（Vite），调试 UI 用
pnpm typecheck        # tsc --noEmit，必须零错误
pnpm build            # 前端构建
pnpm verify:catalog   # catalog 合并 / 校验 / 门控的纯逻辑验证（改 models/ 后必跑）
pnpm verify:image     # 图像适配器 / 前置校验 / 画布载入消毒的纯逻辑验证
pnpm verify:tasks     # 节点任务表 / 命名 / 连线规则 / 生成数量的纯逻辑验证
pnpm verify:local-ai  # 本地 AI 的蒙版处理（膨胀 / 腐蚀 / 羽化）、OCR 角度归一化、工具参数声明的纯逻辑验证
pnpm verify:browser   # 浏览器自动化验收：自动起 vite + 无头 Chrome，抓控制台报错并截图到 .shots/
pnpm tauri build      # 打包桌面应用（发版走 GitHub Actions：tag v* → .github/workflows/release.yml）
cd src-tauri && cargo check   # Rust 校验
cd src-tauri && cargo test    # Rust 单元测试
cd src-tauri && cargo clippy  # Rust lint
```

**提交前必须通过**：`pnpm typecheck` + `cargo check`（改了 `src/models/` 还要 `pnpm verify:catalog`；改了画布 / 视图建议再跑 `pnpm verify:browser`）。任一失败不得提交。

**浏览器自动化验收**（`scripts/browser-check.mjs`，零依赖：Node 内置 WebSocket + Chrome DevTools 协议）：
自动探测 Playwright 缓存里的 `chrome-headless-shell`（或用 `CHROME_BIN` 指定），没有 `--url` 时自己起 vite；
巡检五个页面 + 画布交互（新建节点 / 参数面板 / 拖线连线），控制台出现 error / 未捕获异常即以非零码退出。
**限制**：web 模式没有 Tauri IPC，导入图片与写资产会失败，所以它只验证前端渲染与交互；真实出图链要在 `pnpm dev` 里人工验收。

### 5.2 TypeScript

- `strict: true`，禁止 `any`（确需时用 `unknown` + 类型守卫，并写注释说明）
- 组件与文件名 PascalCase；hooks `useXxx`；工具函数 camelCase；类型 PascalCase；常量 UPPER_SNAKE
- **接口定义优先于实现**：Provider、节点、模型规格等契约集中在 `types.ts`
- 禁止在组件里写业务逻辑；业务逻辑放 store slice 或 `lib/`
- 异步错误必须显式处理，禁止静默 `catch {}`
- 所有跨边界数据（Rust ↔ 前端）必须显式类型定义

### 5.3 状态管理（Zustand）

- 按领域切 slice：`canvas` / `chat` / `settings` / `skills` / `models`
- slice 之间只通过 action 或 selector 交互，禁止直接读对方 state
- 画布节点/连线的高频变更走 React Flow 的 `onNodesChange`，不要全量重渲染
- 派生数据用 selector 计算，不冗余存 state

### 5.4 组件

- 函数组件 + hooks；组件文件一个组件一个文件（小组件可例外）
- `components/ui/` 只放无业务的基础组件；业务组件放对应领域目录
- props 必须显式声明类型，复杂 props 单独定义 interface
- 可访问性：交互元素必须是 `button` / `a` / `input` 等原生标签或带正确 role 与键盘支持

### 5.5 样式与主题

- 用 Tailwind + CSS 变量；**禁止硬编码颜色值**（`#fff`、`rgb(...)` 一律不许出现在组件里），一律用语义变量
- 深色为基线，浅色可选；**每个自定义色必须提供浅色 + 深色两套**
- 画布（内容层）**必须实色**；Liquid Glass 材质只用于控件/导航层
- 字号用 HIG 档位（见 `docs/PRD.md` §12.4）；中文最小 12px
- 必备 media query：`prefers-reduced-motion` / `prefers-reduced-transparency` / `prefers-contrast: more`

### 5.6 动效（硬规则）

- 全用弹簧；默认临界阻尼（damping 1.0 / response 0.3–0.4s）；带动量的手势才加弹跳（~0.8）
- **任何动画可打断，从当前值起播**
- **画布缩放平移禁用 CSS transition**（手势驱动必须跟手）
- **只动画 `transform` 和 `opacity`**
- 按压反馈：pointer-down 即 `scale(0.97)`，不等松手

### 5.7 Rust

- 命令函数统一在 `src-tauri/src/commands/`，返回 `Result<T, String>`（或自定义可序列化错误）
- 错误信息对用户可读，禁止把内部路径、密钥、堆栈直接抛给前端
- 涉及文件系统的命令必须做路径校验（防目录穿越）
- 长任务用事件（`emit`）上报进度，不阻塞命令返回
- 迁移脚本放 `storage/migrations/`，只增不改

### 5.8 安全红线（不可妥协）

1. **API Key 永不下发前端**：前端只能拿到 `has_key` 布尔值与掩码（如 `sk-****abcd`）
2. **密钥不进日志、不进错误信息、不进导出包**
3. 密钥加密存储：AES-256-GCM，主密钥存 `~/.design-studio/master.key`（权限 0600）
4. **素材不出本机**：只有用户主动发起的模型请求才出网；本地工具必须断网可用
5. 出网请求统一走 Rust 侧（规避 CORS、统一超时重试、沿用系统代理），前端不直连模型 API
6. 破坏性操作（删除项目/素材/技能包）必须二次确认

---

## 6. 硬约束速查（易忘，务必遵守）

| 约束 | 说明 |
|---|---|
| GIF `frame_size` | 必须是 **16 的倍数**的像素值；**禁用 `aspect_ratio`**；默认 512×512 |
| GIF 帧数 × 尺寸 | 768×768 ≤12 帧；13–16 帧需 ≤512×512 |
| GIF 上限 | 单边 ≤3840；总像素 ≤8,294,400；长宽比 ≤3:1 |
| GIF 端点 | 纯提示词 → 生成端点；带参考图 / 原图 → 编辑端点；动图不支持局部重绘 |
| GIF 能力边界 | 「提示词（+ 参考图 / 原图）→ 动图」；蒙版 / 标注层一律本地拦截；不能编辑单帧 |
| 标注层 markup | 须与首图同尺寸、**含透明像素**、**不可 flatten**；仅作用于第一张输入图 |
| 标注提示词 | **必须自动追加「去除标注圈」**（仅当带 `markup` 标注层时追加），否则标记残留 |
| 蒙版 mask | 须带 alpha 通道；只作用于 `image` 数组第一张；**尺寸必须与首图完全一致，且请求 `size` 也必须等于首图尺寸**（服务端会先把首图归一化到请求尺寸再校验蒙版，尺寸不一致直接 400 `invalid_image_size`）—— 带蒙版 / 标注层编辑时请求尺寸跟着首图走，首图与蒙版一起对齐（`providers/model/image/alignOverlay.ts`），面板上不显示比例 / 分辨率 |
| **蒙版极性（易错）** | 画笔导出 = 白底 + `destination-out`（**涂过处 alpha=0**，云端语义）；本地 LaMa 按**亮度**判定（**白 = 要消除**）—— 两者相反，喂 LaMa 前必须用 `paintMaskToLamaMask()` 翻转；`renderTextMask`（本地改文字）本来就是黑底白框，不要动 |
| **OCR 角度（易错）** | `box.angle` 是「宽方向与 x 轴夹角」，**以 π 为周期**（水平框可能返回 ≈π）；重渲染前必须 `normalizeTextAngle()` 折到 (-π/2, π/2]，否则文字被画成 180° 倒置 |
| 节点任务 | 每个图片节点只做一件事，任务创建后**不能切换**；节点名 = 任务名 + 序号。唯一例外：**文生图节点接上图片入边会变成图生图（参考生图），入边全断 / 来源被删变回文生图**（`tasks.syncGenerateTasks`）；提示词入边不算图片引用 |
| 连线 | 只有「参考生图」可以多对一；其余任务一张输入图（依赖图即原图）；**图层组（产物节点）只接受 `derive`** |
| 没有图片不能连出 | **图片节点没有图（`data.assetHash` 为空：空节点 / 生成中 / 手绘还没画）不允许连接下一个节点**（2026-12-09 用户要求）：`store.connect()` 拒掉并提示、`CanvasView.handleConnectEnd` 拖到空白**不弹菜单**只提示、`taskMenu.pickTask` **先拦住再建节点**（不留没有输入的空任务节点）；判断与提示统一走 `tasks.nodeHasImage` / `tasks.NO_IMAGE_REASON`（节点工具栏快捷操作也用它）。**不受限**：提示词节点（连出去是供给提示词）、图层组、已存在的连线、老项目里已连好的边（载入不洗） |
| 本地改文字实时预览 | （2026-12-09 用户要求「改完样式实时生效」）面板左列是**实时预览画布**：原图 + 已改动行「`sampleBoxBackground` 取框外一圈底色盖掉原字 + `drawReplacements` 按当前值原位重画」；渲染与真正出图**同源**（`drawReplacements` 被 `replaceTextLocally` 与预览共用），所以改文案 / 字体 / 字号 / 字重 / 间距 / 颜色 / 下划线 / 删除线 / 阴影**即时生效**，不用点「应用」、不用等 LaMa。预览用**当前值**（`previewReplacement`），不是已应用快照；「应用」仍是 LaMa 擦除 + 重建背景的真正出图 |
| 字体名不许原样用 | OCR 给的 `similar_font_family` / 只有中文名的字体，**不能直接丢给 CSS / Canvas**（解析不到会悄悄回退成黑体）。一律先过 `lib/fonts.resolveRenderFamily()`（注入 `textLayout` / `localAi.styleOf`）；下拉显示 `display` 中文名、搜索中英文都能命中；`isFontAvailable()` 判断是否真的生效，不可用要如实提示 |
| 本地改文字字号可溢出 | （2026-12-09 用户反馈「字号一旦超出框选区，再放大就无效」）**自动字号**仍是 `fit: "shrink"`（保住「文字以外的像素不动」）；**用户显式给了字号**就 `fit: "overflow"`，**不再悄悄缩回去**。放大倍数统一走 `localAi.overflowScaleFor(item)`（显式字号 / 自动字号，**永远 ≥ 1**：原文字必须擦掉），`scaleBox` / `scaledMaskLine` 以框中心等比缩放 —— **预览遮盖 / 擦除蒙版 / 排版三处同源**；`textReplaceJob` 的 `eraseKey` 必须带上倍数（字号变了要重新擦，不能误用旧底图） |
| 本地改文字一键应用 | 底栏「退出编辑」旁有 **「一键应用（N）」**（`applyAllTextReplaceRows`）：把所有「改过但没应用」的行一次性应用，**只跑一次擦除 + 重渲染**（单行「应用」与它共用 `applyRows`）；`mergeApplied` 按**行身份**合并多行，跑 LaMa 期间用户又改了别的行也不会被冲掉 |
| 文字排版同源 | 排版纯函数在 **`src/lib/textLayout.ts`**、Canvas 渲染在 **`src/lib/textRender.ts`**（2026-12-09 从 `canvas/` 迁来，`lib/localAi` 才能共用）：图层文字的 DOM 预览 / 合并导出 / **本地改文字**三处**必须同源** —— 排一行统一走 `layoutRow()`，宽度统一走 `createCanvasMeasurer()`。字间距依赖 `ctx.letterSpacing`（Safari 18.4+ / macOS 15.4+），不支持时三处一起关掉；**图层文字「溢出」默认「允许溢出」**（不擅自缩字号 / 换行），**本地改文字固定「缩字号」**（扩出去会压到没擦除的原内容，破坏「文字以外像素不动」）。**本地改文字的自动字号**用 `fontSizeForBoxHeight()`：把原识别文字在新字体下的字形高度（`actualBoundingBoxAscent + Descent`）对齐到 OCR 框高，量不到退回 0.82 × 框高 |
| 本地改文字 = 侧栏 + 逐行应用 | （2026-12-09 用户要求，**不许退回弹窗 / 右下角一次性应用**）① 面板吸附在节点**右侧**、顶部齐平、跟随节点移动（`useSideInspectorPosition`），入口是图片节点左上角「编辑文字」；①-b **左图右列表**（左列固定原图 + OCR 框预览、不随列表滚动、点框跳到对应行、可放大查看；右列文字列表自己滚）；② **识别只跑一次**：OCR 行 + 编辑状态存**会话拥有者**（点「编辑文字」的那个节点）的 `data.textReplace`（随项目持久化），只有「重新识别」才重跑；②-b **一个任务节点一套会话**：面板永远贴在被点击的节点右侧、结果落在它自己的落点上（任务节点 = 它自己；原图节点 = 新建结果节点），多个任务节点互不串；③ **逐行「应用」**：每次从**原图**对「所有已应用行」重跑一次 LaMa 擦除 + 重渲染写进结果节点（幂等、累积、原图不动）；④ **效果持久化**：每行存已应用快照 `row.applied` + 结果节点图本身，**不许每次打开面板就丢**；⑤ 行右上角是「删除」（移除该条识别结果），**没有「参与」勾选**；⑥ 执行在 `canvas/textReplaceJob.ts`，落点合并按**行身份**（OCR 行对象）而非下标 |
| 文字图层撤销 | `updateLayer` 不入栈；拖动开始 / 文字首次改动前各压一次 `pushHistory` |
| 图层清单高亮 | 点画布图层 → 右侧面板对应「图层」行高亮（按 `activeLayerId`）；行 / 图层名可点选，行内控件 `stopPropagation` |
| 图层缩放 / 旋转跟手 | 缩放按**图层在屏幕上的宽度**算比例（手柄动多少、宽度变多少；位移按图层朝向投影、翻转取反）；旋转绕**图层自己的中心**、按**起手角度增量**算 —— 不许用固定换算（`/200`）或舞台中心 |
| 图层重绘透明 | 优先**向模型要透明 PNG**（模型有 `transparent_bg` + OpenAI 图像 / 方舟协议 → `background: transparent` + `output_format: png`）；产物仍不透明才按**原图层 alpha** 抠回透明（`destination-in`，尺寸取原图层）。**禁止在提示词里写「背景透明」** —— 模型会画成白条纹 / 棋盘格 |
| 图层拆分产物 | 成功后**删掉空的任务节点**，画布只留「原图 + 图层组」；任务节点上的参数以 provenance 形式保留 |
| 图层 / 文字面板 | **整个面板**吸附在被编辑节点**右侧、顶部齐平**、跟随节点移动；**不许固定在底部**；文字属性字段内嵌在图层面板里，**没有独立的文字浮层**；拆分成功后**自动进入图层编辑** |
| 右侧吸附面板不做自适应 | （2026-12-09 用户要求）`useSideInspectorPosition` 只算 `left = 节点右边 + 12` / `top = 节点顶部`：**不检测遮挡**（不避让 Agent 浮窗）、右侧放不下**不翻左侧**、上下**不夹取**；宽度由功能定（图层 360 / 本地改文字 760），高度统一夹在 `SIDE_PANEL_MIN_HEIGHT = 280` ~ `SIDE_PANEL_MAX_HEIGHT = 640`，内容超出时内容区自己滚、底栏常驻。**新增右侧面板一律走这个 hook，不要自己写避让 / 翻转**（节点下方那个参数面板 `useInspectorPosition` 是另一回事，仍按 Agent 浮窗左沿避让） |
| 中间产物不进素材库 | **工具箱（Toolbox）的产物同样标 `internal`**（`ToolboxView.run()` 执行成功后 `markAssetsInternal(r.outputAssets)`；导出到输出目录即交付，`asset_export` 不受标记影响；画布上跑的抠图 / 消除 / 高清化不变，仍进素材库）；**图层文字分离的产物同样标 `internal`**（底图 + 各图层 + 重绘前后版本：拆分后 `markAssetsInternal`、重绘后标模型原图与抠回透明那张、拆回节点的重排图层按 `internal` 写入；**合并出的合成图例外，仍进素材库**）；手绘草图 / 涂抹蒙版 / 圈注标注层写入资产时必须标 `internal`：`putAsset(bytes, mime, name, true)` → `asset_put(internal)` → `assets.internal` 列；素材库列表 / 计数 / 孤儿筛选都跳过，节点读取不受影响。迁移时回填一次已有资产（手绘按名字「手绘参考图.png」，蒙版按项目 graph 的 `nodes[].data.paint.assetHash`），只加标记不删文件 |
| 用量统计（图像） | 每次请求都是 **1 张**（`n: 1`，多张 = 并发多个请求）：用量记录 `images` 固定记 1、预估费用 = `imageCostCny(model)`，**不乘** `result.images.length`（图层文字分离一次返回底图 + N 图层，会被放大 N 倍）；用量页**不展示张数**。面板 / Agent 的 `× count` 是请求数，保持不变 |
| 用量请求提示词 | 每条用量记录要带**这次实际发出的提示词**（`usage.prompt`，迁移只增不改、20000 字符截断）：图像记 `preflight` 之后的 `check.prompt`，语言记发出去的用户提示词（图片只留 `[图片]` 占位，**不存 base64**）；用量页每行末尾「详情」按钮弹窗展示。旧记录为空就如实说明 |
| 改文字尺寸 | 「改文字」节点尺寸**与原图节点一致**（2026-12-08 用户要求）：① 空节点占位比例跟原图走（`taskMenu.inheritSourceAspect`，取原图缩略图宽高，节点已出图 / 已删就不覆盖）；② 云端 `text-replace` 的工具请求带 `params.size_follows_source = "true"`（**只给我们自己看**，`providers/model/image` 发请求前必须 `delete`），请求尺寸按原图**显示尺寸**（EXIF 旋转先烘焙进像素）+ 协议约束算（`resolveTarget`：16 倍数 / 像素范围 / 标准三档），产物再按原图像素重采样（`fitImageToSize`，**只在宽高比一致（±2%）时做**，比例对不上就原样保留，绝不拉伸）。本地改文字本来就是原位重渲染，尺寸天然一致，不用管 |
| 尺寸跟原图走 = 三个任务 | `size_follows_source` 只给**改文字 / 指令改图 / 贴纸提取**（2026-12-09 用户追问「拖出来的节点都是 1:1」）：这三个任务既没有面板尺寸也没有蒙版，preflight 会用缺省比例把请求定成 1:1（2048×2048 / 1024×1024），9:16 的原图改完会变方；**生图 / 参考生图 / 扩图绝不能带这个标记**（尺寸由面板比例、扩图弹窗目标画幅决定）。`NodeInspector.FOLLOWS_SOURCE_TOOLS` 在面板上提示「出图尺寸跟随原图」 |
| 占位比例跟原图走 | **所有「以图为输入」的任务节点**（`sourceType === "image" && usesImage`）空节点占位都继承原图比例；**占位只是显示**，出图后卡片按真实图片比例重算 —— 不要因为占位同形就以为出图尺寸也跟原图（参考生图 / 扩图 / GIF / 图层分离仍由面板、扩图弹窗、帧尺寸决定） |
| 尺寸读不到就不编 | **任何「尺寸跟着图片走」的链路，读不到尺寸一律放弃跟随 / 如实报错，绝不编一个尺寸**：① 读 `ImageBitmap` 宽高必须在 `close()` **之前**（关闭后变 0，0×0 进 `resolveTarget` 会算出 `NaNxNaN`）；② `resolveTarget` 对 0 / 负数 / NaN 一律返回 0×0，调用方看到非正数必须放弃；③ 首图显示尺寸统一走 `alignOverlay.readDisplaySize`（带蒙版 / 标注层的编辑与改文字共用；`imageOrientation: "none"` 不支持时按显示尺寸兜底，否则整段对齐会放弃 → 云端 400 `invalid_image_size`）；④ 面板自定义像素输入遇到 NaN 直接忽略（`NodeInspector.setPixels`），`sanitizeNodes` 载入时丢掉解析不了的 `size` / `target_size` / `resolution`（老项目自愈）；⑤ 不许用 `?? 1024` 之类的假尺寸兜底（本地改文字面板、图层文字分离底图尺寸已改成如实报错） |
| 本地推理不占主线程 | **所有走本地模型 / 本地图像处理的命令必须跑在阻塞线程池**（`#[tauri::command] pub async fn` + `tauri::async_runtime::spawn_blocking`）：Tauri 的**同步命令会占住主线程** → 界面转圈、点不动，云模型那种「执行中」效果根本画不出来（2026-12-09 用户反馈「用本地模型的工具都卡住、鼠标打转」）。`local_infer`（LaMa / Real-ESRGAN / BiRefNet / PP-OCR）与 `image_op` 已改；**新增重活命令一律照此办理**。前端同理：大 canvas 导出 PNG 统一走 `localAi.canvasToPngBytes`（`toBlob` 异步编码），**不要**用同步的 `toDataURL` |

---

## 7. 三个 Provider 接口（架构扩展点）

`src/providers/types.ts` 定义三个契约，V1 不做插件市场但架构预留：

| 接口 | 职责 | 关键方法 |
|---|---|---|
| `ModelProvider` | 接入 LLM / 图像模型 / 本地模型 | `id` `kind` `listModels()` `capabilities()` `invoke()` |
| `ToolProvider` | 提供工具（AI / 本地 AI / 图像处理） | `id` `listTools()` `requires`（features）`execute()` |
| `SkillProvider` | 提供技能包 | `id` `listSkills()` `loadSkill()` `validateSlots()` |

**统一约定**
- 每个 Provider 自带 `id` / `version` / `capabilities`，注册进 `registry`
- 能力解析统一走 `models/` 的 features 门控，Provider 不得自行绕过
- Provider 之间不得互相直接依赖
- 新增 Provider 只需实现契约 + 注册，不改调用方

---

## 8. 迭代约定（必须遵守）

> **每次迭代都必须输出一份 `docs/todo.md`。**

- **迭代开始**：在 `docs/todo.md` 写本轮待办（`- [ ]` 条目，按模块分组，写清验收口径）
- **迭代进行中**：完成一项勾一项（`- [x]`），阻塞项标注 `⚠️` 与原因
- **迭代结束**：把 `docs/todo.md` 归档为 `docs/todos/todo-<YYYY-MM-DD>.md`，并在 `docs/todo.md` 开启下一轮

`docs/todo.md` 是当前迭代的**唯一进度真相**，不写口头承诺。

---

## 9. 参考

- `docs/PRD.md` —— 产品需求文档（唯一需求来源）
- `docs/todo.md` —— 当前迭代待办
- Apple HIG：<https://developer.apple.com/design/human-interface-guidelines>
- React Flow：<https://reactflow.dev>
- Tauri 2：<https://v2.tauri.app>
- Pi：<https://pi.dev>
