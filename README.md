# Designer Studio · 设计师本地 AI 视觉工作台

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey.svg)](#下载与安装)
[![Tauri](https://img.shields.io/badge/Tauri-2-24C8D8.svg)](https://tauri.app)
[![React](https://img.shields.io/badge/React-19-61DAFB.svg)](https://react.dev)
[![Release](https://img.shields.io/github/v/release/jacksonrick/designer-studio?include_prereleases)](https://github.com/jacksonrick/designer-studio/releases)

一个**本地运行**的设计工作台，使用无限画布。

## 界面

| 画布：节点 + 连线 + 拖拽任务菜单                       | Agent：`@` 引用节点、技能包出图                      |
| ----------------------------------------- | ----------------------------------------- |
| ![画布](docs/screenshots/canvas.png)        | ![Agent](docs/screenshots/agent.png)      |
| **资产**                                  | **在线模型：多供应商 + 能力标签**                      |
| ![项目](docs/screenshots/assets.png)      | ![模型](docs/screenshots/models.png)        |
| 技能包                                       | 工具箱                                       |
| ![技能包](docs/screenshots/skills.png)      | ![工具箱](docs/screenshots/tools.png) |

## 功能

### 无限画布

- 一个项目就是一张画布：节点、连线、视口、对话一起持久化。
- **每个图片节点只做一件事**：文生图，或由两侧 `+` 手柄拖出的任务节点（参考生图 / 局部编辑 / 圈注编辑 / 扩图 / 改文字 / GIF / 图层文字分离 / 智能消除 / 抠图 / 高清化 / 本地改文字）。
- **连线即参数**：拖线即建立输入关系，节点面板只需填提示词 / 分辨率 / 比例 / 模型。
- 拖动吸附对齐 + 参考线、撤销 / 重做、整理画布、小地图、触控板平移与捏合缩放。

### Agent

- 对话面板：`@` 引用画布节点（最多 10 个），模型只看被引用的内容，不读整张画布。
- **提示词与参数由模型写**，并做二次校验（工具、节点、参数字段都必须在白名单内）。
- **技能包**；缺信息先用一张卡问完，再给 **3 套视觉方向**让你选，最后按选定方向出图。
- 结果默认落新节点（紧跟被引用节点右侧），也可以就地替换被 `@` 的图。
- 支持追问、上传 / 拖入图片、对话持久化与历史切换。

### 技能包

声明式文件包（`skill.yaml` + `SKILL.md`），内置 电子商务 / 品牌视觉 / 社交媒体 / 创意风格 四大类，支持用户自定义创建技能：

- 电子商务：商品主图、商品卖点、商品模特图、商品详情页、规格说明图、商品促销图
- 品牌视觉：LOGO设计、视觉方向板、品牌包装、品牌IP设计
- 社交媒体：社媒海报、文章配图、公众号封面
- 创意风格：角色设定板、角色三视图、人物IP形象设计、宠物IP形象设计

### 图层与改文字

- **图层文字分离**：OCR 拆出文字图层，任务节点直接转成带图层的图片节点；图层可拖动、缩放、旋转，文字可双击原地改字（字体、字号、字重、颜色、间距、行高、阴影、溢出策略）。
- **本地改文字**：本地 OCR 检测 → LaMa 擦除重建背景 → 按原框位置 / 字号 / 颜色重渲染，**文字以外的像素不动**；逐行应用、实时预览。
- 合并 = 替换节点主图，图层结构保留，可反复调整；每一步都记进历史。

### 模型接入

- 图像模型走自建 catalog，`features` 声明能力（文生图 / 图生图 / 多参考 / 蒙版重绘 / 指令改图 / 扩图 / 改文字 / GIF / SVG / 透明背景 / 高分辨率…），不满足能力的模型在选择器里置灰。
- 语言模型基于 Pi（Responses API 为主，Chat Completions 为兼容通道），思考强度按供应商映射。
- 用量按厂商 / 模型统计，密钥本地加密存储（AES-GCM + SQLite）。

### 工具箱

纯本地图像处理：格式转换、压缩、缩放、裁剪、旋转翻转、色彩调整、水印、批量处理。不依赖任何模型，断网可用。

## 下载与安装

到 [Releases](https://github.com/jacksonrick/designer-studio/releases) 下载对应平台安装包：

| 平台                   | 文件                                         | 说明                       |
| -------------------- | ------------------------------------------ | ------------------------ |
| macOS（Apple Silicon） | `Designer Studio_*_aarch64.dmg`            | macOS 13+（不支持 Intel Mac） |
| Windows 10/11（x64）   | `Designer Studio_*_x64-setup.exe` / `.msi` | 需要 WebView2，安装包会自动引导     |

安装包**默认未签名**（项目未购买证书）：

- macOS 首次打开被拦下时，右键 App → **打开**，或执行 `xattr -d com.apple.quarantine "/Applications/Designer Studio.app"`。
- Windows 出现 SmartScreen 提示时，点「更多信息 → 仍要运行」。

## 从源码运行

### 前置依赖

| 依赖         | 版本            | 说明                                                                  |
| ---------- | ------------- | ------------------------------------------------------------------- |
| Node.js    | 22+           | 前端构建                                                                |
| pnpm       | 12.15.0       | 由 `packageManager` 锁定，建议 `corepack enable`                          |
| Rust       | stable（1.85+） | edition 2024                                                        |
| Tauri 平台依赖 | —             | macOS 装 Xcode Command Line Tools；Windows 装 MSVC C++ 生成工具 + WebView2 |

```bash
pnpm install
pnpm dev          # 桌面窗口（Tauri dev）
pnpm dev:web      # 仅前端，浏览器里跑（无本地能力，便于调 UI）
```

### 构建与校验

```bash
pnpm typecheck    # TypeScript 类型检查
pnpm build        # 前端产物

# 纯逻辑校验（不需要完整应用即可跑）
pnpm verify:catalog
pnpm verify:image
pnpm verify:tasks
pnpm verify:local-ai

pnpm tauri build  # 打本机安装包，产物在 src-tauri/target/release/bundle/
```

首次构建会通过 `ort` 的 `download-binaries` 联网拉取官方预编译 ONNX Runtime（CPU EP），之后走缓存。本地模型文件**不进仓库**，首次使用某项本地能力时按需下载到数据目录。

### 首次使用

1. 打开「设置 → 在线模型」，选供应商，填 baseURL 与 API Key（可换中转地址）。
2. 在「设置 → 默认模型」里指定默认图像模型与语言模型。
3. 新建项目 → 画布上右键建节点，或直接在 Agent 里描述需求。

数据目录默认在用户主目录下的 `.design-studio`（可用环境变量 `DESIGN_STUDIO_DATA_DIR` 覆盖），里面是 SQLite（项目 / 对话 / 用量）、内容寻址素材库、技能包与字体。

## 技术栈

| 层     | 技术                                                                                              |
| ----- | ----------------------------------------------------------------------------------------------- |
| 前端    | React 19 · TypeScript 6 · Vite 8 · Zustand 5 · React Flow (`@xyflow/react` 13) · Tailwind CSS 4 |
| 桌面    | Tauri 2（macOS WKWebView / Windows WebView2）                                                     |
| 后端    | Rust 2024 · rusqlite · reqwest(rustls) · image · ort（ONNX Runtime） · aes-gcm · blake3           |
| Agent | `@earendil-works/pi-agent-core` + `pi-ai`                                                       |
| 本地 AI | LaMa（消除） · Real-ESRGAN（超分） · BiRefNet（抠图） · PP-OCR（文字检测识别）                                      |

## 目录结构

```text
├── src/                    前端
│   ├── canvas/             画布内核：节点任务、连线校验、图层、改字、扩图、撤销
│   ├── agent/              Agent 循环、意图解析、槽位访谈、方案确认
│   ├── chat/               对话面板、执行卡、输入框
│   ├── models/             图像模型 catalog、供应商适配、思考强度映射
│   ├── store/              Zustand：画布 / 项目 / 设置 / 会话 / 素材
│   └── views/              项目、画布、素材库、工具箱、设置
├── src-tauri/              Rust 后端
│   └── src/
│       ├── inference/      本地 AI 推理与模型管理
│       ├── imageops/       本地图像处理
│       ├── catalog/        模型 catalog 与配置
│       ├── projects/       项目存储
│       ├── chat/           对话 SQLite
│       ├── fonts/          字体枚举与渲染字节
│       ├── credentials/    密钥加密存储
│       └── usage/          用量统计
├── skills/                 内置技能包（skill.yaml + SKILL.md）
└──  docs/                  产品需求（PRD）
```

## 贡献

- 提交前请跑 `pnpm typecheck` 与 `pnpm verify:*`，CI 会再跑一遍。
- 交互与功能实现以 [AGENTS.md](AGENTS.md) 中的硬规则为准（例如：不自创交互、不把版式写死、Agent 只做生图）。
- 欢迎 Issue / PR：Bug 请附平台、版本与复现步骤；新能力请先说明对标行为与影响面。

## License

[MIT](LICENSE) © 2026 jacksonrick

第三方依赖遵循各自协议；本地模型权重按需下载，不在本仓库内分发。
