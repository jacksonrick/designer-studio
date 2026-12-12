/**
 * 极简 YAML 解析（只覆盖 `skill.yaml` 用到的子集）。
 *
 * 为什么不用 `js-yaml`：技能包声明在**前端启动时**就要读（内置包随仓库放在 `skills/`），
 * 多一个运行时依赖只为解析自己写的固定格式不值得。这里支持：
 * - 映射 / 序列（按缩进嵌套）、`- key: value` 形式的对象序列项
 * - 块标量 `|` `|-` `|+` `>`（技能包的规范正文都是块标量）
 * - 行内标量：单双引号字符串、数字、true/false/null、`[a, b, c]`
 * - 整行与行尾 `#` 注释（引号内的 `#` 不算注释）
 *
 * **不支持**锚点 / 引用 / 多文档 / 复杂行内结构 —— 遇到也不报错，按普通字符串处理。
 * Rust 侧（用户技能包）走 `serde_yaml`，这里是它在前端的等价物，两边只共享字段名。
 */

type YValue = string | number | boolean | null | YValue[] | { [key: string]: YValue };

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function isIgnorable(line: string): boolean {
  const t = line.trim();
  return t === "" || t.startsWith("#");
}

/** 去掉行尾注释：只在引号外、且 `#` 前是空白时才算注释 */
function stripComment(text: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]!))) return text.slice(0, i);
  }
  return text;
}

function splitInline(text: string): string[] {
  const parts: string[] = [];
  let quote: '"' | "'" | null = null;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p !== "");
}

/** 找到第一个「引号外」的 `: ` 或行尾 `:`，用于拆 key / value */
function splitKey(text: string): { key: string; rest: string } | null {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ":") {
      const next = text[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        return { key: text.slice(0, i).trim(), rest: text.slice(i + 1).trim() };
      }
    }
  }
  return null;
}

function parseScalar(raw: string): YValue {
  const s = raw.trim();
  if (s === "") return null;
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s
      .slice(1, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    return splitInline(s.slice(1, -1)).map((item) => parseScalar(item));
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const obj: { [key: string]: YValue } = {};
    for (const part of splitInline(s.slice(1, -1))) {
      const kv = splitKey(part);
      if (!kv) continue;
      obj[kv.key] = parseScalar(kv.rest);
    }
    return obj;
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d+\.\d+$/.test(s)) return Number(s);
  return s;
}

export function parseYaml(source: string): YValue {
  const rawLines = source.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/\s+$/, ""));
  // 块标量（`|`）里的内容是正文：`## 一、…` 这种以 # 开头的标题**不是注释**，
  // 所以块标量读原文行，只有普通行才剥行尾注释。
  const lines = rawLines.map((l) => stripComment(l));
  let i = 0;

  const nextSignificant = (): number => {
    while (i < lines.length && isIgnorable(lines[i]!)) i += 1;
    return i < lines.length ? indentOf(lines[i]!) : -1;
  };

  /** 块标量：`|` / `|-` / `|+` / `>`；缩进由第一行内容决定 */
  const readBlockScalar = (parentIndent: number, folded: boolean): string => {
    const buf: string[] = [];
    let blockIndent = -1;
    while (i < lines.length) {
      const line = rawLines[i]!;
      if (line.trim() === "") {
        buf.push("");
        i += 1;
        continue;
      }
      const ind = indentOf(line);
      if (ind <= parentIndent) break;
      if (blockIndent < 0) blockIndent = ind;
      buf.push(line.slice(Math.min(blockIndent, ind)));
      i += 1;
    }
    // 结尾空行去掉（`|` 默认 clip）
    while (buf.length > 0 && buf[buf.length - 1]!.trim() === "") buf.pop();
    return folded ? buf.join(" ").replace(/\s+/g, " ").trim() : buf.join("\n");
  };

  const parseSeq = (indent: number): YValue[] => {
    const out: YValue[] = [];
    for (;;) {
      const ind = nextSignificant();
      if (ind !== indent) break;
      const line = lines[i]!;
      const trimmed = line.trimStart();
      if (!trimmed.startsWith("-")) break;
      const rest = trimmed.slice(1).trim();
      if (rest === "") {
        i += 1;
        const childIndent = nextSignificant();
        out.push(childIndent > indent ? parseBlock(childIndent) : null);
        continue;
      }
      // `- { label: 1:1, value: "1:1" }` 这类行内结构直接当标量解析
      if (rest.startsWith("{") || rest.startsWith("[")) {
        out.push(parseScalar(rest));
        i += 1;
        continue;
      }
      const kv = splitKey(rest);
      if (kv) {
        // `- key: value`：这一项是对象，后续同层级的 key 继续并进同一个对象
        i += 1;
        const obj: { [key: string]: YValue } = {};
        if (kv.rest === "" || kv.rest === "|" || kv.rest.startsWith("|") || kv.rest.startsWith(">")) {
          if (kv.rest.startsWith("|") || kv.rest.startsWith(">")) {
            obj[kv.key] = readBlockScalar(indent, kv.rest.startsWith(">"));
          } else {
            const childIndent = nextSignificant();
            obj[kv.key] = childIndent > indent ? parseBlock(childIndent) : null;
          }
        } else {
          obj[kv.key] = parseScalar(kv.rest);
        }
        // 序列项内的其余字段：缩进 > 当前序列缩进
        for (;;) {
          const subIndent = nextSignificant();
          if (subIndent <= indent) break;
          const sub = lines[i]!;
          if (sub.trimStart().startsWith("-")) break;
          const subKv = splitKey(sub.trimStart());
          if (!subKv) break;
          i += 1;
          if (subKv.rest.startsWith("|") || subKv.rest.startsWith(">")) {
            obj[subKv.key] = readBlockScalar(subIndent, subKv.rest.startsWith(">"));
          } else if (subKv.rest === "") {
            const childIndent = nextSignificant();
            obj[subKv.key] = childIndent > subIndent ? parseBlock(childIndent) : null;
          } else {
            obj[subKv.key] = parseScalar(subKv.rest);
          }
        }
        out.push(obj);
        continue;
      }
      out.push(parseScalar(rest));
      i += 1;
    }
    return out;
  };

  const parseMap = (indent: number): { [key: string]: YValue } => {
    const out: { [key: string]: YValue } = {};
    for (;;) {
      const ind = nextSignificant();
      if (ind !== indent) break;
      const line = lines[i]!;
      const trimmed = line.trimStart();
      if (trimmed.startsWith("-")) break;
      const kv = splitKey(trimmed);
      if (!kv) {
        // 不是 key-value：跳过，别让整份文件解析失败
        i += 1;
        continue;
      }
      i += 1;
      if (kv.rest.startsWith("|") || kv.rest.startsWith(">")) {
        out[kv.key] = readBlockScalar(indent, kv.rest.startsWith(">"));
      } else if (kv.rest === "") {
        const childIndent = nextSignificant();
        out[kv.key] = childIndent > indent ? parseBlock(childIndent) : null;
      } else {
        out[kv.key] = parseScalar(kv.rest);
      }
    }
    return out;
  };

  function parseBlock(_indent: number): YValue {
    const ind = nextSignificant();
    if (ind < 0) return null;
    return lines[i]!.trimStart().startsWith("-") ? parseSeq(ind) : parseMap(ind);
  }

  const result = parseBlock(0);
  return result ?? {};
}
