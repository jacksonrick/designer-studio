# 技能模块 v2：设计与实施方案

> 目标：把「技能包」从设置页里的一份重配置，升级成左侧一级模块「技能」，并把配置**砍到 5 个字段 + 一份 SKILL.md**，让维护成本接近写文档，Agent 的理解与提问完全交给模型。
> 本文只描述设计与实施路径，不改代码。参考实现以当前仓库（2026-12-13）为准。

---

## 一、结论先行

1. **skill.yaml 只留 `id / name / category / description / trigger`**。`slots / negative / promptSpec` 全部删除，内容统一写进 `SKILL.md`；`{{占位符}}` 机制废弃。
2. **全局标准进系统提示，品类细节进 SKILL.md**：画幅像素表、分辨率规则、文字可读性门槛、通用禁止项、可用工具（`generate` / `reference-generate`）由代码统一注入；每个 SKILL.md 只写「这个品类怎么做、真值是什么、缺什么就问什么」。
3. **Ask 不再由槽位推导，而由模型输出结构化字段**：`ask: { title, fields[] }`，前端只负责渲染与回收答案，答案原样拼进下一轮上下文。删掉 `slotInterview.ts`、`defaultSlotValues`、`missingRequiredSlots`、`SlotAskState` 整条链路。

---

## 二、需求拆解

用户的原话可以拆成 5 件事：

| 需求 | 隐含约束 |
|---|---|
| 技能成为左侧大模块，排在画布下面 | 新增 `NavKey: "skills"`；设置页里的「技能包」页签下线（避免两个入口） |
| 以网格卡片展示（预览图、技能名、描述），顶部分类筛选 + 关键词搜索 | 需要预览图资产、分类元数据、搜索索引；卡片要有内置 / 我的标识 |
| 内置不可删，我的可编辑、可删除 | 需要 `source: builtin \| user` 的明确归属，不写进 yaml（由加载来源决定） |
| 右上角自定义技能：上传预览图 / 用默认图像模型生成预览图（≥4:3）、配置基本信息与提示词（用默认语言模型生成） | 需要两条 AI 任务：`generateSkillPreview`、`draftSkill`；都需要在未配置模型 / 密钥时给可读错误，不阻塞手写 |
| 精简架构：yaml 5 字段，SOP / 参数 / 工具 / Ask 都在 SKILL.md，系统提示注入标准与工具，Ask 由模型理解 | 需要把「标准参数」从 17 份规范里抽出来变成全局常量；需要重写 intent 的 ask 契约 |

另外一条没有明说但必须满足的：**旧 5 个技能不能推倒重来**。它们重的是「怎么写才不出废图」的经验（商业力度分档、视觉钩子、文字块做法、真值锚点），要迁进新 SOP，不能只留一句描述。

---

## 三、现状盘点

### 3.1 数据与加载

| 环节 | 现状 |
|---|---|
| 声明 | `SkillSpec` 有 `id/name/category/description/trigger/promptSpec/negative/slots[]`，`SkillSlot` 还有 11 个字段（类型、必填、hint、placeholder、options、default、min/max/step、maxCount） |
| 内置 | 仓库 `skills/<id>/{skill.yaml,SKILL.md}`，`builtinPacks.ts` 用 `import.meta.glob` 打进包，启动时解析 |
| 用户 | `~/.design-studio/skills/<id>/`，Rust `src-tauri/src/skills/mod.rs` 解析、列表、写入、导入导出（JSON `{id,yaml,markdown}`） |
| 合并 | `BuiltinSkillProvider.listSkills()` = 内置 + 用户，同 id 用户覆盖内置 |
| 规模 | 5 个内置包共 543 行（taobao-main-image 一个 108 行 yaml + 31 行 md） |

### 3.2 Agent 链路（现状）

```
send()
  └─ primarySkill / skillByTrigger
     └─ defaultSlotValues（把 @ 的图塞进图片槽）
        └─ planSlotQuestions（第 2 次 LLM 调用，槽位表 → AskCard fields）
           └─ answerSlots → 合并 values
              └─ beginDirections（第 3 次 LLM 调用，三套方向）
                 └─ runPlan → planIntent（第 4 次 LLM 调用）
                    ├─ composeSkillPrompt（promptSpec + 占位符替换 + 本次输入 + 禁止 + 7 条执行要求）
                    ├─ appendDirection
                    └─ buildSystemPrompt（技能块 + SKILL.md + 技能基底 + 工具 + 输出格式）
                       └─ appendTextLock / applySkillParams / clampSkillCount（三个特判兜底）
```

### 3.3 痛点（逐条对应改造点）

1. **同一件事写两遍**：`slots` 定义字段，`promptSpec` 里又要用 `{{slotId}}` 引用；改一处必须改另一处，漏了不会报错，只会出图少字。
2. **`promptSpec` 一身三职**：既要当「给 LLM 的约束清单」，又要能压成「给图像模型的兜底描述」（`specToPrompt`），还要给访谈模型读。角色冲突导致规范越写越长、越写越像说明书。
3. **标准参数重复 17 次**：每个包的「1:1 → 2048×2048、文字对比 ≥ 4.5:1、16 倍数」几乎一样；24 个包会重复 24 遍。
4. **特判代码是补丁**：`fillSlotPlaceholders`、`appendTextLock`、`applySkillParams`、`clampSkillCount` 都是为了把「结构化槽位」和「自由文本规范」缝起来；去掉槽位后这些全部可以删。
5. **没有发现入口**：技能只在设置页的竖排列表里，无预览、无分类筛选，用户找不到「LOGO 设计」这种能力存在。
6. **访谈多一次 LLM 调用**：`planSlotQuestions` 与 `planIntent` 用的是同一份规范，完全可以让 `planIntent` 直接吐 `ask`，省一次调用、少一处解析。

---

## 四、目标架构

### 4.1 数据模型

```yaml
# skills/<id>/skill.yaml —— 只有这 5 个字段
id: product-main-image
name: 商品主图
category: 电子商务
description: 产品图（可无）+ 卖点 → 可直接上架的电商主图；商品真值不动，文字做成设计化文字块
trigger: [商品主图, 电商主图, 淘宝主图, 主图, 京东主图]
```

```ts
// providers/types.ts
export interface SkillSpec {
  id: string;
  name: string;
  category: string;
  description: string;
  trigger: string[];
}
export type SkillAnswers = Record<string, string | string[]>; // Ask 回收的自由答案
```

一个包 = 一个目录：

```
skills/<id>/
├── skill.yaml      # 5 个字段
├── SKILL.md        # SOP 正文（唯一内容源）
└── preview.webp    # 可选，4:3，长边 640，≤ 200KB
```

- **归属不写进文件**：`builtin` 来自仓库目录，`user` 来自数据目录；同 id 时用户覆盖内置（保留现有行为，UI 标「我的 · 覆盖内置」）。
- **预览图不写进 yaml**：它是二进制，作为目录里的文件存在；导出包时以 base64 附带。
- **分类不是枚举**：内置 4 个固定分类 + 用户自定义分类（存 `settings` 的 `skills.categories`，JSON 字符串数组）。内置分类不可删，自定义分类可增删改；删分类时把该分类下的技能归到「其他」。

### 4.2 SKILL.md 契约（推荐结构，不强制解析）

```markdown
# 商品主图

## 一、这个技能解决什么
一句话目标 + 什么场景用。

## 二、SOP（按顺序做，别跳步）
1. 先读商品真值（有参考图就以图为锚点；没有就在提示词里钉死形状/材质/颜色/结构）
2. 先定商业力度：大促转化档 / 品质日常档，选一档后全程服从
3. 选一个视觉钩子：丰盛堆叠 / 悬浮腾空 / 使用场景 / 剖面切开
4. 只讲一个卖点，靠场景与道具讲，不靠堆字
5. 文字做成设计化文字块（缎带 / 立体艺术字 / 渐变色条），禁止裸字
6. 按行业换台面、道具、布光（生鲜 ≠ 美妆 ≠ 3C）

## 三、本行品的硬约束（只写这个品类特有的）
- 商品真值：形状、比例、颜色（写色号）、材质、结构层数、包装文字一律不改
- 主体占比 65%–85%，落在中下部或三分线
- 底色占 55% 以上，促销色占 10%–15%
- 200×200 缩略图里主体、主标题、价格都要清晰

## 四、缺什么就问什么（Ask 建议）
- 品类/行业说不清 → 问品类
- 主标题超过 8 字又没有短版 → 问短版
- 文案既说「大促」又说「高级感」→ 问走哪一档
- 用户说「使用中」但没说要不要手部 → 问是否出现手部
（图片永远不在这里问：用户 @ 的图直接用，没有就走文生图）

## 五、出稿自检
- 缩略图下主体、主标题、价格还看得清吗？
- 主体占比够不够？是不是「孤品 + 大白底 + 裸字」？
- 有没有一个质感证据（热气/水珠/油光/断面）？
- 商品关键结构有没有被道具或文字压住？
- 画面里是不是只有给定的那几段文字？
```

**规定**：
- 不写像素表、不写通用禁止项、不写「输出 JSON」这类系统级规则（全局注入，见 4.3）。
- 不写死版式模板（「顶部 16% 利益点条 + 中部 64%」这类禁止）；只给 2–3 种可选做法，让模型选一种写具体。
- 禁止出现 `{{...}}` 占位符（verify 脚本会拦）。

### 4.3 全局标准与工具注入（新文件 `src/agent/standards.ts`）

```ts
export const ASPECT_PIXELS: Record<string, [number, number]> = {
  "1:1": [2048, 2048], "3:4": [1536, 2048], "4:3": [2048, 1536],
  "9:16": [1152, 2048], "16:9": [2048, 1152], "3:2": [2048, 1365], "2:3": [1365, 2048],
};

/** 系统提示里的固定段：标准参数 + 通用硬门槛 + 通用禁止 */
export function standardsBlock(): string;
```

内容固定为 4 块：

1. **画幅与像素**：上表 + 「先写 `params.size` 表达比例；只有需要精确像素时才写 `params.resolution`，宽高必须是 16 的倍数」。
2. **文字硬门槛**：逐字渲染、不得增删改；与背景对比 ≥ 4.5:1；缩略图可读；笔画完整、无错字、无重影。
3. **通用禁止**：多余文字 / 英文 / 数字 / 水印 / 二维码 / 边框；错字乱码；糊主体关键结构；廉价感（脏色、塑料感、AI 涂抹、重复平铺）。
4. **可用工具**：`generate`（文生图，inputs 为空）、`reference-generate`（参考图生图，1–10 张 reference）；其余能力（扩图/改字/抠图/高清/消除/图层分离/GIF/SVG）不在 Agent 里，提示用户到画布节点上操作。

`buildSystemPrompt` 的新结构：

```
## 角色
## 可用工具            ← 由工具表生成（现有 toolLine）
## 标准参数与硬门槛     ← standardsBlock()
## 技能包 SOP          ← 选中技能时注入 SKILL.md 全文（截断 4000 字）
## 本次输入            ← 用户需求 / @ 的图 / Ask 答案 / 选定方向
## 输出格式            ← reply / thinking / ask{title,fields} / actions[]
```

**只注入被选中的那一个技能**（现有约束不变），24 个技能不会同时进上下文。

### 4.4 Ask 新机制

`intent` 输出新增：

```json
"ask": {
  "title": "补充信息",
  "fields": [
    { "id": "main_text", "label": "主标题", "type": "text", "required": true,
      "hint": "≤8 字，缩略图要看得清", "placeholder": "例如：涮锅食材 一站齐" },
    { "id": "ratio", "label": "输出比例", "type": "select",
      "options": ["1:1", "3:4", "4:3"], "default": "1:1" }
  ]
}
```

- 字段类型只允许：`text / longtext / number / boolean / color / select / multiselect`；**禁止 `image / images`**（图片只来自 `@` 节点或上传）。
- 一次最多 6 个字段，只问真正影响出图的信息；用户已经说过的不要再问。
- 前端 `AskCard` 用同一套控件（单选/多选平铺按钮、开关是/否、颜色取色器），一次填完点一次「发送」。
- 答案存 `SkillAnswers`，原样拼成「本次输入」块：

```
【本次输入】
- 主标题：涮锅食材 一站齐
- 输出比例：3:4
- 参考图：@暖木火锅（2 张）
```

- 文案类答案（text / longtext）会被标准段里的「逐字渲染」规则覆盖，不再需要 `appendTextLock` 这种代码特判。
- 没有 LLM / LLM 失败：不出 Ask，直接按需求和 SOP 出图（保留现有的「不卡流程」原则），并在执行卡上说明一句。

### 4.5 技能目录与分类

```ts
// src/skills/skillCatalog.ts —— 唯一读取入口
export interface SkillPack {
  spec: SkillSpec;
  markdown: string;
  source: "builtin" | "user";
  /** 懒加载；内置走 Vite 静态 URL，用户包走 Rust 读文件 */
  previewUrl?: string;
}
export function allSkillPacks(): SkillPack[];      // 用户同 id 覆盖内置
export function skillPack(id: string): SkillPack | undefined;
export function refreshSkillCatalog(): Promise<void>;
```

- 内置预览：`import.meta.glob("../../skills/*/preview.{webp,png,jpg}", { query: "?url", import: "default", eager: true })`。
- 用户预览：`ipc.skillPreview(id)` 返回 `{mime, bytesBase64}`；`useSkillPreview(id)` 做模块级缓存 + `objectURL`，列表只传 `has_preview`，避免一次拉 17 张 base64。
- 排序：内置分类顺序固定（电子商务 → 品牌视觉 → 社交媒体 → 创意风格），同分类内按 id；自定义分类排在后面。

### 4.6 预览图与 AI 生成

新增 `src/skills/previewJob.ts`：

```ts
generateSkillPreview(input: { name; description; category }): Promise<{ bytesBase64; mime }>
```

- 模型：`cloudDefaultImageModelId()`（设置里的图像默认模型；本地模型不参与）。
- 参数：`size: "4:3"`，`resolution: "1024x768"`（满足「最低 4:3」；再高由模型能力决定）。
- 提示词：由技能名 / 分类 / 描述生成一张「代表性成品缩略图」；**画面不出现任何文字、logo、水印**（缩略图尺寸下文字必糊）。
- 失败（无密钥 / 无默认模型 / 请求失败）→ 卡片上给可读原因，保留「上传预览图」路径。
- 上传：走 `imageOp("resize")` 把长边压到 640，统一转 webp 再落盘（控制包体）。
- 预览可空：没有预览时卡片用「渐变底 + 技能首字」占位，不阻塞创建。

新增 `src/skills/draftJob.ts`：

```ts
draftSkill(input: { brief; category? }): Promise<{
  name; category; description; trigger: string[]; markdown: string
}>
```

- 模型：`pickLlmModel(settings.defaultLlmModelId)`；`registry.getModelProvider("pi").complete`。
- 系统提示带：`standardsBlock()`（保证生成的 SOP 不会写错像素、不会重复通用禁止）+ 4.2 的 SKILL.md 五段模板 + 「不要写占位符」。
- 输出 JSON，宽松解析（容忍围栏 / 前后脏文本）；解析失败保留用户已填内容并提示。
- 用户可编辑所有字段与 markdown，再保存——AI 只是起草，不是黑盒。

### 4.7 技能模块 UI

左侧栏：`项目 → 画布 → 技能 → 素材库 → 工具箱`，图标 `Sparkles`（或 `Wand2`），文案「技能」。

`src/views/SkillsView.tsx` 结构：

```
┌───────────────────────────────────────────────────────────────┐
│ 技能  24 个                      [搜索框]      [导入…] [＋ 自定义技能] │
│ [全部] [电子商务 6] [品牌视觉 4] [社交媒体 3] [创意风格 4] [我的 3] [＋分类] │
├───────────────────────────────────────────────────────────────┤
│ ┌────────┐ ┌────────┐ ┌────────┐ ┌────────┐                  │
│ │ 4:3 预览│ │        │ │        │ │        │                  │
│ │ 商品主图│ │        │ │        │ │        │                  │
│ │ 描述两行│ │        │ │        │ │        │                  │
│ │电商·内置│ │        │ │        │ │        │                  │
│ └────────┘ └────────┘ └────────┘ └────────┘                  │
└───────────────────────────────────────────────────────────────┘
```

- 网格：`repeat(auto-fill, minmax(232px, 1fr))`，gap 16；卡片圆角 12、`--surface-raised`、hover 抬升 + 显示操作条。
- 卡片交互：点卡片 = **使用**（把技能挂到对话，切到画布并打开对话面板，toast「已选中『商品主图』，直接说需求」）；右下「⋯」菜单 = 查看 / 编辑 / 复制为我的 / 导出 / 删除（内置无编辑与删除，只有查看、复制、导出）。
- 搜索：名称 + 描述 + 触发词，空格分词全部命中（沿用现有 `skillCandidates` 的匹配口径）。
- 「查看」打开详情抽屉（右侧 sheet 640px）：预览大图 + 元信息 + SKILL.md 原文（`white-space: pre-wrap`，可读优先，不做花哨渲染）。
- 「自定义技能」编辑器（右侧 sheet 或居中 modal，宽 880）：
  - 左列：名称（自动生成 id，可改）、分类（下拉 + 「新建分类」）、描述、触发词（回车成 chip）、预览图（上传 / AI 生成 / 换一张 / 移除）。
  - 右列：`一句话需求` + 「AI 起草」（填基本信息 + SOP）+ SKILL.md 编辑区（16 行起）。
  - 底部：取消 / 保存；保存前校验 id 唯一、名称非空、markdown 非空。
- 「管理分类」小弹窗：列出内置（只读）+ 自定义（可改名 / 删除），新增分类；删除时提示归入「其他」。

设置页：删除「技能包」页签（`SettingsView` tab `skills`），避免双入口；原 `SkillsSection` 只保留导入 / 导出能力则并入技能模块的「导入」按钮，文件本身删除。

---

## 五、技能清单（17 个）与迁移映射

### 5.1 迁移（旧 5 个）

| 旧包 | 去向 | 处理 |
|---|---|---|
| `taobao-main-image` 电商主图 | 电子商务 / **商品主图** | 直接迁移。SOP 保留商业力度分档、视觉钩子、文字块三做法、真值锚点；像素表与通用禁止上移全局 |
| `marketing-key-visual` 活动主视觉 | 电子商务 / **商品促销图** | 迁移并收窄：促销主张（价格 / 赠品 / 限时）为主，商品真值不动的规则沿用 |
| `product-scene-mockup` 产品场景图 | 电子商务 / **商品模特图** | 迁移主体真值 + 场景重构方法，新增「人物/模特」段：姿态、服化与商品的关系、手部、比例、肖像权提示 |
| `brand-identity-board` 品牌规范板 | 品牌视觉 / **视觉方向板** | 迁移色卡带色号、字级带字号、构图带规则的方法；输出从「规范板」改为「情绪板 + 3 套方向」 |
| `style-transfer-series` 系列风格图 | 社交媒体 / **社媒海报**（系列模式） | 作为「同一风格出多张」的可选段落并入社媒海报 SOP，不再单列技能 |

### 5.2 新建（12 个）

| 分类 | 技能 | SOP 重点（只列差异点） |
|---|---|---|
| 电子商务 | 商品卖点 | 单卖点信息图：一个卖点三层证据（成分/场景/对比），图标化但不许堆字 |
| 电子商务 | 商品详情页 | 竖版长图分屏逻辑：首屏主张 → 痛点 → 证据 → 规格 → 收口；每屏只讲一件事 |
| 电子商务 | 规格说明图 | 参数表可视化：尺寸线、剖面、材质标注；数字必须与给定值一致 |
| 品牌视觉 | LOGO设计 | 图形语义 + 字标组合；给出 3 个方向（几何/字标/徽章），单色可用性检查 |
| 品牌视觉 | 品牌包装 | 包装结构与印刷工艺（烫金/UV/哑光），正面信息层级，系列延展 |
| 品牌视觉 | 品牌IP设计 | 角色三视图 + 表情 + 应用场景；比例与识别特征锁定 |
| 社交媒体 | 社媒海报 | 3:4 / 9:16 双画幅；标题区与信息区分离；系列模式锁风格（继承 style-transfer） |
| 社交媒体 | 文章配图 | 与文章段落语义对齐的插图；不出现正文文字；风格统一可批量 |
| 社交媒体 | 公众号封面 | 900×383 安全区；左文右图或图文叠压；缩略图可读 |
| 创意风格 | 角色设定板 | 正/侧/背三视图 + 色卡 + 道具 + 表情，比例标注 |
| 创意风格 | 角色三视图 | 严格同角色同服装同比例，仅视角变化；一致性自检 |
| 创意风格 | 人物IP形象设计 | 头身比、识别符号、服装语言、可延展性 |
| 创意风格 | 宠物IP形象设计 | 物种特征保留 + 拟人化程度控制 + 表情包延展 |

> 合计：电子商务 6（主图/卖点/模特/详情/规格/促销）、品牌视觉 4、社交媒体 3、创意风格 4 = 17。

---

## 六、代码改造方案

### 阶段 0：数据层（0.5 天）

| 文件 | 改动 |
|---|---|
| `src/providers/types.ts` | `SkillSpec` 缩到 5 字段；删 `SkillSlot` / `SlotValue` / `SlotValidationResult`；新增 `SkillAnswers`、`AskField`（移到 `chat` 或 types 共用） |
| `src/skills/skillYaml.ts` | `normalizeSkillSpec` 只取 5 字段（其余忽略）；`toSkillYaml` 只写 5 字段；`emptySkill`；`SKILL_MD_TEMPLATE` 换成 4.2 的五段模板；新增 `legacySkillMarkdown(raw, markdown)`：老包把 `promptSpec + negative + slots 说明` 合成一份 SOP 文本（**只读兜底，不落盘**） |
| `src/skills/builtinPacks.ts` | 增加预览 glob；`parsePacks` 返回 `{spec, markdown, previewUrl}` |
| `src/skills/builtinSkills.ts` | 注册类型加 `previewUrl` |
| `src/skills/userSkills.ts` | 去掉 `spec` 字段依赖；`save(id, yaml, markdown, preview?)`；`previewOf(id)` 懒加载；保留 `reload()` |
| `src/skills/skillCatalog.ts`（新） | 合并内置 + 用户、按分类排序、搜索、`source` 归属 |
| `src/skills/skillCategories.ts`（新） | 内置 4 分类 + 自定义分类 store（`setting` 持久化） |
| `src/providers/skill/builtinSkillProvider.ts` | `validateSlots` 删除；`listSkills` 走 catalog |
| `src-tauri/src/skills/mod.rs` | `SkillMeta` 加 `has_preview / preview_mime`；`write(...)` 增加可选 preview（写入时删旧扩展名）；新增 `preview(...)`；`export/import` bundle 加 `preview {mime, data}`；老 bundle 兼容 |
| `src/lib/ipc.ts` | `skillPreview`、`skillWrite` 新签名、`skillList` 字段 |

### 阶段 1：Agent 提示与意图（1 天）

| 文件 | 改动 |
|---|---|
| `src/agent/standards.ts`（新） | `ASPECT_PIXELS`、`standardsBlock()`、`describeAnswers(answers, nodeTitles)` |
| `src/agent/prompt.ts` | 系统提示改为 4.3 的五段结构；`skillBlock` 只留「技能名 / 分类 / 描述 / 触发词 + SKILL.md 全文」；ask 为 `{title, fields[]}`；删除「技能包规范是约束清单」那类双轨说明 |
| `src/agent/intent.ts` | 删除 `composeSkillPrompt / specToPrompt / appendTextLock / applySkillParams / clampSkillCount` 引用；入参改为 `skill: SkillSpec | null` + `answers` + `direction`；解析 `ask.fields`（宽松 + 二次校验：类型白名单、去掉 image 类、字段 ≤6） |
| `src/agent/skillPrompt.ts` | **删除**（被 standards + answersBlock 取代） |
| `src/agent/slotInterview.ts` | **删除** |
| `src/agent/directions.ts` | 入参从 `values` 改为 `answers` + `skill.spec`；提示里不出现槽位表 |
| `src/agent/mentions.ts` | `skillCandidates` 走 catalog；提示「技能 · 分类」 |

### 阶段 2：对话链路（1 天）

`src/store/chat.ts`：

- `activeSkill: { skillId, answers: SkillAnswers } | null`（替换 `values`）。
- `send`：选中技能后**不再**预填槽位、不再调访谈；直接 `runPlan(text, mentions, skillId, {})`。
- `runPlan`：`planIntent` 返回 `ask` 时，生成 `AskCard`（`kind: "ask"`、`fields`、`context: {text, mentions, skillId, answers}`）。
- `answerFields(fields)`：合并答案 → push 一条多行气泡 → `beginDirections(...)`。
- `answerAsk(direction)`：选中方向 → `runPlan(..., answers, direction)`；`ask.kind` 不再有 `slot`。
- 删除：`SlotAskState`、`slotAsk`、`answerSlots`、`nextSlotAsk`、`startSlotInterview`、`defaultSlotValues` 相关分支、`coerceSlotValue`。
- 保留：`looksLikeFollowUp` 的「上一轮图自动作参考」、`beginDirections` 失败降级并说明原因、消息单主线、`ensureConversationTitle` 时序。

`src/chat/AskCard.tsx`：`fields` 渲染改为上述 7 种类型；提交回调签名 `onSubmit(answers: SkillAnswers)`；`kind === "direction"` 分支不变。

`src/chat/SkillPicker.tsx`：列表按分类分组（小标题），24 项可搜索；选中行为不变（一次一个，替换）。

### 阶段 3：技能模块 UI（1.5 天）

| 文件 | 内容 |
|---|---|
| `src/store/settings.ts` | `NavKey` 加 `"skills"`；`NAV_ITEMS` 在 `canvas` 后插入「技能」 |
| `src/app/Sidebar.tsx` | 图标映射加 `skills: Sparkles` |
| `src/app/AppShell.tsx` | 渲染 `activeNav === "skills" && <SkillsView />`；该页不需要画布顶栏 |
| `src/views/SkillsView.tsx`（新） | 顶栏（搜索 / 分类 chips / 导入 / 自定义）+ 网格 + 空态 |
| `src/views/skills/SkillCard.tsx`（新） | 4:3 预览、名称、两行描述、来源徽标、来源菜单 |
| `src/views/skills/SkillDetailSheet.tsx`（新） | 预览大图 + 元信息 + SKILL.md 原文 |
| `src/views/skills/SkillEditor.tsx`（新） | 左右两列；上传 / AI 预览；AI 起草；保存校验 |
| `src/views/skills/CategoryManager.tsx`（新） | 自定义分类增删改 |
| `src/views/SettingsView.tsx` | 删 `skills` 页签 |
| `src/views/settings/SkillsSection.tsx` | **删除** |
| `src/skills/previewJob.ts`（新） | 预览图生成（4:3、1024×768、无文字） |
| `src/skills/draftJob.ts`（新） | AI 起草（基本信息 + SKILL.md） |

### 阶段 4：内容与校验（1.5 天）

1. 重写 5 个旧包为 5 字段 yaml + 五段 SKILL.md；新增 12 个包（按 5.2 的差异点写，同一模板，每包 ≤ 60 行）。
2. 生成 17 张内置预览（4:3，640×480 webp，≤200KB）：可用默认图像模型批量跑一次再挑选，禁止画面文字。
3. `scripts/verify-agent.ts`：
   - 删除 `composeSkillPrompt` 相关 8 处断言；
   - 新增：`normalizeSkillSpec` 只留 5 字段；老 yaml 的 `legacySkillMarkdown` 合成；`standardsBlock` 含像素表与 4.5:1；ask 字段解析（类型白名单、去 image、≤6）；answers 文本拼装；预览 bundle 往返（Rust 测试）。
4. 新增 `scripts/verify-skills.ts`（或并入 agent）静态检查 `skills/*`：
   - yaml 恰好 5 个键（允许空触发词）；
   - SKILL.md 含「SOP / 问 / 自检」三段标题；
   - 不含 `{{`；
   - 不含重复的像素表（命中 `2048×2048` 这类字样时报警，要求引用全局标准）。
5. 文档：更新 `AGENTS.md` §2.5、`docs/PRD.md` 的技能章节、`docs/todo.md` 勾掉旧待办。

### 阶段 5：回归（0.5 天）

用 3 个代表技能（商品主图 / 视觉方向板 / 角色三视图）各跑 3 轮：无 Ask 直接出图、有 Ask 补全后出图、选定方向后出图；对比 v1 产物的「文字块、真值保持、缩略图可读」三项，不达标就补 SOP，不改代码特判。

---

## 七、兼容、风险与边界

| 风险 | 处理 |
|---|---|
| 老用户包里的 `promptSpec/negative` 存在 yaml 里，新模型不读 → 内容丢失 | `legacySkillMarkdown()` 读时合成为 SOP；详情页提示「老格式，保存后转为 SKILL.md」；不自动改写磁盘 |
| 去掉硬规范后出图变「素」 | 全局标准保留可读性硬门槛；每份 SOP 必须给 2–3 种商业手法（缎带 / 艺术字 / 色条 / 堆叠）；自检段落点名「不许裸字 + 大白底」 |
| 24 个技能把系统提示撑爆 | 只注入被选中的 1 个（SKILL.md 截断 4000 字）；选择器只传名称与分类 |
| 预览图让安装包变大 | 内置 17 张 webp 640×480，单张 ≤200KB（≈3.4MB 上限）；用户预览存数据目录，不进包 |
| 分类删除导致技能丢分类 | 删除分类时强制归入「其他」，并在确认弹窗写明影响数量 |
| 导出包格式变化 | bundle 版本字段 `v: 2` + 可选 `preview`；旧包（无 v / 无 preview）照常导入 |
| Ask 被模型滥用（问一堆） | 提示层约束 ≤6 字段、只问影响出图的信息；解析层硬截断；前端一次填完，不逐题刷屏 |
| 预览 AI 生成失败 | 卡片给原因 + 保留上传；不阻塞保存技能 |

---

## 八、验收清单

- [ ] `skills/*/skill.yaml` 全部只有 5 个字段；`{{` 零命中。
- [ ] 技能模块可从左侧进入；分类筛选 + 搜索（中英文/触发词）都能命中；卡片显示预览、名称、描述、来源。
- [ ] 内置技能不可编辑 / 删除；可「复制为我的」；我的可编辑、删除、导出。
- [ ] 自定义技能：上传预览、AI 生成预览（4:3）、AI 起草 SOP、保存后立刻出现在网格。
- [ ] 对话选中技能：缺信息时出一张 AskCard（≤6 字段、无图片字段），填完直接进方案确认；选完方向出图。
- [ ] 全链路无 `slots` 残留：`grep -rn "slot" src` 只剩无关命名；`pnpm verify:agent` 通过。
- [ ] 老用户包（旧 yaml）能读出 SOP 并在详情页展示。
- [ ] 商品主图 / 视觉方向板 / 角色三视图 三个技能各跑 3 轮，缩略图可读、真值不漂、文字不裸飘。

---

## 九、需要你拍板的 3 点

1. **`style-transfer-series` 是否并入社媒海报**（我按并入设计；若你想保留独立的「系列风格图」，它更适合放在「创意风格」下）。
2. **内置预览图来源**：用默认图像模型批量生成（快、统一，但会有 AI 感），还是后续你出 5 张真实作品、我先用统一占位（更真，但前期不好看）。
3. **分类是否允许用户自定义**（我按「内置 4 类固定 + 自定义可增删」设计；若希望分类也完全固定，改一处 store 即可）。

---

## 十、最终决定（2026-12-13 用户拍板 + 实施结果）

- `style-transfer-series` 放「创意风格」，保留技能名「系列风格图」。
- 内置预览图先用占位（无 `preview.*` 时卡片走分类渐变 + 首字），开发完成后再批量调生图模型填充。
- 分类固定 5 个：`电子商务 / 品牌视觉 / 社交媒体 / 创意风格 / 其它`，暂不允许自定义。
- 技能页落地为左侧一级模块「技能」，排在「画布」下面；设置页的「技能包」页签删除。
- 旧 5 个技能 id 保留，内容迁移为新五段 `SKILL.md`；新增 13 套，共 18 套。
- 校验：`npm run verify:agent` 74 项通过；`cargo test skills` 9 项通过。
