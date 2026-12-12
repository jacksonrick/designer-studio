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
import { parseIntent, localIntent, extractPartialField } from "../src/agent/intent";
import {
  appendTextLock,
  applySkillParams,
  composeSkillPrompt,
  defaultSlotValues,
  missingRequiredSlots,
  specToPrompt,
} from "../src/agent/skillPrompt";
import { PAINT_ONLY_TOOLS, buildSystemPrompt } from "../src/agent/prompt";
import { fallbackSlotQuestions, parseSlotQuestions } from "../src/agent/slotInterview";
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
  normalizeSkillSpec,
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
import { appendDirection, hasPromptSpec } from "../src/agent/skillPrompt";
import { parseDirections } from "../src/agent/directions";
import { parseYaml } from "../src/lib/miniYaml";
import { setBuiltinPacks } from "../src/skills/builtinSkills";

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

check("追问：问题 + 最多 3 个选项；没有动作也没有追问 → 视为不可用", () => {
  const ask = parseIntent(
    JSON.stringify({
      reply: "先确认一下",
      ask: { question: "用在哪？", options: ["电商", "社媒", "线下", "多余"] },
      actions: [],
    }),
    { mentioned, skills: [], userText: "做个图" },
  );
  assert.ok(ask);
  assert.equal(ask.ask!.question, "用在哪？");
  assert.equal(ask.ask!.options.length, 3);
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

check("本地规则兜底：带技能包规范时，提示词直接用规范基底", () => {
  const skill = registry.getSkill("taobao-main-image")!;
  const base = composeSkillPrompt(skill, {}, "做个主图");
  const draft = localIntent("做个主图", new Set(), skill, base);
  // 规范说明书不能直接当图像提示词：本地兜底也要压成画面描述（无 ## 段名 / 无「不许」条文）
  assert.equal(draft.actions[0]!.prompt, specToPrompt(base));
  assert.ok(!draft.actions[0]!.prompt.includes("## "));
  // 规范里有「商品真值 / 逐字」这类硬约束（内置包已升级为 Lovart 级规范）
  assert.ok(base.includes("商品真值"), base.slice(0, 80));
});

/* ---------------- 系统提示 ---------------- */

check("系统提示：只列被 @ 的节点，不含需要画笔的工具", () => {
  const prompt = buildSystemPrompt({
    nodes: [{ id: "n1", title: "主视觉", kind: "image", width: 2048, height: 2048 }],
    skills: [],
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

check("系统提示：技能包规范作为硬约束注入，并带上最近对话", () => {
  const skill = registry.getSkill("taobao-main-image")!;
  const base = composeSkillPrompt(skill, { promo_text: "双11 全场5折" }, "做个主图");
  const prompt = buildSystemPrompt({
    nodes: [{ id: "n1", title: "产品图", kind: "image", width: 2048, height: 2048 }],
    skills: [skill],
    skillBasePrompt: base,
    history: [{ role: "user", text: "上一张太亮了" }],
    effort: "medium",
    imageModelId: null,
  });
  assert.ok(prompt.includes("技能包规范"));
  assert.ok(prompt.includes("商品真值"));
  // 明确告诉模型：规范是约束清单，不要把条文抄进 action.prompt
  assert.ok(prompt.includes("不要把"));
  assert.ok(prompt.includes("双11 全场5折"));
  assert.ok(prompt.includes("最近对话"));
  assert.ok(prompt.includes("上一张太亮了"));
  assert.ok(prompt.includes("就地改图"));
  assert.ok(prompt.includes("纯文本回答"));
  assert.ok(prompt.includes("只允许使用一个技能包"));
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
    { mentioned: new Set(), skills: [skill], userText: "做个主图", skillValues: { promo_text: "可可夹心饼干" } },
  );
  assert.ok(parsed);
  assert.equal(parsed.actions.length, 1, "技能包只能出一个动作");
  assert.equal(parsed.actions[0]!.params.count, 1, "技能包默认一次一张");
  assert.ok(parsed.notes.some((n) => n.includes("一次只出一张图")));
});

check("方案确认：选定的方向接在规范后面（规范在前，方向在后）", () => {
  const base = "【技能包：电商主图】\n## 一、交付物";
  const merged = appendDirection(base, "方向A·暖木午后茶歇 —— 暖木桌面");
  assert.ok(merged.indexOf("交付物") < merged.indexOf("选定的视觉方向"));
  assert.ok(merged.includes("暖木桌面"));
  // 没有方向时原样返回（不能凭空加一段空标题）
  assert.equal(appendDirection(base), base);
  assert.equal(appendDirection(base, "   "), base);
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

/* ---------------- 技能包：声明 ↔ YAML ---------------- */

check("技能包：归一化补齐缺省字段", () => {
  const spec = normalizeSkillSpec({ id: "s1", name: "技能" });
  assert.ok(spec);
  assert.equal(spec.category, "自定义");
  assert.deepEqual(spec.slots, []);
  assert.deepEqual(spec.negative, []);
  assert.equal(spec.trigger?.length, 0);
});

check("技能包：缺 id 或 name 时丢弃（宁可少一个也不要半个）", () => {
  assert.equal(normalizeSkillSpec({ name: "只有名字" }), null);
  assert.equal(normalizeSkillSpec({ id: "only-id" }), null);
  assert.equal(normalizeSkillSpec(null), null);
  assert.equal(normalizeSkillSpec([]), null);
});

check("技能包：slots 里缺 id 的条目被丢掉，其余字段保留", () => {
  const spec = normalizeSkillSpec({
    id: "s1",
    name: "技能",
    slots: [
      { id: "brief", label: "需求", type: "longtext", required: true },
      { label: "没有 id", type: "text" },
    ],
  });
  assert.ok(spec);
  assert.equal(spec.slots.length, 1);
  assert.equal(spec.slots[0]!.id, "brief");
  assert.equal(spec.slots[0]!.required, true);
});

check("技能包：生成的 YAML 能被归一化回来（往返一致）", () => {
  const spec = {
    ...emptySkill("my-skill", "我的技能包"),
    category: "营销素材",
    description: "含: 冒号 与 # 井号",
    negative: ["文字压主体"],
    slots: [
      {
        id: "brief",
        label: "需求",
        type: "longtext" as const,
        required: true,
        placeholder: "例如：春季新品",
      },
      {
        id: "sizes",
        label: "尺寸",
        type: "multiselect" as const,
        required: true,
        options: [
          { label: "1:1", value: "1:1" },
          { label: "9:16", value: "9:16" },
        ],
        default: ["1:1"],
      },
    ],
  };
  const yaml = toSkillYaml(spec);
  assert.ok(yaml.includes('description: "含: 冒号 与 # 井号"'), yaml);

  // 用最朴素的 YAML 子集解析器验证结构（Rust 侧用 serde_yaml，这里只查关键行）
  assert.ok(yaml.includes("id: my-skill"));
  assert.ok(yaml.includes("negative:"));
  assert.ok(!yaml.includes("pipeline:"));
  assert.ok(!yaml.includes("approvalGates:"));
  assert.ok(!yaml.includes("askWhen:"));
  assert.ok(yaml.includes("    options:"));
  assert.ok(yaml.includes("      - label: 1:1") || yaml.includes('      - label: "1:1"'));
  assert.ok(yaml.includes("    default: [1:1]") || yaml.includes('    default: ["1:1"]'));
});

check("技能包规范：六段写死色号 / 像素，占位符按槽位替换，负面清单单独成段", () => {
  const skill = registry.getSkill("taobao-main-image")!;
  const text = composeSkillPrompt(
    skill,
    { promo_text: "双11 全场5折", brand_color: "#123456" },
    "做个主图",
  );
  assert.ok(text.includes("#123456"), "品牌主色应替换掉占位符");
  assert.ok(!text.includes("{{brand_color}}"));
  assert.ok(text.includes("双11 全场5折"));
  assert.ok(text.includes("2048×2048"));
  assert.ok(text.includes("【绝对不要】"));
  assert.ok(text.includes("逐字照抄"));
  assert.ok(text.includes("安全边距"));
});

check("技能包表单：@ 的节点按顺序填进图片槽，必填缺项能数出来", () => {
  const skill = registry.getSkill("taobao-main-image")!;
  const values = defaultSlotValues(skill, ["a", "b"]);
  assert.deepEqual(values.product_images, ["a", "b"]);
  // sizes 是单选（select）：默认值规范成一个字符串；多选才留数组
  assert.equal(values.sizes, "1:1");
  assert.equal(values.promo_text, null);
  const missing = missingRequiredSlots(skill, values).map((s) => s.id);
  assert.deepEqual(missing, ["promo_text"]);
});

check("技能包：模型槽位不再参与表单 / 必填 / 提示词基底（改用对话左下角设置）", () => {
  const skill = {
    ...emptySkill("legacy-skill", "老技能"),
    promptSpec: "## 一、场景\n- 极简留白",
    slots: [
      { id: "model", label: "模型", type: "model" as const, required: true },
      { id: "brief", label: "简报", type: "text" as const, required: true },
    ],
  };
  // 必填缺失只报 brief，模型槽不算
  const missing = missingRequiredSlots(skill, {}).map((s) => s.id);
  assert.deepEqual(missing, ["brief"]);
  // defaultSlotValues 不再给模型槽塞 "auto"
  assert.equal(defaultSlotValues(skill, []).model, undefined);
  // 拼提示词时不把模型塞进「本次输入」
  const text = composeSkillPrompt(skill, { model: "gpt-image-2.5", brief: "极简海报" }, "");
  assert.ok(text.includes("极简海报"));
  assert.ok(!text.includes("gpt-image-2.5"));
});

check("技能包：图片槽可以留空，留空时提示走文生图", () => {
  const skill = {
    ...emptySkill("no-image-skill", "无图技能"),
    promptSpec: "## 一、场景\n- 纯白背景",
    slots: [
      { id: "product_images", label: "产品图", type: "images" as const, required: true },
      { id: "brief", label: "简报", type: "text" as const, required: true },
    ],
  };
  // 图片槽 required 也不算缺项（不上传就文生图）
  assert.deepEqual(missingRequiredSlots(skill, { brief: "火锅丸主图" }).map((s) => s.id), []);
  const text = composeSkillPrompt(skill, { brief: "火锅丸主图" }, "");
  assert.ok(text.includes("没有提供图片"));
  assert.ok(text.includes("generate"), text);
  // 给了图就不加这段
  assert.ok(!composeSkillPrompt(skill, { brief: "x", product_images: ["node-1"] }, "").includes("没有提供图片"));
  // 单选默认写成数组时取第一个（否则按钮组一个都不亮）
  const one = defaultSlotValues(
    { ...skill, slots: [{ id: "size", label: "尺寸", type: "select" as const, required: true, options: [{ label: "1:1", value: "1:1" }], default: ["1:1"] }] },
    [],
  );
  assert.equal(one.size, "1:1");
});

check("技能包参数：sizes 槽位落到 size 参数，模型给过就不覆盖", () => {
  const skill = registry.getSkill("taobao-main-image")!;
  const params = applySkillParams(skill, {}, { sizes: ["3:4"] });
  assert.equal(params.size, "3:4");
  const kept = applySkillParams(skill, { size: "16:9" }, { sizes: ["3:4"] });
  assert.equal(kept.size, "16:9");
});

check("技能包 YAML：触发词 / 提示词规范（块标量）/ 负面清单都能往返", () => {
  const spec = {
    ...emptySkill("x-skill", "X"),
    promptSpec: "## 一、尺寸\n- 1080×1440\n\n## 二、场景\n- 柔光",
    trigger: ["主图", "banner"],
    negative: ["不要真人"],
  };
  const yaml = toSkillYaml(spec);
  assert.ok(yaml.includes("promptSpec: |"), yaml);
  assert.ok(yaml.includes("  ## 一、尺寸"), yaml);
  assert.ok(yaml.includes("trigger:"), yaml);
  assert.ok(yaml.includes("  - banner"), yaml);
  assert.ok(yaml.includes("negative:"), yaml);
  assert.ok(yaml.includes("  - 不要真人"), yaml);
});

check("技能包：id 校验与建议", () => {
  assert.equal(isValidSkillId("my-skill"), true);
  assert.equal(isValidSkillId("My-Skill"), false);
  assert.equal(isValidSkillId("../x"), false);
  assert.match(suggestSkillId("电商主图"), /^skill-[a-z0-9]+$/);
  assert.equal(suggestSkillId("  Poster Kit  "), "poster-kit");
  assert.match(suggestSkillId(""), /^skill-[a-z0-9]+$/);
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

// —— 技能包访谈（2026-12-11 用逐题提问取代结构化表单）——
{
  const skill = registry.getSkill("brand-identity-board")!;
  // 默认值里没填的槽位是 null，不能被当成「已经填好了」
  const base = defaultSlotValues(skill, [], {}, { replaceImages: false });

  check("访谈：必填槽位为空（值是 null）也要出题，一题一槽", () => {
    const qs = fallbackSlotQuestions(skill, base, 3);
    assert.strictEqual(qs.length, 2);
    assert.deepStrictEqual(
      qs.map((q) => q.slotId),
      ["brand_name", "industry"],
    );
    for (const q of qs) {
      assert.ok(q.label, "题目要有槽位标签");
      assert.ok(q.question.trim().length > 0, "题目要有问句");
    }
  });

  check("访谈：已填的槽位不再问，空白字符串仍算没填", () => {
    const left = fallbackSlotQuestions(skill, { ...base, brand_name: "山野茶事", industry: "   " }, 3);
    assert.strictEqual(left.length, 1);
    assert.strictEqual(left[0].slotId, "industry");
  });

  check("访谈：解析模型返回的题目，丢掉图片槽与不存在的槽位", () => {
    const parsed = parseSlotQuestions(
      '```json\n{"questions":[{"slotId":"brand_name","question":"品牌叫什么？","options":["山野茶事","青柚"]},{"slotId":"product_images","question":"要图"}]}\n```',
      skill,
    );
    assert.strictEqual(parsed.length, 1);
    assert.strictEqual(parsed[0].slotId, "brand_name");
    assert.strictEqual(parsed[0].options?.length, 2);
  });
}

check("技能包图片槽：@ 了图就补进槽，规范里不再写「本次没有提供图片」", () => {
  const skill = registry.getSkill("taobao-main-image")!;
  // 调用方没填图片槽（追问 / 直接 @ 图都可能）→ defaultSlotValues 按节点补
  const filled = defaultSlotValues(skill, ["n1"], {});
  const imageSlot = skill.slots.find((s) => s.type === "images" || s.type === "image")!;
  const value = filled[imageSlot.id];
  assert.ok(Array.isArray(value) ? value.includes("n1") : value === "n1");

  const withImage = composeSkillPrompt(skill, filled, "做个主图");
  assert.ok(!withImage.includes("本次没有提供图片"));
  const withoutImage = composeSkillPrompt(skill, defaultSlotValues(skill, [], {}), "做个主图");
  assert.ok(withoutImage.includes("本次没有提供图片"));
});

check("规范说明书不直接进图像提示词：specToPrompt 去段名 / 文字锁补缺失文案", () => {
  const skill = registry.getSkill("taobao-main-image")!;
  const base = composeSkillPrompt(skill, { promo_text: "涮锅食材 一站齐" }, "做个主图");
  const spec = specToPrompt(base);
  assert.ok(!spec.includes("## "), "不能带 markdown 段名");
  assert.ok(!spec.includes("【执行要求】"));
  assert.ok(!spec.includes("【绝对不要】"));
  assert.ok(spec.includes("涮锅食材 一站齐"));

  const locked = appendTextLock("暖木桌面上的一盘丸子，柔光侧逆光", skill, {
    promo_text: "涮锅食材 一站齐",
  });
  assert.ok(locked.includes("画面文字（逐字渲染"));
  assert.ok(locked.includes("涮锅食材 一站齐"));
  assert.equal(appendTextLock(locked, skill, { promo_text: "涮锅食材 一站齐" }), locked, "已有的不重复补");
});

console.log(results.join("\n"));
console.log(`\n${results.length - failed} 项通过 / ${failed} 项失败`);
if (failed > 0) process.exitCode = 1;
