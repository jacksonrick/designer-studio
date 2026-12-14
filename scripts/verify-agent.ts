/**
 * Agent 意图理解纯逻辑验证（@ 提及 / 结构化输出校验 / 兜底规则 / 新节点落点）。
 *
 * 不需要浏览器、Tauri 或密钥：全部是纯函数与假数据。
 * 运行：pnpm verify:agent
 */
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { registry } from "../src/providers/registry";
import { BuiltinToolProvider } from "../src/providers/tool/builtinToolProvider";
import { BuiltinSkillProvider } from "../src/providers/skill/builtinSkillProvider";
import { BUNDLED_CATALOG, setCurrentCatalog } from "../src/models/catalog";
import {
  MAX_MENTIONS,
  detectMentionTrigger,
  mentionCandidates,
  skillCandidates,
  isMentionableNode,
} from "../src/agent/mentions";
import { parseIntent, localIntent, extractPartialField, parseAskFields } from "../src/agent/intent";
import { PAINT_ONLY_TOOLS, buildSystemPrompt } from "../src/agent/prompt";
import { standardsBlock, pixelOf, answersBlock } from "../src/agent/standards";
import {
  DEFAULT_EFFORT,
  EFFORT_LEVELS,
  applyEffortPatch,
  normalizeEffort,
  resolveEffort,
} from "../src/models/reasoning";
import { parseBatchSteps } from "../src/lib/imageops";
import { canMove, moveLayer, sortedLayers } from "../src/store/layerOrder";
import { resolutionHint } from "../src/canvas/resolutionHint";
import { snapPosition } from "../src/canvas/align";
import { tidyLayout } from "../src/canvas/tidy";
import { composePrompt, promptTextOf, referencedPromptNodes, type StudioEdge } from "../src/store/canvas";
import { formatSavedAt } from "../src/lib/time";
import { usagePayload } from "../src/lib/usage";
import {
  emptySkill,
  isValidSkillId,
  legacySkillMarkdown,
  normalizeSkillSpec,
  skillMarkdownGuide,
  suggestSkillId,
  toSkillYaml,
} from "../src/skills/skillYaml";
import { snapAspect } from "../src/canvas/aspect";
import {
  arrowHead,
  bboxTag,
  isMeaningfulBox,
  rectBox,
} from "../src/canvas/markupShapes";
import { placeAfter, type StudioNode } from "../src/store/canvas";
import { parseDirections } from "../src/agent/directions";
import { parseYaml } from "../src/lib/miniYaml";
import { builtinSkillMarkdown, setBuiltinPacks } from "../src/skills/builtinSkills";
import { SKILL_CATEGORIES } from "../src/skills/skillCategories";

// 内置技能包：直接读仓库里真实的 skills/<id>/{skill.yaml,SKILL.md}
// （app 里走 import.meta.glob，这里走 fs —— 保证「验的就是发出去的那批文件」）
const SKILLS_DIR = path.resolve("skills");
const builtinDirs = fs.existsSync(SKILLS_DIR)
  ? fs.readdirSync(SKILLS_DIR).filter((d) => fs.existsSync(path.join(SKILLS_DIR, d, "skill.yaml")))
  : [];
setBuiltinPacks(
  builtinDirs.map((id) => {
    const yaml = fs.readFileSync(path.join(SKILLS_DIR, id, "skill.yaml"), "utf8");
    const mdPath = path.join(SKILLS_DIR, id, "SKILL.md");
    const spec = normalizeSkillSpec(parseYaml(yaml));
    assert.ok(spec, `${id}：skill.yaml 解析失败`);
    return { spec: spec!, markdown: fs.existsSync(mdPath) ? fs.readFileSync(mdPath, "utf8") : "" };
  }),
);

// 只注册纯逻辑 Provider（不引入 pi-ai，脚本可在 Node 里独立编译运行）
registry.register(new BuiltinToolProvider());
registry.register(new BuiltinSkillProvider());
setCurrentCatalog(BUNDLED_CATALOG);

const results: string[] = [];
let failed = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    results.push(`ok    ${name}`);
  } catch (e) {
    failed += 1;
    results.push(`FAIL  ${name}\n      ${e instanceof Error ? e.message : String(e)}`);
  }
}

function node(id: string, x: number, y: number, extra: Partial<StudioNode["data"]> = {}): StudioNode {
  return {
    id,
    type: "image",
    position: { x, y },
    data: { title: id, status: "success", assetHash: `hash-${id}`, mime: "image/png", ...extra },
  } as StudioNode;
}

/* ---------------- @ 提及 ---------------- */

check("提及上限是 10（对标 Lovart）", () => {
  assert.equal(MAX_MENTIONS, 10);
});

check("@ 触发：行首 / 空白后触发，邮箱与已闭合的 @ 不触发", () => {
  assert.deepEqual(detectMentionTrigger("@", 1), { start: 0, query: "" });
  assert.deepEqual(detectMentionTrigger("照这个风格 @主视", 9), { start: 6, query: "主视" });
  assert.equal(detectMentionTrigger("a@b.com", 7), null);
  assert.equal(detectMentionTrigger("@图 生成", 4), null);
  assert.equal(detectMentionTrigger("没有提及", 4), null);
});

check("候选列表：只有带图的节点可提及，按输入过滤", () => {
  const nodes = [
    node("a", 0, 0, { title: "主视觉" }),
    node("b", 300, 0, { title: "配色板" }),
    { id: "empty", type: "image", position: { x: 0, y: 0 }, data: { title: "空节点", status: "idle" } },
  ] as StudioNode[];
  assert.equal(isMentionableNode(nodes[2]!), false);

  const all = mentionCandidates(nodes, "");
  const nodeLabels = all.filter((c) => c.kind === "node").map((c) => c.label);
  assert.deepEqual(nodeLabels, ["主视觉", "配色板"]);
  // 2026-12-11：`@` 只列节点（技能包由左下角「技能」按钮选）；技能候选走 skillCandidates
  assert.ok(!all.some((c) => c.kind === "skill"));
  assert.ok(skillCandidates("").length > 0);

  const filtered = mentionCandidates(nodes, "配色");
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]!.label, "配色板");
});

/* ---------------- 结构化输出校验 ---------------- */

const mentioned = new Set(["n1", "n2"]);

check("合法输出：提示词与参数原样通过", () => {
  const parsed = parseIntent(
    JSON.stringify({
      reply: "好的",
      actions: [
        {
          toolId: "generate",
          title: "主视觉",
          prompt: "极简高级的春季新品海报",
          params: { size: "3:4", count: 2, background: "transparent" },
          inputs: [],
        },
      ],
    }),
    { mentioned, skills: [], userText: "做个海报" },
  );
  assert.ok(parsed);
  assert.equal(parsed.actions.length, 1);
  assert.equal(parsed.actions[0]!.toolId, "generate");
  assert.equal(parsed.actions[0]!.params.size, "3:4");
  assert.equal(parsed.actions[0]!.params.count, 2);
  assert.equal(parsed.ask, null);
});

check("幻觉工具 / 未提及的节点 / 需要画笔的工具都被丢弃", () => {
  const parsed = parseIntent(
    JSON.stringify({
      reply: "",
      actions: [
        { toolId: "not-a-tool", prompt: "x" },
        { toolId: "reference-generate", prompt: "x", inputs: [{ nodeId: "ghost", role: "reference" }] },
        { toolId: "inpaint", prompt: "x", inputs: [{ nodeId: "n1", role: "source" }] },
      ],
    }),
    { mentioned, skills: [], userText: "改一下" },
  );
  assert.ok(parsed);
  // 第二个动作引用的幽灵节点被丢弃 → 用被 @ 的节点补齐参考图（并留痕）
  assert.equal(parsed.actions.length, 1);
  assert.equal(parsed.actions[0]!.toolId, "reference-generate");
  assert.deepEqual(
    parsed.actions[0]!.inputs.map((i) => i.nodeId).sort(),
    ["n1", "n2"],
  );
  assert.ok(parsed.notes.some((n) => n.includes("未被 @")));
  assert.ok(parsed.notes.some((n) => n.includes("画布节点")));
});

check("生图却带参考图 → 自动换成参考图生图；参考图生图却没参考图 → 纯生图", () => {
  const withRefs = parseIntent(
    JSON.stringify({
      actions: [
        { toolId: "generate", prompt: "x", inputs: [{ nodeId: "n1", role: "reference" }] },
      ],
    }),
    { mentioned, skills: [], userText: "x" },
  );
  assert.equal(withRefs!.actions[0]!.toolId, "reference-generate");
  assert.equal(withRefs!.actions[0]!.inputs[0]!.role, "reference");

  const noRefs = parseIntent(
    JSON.stringify({ actions: [{ toolId: "reference-generate", prompt: "x", inputs: [] }] }),
    { mentioned: new Set(), skills: [], userText: "x" },
  );
  assert.equal(noRefs!.actions[0]!.toolId, "generate");
});

check("画布能力收缩：Agent 只做生图，扩图 / 改字 / 指令改图一律丢弃并提示去画布上做", () => {
  for (const toolId of ["instruction-edit", "outpaint", "text-replace", "gif", "matting"]) {
    const parsed = parseIntent(
      JSON.stringify({ actions: [{ toolId, prompt: "x", inputs: [{ nodeId: "n1", role: "source" }] }] }),
      { mentioned, skills: [], userText: "改" },
    );
    assert.equal(parsed, null, `${toolId} 不该被执行`);
  }

  const mixed = parseIntent(
    JSON.stringify({
      actions: [
        { toolId: "outpaint", prompt: "扩成 16:9", inputs: [{ nodeId: "n1", role: "source" }] },
        { toolId: "generate", prompt: "一张极简海报" },
      ],
    }),
    { mentioned, skills: [], userText: "扩图" },
  );
  assert.ok(mixed);
  assert.equal(mixed.actions.length, 1);
  assert.equal(mixed.actions[0]!.toolId, "generate");
  assert.ok(mixed.notes.some((n) => n.includes("画布节点")));
});

check("就地改图：targetNodeId 合法 → 换成参考生图，并把目标图放进 inputs", () => {
  const parsed = parseIntent(
    JSON.stringify({
      reply: "",
      actions: [
        {
          toolId: "generate",
          prompt: "把背景换成浅灰色，其他不变",
          inputs: [],
          targetNodeId: "n2",
        },
      ],
    }),
    { mentioned, skills: [], userText: "改一版" },
  );
  assert.ok(parsed);
  assert.equal(parsed.actions[0]!.toolId, "reference-generate");
  assert.equal(parsed.actions[0]!.targetNodeId, "n2");
  assert.deepEqual(parsed.actions[0]!.inputs, [{ nodeId: "n2", role: "reference" }]);

  const ghost = parseIntent(
    JSON.stringify({ actions: [{ toolId: "reference-generate", prompt: "x", inputs: [{ nodeId: "n1", role: "reference" }], targetNodeId: "ghost" }] }),
    { mentioned, skills: [], userText: "改" },
  );
  assert.equal(ghost!.actions[0]!.targetNodeId, null);
  assert.ok(ghost!.notes.some((n) => n.includes("就地改图")));
});

check("对话记忆：上一轮产出的节点可以直接引用，不必重新 @", () => {
  const parsed = parseIntent(
    JSON.stringify({
      actions: [
        { toolId: "reference-generate", prompt: "再亮一点", inputs: [{ nodeId: "old1", role: "reference" }] },
      ],
    }),
    { mentioned: new Set(), allowedExtra: new Set(["old1"]), skills: [], userText: "再亮一点" },
  );
  assert.ok(parsed);
  assert.equal(parsed.actions[0]!.inputs[0]!.nodeId, "old1");
});

check("参数清洗：未声明字段丢弃、非法比例丢弃、count 夹到 1–4", () => {
  const parsed = parseIntent(
    JSON.stringify({
      actions: [
        {
          toolId: "generate",
          prompt: "x",
          params: { size: "5:2", count: 99, seed: 42, resolution: "2048x2048" },
        },
      ],
    }),
    { mentioned, skills: [], userText: "x" },
  );
  const params = parsed!.actions[0]!.params;
  assert.equal(params.size, undefined);
  assert.equal(params.count, 4);
  assert.equal(params.seed, undefined);
  assert.equal(params.resolution, "2048x2048");
  assert.ok(parsed!.notes.some((n) => n.includes("seed")));
});

check("追问：结构化表单（标题 + fields）；没有动作也没有追问 → 视为不可用", () => {
  const ask = parseIntent(
    JSON.stringify({
      reply: "先确认一下",
      ask: {
        title: "补充信息",
        fields: [
          { id: "use", label: "用在哪？", type: "select", options: ["电商", "社媒", "线下"] },
          { id: "title", label: "主标题", type: "text", required: true },
        ],
      },
      actions: [],
    }),
    { mentioned, skills: [], userText: "做个图" },
  );
  assert.ok(ask);
  assert.equal(ask.ask!.title, "补充信息");
  assert.equal(ask.ask!.fields.length, 2);
  assert.equal(ask.actions.length, 0);

  // 没有动作但有正经回复 = 纯文本回答（设计建议 / 方案），不是失败
  const answer = parseIntent(
    JSON.stringify({ reply: "建议用深灰底 #1F2937 配暖橙点缀 #E4572E。", actions: [] }),
    { mentioned, skills: [], userText: "配色建议" },
  );
  assert.ok(answer);
  assert.equal(answer.kind, "answer");
  assert.equal(answer.actions.length, 0);

  assert.equal(
    parseIntent(JSON.stringify({ reply: "", actions: [] }), {
      mentioned,
      skills: [],
      userText: "x",
    }),
    null,
  );
  assert.equal(parseIntent("这不是 JSON", { mentioned, skills: [], userText: "x" }), null);
});

check("老字段（requiresApproval）已被忽略：出图不再需要审批", () => {
  const parsed = parseIntent(
    JSON.stringify({ actions: [{ toolId: "generate", prompt: "x" }], requiresApproval: true }),
    { mentioned, skills: [registry.allSkills()[0]!], userText: "x" },
  );
  assert.ok(parsed);
  assert.equal(parsed.actions.length, 1);
});

/* ---------------- 兜底规则 ---------------- */

check("本地规则兜底：有 @ 图 → 参考图生图；只有一张且是改图语气 → 就地改图；没 @ → 纯生图", () => {
  const ref = localIntent("照这个风格再来一张", new Set(["n1", "n2"]));
  assert.equal(ref.actions[0]!.toolId, "reference-generate");
  assert.equal(ref.actions[0]!.inputs.length, 2);
  assert.equal(ref.actions[0]!.targetNodeId, null);

  const edit = localIntent("把这个杯子换成蓝色", new Set(["n1"]));
  assert.equal(edit.actions[0]!.toolId, "reference-generate");
  assert.equal(edit.actions[0]!.targetNodeId, "n1");

  const plain = localIntent("一张极简海报", new Set());
  assert.equal(plain.actions[0]!.toolId, "generate");
  assert.equal(plain.actions[0]!.inputs.length, 0);
  assert.ok(plain.notes.length > 0);
});

check("本地规则兜底：技能包不再把 SOP 压成图像提示词（SOP 只进 system）", () => {
  const skill = registry.getSkill("taobao-main-image")!;
  const draft = localIntent("做个主图", new Set(), skill);
  assert.equal(draft.actions[0]!.toolId, "generate");
  assert.ok(!draft.actions[0]!.prompt.includes("## "), "不能把段名抄进提示词");
  assert.ok(!draft.actions[0]!.prompt.includes("SOP"));
});

/* ---------------- 系统提示 ---------------- */

check("系统提示：只列被 @ 的节点，不含需要画笔的工具", () => {
  const prompt = buildSystemPrompt({
    nodes: [{ id: "n1", title: "主视觉", kind: "image", width: 2048, height: 2048 }],
    skill: null,
    effort: "low",
    imageModelId: null,
  });
  assert.ok(prompt.includes("n1"));
  assert.ok(prompt.includes("主视觉"));
  assert.ok(!prompt.includes("局部编辑（涂抹）"));
  for (const toolId of PAINT_ONLY_TOOLS) {
    assert.ok(!prompt.includes(`- ${toolId}（`), `不应出现 ${toolId}`);
  }
  assert.ok(prompt.includes("思考强度：低"));
  // Agent 只做生图：工具表里不能再出现扩图 / 改字 / 抠图这些画布能力
  assert.ok(prompt.includes("- generate（"));
  assert.ok(prompt.includes("- reference-generate（"));
  assert.ok(!prompt.includes("- outpaint（"));
  assert.ok(!prompt.includes("- text-replace（"));
  assert.ok(!prompt.includes("- matting（"));
});

check("系统提示：SOP 注入 + 标准参数全局注入 + 最近对话", () => {
  const skill = registry.getSkill("taobao-main-image")!;
  const prompt = buildSystemPrompt({
    nodes: [{ id: "n1", title: "产品图", kind: "image", width: 2048, height: 2048 }],
    skill: { spec: skill, markdown: builtinSkillMarkdown("taobao-main-image") },
    answers: answersBlock({ main_text: "双11 全场5折" }, { main_text: "主标题" }),
    history: [{ role: "user", text: "上一张太亮了" }],
    effort: "medium",
    imageModelId: null,
  });
  assert.ok(prompt.includes("技能包"));
  assert.ok(prompt.includes("商品真值"), "SOP 正文要进上下文");
  assert.ok(prompt.includes("标准参数"));
  assert.ok(prompt.includes("2048×2048"));
  assert.ok(prompt.includes("4.5:1"));
  assert.ok(prompt.includes("可用工具"));
  assert.ok(prompt.includes("双11 全场5折"));
  assert.ok(prompt.includes("主标题"));
  assert.ok(prompt.includes("最近对话"));
  assert.ok(prompt.includes("上一张太亮了"));
  assert.ok(prompt.includes("纯文本回答"));
  assert.ok(prompt.includes("只允许使用一个技能包"));
  assert.ok(!prompt.includes("{{"), "SOP 里不许再有占位符");
});

check("方案确认：解析三套方向（容忍围栏 / 脏文本），不足两套返回空", () => {
  const raw = '```json\n{"directions":[{"name":"暖木午后茶歇","summary":"暖木与窗光","treatment":"#6B3E26"},\n{"name":"冷调实验室","summary":"冷白与金属","treatment":"#E8EEF2"},\n{"name":"极简纯白","summary":"纯白棚拍","treatment":"#FFFFFF"}]}\n```';
  const list = parseDirections(raw);
  assert.equal(list.length, 3);
  assert.equal(list[0]!.name, "暖木午后茶歇");
  assert.ok(list[0]!.treatment.includes("#6B3E26"));
  assert.deepEqual(parseDirections("只有一句话"), []);
  assert.deepEqual(parseDirections('{"directions":[{"name":"只一套"}]}'), [], "少于两套等于没给");
});

check("方案确认：模型写成列表也能收（不是只有 JSON 一条路）", () => {
  const raw = [
    "1. 暖木午后茶歇 —— 暖木桌面 + 奶白粗陶盘，侧逆窗光，#6B3E26",
    "2. 冷调实验室 —— 冷白台面 + 金属托盘，顶部柔光，#E8EEF2",
    "3. 极简纯白 — 纯白棚拍，正面光，#FFFFFF",
  ].join("\n");
  const list = parseDirections(raw);
  assert.equal(list.length, 3);
  assert.equal(list[0]!.name, "暖木午后茶歇");
  assert.ok(list[0]!.treatment.includes("#6B3E26"));
});

check("技能包一次只出一张图：多余动作被丢弃、张数收敛到 1", () => {
  const skill = registry.getSkill("taobao-main-image")!;
  const parsed = parseIntent(
    JSON.stringify({
      reply: "出两张",
      actions: [
        { toolId: "generate", title: "第一版", prompt: "极简主图", params: { size: "1:1", count: 2 } },
        { toolId: "generate", title: "第二版", prompt: "再来一版", params: { size: "1:1", count: 2 } },
      ],
    }),
    { mentioned: new Set(), skills: [skill], userText: "做个主图" },
  );
  assert.ok(parsed);
  assert.equal(parsed.actions.length, 1, "技能包只能出一个动作");
  assert.equal(parsed.actions[0]!.params.count, 1, "技能包默认一次一张");
  assert.ok(parsed.notes.some((n) => n.includes("一次只出一张图")));
});

/* ---------------- 新节点落点 ---------------- */

check("落点：紧跟锚点右侧（同一行），多张向下排", () => {
  const nodes = [node("a", 0, 0), node("b", 400, 0)];
  const first = placeAfter(nodes, ["b"], 0);
  // 锚点右边缘 400 + 240 宽 + 96 间距
  assert.equal(first.x, 736);
  assert.equal(first.y, 0);

  const second = placeAfter(nodes, ["b"], 1);
  assert.equal(second.x, 736);
  assert.ok(second.y > first.y);
});

check("落点：与已有节点相交时向右避让，不会盖住内容", () => {
  // 锚点 a 右侧 336 处已经有一个节点 → 新节点必须再往右
  const nodes = [node("a", 0, 0), node("blocker", 336, 0)];
  const pos = placeAfter(nodes, ["a"], 0);
  assert.ok(pos.x >= 336 + 240 + 96 - 1, `应避让到阻塞节点右侧，实际 x=${pos.x}`);
});

check("落点：没有锚点时落在整张画布最右侧之后", () => {
  const nodes = [node("a", 0, 0), node("b", 500, 300)];
  const pos = placeAfter(nodes, [], 0);
  assert.ok(pos.x >= 500 + 240 + 96 - 1);
});

check("落点：空画布从原点开始", () => {
  assert.deepEqual(placeAfter([], [], 0), { x: 0, y: 0 });
});

/* ---------------- 批量步骤解析（本地图像处理） ---------------- */

check("批量步骤：支持 → / , 分隔，映射到 image_op 参数", () => {
  const steps = parseBatchSteps("convert:webp → resize:1920, rotate:cw90 → watermark");
  assert.deepEqual(
    steps.map((s) => s.op),
    ["convert", "resize", "rotate", "watermark"],
  );
  assert.equal(steps[0]!.params.target_format, "webp");
  assert.equal(steps[1]!.params.mode, "longest");
  assert.equal(steps[1]!.params.value, 1920);
  assert.equal(steps[2]!.params.action, "cw90");

  const compress = parseBatchSteps("compress:60");
  assert.equal(compress[0]!.params.quality, 60);
});

check("批量步骤：无法识别的步骤必须报错，不静默跳过", () => {
  assert.throws(() => parseBatchSteps("convert:webp → magic:1"), /无法识别/);
  assert.throws(() => parseBatchSteps("   "), /为空/);
});

/* ---------------- 圈注图元（画笔 / 矩形 / 箭头） ---------------- */

check("矩形：拖拽方向任意都得到规范包围盒；太小的框算误触", () => {
  const forward = rectBox({ x: 10, y: 20 }, { x: 110, y: 220 });
  assert.deepEqual(forward, { x1: 10, y1: 20, x2: 110, y2: 220 });

  const backward = rectBox({ x: 110, y: 220 }, { x: 10, y: 20 });
  assert.deepEqual(backward, forward, "反向拖拽应得到同一个包围盒");

  assert.equal(isMeaningfulBox(forward), true);
  assert.equal(isMeaningfulBox(rectBox({ x: 0, y: 0 }, { x: 3, y: 40 })), false);
});

check("箭头：翼尖在箭头后方两侧，线越粗头越大", () => {
  const [left, right] = arrowHead({ x: 0, y: 0 }, { x: 100, y: 0 }, 6);
  assert.ok(left.x < 100 && right.x < 100, "翼尖应在尖端后方");
  assert.ok(Math.sign(left.y) !== Math.sign(right.y), "两翼应分居线段上下两侧");
  assert.ok(Math.abs(left.y + right.y) < 1e-6, "两翼应对称");

  const [l2, r2] = arrowHead({ x: 0, y: 0 }, { x: 100, y: 0 }, 30);
  assert.ok(Math.abs(l2.y) > Math.abs(left.y), "线更粗时箭头更大");
});

check("bbox 标签：Seedream 交互编辑的像素坐标写法", () => {
  assert.equal(bboxTag({ x1: 10.4, y1: 20.6, x2: 110, y2: 220 }), "<bbox>10 21 110 220</bbox>");
});

/* ---------------- 扩图边框 ---------------- */

check("扩图：画框宽高比吸附到最接近的常用比例", () => {
  assert.equal(snapAspect(400, 400), "1:1");
  assert.equal(snapAspect(1600, 900), "16:9");
  assert.equal(snapAspect(900, 1600), "9:16");
  assert.equal(snapAspect(300, 400), "3:4");
  // 落在两档之间时取对数距离最近的
  assert.equal(snapAspect(1500, 1000), "3:2");
  // 非法输入回落 1:1
  assert.equal(snapAspect(0, 100), "1:1");
});

/* ---------------- 图层顺序 ---------------- */

interface L {
  id: string;
  zIndex: number;
  isBase: boolean;
}
const L = (id: string, zIndex: number, isBase = false): L => ({ id, zIndex, isBase });

check("图层顺序：底图永远在最底下", () => {
  const layers = [L("a", 5), L("base", 0, true), L("b", 2)];
  assert.deepEqual(sortedLayers(layers).map((l) => l.id), ["base", "b", "a"]);
});

check("图层顺序：上移 / 下移 / 置顶 / 置底", () => {
  const layers = [L("base", 0, true), L("a", 1), L("b", 2), L("c", 3)];
  assert.deepEqual(moveLayer(layers, "a", "up").map((l) => l.id), ["base", "b", "a", "c"]);
  assert.deepEqual(moveLayer(layers, "c", "down").map((l) => l.id), ["base", "a", "c", "b"]);
  assert.deepEqual(moveLayer(layers, "a", "top").map((l) => l.id), ["base", "b", "c", "a"]);
  assert.deepEqual(moveLayer(layers, "c", "bottom").map((l) => l.id), ["base", "c", "a", "b"]);
  // 移动后 zIndex 重新连续编号
  assert.deepEqual(moveLayer(layers, "a", "top").map((l) => l.zIndex), [0, 1, 2, 3]);
});

check("图层顺序：越界与底图不动，且不修改入参", () => {
  const layers = [L("base", 0, true), L("a", 1)];
  assert.equal(moveLayer(layers, "a", "up"), layers, "已在顶时返回原数组");
  assert.equal(moveLayer(layers, "a", "down"), layers, "已在底时返回原数组");
  assert.equal(moveLayer(layers, "base", "up"), layers, "底图不可移动");
  assert.equal(moveLayer(layers, "nope", "up"), layers, "不存在的图层返回原数组");
  assert.deepEqual(layers.map((l) => l.zIndex), [0, 1], "入参不应被修改");
});

check("图层顺序：canMove 与实际可移动性一致", () => {
  const layers = [L("base", 0, true), L("a", 1), L("b", 2)];
  assert.equal(canMove(layers, "a", "down"), false);
  assert.equal(canMove(layers, "a", "up"), true);
  assert.equal(canMove(layers, "b", "up"), false);
  assert.equal(canMove(layers, "b", "down"), true);
  assert.equal(canMove(layers, "base", "up"), false);
  assert.equal(canMove(layers, "nope", "up"), false);
});

/* ---------------- 流式预览：半截 JSON 取字段 ---------------- */

check("流式预览：完整 JSON 能取出 reply", () => {
  assert.equal(extractPartialField('{"reply":"你好","actions":[]}', "reply"), "你好");
});

check("流式预览：半截 JSON 也能取出已写出的部分", () => {
  assert.equal(extractPartialField('{"reply":"你好世界', "reply"), "你好世界");
  assert.equal(extractPartialField('{"reply":"', "reply"), "");
  assert.equal(extractPartialField('{"reply"：', "reply"), "", "非 ASCII 冒号不算分隔符");
});

check("流式预览：处理转义与缺失字段", () => {
  assert.equal(extractPartialField('{"reply":"他说\\"好\\"","x":1}', "reply"), '他说"好"');
  assert.equal(extractPartialField('{"reply":"第一行\\n第二行"}', "reply"), "第一行\n第二行");
  assert.equal(extractPartialField('{"thinking":"嗯"}', "reply"), "");
  assert.equal(extractPartialField("", "reply"), "");
  assert.equal(extractPartialField('{"reply": 123}', "reply"), "", "非字符串值返回空串");
});

check("流式预览：取 thinking 字段", () => {
  assert.equal(extractPartialField('{"thinking":"先看构图','thinking'), "先看构图");
});

/* ---------------- 技能包：五字段声明 ↔ YAML ---------------- */

check("技能包：只保留 id / name / category / description / trigger，旧字段一律忽略", () => {
  const spec = normalizeSkillSpec({
    id: "s1",
    name: "技能",
    category: "电子商务",
    description: "一句话",
    trigger: ["主图", "  ", "电商主图"],
    slots: [{ id: "x", label: "旧槽位", type: "text" }],
    promptSpec: "## 一、旧规范",
    negative: ["旧负面"],
  });
  assert.ok(spec);
  assert.equal(spec.category, "电子商务");
  assert.deepEqual(spec.trigger, ["主图", "电商主图"]);
  assert.equal(Object.keys(spec).sort().join(","), "category,description,id,name,trigger");
  assert.ok(!("slots" in spec));
  assert.ok(!("promptSpec" in spec));
  assert.ok(!("negative" in spec));
});

check("技能包：缺 id 或 name 时丢弃（宁可少一个也不要半个）", () => {
  assert.equal(normalizeSkillSpec({ name: "只有名字" }), null);
  assert.equal(normalizeSkillSpec({ id: "only-id" }), null);
  assert.equal(normalizeSkillSpec(null), null);
  assert.equal(normalizeSkillSpec([]), null);
});

check("技能包：未知 / 非法分类归到「其它」", () => {
  assert.equal(normalizeSkillSpec({ id: "s", name: "x", category: "营销素材" })?.category, "其它");
});

check("技能包 YAML：只写五个字段，能原样解析回来", () => {
  const spec = {
    ...emptySkill("my-skill", "我的技能"),
    category: "社交媒体",
    description: '含: 冒号 与 # 井号',
    trigger: ["海报", "banner"],
  };
  const yaml = toSkillYaml(spec);
  assert.ok(yaml.includes('description: "含: 冒号 与 # 井号"'), yaml);
  assert.ok(yaml.includes("category: 社交媒体"), yaml);
  assert.ok(yaml.includes("  - banner"), yaml);
  for (const old of ["slots:", "promptSpec:", "negative:", "pipeline:", "approvalGates:", "askWhen:"]) {
    assert.ok(!yaml.includes(old), `不该再写 ${old}`);
  }
  const back = normalizeSkillSpec(parseYaml(yaml));
  assert.deepEqual(back, spec);
});

check("老技能包读时兜底：promptSpec / negative / slots 拼成 SKILL.md", () => {
  const md = legacySkillMarkdown(
    {
      promptSpec: "## 一、交付物\n- 1:1",
      negative: ["不要文字压主体"],
      slots: [{ id: "brief", label: "需求" }],
    },
    "",
  );
  assert.ok(md.includes("## 一、交付物"));
  assert.ok(md.includes("不要文字压主体"));
  // 本机已有 SKILL.md 时直接用文件内容，不再兜底
  assert.equal(legacySkillMarkdown({ promptSpec: "x" }, "# 真文件"), "# 真文件");
  assert.equal(legacySkillMarkdown({}, ""), "");
});

check("内置技能：18 套、5 个 YAML 键、五段 SOP、无占位符与像素表", () => {
  assert.equal(builtinDirs.length, 18, `实际 ${builtinDirs.length} 套`);
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const id of builtinDirs) {
    const yamlRaw = fs.readFileSync(path.join(SKILLS_DIR, id, "skill.yaml"), "utf8");
    const parsed = parseYaml(yamlRaw) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed).sort(), ["category", "description", "id", "name", "trigger"], id);
    assert.equal(parsed.id, id, `${id}：id 与目录名不一致`);
    assert.ok(SKILL_CATEGORIES.includes(parsed.category as never), `${id}：分类非法`);
    const spec = normalizeSkillSpec(parsed)!;
    assert.ok(!names.has(spec.name), `${id}：技能名重复`);
    names.add(spec.name);
    ids.add(spec.id);

    const md = fs.readFileSync(path.join(SKILLS_DIR, id, "SKILL.md"), "utf8");
    for (const h of ["## 一、目标", "## 二、SOP", "## 三、本品类硬约束", "## 四、缺什么就问", "## 五、出稿自检"]) {
      assert.ok(md.includes(h), `${id}：缺「${h}」`);
    }
    assert.ok(!md.includes("{{"), `${id}：不许再有占位符`);
    assert.ok(!md.includes("2048×2048"), `${id}：像素表应由标准参数统一注入`);
    assert.ok(md.length > 600, `${id}：SOP 太薄（${md.length} 字）`);
  }
  assert.equal(ids.size, 18);
});

check("标准参数：画幅像素表 / 文字门槛 / 工具说明一次注入", () => {
  const block = standardsBlock();
  assert.ok(block.includes("1:1 → 2048×2048"));
  assert.ok(block.includes("9:16 → 1152×2048"));
  assert.ok(block.includes("1:3 → 688×2064"), "详情页长图要有像素");
  assert.ok(block.includes("4.5:1"));
  assert.ok(block.includes("逐字"));
  assert.ok(block.includes("reference-generate"));
  assert.ok(block.includes("扩图 / 改字 / 抠图"));
});

check("标准参数：未知比例返回 null，长边像素是 16 的倍数", () => {
  assert.deepEqual(pixelOf("3:4"), [1536, 2048]);
  assert.equal(pixelOf("5:7"), null);
  for (const [w, h] of [pixelOf("1:3")!, pixelOf("21:9")!]) {
    assert.equal(w % 16, 0);
    assert.equal(h % 16, 0);
  }
});

check("Ask 字段：只认白名单类型，select 没选项降级 text，image / model 丢弃，最多 6 个", () => {
  const fields = parseAskFields([
    { id: "main_text", label: "主标题", type: "text", required: true },
    { id: "color", label: "主色", type: "color" },
    { id: "size", label: "比例", type: "select", options: ["1:1", "3:4"] },
    { id: "bad_select", label: "空选项", type: "select" },
    { id: "weird", label: "未知类型", type: "range" },
    { id: "product_images", label: "产品图", type: "images" },
    { id: "model", label: "模型", type: "model" },
    { id: "f1", label: "1" },
    { id: "f2", label: "2" },
    { id: "f3", label: "3" },
    { id: "f4", label: "4" },
  ]);
  assert.equal(fields.length, 6, "最多 6 个字段");
  assert.equal(fields.find((f) => f.id === "bad_select")?.type, "text");
  assert.equal(fields.find((f) => f.id === "weird")?.type, "text");
  assert.ok(!fields.some((f) => f.id === "product_images" || f.id === "model"));
  assert.equal(fields.find((f) => f.id === "color")?.type, "color");
});

check("Ask 字段：重复 id 去重，label 清洗，required 只认布尔", () => {
  const fields = parseAskFields([
    { id: "a", label: "  A  ", required: "yes" },
    { id: "a", label: "重复" },
    { id: "", label: "无 id" },
  ]);
  assert.equal(fields.length, 1);
  assert.equal(fields[0]!.label, "A");
  assert.equal(fields[0]!.required, undefined);
});

check("Ask 答案：标签化拼接，空值跳过", () => {
  const text = answersBlock(
    { main_text: "双11", price: "", colors: ["红", "金"], empty: [] },
    { main_text: "主标题", colors: "主色" },
  );
  assert.ok(text.includes("- 主标题：双11"));
  assert.ok(text.includes("- 主色：红、金"), "有标签就用标签");
  assert.ok(!text.includes("price"));
  assert.ok(!text.includes("empty"));
});

check("技能包：id 校验与建议", () => {
  assert.equal(isValidSkillId("my-skill"), true);
  assert.equal(isValidSkillId("My-Skill"), false);
  assert.equal(isValidSkillId("../x"), false);
  assert.match(suggestSkillId("电商主图"), /^skill-[a-z0-9]+$/);
  assert.equal(suggestSkillId("  Poster Kit  "), "poster-kit");
  assert.match(suggestSkillId(""), /^skill-[a-z0-9]+$/);
});

check("SKILL.md 起草指南：五段骨架齐全", () => {
  const guide = skillMarkdownGuide();
  for (const h of ["目标", "SOP", "硬约束", "缺什么就问", "出稿自检"]) {
    assert.ok(guide.includes(h), `指南缺 ${h}`);
  }
  assert.ok(guide.includes("不要写"));
});

/* ---------------- 参数面板：分辨率说明（面板已不再跟随画布缩放） ---------------- */

check("分辨率说明：按尺寸模式给出不同提示", () => {
  const px = resolutionHint("pixels", undefined, "Seedream 5.5");
  assert.ok(px.text.includes("像素") && !px.warn, px.text);

  const std = resolutionHint("standard", undefined, "GPT-Image 2.5");
  assert.ok(std.text.includes("固定几档") && !std.warn, std.text);

  const tier = resolutionHint("tier", ["1K", "2K", "4K"], "Gemini");
  assert.ok(tier.text.includes("1K / 2K / 4K") && !tier.warn, tier.text);
});

check("分辨率说明：档位是通用预设时如实警告", () => {
  const warn = resolutionHint("tier", undefined, "某模型");
  assert.equal(warn.warn, true);
  assert.ok(warn.text.includes("通用预设"), warn.text);
  assert.ok(warn.text.includes("设置 → 模型"), warn.text);
  // 空数组等同于没声明
  assert.equal(resolutionHint("tier", [], "某模型").warn, true);
});

/* ---------------- 节点自动对齐 ---------------- */

check("对齐：左边缘吸附并给出竖向参考线", () => {
  const moving = { x: 103, y: 300, w: 240, h: 200 };
  const other = { x: 100, y: 0, w: 240, h: 200 };
  const r = snapPosition(moving, [other], 6);
  assert.equal(r.x, 100);
  assert.equal(r.y, 300, "y 轴没命中就保持原值");
  assert.equal(r.guides.length, 1);
  assert.equal(r.guides[0]!.orientation, "v");
  assert.equal(r.guides[0]!.pos, 100);
});

check("对齐：中心对齐优先于边缘（差值更小者胜）", () => {
  // 移动节点中心 220；另一个节点中心 200（差 20），左边缘 100（差 120）
  const moving = { x: 100, y: 0, w: 240, h: 200 };
  const other = { x: 0, y: 400, w: 400, h: 100 };
  const r = snapPosition(moving, [other], 30);
  // 移动节点中心 220 → 另一个节点中心 200：x 从 100 挪到 80
  assert.equal(r.x, 80, "中心应对齐到 200");
  assert.equal(r.x + moving.w / 2, 200);
});

check("对齐：超出阈值不吸附、不画线", () => {
  const moving = { x: 500, y: 500, w: 240, h: 200 };
  const r = snapPosition(moving, [{ x: 0, y: 0, w: 240, h: 200 }], 6);
  assert.equal(r.x, 500);
  assert.equal(r.y, 500);
  assert.equal(r.guides.length, 0);
});

check("对齐：没有其它节点或阈值为 0 时原样返回", () => {
  const moving = { x: 10, y: 20, w: 240, h: 200 };
  assert.deepEqual(snapPosition(moving, [], 6), { x: 10, y: 20, guides: [] });
  assert.deepEqual(snapPosition(moving, [{ x: 0, y: 0, w: 1, h: 1 }], 0), {
    x: 10,
    y: 20,
    guides: [],
  });
});

/* ---------------- 整理画布 ---------------- */

interface TN {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: { title: string; status: string; prompt?: string };
  measured?: { width: number; height: number };
}
const tn = (id: string, x: number, y: number, prompt?: string): TN => ({
  id,
  type: prompt === undefined ? "image" : "text",
  position: { x, y },
  data: { title: id, status: "idle", ...(prompt === undefined ? {} : { prompt }) },
});
const edge = (source: string, target: string): StudioEdge =>
  ({ id: `${source}->${target}`, source, target, type: "default", data: { relation: "reference" } }) as StudioEdge;

check("整理画布：按连线从左到右分层", () => {
  const nodes = [tn("c", 900, 900), tn("a", 0, 0), tn("b", 50, 300)];
  const { positions, columns } = tidyLayout(nodes as never, [edge("a", "b"), edge("b", "c")]);
  assert.equal(columns, 3);
  assert.ok(positions.a!.x < positions.b!.x && positions.b!.x < positions.c!.x);
  // 同一条链上依次往下错开
  assert.equal(positions.a!.y, 0);
});

check("整理画布：孤立节点排在最后，且不改动节点数量", () => {
  const nodes = [tn("solo", 0, 0), tn("a", 10, 10), tn("b", 20, 20)];
  const { positions } = tidyLayout(nodes as never, [edge("a", "b")]);
  assert.equal(Object.keys(positions).length, 3);
  assert.ok(positions.solo!.x > positions.b!.x, "孤立节点应在最右一列");
});

check("整理画布：环不会死循环", () => {
  const nodes = [tn("a", 0, 0), tn("b", 10, 10)];
  const { positions } = tidyLayout(nodes as never, [edge("a", "b"), edge("b", "a")]);
  assert.equal(Object.keys(positions).length, 2);
  assert.ok(Number.isFinite(positions.a!.x) && Number.isFinite(positions.b!.y));
});

check("整理画布：空画布返回空结果", () => {
  assert.deepEqual(tidyLayout([], []), { positions: {}, columns: 0 });
});

/* ---------------- 提示词节点引用 ---------------- */

check("提示词引用：连进来的提示词节点按顺序拼到本节点提示词后面", () => {
  const nodes = [tn("p1", 0, 0, "一只猫"), tn("p2", 0, 0, "暖色调"), tn("img", 0, 0)];
  const edges = [edge("p1", "img"), edge("p2", "img")];
  const refs = referencedPromptNodes(nodes as never, edges, "img");
  assert.deepEqual(refs.map((n) => n.id), ["p1", "p2"]);
  assert.equal(composePrompt("主体特写", refs.map((n) => ({ title: n.id, text: promptTextOf(n) }))), "主体特写\n\n一只猫\n\n暖色调");
});

check("提示词引用：空正文不产生多余空行，但节点仍会被列出来（面板要显示节点名）", () => {
  assert.equal(composePrompt("", []), "");
  assert.equal(composePrompt("只有自己", []), "只有自己");
  const nodes = [tn("p", 0, 0, "   "), tn("img", 0, 0)];
  const refs = referencedPromptNodes(nodes as never, [edge("p", "img")], "img");
  assert.equal(refs.length, 1, "空正文的提示词节点也要列出来（面板显示节点名、可断开）");
  assert.equal(
    composePrompt("主体特写", refs.map((n) => ({ title: n.id, text: promptTextOf(n) }))),
    "主体特写",
    "空正文不拼出多余空行",
  );
  assert.equal(promptTextOf(tn("img", 0, 0) as never), "", "非提示词节点没有正文");
});

/* ---------------- 最近保存时间 ---------------- */

check("保存时间：刚刚 / N 分钟前 / 今天 / 跨天", () => {
  const now = new Date("2026-12-06T15:30:00").getTime();
  assert.equal(formatSavedAt(now - 10_000, now), "刚刚");
  assert.equal(formatSavedAt(now - 5 * 60_000, now), "5 分钟前");
  assert.equal(formatSavedAt(new Date("2026-12-06T09:05:00").getTime(), now), "今天 09:05");
  assert.equal(formatSavedAt(new Date("2026-12-01T09:05:00").getTime(), now), "12-01 09:05");
  assert.equal(formatSavedAt(null, now), "");
  assert.equal(formatSavedAt(Number.NaN, now), "");
  assert.equal(formatSavedAt(0, now), "");
});

/* ---------------- 思考强度五档 + 供应商映射 ---------------- */

check("思考强度：五档 极高/高/中/低/关，默认中", () => {
  assert.deepEqual(
    EFFORT_LEVELS.map((l) => l.label),
    ["极高", "高", "中", "低", "关"],
  );
  assert.equal(DEFAULT_EFFORT, "medium");
  assert.equal(normalizeEffort(undefined), "medium");
  assert.equal(normalizeEffort("fast"), "low", "旧两档 fast → 低");
  assert.equal(normalizeEffort("thinking"), "high", "旧两档 thinking → 高");
  assert.equal(normalizeEffort("max"), "max");
  assert.equal(normalizeEffort("乱写"), "medium");
});

check("思考强度映射：OpenAI 最高只有 high，关 = none", () => {
  const t = { providerId: "openai", api: "openai-responses", modelCode: "gpt-5.5" };
  assert.deepEqual(resolveEffort(t, "medium").patch, { reasoning: { effort: "medium" } });
  assert.deepEqual(resolveEffort(t, "off").patch, { reasoning: { effort: "none" } });
  const max = resolveEffort(t, "max");
  assert.deepEqual(max.patch, { reasoning: { effort: "high" } });
  assert.equal(max.degraded, true, "极高在 OpenAI 上降级为 high");
  const chat = { providerId: "openai", api: "openai-completions", modelCode: "gpt-5.4-mini" };
  assert.deepEqual(resolveEffort(chat, "low").patch, { reasoning_effort: "low" });
});

check("思考强度映射：Gemini 3.7 Flash 不支持 MINIMAL（关 / 低 都发 LOW）", () => {
  const t = { providerId: "google", api: "google-generative-ai", modelCode: "gemini-3.7-flash" };
  assert.deepEqual(resolveEffort(t, "medium").patch, {
    generationConfig: { thinkingConfig: { thinkingLevel: "MEDIUM" } },
  });
  const off = resolveEffort(t, "off");
  assert.deepEqual(off.patch, {
    generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } },
  });
  assert.equal(off.degraded, true);
  // 2.5 及更早走 thinkingBudget
  const legacy = { providerId: "google", api: "google-generative-ai", modelCode: "gemini-2.5-pro" };
  assert.deepEqual(resolveEffort(legacy, "off").patch, {
    generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
  });
});

check("思考强度映射：豆包 thinking + reasoning_effort；GLM-5.3 不能关思考", () => {
  const ark = { providerId: "bytedance", api: "openai-responses", modelCode: "doubao-seed-2-1-pro-260915" };
  assert.deepEqual(resolveEffort(ark, "off").patch, { thinking: { type: "disabled" } });
  assert.deepEqual(resolveEffort(ark, "high").patch, {
    thinking: { type: "enabled" },
    reasoning_effort: "high",
  });

  const glm = { providerId: "glm", api: "openai-completions", modelCode: "glm-5.3-flash" };
  const off = resolveEffort(glm, "off");
  assert.deepEqual(off.patch, { thinking: { type: "enabled" }, reasoning_effort: "low" });
  assert.equal(off.degraded, true, "GLM-5.3 不能关闭思考，关档降级为 low");
  assert.deepEqual(resolveEffort(glm, "max").patch, {
    thinking: { type: "enabled" },
    reasoning_effort: "max",
  });
});

check("思考强度映射：DeepSeek 官方 API（Responses / Chat / Anthropic 三种格式）", () => {
  const responses = { providerId: "deepseek", api: "openai-responses", modelCode: "deepseek-v4-pro" };
  assert.deepEqual(resolveEffort(responses, "max").patch, { reasoning: { effort: "max" } });
  assert.deepEqual(resolveEffort(responses, "off").patch, { reasoning: { effort: "none" } });
  const medium = resolveEffort(responses, "medium");
  assert.deepEqual(medium.patch, { reasoning: { effort: "high" } });
  assert.equal(medium.degraded, true, "DeepSeek 没有 medium，官方映射到 high");

  const chat = { providerId: "deepseek", api: "openai-completions", modelCode: "deepseek-flash" };
  assert.deepEqual(resolveEffort(chat, "off").patch, { thinking: { type: "disabled" } });
  assert.deepEqual(resolveEffort(chat, "high").patch, {
    thinking: { type: "enabled" },
    reasoning_effort: "high",
  });

  const anthropic = { providerId: "deepseek", api: "anthropic-messages", modelCode: "deepseek-flash" };
  assert.deepEqual(resolveEffort(anthropic, "low").patch, {
    thinking: { type: "enabled" },
    output_config: { effort: "low" },
  });
});

check("思考强度映射：不支持的供应商不发参数；Anthropic 抬 max_tokens", () => {
  const unknown = { providerId: "acme", api: "pi-messages", modelCode: "x" };
  assert.equal(resolveEffort(unknown, "high").patch, null, "未核对的协议一律不发参数");

  const an = { providerId: "anthropic", api: "anthropic-messages", modelCode: "claude-x" };
  const high = resolveEffort(an, "high");
  assert.deepEqual(high.patch, { thinking: { type: "enabled", budget_tokens: 8192 } });
  const body = applyEffortPatch({ model: "claude-x", max_tokens: 4096, thinking: { type: "disabled" } }, high) as {
    max_tokens: number;
    thinking: { type: string; budget_tokens: number };
  };
  assert.equal(body.thinking.type, "enabled");
  assert.equal(body.thinking.budget_tokens, 8192);
  assert.equal(body.max_tokens, 8192 + 4096, "max_tokens 必须大于 budget_tokens");
});

check("思考强度：合并请求体时保留原有字段", () => {
  const t = { providerId: "google", api: "google-generative-ai", modelCode: "gemini-3.7-flash" };
  const out = applyEffortPatch(
    { contents: [1], generationConfig: { temperature: 0.4, thinkingConfig: { includeThoughts: true } } },
    resolveEffort(t, "medium"),
  ) as { contents: unknown[]; generationConfig: { temperature: number; thinkingConfig: Record<string, unknown> } };
  assert.deepEqual(out.contents, [1]);
  assert.equal(out.generationConfig.temperature, 0.4);
  assert.equal(out.generationConfig.thinkingConfig.includeThoughts, true);
  assert.equal(out.generationConfig.thinkingConfig.thinkingLevel, "MEDIUM");
});

/* ---------------- 用量记录参数（曾经因为缺字段被 Tauri 整条拒绝，统计页一直没有数据） ---------------- */

check("用量参数：图像调用缺 token 字段时补 0（不会被 Tauri 拒绝）", () => {
  const p = usagePayload({
    kind: "image",
    providerId: "openai",
    modelId: "gpt-image-2.6-flare",
    toolId: "generate",
    images: 2,
    costCny: 0.12,
  });
  assert.deepEqual(p, {
    kind: "image",
    providerId: "openai",
    modelId: "gpt-image-2.6-flare",
    toolId: "generate",
    images: 2,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costCny: 0.12,
    note: "",
    prompt: "",
  });
});

check("用量参数：语言调用缺 images / 费用为 NaN 时也安全", () => {
  const p = usagePayload({
    kind: "llm",
    providerId: "deepseek",
    modelId: "deepseek-chat",
    toolId: "agent",
    inputTokens: 1200,
    outputTokens: 300,
    costCny: Number.NaN,
  });
  assert.equal(p.images, 0);
  assert.equal(p.inputTokens, 1200);
  assert.equal(p.outputTokens, 300);
  assert.equal(p.costCny, 0, "非有限数按 0 落库，不写 NaN");
  assert.equal(p.note, "");
});

check("用量参数：负数 / 小数 token 被规整为非负整数", () => {
  const p = usagePayload({
    kind: "llm",
    providerId: "p",
    modelId: "m",
    toolId: "t",
    inputTokens: -5,
    outputTokens: 12.7,
    costCny: -1,
  });
  assert.equal(p.inputTokens, 0);
  assert.equal(p.outputTokens, 13);
  assert.equal(p.costCny, 0);
});

check("用量参数：缓存 token 单独落库（表格里分列展示），缺省补 0", () => {
  const withCache = usagePayload({
    kind: "llm",
    providerId: "anthropic",
    modelId: "claude",
    toolId: "agent",
    inputTokens: 1200,
    outputTokens: 300,
    cacheReadTokens: 800,
    cacheWriteTokens: 128,
  });
  assert.equal(withCache.cacheReadTokens, 800);
  assert.equal(withCache.cacheWriteTokens, 128);

  const clamped = usagePayload({
    kind: "llm",
    providerId: "p",
    modelId: "m",
    toolId: "t",
    cacheReadTokens: -3,
    cacheWriteTokens: 12.6,
  });
  assert.equal(clamped.cacheReadTokens, 0, "负数按 0");
  assert.equal(clamped.cacheWriteTokens, 13, "小数取整");
});

console.log(results.join("\n"));
console.log(`\n${results.length - failed} 项通过 / ${failed} 项失败`);
if (failed > 0) process.exitCode = 1;
