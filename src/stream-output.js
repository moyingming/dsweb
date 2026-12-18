'use strict';

// Project a growing reply into visible prose and complete tool blocks. Ambiguous
// code/JSON/XML tails stay private until their type and boundary are known.
/* 工具围栏的**标签**允许漂移，但正文必须真的是调用 JSON。
 *
 * 实测（2026-10-02，用户两次截图）：长上下文 / 刚压缩过之后，模型会丢掉提示词里
 * 「用 ```tool_call 围栏」的约定，改用它的原生形态 —— 第一次是 ```call，修完又出现 ```calls。
 * 正文都是完全合法的 `{"name":"exec_command","args":{...}}`。旧代码只认
 * tool_call/function_call，于是这一段既不进 calls、也不置 invalidTool，`final` 时
 * **原文照抄进正文**：客户端看到一坨 JSON（前端渲染成灰色建议框，用户以为"调用泄漏了"），
 * 工具一次都没执行，模型于是反复重发同一条命令 —— 用户感受就是"一直中断"。
 *
 * ⚠️ **教训：不要逐个枚举标签拼法。** 第一版列了 call|tool|tool-call|toolcall|function|invoke，
 * 立刻被复数 ```calls 绕过。现在改成识别**标签形状**：允许可选分隔符（-/_/空格）与复数 s，
 * 即 `call(s)` / `tool[_ -]?call(s)` / `function[_ -]?call(s)` / `invoke` / `tool` / `function`。
 *
 * 放宽的边界（刻意的，有测试守着）：
 *   - **无论标签怎么写，正文都必须通过 looksToolJson**（真的是调用 JSON）
 *   - ```text / ```js / ```python / ````markdown 里的示例调用继续是字面量，绝不执行
 *   - `tool_call unexpected` 这种**带多余后缀**的仍判 invalidTool（打回重述），不静默当正文 */
const TOOL_LABEL_SHAPE = '(?:tool|function)[_\\- ]?calls?|invoke|tool|function|calls?|call';
const TOOL_FENCE_SUSPECT = new RegExp('^(?:' + TOOL_LABEL_SHAPE + ')\\b', 'i');
const TOOL_FENCE_EXPLICIT = new RegExp('^(?:' + TOOL_LABEL_SHAPE + ')\\s*$', 'i');
/* 诊断用：这段文本看起来像工具调用但没被解析出来（driver 的重试判据共用它） */
const TOOL_LABEL_FENCE = new RegExp('```\\s*(?:' + TOOL_LABEL_SHAPE + ')\\s*\\n', 'i');
/* 「明确的字面量」标签：绝不参与"语言标签也当调用"那一档（见 strictToolEnvelope 注释） */
const LITERAL_LABELS = /^(?:text|txt|plain|plaintext|markdown|md|mdx|log|output|diff)$/i;

/* ------------------------------------------------------------------ */
/* DSML（DeepSeek 原生调用标记）                                        */
/* ------------------------------------------------------------------ */
/* 2026-10-27 现场：模型吐的是 `<||DSML||calls><||DSML||invoke name="pwsh">…`（网页上渲染成
 * `< | | DSML | | calls>`），而我们只认 `<|DSML|function_calls|invoke>`：
 *   - 竖线只允许 1 个（`\|?`），双竖线直接不匹配；
 *   - 标签词只认 function_calls / invoke，`calls` 不认。
 * 于是整块被当正文输出，用户看到一串 `<||DSML||…>` 的乱码（工具没执行）。
 * 教训同 v1.14：**按形状认标签，别枚举拼法**，并且要容忍空格（渲染层会插空格）。 */
/* 2026-10-27 现场（两次）：
 *   ① `<||DSML||calls>` —— 双 ASCII 竖线 + 标签词是 calls（不是 function_calls/invoke）；
 *   ② `<｜｜DSML｜｜ tool_result>` —— **全角竖线 ｜（U+FF5C）** + 外层标签是 tool_result。
 * 旧实现只认 `<|DSML|function_calls|invoke>`（单 ASCII 竖线 + 那两个词），两次都整块漏成正文，
 * 用户看到的就是"一串乱码标记"（工具没执行）。
 * 所以这里**只按 DSML 这个命名空间认**：`<` + 任意 空白/竖线（含全角） + `DSML` + 任意同款间隔 + 任意标签词。
 *   - 标签词是 calls/call/function_calls/function_call/invoke → 当调用块解析；
 *   - 其它标签（tool_result 等）→ 一律当标记**丢掉**，绝不显示给用户；
 *   - 认到标记但一个 invoke 都解析不出来（且已是终态）→ invalidTool，交给"打回重述"。 */
const DSML_SEP = '[\\s|｜]+';
const DSML_TAG_RE = new RegExp('^<\\/?' + DSML_SEP + 'DSML' + DSML_SEP + '([\\w-]*)', 'i');
const DSML_CALL_WORD = /^(?:calls?|function_calls?|invoke)$/i;
function dsmlCloseRe(tag) {
  return new RegExp('<\\/' + DSML_SEP + 'DSML' + DSML_SEP + String(tag).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s|｜]*>', 'i');
}
/* 把一段 DSML 转成 {name, args}；解析不出来返回 null（调用方交给 repair 打回重述）。 */
function parseDsmlBlock(block) {
  const text = String(block || '');
  const inv = new RegExp('<' + DSML_SEP + 'DSML' + DSML_SEP + 'invoke[^>]*\\bname\\s*=\\s*"([^"]+)"', 'i').exec(text);
  if (!inv) return null;
  const args = {};
  const paramRe = new RegExp('<' + DSML_SEP + 'DSML' + DSML_SEP + 'parameter[^>]*\\bname\\s*=\\s*"([^"]+)"([^>]*)>([\\s\\S]*?)<\\/' + DSML_SEP + 'DSML' + DSML_SEP + 'parameter[\\s|｜]*>', 'gi');
  let m;
  while ((m = paramRe.exec(text))) {
    const key = m[1];
    const attrs = m[2] || '';
    const raw = m[3];
    if (/string\s*=\s*"true"/i.test(attrs)) { args[key] = raw; continue; }
    /* string="false" 表示原始类型：数字/布尔/对象都要还原，否则校验会认为参数类型不对 */
    try { args[key] = JSON.parse(raw); } catch { args[key] = raw; }
  }
  return { name: inv[1], args };
}

/* 语言标签的围栏里也可能装的是**真正的调用**（模型把调用写成 ```powershell / ```bash / ```json）。
 * 2026-10-25 现场：长会话（msgs=772）里模型把 `{"name":"pwsh","args":{…}}` 写成 ```powershell，
 * 旧逻辑只认"工具形状标签"或"空/json 标签" → 整段当正文交给客户端，
 * DSH 渲染成一个带运行按钮的"代码块"，工具一次都没执行。
 *
 * 判据必须**严格 + 白名单**，否则会误伤文档示例：
 *   - JSON 解析成功且是对象（或 {tool_calls:[...]} / {tool_call:{...}} 包裹，递归最多 3 层）
 *   - 键只允许 name|tool|function 与 args|arguments|parameters|input
 *   - name 必须是**本次请求提供的工具名**之一（toolNames 未传/为空 → 一律不收）
 *   - args 必须是对象，或能 parse 成对象的字符串
 * 这样 ```bash {"name":"rm","args":{…}} 这种文档示例仍然是字面量。
 * ⚠️ `text|txt|plain|markdown|md|log|output` 这些**明确的"字面量"标签**一律不参与这一档：
 *   它们几乎只用于"贴一段示例/输出"，即使里面恰好是合法工具名也不执行。 */
function strictToolEnvelope(body, toolNames, depth = 0) {
  if (!Array.isArray(toolNames) || !toolNames.length || depth > 3) return false;
  const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  let node;
  try { node = JSON.parse(String(body || '').trim()); } catch { return false; }
  if (!isObject(node)) return false;
  if (Array.isArray(node.tool_calls)) {
    if (!node.tool_calls.length) return false;
    const keys = Object.keys(node);
    if (keys.some((k) => k !== 'tool_calls')) return false;
    return node.tool_calls.every((n) => strictToolEnvelope(JSON.stringify(n), toolNames, depth + 1));
  }
  if (isObject(node.tool_call)) {
    const keys = Object.keys(node);
    if (keys.some((k) => k !== 'tool_call')) return false;
    return strictToolEnvelope(JSON.stringify(node.tool_call), toolNames, depth + 1);
  }
  const allowed = new Set(['name', 'tool', 'function', 'args', 'arguments', 'parameters', 'input']);
  if (Object.keys(node).some((k) => !allowed.has(k))) return false;
  const fn = isObject(node.function) ? node.function : null;
  const name = node.name ?? node.tool ?? (fn ? fn.name : undefined);
  if (typeof name !== 'string' || !toolNames.includes(name)) return false;
  const raw = node.args ?? node.arguments ?? node.parameters ?? node.input ?? (fn ? fn.arguments : undefined);
  if (isObject(raw)) return true;
  if (typeof raw === 'string') {
    try { return isObject(JSON.parse(raw)); } catch { return false; }
  }
  return false;
}

function splitReply(raw, final = false, toolsEnabled = true, toolNames) {
  const s = String(raw || '');
  const looksToolJson = (body) => /["']tool_calls?["']\s*:/.test(body) ||
    (/["'](?:name|tool|function)["']\s*:/.test(body) && /["'](?:args|arguments|parameters|input)["']\s*:/.test(body));
  const calls = [];
  let text = '', i = 0, pending = false, hasToolMarker = false, invalidTool = false, dsSeen = false;
  while (i < s.length) {
    const opening = s.slice(i).match(/^(`{3,}|~{3,})([^\n]*)/);
    if (opening && /^ {0,3}$/.test(s.slice(s.lastIndexOf('\n', i - 1) + 1, i))) {
      const fence = opening[1], lang = opening[2].trim();
      const normalizedLabel = lang.replace(/["'>\s]+$/, '');
      const suspect = toolsEnabled && TOOL_FENCE_SUSPECT.test(normalizedLabel);
      const explicit = suspect && TOOL_FENCE_EXPLICIT.test(normalizedLabel);
      const nl = s.indexOf('\n', i + fence.length);
      if (nl < 0) { hasToolMarker ||= suspect; pending = true; break; }
      const closing = new RegExp('^ {0,3}' + fence[0] + '{' + fence.length + ',}[ \\t]*\\r?$', 'gm');
      closing.lastIndex = nl + 1;
      const match = closing.exec(s);
      const end = match ? match.index : -1;
      if (end < 0) { hasToolMarker ||= suspect; pending = true; break; }
      const body = s.slice(nl + 1, end);
      /* ● 正式工具围栏或带后缀的可疑围栏交给校验层；通用别名须有 JSON 正文。
       * ● 次选：标签是空的或 json → 必须正文确实像调用 JSON 才算
       * ● 第三档：**语言标签**（powershell/bash/…）但正文是严格信封且工具名在白名单里 → 也当调用
       * ● 其余（text/js/python/markdown… 且不符上一条）→ 一律字面量，绝不执行 */
      const labeledTool = suspect && (!explicit || /^tool_call$/i.test(normalizedLabel) || /^\s*[{[]/.test(body));
      const languageLabel = !suspect && !(!lang || /^json$/i.test(lang));
      const strictMatch = languageLabel && !LITERAL_LABELS.test(lang) && strictToolEnvelope(body, toolNames);
      const isTool = toolsEnabled && (labeledTool ||
        ((!lang || /^json$/i.test(lang)) && looksToolJson(body)) ||
        strictMatch);
      if (isTool) {
        hasToolMarker = true;
        invalidTool ||= suspect && !explicit;
        /* 诊断：标签拼法漂移时留一行日志（正常约定是 tool_call）。
         * 下次再出现这类问题，直接 grep 「围栏标签漂移」即可，不用靠截图猜。 */
        if (typeof log === 'function' && lang && !/^tool_call$/i.test(lang)) {
          try {
            log(strictMatch ? '工具围栏语言标签漂移：#' : '工具围栏标签漂移：#', JSON.stringify(lang));
          } catch (e) { /* 日志失败不影响解析 */ }
        }
        // Canonicalize the envelope only; preserve the JSON bytes for validation.
        calls.push('```tool_call\n' + body + '```');
      }
      else if (!final) { pending = true; break; }
      else text += s.slice(i, end + match[0].length);
      i = end + match[0].length;
      continue;
    }
    // Inline code and outer example fences are literal documentation, not calls.
    if (s[i] === '`') {
      const ticks = s.slice(i).match(/^`+/)[0];
      const end = s.indexOf(ticks, i + ticks.length);
      if (end < 0) {
        if (!final) { pending = true; break; }
        text += s.slice(i); break;
      }
      text += s.slice(i, end + ticks.length); i = end + ticks.length; continue;
    }
    if (toolsEnabled && s[i] === '<') {
      const rest = s.slice(i);
      const open = rest.match(/^<(tool_call|function_call)\b[^>]*>/i);
      const dsTag = rest.match(DSML_TAG_RE);
      if (open || dsTag) {
        hasToolMarker = true;
        if (open) {
          const close = new RegExp('</' + open[1] + '\\s*>', 'i');
          const tail = rest.slice(open[0].length);
          const m = close.exec(tail);
          if (!m) { pending = true; break; }
          const length = open[0].length + m.index + m[0].length;
          calls.push(rest.slice(0, length));
          i += length; continue;
        }
        /* DSML 命名空间：按标签词分流 */
        const word = (dsTag[1] || '').trim();
        const headEnd = rest.indexOf('>');
        if (headEnd < 0) { pending = true; break; }
        dsSeen = true;
        if (DSML_CALL_WORD.test(word)) {
          const close = dsmlCloseRe(word);
          const tail = rest.slice(headEnd + 1);
          const m = close.exec(tail);
          if (!m) { pending = true; break; }
          const length = headEnd + 1 + m.index + m[0].length;
          const parsed = parseDsmlBlock(rest.slice(0, length));
          if (parsed) calls.push('```tool_call\n' + JSON.stringify(parsed) + '\n```');
          else invalidTool = true;
          i += length; continue;
        }
        /* 其它 DSML 标记（tool_result / parameter 残留 / 闭合标签…）→ 直接丢掉，绝不能显示给用户 */
        const close = dsmlCloseRe(word || '');
        const tailSelf = rest.slice(headEnd + 1);
        const m2 = word ? close.exec(tailSelf) : null;
        i += m2 ? headEnd + 1 + m2.index + m2[0].length : headEnd + 1;
        continue;
      }
      if (/^<[\s|｜]*(?:tool_call|function_call|DSML)/i.test(rest) && !rest.includes('>')) {
        hasToolMarker = true; pending = true; break;
      }
      if (!final && !rest.includes('>')) { pending = true; break; }
    }
    if (toolsEnabled && (s[i] === '{' || s[i] === '[')) {
      let end = i, depth = 0, quoted = false, escape = false;
      for (; end < s.length; end++) {
        const c = s[end];
        if (quoted) {
          if (escape) escape = false;
          else if (c === '\\') escape = true;
          else if (c === '"') quoted = false;
        } else if (c === '"') quoted = true;
        else if (c === '{' || c === '[') depth++;
        else if ((c === '}' || c === ']') && --depth === 0) break;
      }
      if (end >= s.length) {
        if (!final || /["'](?:name|tool|function|args|arguments)["']\s*:/.test(s.slice(i))) {
          hasToolMarker ||= looksToolJson(s.slice(i)); pending = true; break;
        }
      } else {
        const body = s.slice(i, end + 1);
        if (looksToolJson(body)) { hasToolMarker = true; calls.push(body); }
        else text += body;
        i = end + 1; continue;
      }
    }
    // Do not leak a split opening fence.
    if (!final && /^`{1,2}$/.test(s.slice(i))) { pending = true; break; }
    text += s[i++];
  }
  /* 终态且只看到 DSML 标记、一个 invoke 都没解析出来 → 置 invalidTool，
   * 让 driver 的"打回重述"去要求模型重新输出；这样既不显示标记、也不静默丢一轮。 */
  if (final && dsSeen && !calls.length) invalidTool = true;
  return { text: text.replace(/\n{3,}/g, '\n\n').trim(), calls, pending, hasToolMarker, invalidTool };
}

// Stream transport deliberately does not use the legacy guessing/JSON-repair
// parser. Every envelope from splitReply is validated as a whole before delivery.
/* ---------- 工具调用容错（2026-10-30） ----------
 * 现场：Claude Code 一轮带 116 个工具，网页版模型经常把工具名写成大小写不同、
 * 带 mcp 前缀、或参数键名/类型不对（queries 给成字符串、file_path 写成 path），
 * 校验器一律硬失败 → 打回重述 → 用户看到"简单命令也要重试几次"。
 *
 * 这里在**不放松语义**的前提下做三件事：
 *   ① 名字解析：精确 → 忽略大小写 → 取最后一段（mcp__server__read）→ 去分隔符 → 唯一后缀；
 *   ② 参数键纠偏：归一化后同名（filePath ↔ file_path）+ 常见别名（path/cmd/regex/text）；
 *   ③ 类型纠偏：array←字符串、number←数字字符串、boolean←"true"/"false"、string←数字。
 * 叫不出来的名字、仍缺必填、参数不是对象 → 照旧失败（不掩盖真错）。
 */
function normalizeToolName(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function resolveToolSpec(name, specs) {
  if (typeof name !== 'string' || !name.trim()) return null;
  const raw = name.trim();
  const exact = specs.find((t) => t.name === raw);
  if (exact) return { spec: exact, via: 'exact' };
  const lower = specs.find((t) => String(t.name).toLowerCase() === raw.toLowerCase());
  if (lower) return { spec: lower, via: 'case' };
  const tail = raw.split(/__|\.|\/|:|\s+/).filter(Boolean).pop();
  if (tail) {
    const byTail = specs.find((t) => String(t.name).toLowerCase() === tail.toLowerCase());
    if (byTail) return { spec: byTail, via: 'tail' };
  }
  const n = normalizeToolName(raw);
  if (n) {
    const byNorm = specs.find((t) => normalizeToolName(t.name) === n);
    if (byNorm) return { spec: byNorm, via: 'norm' };
    const hits = specs.filter((t) => {
      const tn = normalizeToolName(t.name);
      if (!tn || tn === n) return false;
      /* 允许"命名空间前缀"带来的长度差（mcp__filesystem__read 比 read 长很多），
       * 50 字符以内视为同一族；是否采纳还要看是否**唯一**命中。 */
      return (tn.endsWith(n) || n.endsWith(tn)) && Math.abs(tn.length - n.length) <= 50;
    });
    if (hits.length === 1) return { spec: hits[0], via: 'suffix' };
  }
  return null;
}

/* 常见参数别名（键名归一化后仍对不上的兜底；只用于必填字段，且原键不存在时） */
const ARG_ALIASES = {
  filepath: ['path', 'filename', 'file', 'filelocation'],
  path: ['filepath', 'filename'],
  command: ['cmd', 'script'],
  pattern: ['regex', 'query'],
  content: ['text', 'data', 'body'],
  oldstring: ['oldtext', 'search'],
  newstring: ['newtext', 'replace'],
  queries: ['query', 'q', 'search'],
  query: ['queries', 'q'],
  timeout: ['timeoutms', 'timeoutseconds'],
  url: ['link', 'href'],
};

function coerceScalar(value, type) {
  if (type === 'array') {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') {
      const s = value.trim();
      if (s && /[,，\n]/.test(s)) return s.split(/[,，\n]+/).map((x) => x.trim()).filter(Boolean);
      return s ? [s] : [];
    }
    if (value === undefined || value === null) return value;
    return [value];
  }
  if (type === 'number' || type === 'integer') {
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && value.trim() !== '' && !isNaN(Number(value))) return Number(value);
    return value;
  }
  if (type === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      if (/^(true|yes|1)$/i.test(value.trim())) return true;
      if (/^(false|no|0)$/i.test(value.trim())) return false;
    }
    return value;
  }
  if (type === 'string') {
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return value;
  }
  return value;
}

function coerceArgs(args, spec) {
  const props = (spec.parameters && spec.parameters.properties) || {};
  const out = Object.assign({}, args);
  for (const [key, schema] of Object.entries(props)) {
    if (out[key] === undefined) continue;
    out[key] = coerceScalar(out[key], schema && schema.type);
  }
  for (const field of ((spec.parameters && spec.parameters.required) || [])) {
    if (out[field] !== undefined && out[field] !== null) continue;
    const nf = normalizeToolName(field);
    const same = Object.keys(out).find((k) => normalizeToolName(k) === nf);
    if (same) { out[field] = out[same]; delete out[same]; continue; }
    const aliases = ARG_ALIASES[nf] || [];
    const hit = Object.keys(out).find((k) => aliases.includes(normalizeToolName(k)));
    if (hit) { out[field] = out[hit]; delete out[hit]; }
  }
  for (const [key, schema] of Object.entries(props)) {
    if (out[key] === undefined) continue;
    out[key] = coerceScalar(out[key], schema && schema.type);
  }
  return out;
}

function validateToolBlocks(blocks, tools) {
  let repaired = false;
  const result = [];
  const fail = (message) => { throw new Error('INVALID_TOOL_CALL: ' + message); };
  const parse = (text) => { try { return JSON.parse(text); } catch { fail('工具参数 JSON 不完整或无效'); } };
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  const specs = (tools || []).map(t => t.function || t).filter(t => t && t.name);
  function add(node) {
    if (Array.isArray(node)) {
      if (!node.length) fail('工具调用列表为空');
      node.forEach(add); return;
    }
    if (!object(node)) fail('工具调用必须是对象');
    if (Array.isArray(node.tool_calls)) { add(node.tool_calls); return; }
    if (object(node.tool_call)) { add(node.tool_call); return; }
    const name = node.name ?? node.tool ?? node.function?.name;
    const resolved = resolveToolSpec(name, specs);
    if (!resolved) fail('工具名称不在请求提供的工具列表中: ' + String(name));
    const spec = resolved.spec;
    if (/computer|cua|screenshot|screen_capture/i.test(spec.name) && resolved.via !== 'exact') {
      fail('电脑操作工具名必须完全匹配');
    }
    const rawArgs = node.args ?? node.arguments ?? node.parameters ?? node.input ?? node.function?.arguments;
    let args = typeof rawArgs === 'string' ? parse(rawArgs) : rawArgs;
    if (!object(args)) fail('参数必须是对象');
    const original = JSON.stringify(args);
    args = coerceArgs(args, spec);
    repaired ||= name !== spec.name || original !== JSON.stringify(args);
    for (const field of spec.parameters?.required || []) {
      if (args[field] === undefined || args[field] === null) fail('缺少必填参数: ' + field);
    }
    result.push({ name: spec.name, arguments: JSON.stringify(args) });
  }
  for (const block of blocks) {
    const fence = block.match(/^```tool_call\n([\s\S]*)```$/);
    const xml = block.match(/^<(tool_call|function_call)\b[^>]*>([\s\S]*)<\/\1\s*>$/i);
    if (fence || xml) { add(parse((fence ? fence[1] : xml[2]).trim())); continue; }
    if (/^<\|?\s*DSML/.test(block)) {
      const tag = '<\\|?\\s*DSML\\s*\\|?\\s*';
      const end = '<\\/\\|?\\s*DSML\\s*\\|?\\s*';
      let body = block.replace(new RegExp('^' + tag + 'function_calls\\s*>'), '')
        .replace(new RegExp(end + 'function_calls\\s*>$'), '');
      const invoke = new RegExp(tag + 'invoke\\s+name="([^"]+)"\\s*>([\\s\\S]*?)' + end + 'invoke\\s*>', 'g');
      let count = 0;
      body = body.replace(invoke, (_all, name, parameters) => {
        const args = Object.create(null);
        const parameter = new RegExp(tag + 'parameter\\s+name="([^"]+)"(?:\\s+string="(true|false)")?\\s*>([\\s\\S]*?)' + end + 'parameter\\s*>', 'g');
        const rest = parameters.replace(parameter, (_p, key, string, value) => {
          if (Object.hasOwn(args, key)) fail('重复的工具参数');
          args[key] = string === 'false' ? parse(value) : value;
          return '';
        });
        if (rest.trim()) fail('无法解析完整 DSML 参数');
        add({ name, args }); count++; return '';
      });
      if (!count || body.trim()) fail('无法解析完整 DSML 调用');
      continue;
    }
    add(parse(block));
  }
  if (repaired && result.length > 1) fail('批量工具必须完全匹配名称和参数');
  return result;
}

class TextCursor {
  constructor(now = () => Date.now()) { this.sent = ''; this.now = now; this.divergedAt = null; }
  update(text) {
    if (!text.startsWith(this.sent)) {
      // A transient DOM snapshot can temporarily contain only an earlier prefix.
      if (this.sent.startsWith(text)) return '';
      // React can expose a transitional render. Never publish its new suffix;
      // wait briefly for the confirmed source to align again before failing.
      this.divergedAt ??= this.now();
      if (this.now() - this.divergedAt < 1500) return '';
      throw new Error('STREAM_REWRITE: 网页已修改发出的正文，本轮已停止，请重试。');
    }
    this.divergedAt = null;
    const delta = text.slice(this.sent.length);
    this.sent = text;
    return delta;
  }
  finish(text) {
    if (!text.startsWith(this.sent)) throw new Error('STREAM_REWRITE: 最终正文与已发送内容不一致。');
    return this.update(text);
  }
}

// This function runs in the page, with no Node or driver closures.
function pageReply(action, key, prompt) {
  const normalize = (s) => String(s || '').replace(/\s+/g, '');
  // UI status can span text nodes, spans and animation icons. Never apply its
  // text blacklist to an answer body, quotation or code, even for exact matches.
  const UI_NOISE_RE = /^(复制|下载|Copy|Download|Run|Insert|Edit|tool_call|json|已思考.*|正在思考[.…。\s]*|深度思考中[.…。\s]*|思考中[.…。\s]*|Thinking[.…\s]*)$/i;
  const SEARCH_USED_RE = /搜索到\s*\d+\s*个网页|浏览\s*\d+\s*个页面|正在搜索|搜索中|正在浏览/i;
const THINKING_RE = /^(?:(?:正在思考|深度思考中|思考中|Thinking)[.…。]*)+$/i;
  const bodySelector = '.ds-assistant-message-main-content, .ds-markdown, p, blockquote, pre, code, li, table';
  const outsideBody = (node) => !node.closest(bodySelector) && !node.querySelector(bodySelector);
  const thinkingStatus = (node) => {
    if (!THINKING_RE.test(normalize(node.textContent)) || !outsideBody(node)) return false;
    for (let el = node; el; el = el.parentElement) {
      if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
      const css = window.getComputedStyle ? window.getComputedStyle(el) : el.style;
      if (css?.display === 'none' || css?.visibility === 'hidden' || css?.opacity === '0') return false;
    }
    return true;
  };
  const hasThinkingStatus = (node) => [node, ...node.querySelectorAll('*')].some(thinkingStatus);
  function roots() {
    const virtual = Array.from(document.querySelectorAll('.ds-virtual-list-visible-items'))
      .flatMap((el) => Array.from(el.children))
      // Sidebar chat titles use the same virtual-list classes as messages.
      .filter((el) => el.hasAttribute('data-virtual-list-item-key') || el.hasAttribute('data-message-id') ||
        el.hasAttribute('data-id') || el.matches('[data-role="assistant"], [data-role="user"], .ds-message') ||
        !!el.querySelector('.ds-message, .ds-assistant-message-main-content, .ds-markdown'));
    if (virtual.length) return virtual;
    const selectors = ['[data-role="assistant"], [data-role="user"]', '.ds-message',
      '.ds-assistant-message-main-content', '[class*="assistant-message-main"]', '.ds-markdown'];
    for (const selector of selectors) {
      const found = Array.from(document.querySelectorAll(selector));
      if (found.length) return found;
    }
    return [];
  }
  const list = roots();
  const idOf = (el) => el.getAttribute('data-message-id') || el.getAttribute('data-virtual-list-item-key') || el.getAttribute('data-id') || el.id || '';
  if (action === 'begin') {
    window.__dswebReply = { key, prompt: normalize(prompt), oldNodes: new WeakSet(list),
      oldTexts: new Set(list.map((el) => normalize(el.textContent))),
      oldIds: new Set(list.map(idOf).filter(Boolean)), root: null, rootId: '', source: '' };
    return { text: '', ready: false };
  }
  const st = window.__dswebReply;
  if (!st || st.key !== key) throw new Error('STREAM_PAGE_LOST: 回复页面状态已丢失');
  const isUser = (el) => {
    const role = el.getAttribute('data-role') || el.getAttribute('data-message-role') || '';
    const cls = String(el.className || '');
    const t = normalize(el.textContent);
    return role === 'user' || /(?:^|[ _-])user(?:[ _-]|$)/i.test(cls) ||
      (el.hasAttribute('data-virtual-list-item-key') && !el.querySelector('.ds-markdown, .ds-assistant-message-main-content') && role !== 'assistant' && !hasThinkingStatus(el)) ||
      !!el.querySelector('textarea, [contenteditable="true"]') ||
      /^(\[用户\]|\[工具结果\]|\[系统指令\])/.test(t) ||
      (!!t && (t === st.prompt || (t.length > 40 && st.prompt.startsWith(t)) ||
        (st.prompt.length > 80 && t.startsWith(st.prompt.slice(0, 80))) ||
        (st.prompt.length > 40 && t.startsWith(st.prompt))));
  };
  if (action === 'resume') {
    const users = list.filter(isUser);
    const last = users.at(-1);
    return !!last && (st.userId ? idOf(last) === st.userId : last === st.userNode) &&
      normalize(last.textContent).includes(normalize(prompt).slice(0, 60));
  }
  if (action === 'registered') {
    const head = normalize(prompt).slice(0, 60);
    const user = head && list.find((el) => isUser(el) && !st.oldNodes.has(el) && !st.oldIds.has(idOf(el)) &&
      (idOf(el) || !st.oldTexts.has(normalize(el.textContent))) && normalize(el.textContent).includes(head));
    if (user) { st.userNode = user; st.userId = idOf(user); }
    return !!user;
  }
  let root = st.root && list.includes(st.root) ? st.root : null;
  if (!root && st.rootId) root = list.find((el) => idOf(el) === st.rootId) || null;
  if (!root && !st.rootId) {
    root = list.slice().reverse().find((el) => !isUser(el) && !st.oldNodes.has(el) &&
      !st.oldIds.has(idOf(el)) && (idOf(el) || !st.oldTexts.has(normalize(el.textContent)))) || null;
  }
  if (!root || isUser(root)) return { text: '', ready: false };
  st.root = root; st.rootId = idOf(root);
  const thinking = hasThinkingStatus(root);
  /* 本轮是否用过「联网搜索」：网页版把搜索/浏览的进度块渲染在消息里
   * （「搜索到 N 个网页」/「浏览 N 个页面」）。搜索阶段正文会停住好几秒
   * —— 驱动必须据此放宽"说完"的判定，否则会把答案砍在半句上（2026-10-24 现场：
   * 客户端只收到 107 字，网页那边随后还在接着写）。 */
  let searchUsed = false;
  try { searchUsed = SEARCH_USED_RE.test(String(root.textContent || '')); } catch (e) { /* 忽略 */ }
  // Read the answer's own Markdown provider, not a surrounding message object
  // that can contain reasoning or another reply. DOM formatting is not append-only.
  const answerSelector = '.ds-assistant-message-main-content';
  const answers = root.matches(answerSelector) ? [root] : Array.from(root.querySelectorAll(answerSelector));
  const markdown = [];
  let completeSource = answers.length > 0;
  let sawMarkdown = false, pendingPrediction = false;
  for (const answer of answers) {
    if (answer.closest('.ds-think-content, .thinking-content, .reasoning-content, [data-role="reasoning"]')) continue;
    const fiberKey = Object.keys(answer).find((k) => k.startsWith('__reactFiber$'));
    let fiber = fiberKey ? answer[fiberKey] : null;
    if (fiber?.alternate) {
      let top = fiber;
      while (top.return) top = top.return;
      if (top.stateNode?.current && top.stateNode.current !== top) fiber = fiber.alternate;
    }
    let found = false;
    for (let depth = 0; fiber && depth < 5; depth++, fiber = fiber.return) {
      const props = fiber.memoizedProps || {};
      const value = props.value && typeof props.value.markdown === 'string' ? props.value : props;
      if (typeof value.markdown !== 'string' || value.ast?.type !== 'root') continue;
      sawMarkdown = true;
      let text = value.markdown;
      if (value.textPredictionEnabled === true) {
        const end = value.textPredictionStartOffset;
        if (!Number.isInteger(end) || end < 0 || end > text.length) break;
        pendingPrediction ||= end < text.length;
        text = text.slice(0, end);
      }
      markdown.push(text); found = true; break;
    }
    if (!found) completeSource = false;
  }
  if (completeSource && markdown.length) {
    st.source = 'markdown';
    const text = markdown.join('\n\n');
    return { text, ready: !!text.trim(), streamable: true, source: 'markdown', pendingPrediction, thinking, searchUsed };
  }
  // Once Markdown was observed, a missing React provider is a redraw, not a
  // license to splice a differently formatted DOM version into the same reply.
  if (sawMarkdown || st.source === 'markdown') return { text: '', ready: false, streamable: false, source: 'markdown', thinking, searchUsed };
  const out = [];
  function walk(node) {
    if (node.nodeType === 3) { out.push(node.textContent); return; }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toLowerCase(), cls = String(node.className || '');
    if (/ds-think-content|thinking-content|reasoning-content/.test(cls) ||
      node.getAttribute('data-role') === 'reasoning' || node.hidden || node.getAttribute('aria-hidden') === 'true') return;
    if (['button', 'svg', 'script', 'style'].includes(tag)) return;
    if (node.classList.contains('md-code-block')) {
      const pre = node.querySelector('pre');
      if (pre) walk(pre);
      return;
    }
    if (outsideBody(node) && (thinkingStatus(node) ||
      (!node.children.length && UI_NOISE_RE.test((node.textContent || '').trim())))) return;
    if (tag === 'pre') {
      const code = node.querySelector('code') || node;
      const label = node.parentElement?.classList.contains('md-code-block')
        ? Array.from(node.parentElement.querySelectorAll('*')).find((el) => !node.contains(el) &&
          !el.children.length && /^(tool_call|function_call|json)$/.test((el.textContent || '').trim())) : null;
      const lang = (String(code.className || '').match(/language-([^\s]+)/) || [])[1] ||
        node.getAttribute('data-language') || (label?.textContent || '').trim();
      out.push('\n```' + lang + '\n' + code.textContent + '\n```\n'); return;
    }
    if (tag === 'code') { out.push('`' + node.textContent + '`'); return; }
    if (tag === 'table') {
      const rows = Array.from(node.querySelectorAll('tr'));
      rows.forEach((row, i) => {
        const cells = Array.from(row.querySelectorAll('th,td')).map((c) => (c.textContent || '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim());
        out.push('\n| ' + cells.join(' | ') + ' |');
        if (!i) out.push('\n|' + cells.map(() => ' --- ').join('|') + '|');
      });
      out.push('\n'); return;
    }
    const block = /^(p|div|li|h[1-6]|ul|ol|blockquote|hr|section|article|br)$/.test(tag);
    if (block) out.push('\n');
    for (const child of node.childNodes) walk(child);
    if (block) out.push('\n');
  }
  walk(root.querySelector('.ds-message') || root);
  // Older/unknown frontends can still return their complete DOM answer. Only
  // confirmed Markdown participates in streaming; never emit provisional HTML.
  const text = out.join('').replace(/\n{3,}/g, '\n\n').trim();
  return { text, ready: !!text, streamable: false, source: 'dom', thinking, searchUsed };
}

function snapshotExpression(action, key, prompt = '') {
  return '(' + pageReply.toString() + ')(' + JSON.stringify(action) + ',' + JSON.stringify(key) + ',' + JSON.stringify(prompt) + ')';
}

/* ------------------------------------------------------------------ */
/* 单轮 streamAsk 的时间预算                                            */
/* ------------------------------------------------------------------ */
/* 历史 bug：整轮只用一个「360s 硬上限」，于是网页版任何超过 6 分钟的生成都会被
 * 拦腰砍断，客户端收到 stream error、屏幕上留下半截正文（用户口中的「老是截断」）。
 * 现在拆成两个量：
 *   idle  —— 「无进展」窗口。正文变长、或网页仍 reported generating，就续期。
 *   total —— 绝对上限，防止网页卡在 generating 永不结束。
 * 纯函数 + 可注入时钟，方便 tools/verify-stream-budget.cjs 用假时钟把边界跑一遍。 */
function createStreamBudget(options = {}) {
  const now = options.now || Date.now;
  const idleMs = Math.max(1000, Number(options.idleMs) || 360000);
  const totalMs = Math.max(idleMs, Number(options.totalMs) || idleMs);
  const started = now();
  let deadline = started + idleMs;
  let hardDeadline = started + totalMs;
  return {
    idleMs, totalMs, started, get hardDeadline() { return hardDeadline; },
    pause(ms) { deadline += ms; hardDeadline += ms; },
    /* 有进展 → 把无进展窗口整体后移，但推不过 hardDeadline。返回新的 deadline。 */
    renew() { deadline = Math.min(now() + idleMs, hardDeadline); return deadline; },
    /* 返回 null 表示还能继续；否则返回 { code, message } 供调用方 throw。 */
    expired() {
      const t = now();
      if (t >= hardDeadline) {
        return { code: 'STREAM_TIMEOUT',
          message: 'STREAM_TIMEOUT: 单轮超过总时长上限 ' + Math.round(totalMs / 1000) + 's' };
      }
      if (t >= deadline) {
        return { code: 'STREAM_TIMEOUT',
          message: 'STREAM_TIMEOUT: 等待网页回复超时（' + Math.round(idleMs / 1000) + 's 无进展）' };
      }
      return null;
    },
    snapshot() {
      return { idleBudgetMs: idleMs, totalBudgetMs: totalMs, timeoutMs: totalMs,
        deadlineMs: deadline - started, elapsedMs: now() - started };
    },
  };
}

module.exports = { splitReply, validateToolBlocks, TextCursor, pageReply, snapshotExpression,
  createStreamBudget, parseDsmlBlock,
  TOOL_FENCE_SUSPECT, TOOL_FENCE_EXPLICIT, TOOL_LABEL_FENCE };
