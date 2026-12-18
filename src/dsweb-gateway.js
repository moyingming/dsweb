'use strict';
/* dsweb-gateway.js — DeepSeek 网页版网关（v3 重写）
 * 把 chat.deepseek.com 伪装成正常的 OpenAI 兼容模型提供方。
 * DSH 通过 settings.yaml 配置 provider=dsweb → pi-ai → 本网关 → driver → 网页版。
 *
 * API:
 *   POST /v1/chat/completions    OpenAI 兼容（流式 SSE，支持 tool_calls）
 *   GET  /v1/models              模型列表（deepseek-chat/reasoner/vision）
 *   GET  /login                  有头登录（自动检测完成）
 *   GET  /login-status           登录状态
 *   POST /calibrate/record       开始校准（有头窗口 + 录制点击）
 *   POST /calibrate/collect      收集录制结果
 *   POST /calibrate/close        关闭校准窗口
 *   POST /calibrate/save         保存校准（按模型 key）
 *   POST /calibrate/apply        回放校准
 *   GET  /calibrate/list         校准列表
 *   POST /config                 读写配置（headless/maxConcurrent）
 *
 * 设计原则（来自 deepseek-browser-agent 的教训）：
 *   1. 单一常驻浏览器：绝不因 headless 差异重建 Chrome（重建 = 会话 cookie 丢失）
 *   2. 登录 = 有头窗口 + 自动轮询检测（url/body/password）
 *   3. 工具调用 = 提示工程（tool_call 格式）→ 网页版输出 → DSH 执行 → 结果回传
 *   4. 并发 = 每请求独立 page + 信号量
 * 用法: node dsweb-gateway.js [--port 5688] [--base <dir>]
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { setTimeout: wait } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const { spawn } = require('child_process');
const { labelResults } = require('./agent-policy.js');
const { createChatHandler } = require('./gateway-stream.js');
const { createSendProtection, protectionError, asUpstreamError, retryHeaders } = require('./send-protection.js');
const accountStore = require('./account-store.js');
const { ConversationStore } = require('./conversation-store.js');
const { ResponseState } = require('./response-state.js');
const { createResponsesHandler } = require('./responses-adapter.js');
/* Anthropic Messages（Claude Code）—— 见 anthropic-adapter.js 的注释 */
const { createAnthropicHandler, handleCountTokens } = require('./anthropic-adapter.js');
/* 本轮增量的挑选（跳过客户端追加的"运行时上下文样板"，见 increment.js 注释） */
const { pickIncrement } = require('./increment.js');
/* 官方 Search / Fetch API 的本地免费替代：/v1/tools/search 与 /v1/tools/fetch */
const { createWebToolsHandlers, SEARCH_BACKENDS } = require('./web-tools.js');

/* ---------- 配置 ---------- */
const args = process.argv.slice(2);
function argVal(name) {
  const eq = args.find((a) => a.startsWith(name + '='));
  if (eq) return eq.slice(name.length + 1);
  const i = args.indexOf(name);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  return undefined;
}
const PORT = parseInt(argVal('--port') || '5688', 10) || 5688;
const BASE_DIR = path.resolve(argVal('--base') || path.join(__dirname, '.gw')); /* 相对路径会导致 driver 路径重复拼接，必须转绝对 */
const DRIVER_PATH = argVal('--driver') || path.join(BASE_DIR, 'driver.js');
const DRIVER_MARKER = 'deepseek-web-driver.js';
const CALIB_FILE = path.join(BASE_DIR, 'calibration.json');
const SEARCH_SETTINGS = path.join(BASE_DIR, 'native-search.json');
const NATIVE_SEARCH_MODES = new Set(['auto', 'on', 'off']);

function loadNativeSearchMode() {
  try {
    const { mode } = JSON.parse(fs.readFileSync(SEARCH_SETTINGS, 'utf8'));
    if (NATIVE_SEARCH_MODES.has(mode)) return mode;
    log('网页搜索模式无效，使用自动模式。');
  } catch (error) {
    if (error.code !== 'ENOENT') log('读取网页搜索设置失败:', error.message);
  }
  return 'auto';
}

function saveNativeSearchMode(mode) {
  if (!NATIVE_SEARCH_MODES.has(mode)) throw new Error('网页搜索模式须为 auto、on 或 off。');
  fs.mkdirSync(BASE_DIR, { recursive: true });
  const temp = SEARCH_SETTINGS + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify({ mode }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, SEARCH_SETTINGS);
  } finally {
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') log('清理网页搜索临时文件失败:', error.message); }
  }
}
const CONVERSATION_MAP_FILE = path.join(BASE_DIR, 'conversation-map.json');
const conversationStore = new ConversationStore(CONVERSATION_MAP_FILE, { log });
const RESPONSE_STATE_FILE = path.join(BASE_DIR, 'responses-state.json');
const responseState = new ResponseState(RESPONSE_STATE_FILE, { log });
/* maxTurnsPerChat = 0 → **不主动换会话**（默认）。
 * 早先默认 50，实测会在 51 轮 / 102 条消息时就换掉会话，
 * 而网页版真正的上限比这高得多 —— 白白换会话 = 白白丢上下文，
 * 用户感受就是「额度没耗尽就切换，还丢了大量记忆」。
 * 现在改成：只在**真的撞上服务端上限**时（driver 探到 messageLimit 信号）才换，
 * 换的时候按 HANDOFF_MAX_CHARS 带上完整记忆。 */
const SEARCH_BACKEND_SETTINGS = path.join(BASE_DIR, 'search-backend.json');

function loadSearchBackend() {
  try {
    const { backend } = JSON.parse(fs.readFileSync(SEARCH_BACKEND_SETTINGS, 'utf8'));
    if (SEARCH_BACKENDS.has(backend)) return backend;
    log('Search API 后端设置无效，使用 hybrid 模式。');
  } catch (error) {
    if (error.code !== 'ENOENT') log('读取 Search API 后端设置失败:', error.message);
  }
  return 'hybrid';
}

function saveSearchBackend(backend) {
  if (!SEARCH_BACKENDS.has(backend)) throw new Error('Search API 后端须为 hybrid、dsweb 或 direct。');
  fs.mkdirSync(BASE_DIR, { recursive: true });
  const temp = SEARCH_BACKEND_SETTINGS + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify({ backend }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, SEARCH_BACKEND_SETTINGS);
  } finally {
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') log('清理 Search API 后端临时文件失败:', error.message); }
  }
}
const state = { headless: args.includes('--headless'), maxConcurrent: 1, maxTurnsPerChat: 0, compactThresholdChars: 0, nativeSearchMode: loadNativeSearchMode(), searchBackend: loadSearchBackend() };

/* 模型 ID 是网页模式的兼容别名，不保证网页底层版本。
   模型名沿用 deepseek-chat / deepseek-reasoner 以保持客户端兼容；
   真正的切换由 calibration.json 里对应 key 的点击序列完成（带 wantState 条件，见 driver.js）。 */
const MODELS = {
  'deepseek-flash': { name: 'DeepSeek 网页快速模式（兼容别名）', mode: 'quick', deepThink: false },
  'deepseek-chat': { name: 'DeepSeek 不思考', mode: 'quick', deepThink: false },
  'deepseek-reasoner': { name: 'DeepSeek 思考', mode: 'expert', deepThink: true },
};

function log(...a) { console.log('[' + new Date().toISOString().slice(11, 19) + '][gw]', ...a); }

/* ---------- driver 生命周期（单一常驻） ---------- */
let D = null;
let driverPromise = null;
let terminating = false;

function ensureDriver() {
  if (terminating) return Promise.reject(new Error('gateway is shutting down'));
  if (!driverPromise) driverPromise = spawnDriver().catch((e) => { driverPromise = null; throw e; });
  return driverPromise;
}

async function spawnDriver() {
  /* ⚠️ 这里必须**同步失败也要变成 rejected promise**（而不是直接抛异常）：
     函数声明成普通函数、在 server.listen 回调里直接调用，
     没有 driver.js 时 readFileSync 的同步抛出会**变成未捕获异常、整个进程退出**
     —— 只留下一句 ENOENT 堆栈，看不出是"base 目录里缺 driver.js"。
     （2026-10-01 写请求体上限的测试时踩到：网关起不来，排查绕了一圈。）
     现在改成 async：失败以 rejected promise 返回，调用方既有 .catch 也能兜住，
     网关继续提供 /v1/models 等接口，便于诊断。 */
  let src;
  try {
    src = fs.readFileSync(DRIVER_PATH, 'utf8');
  } catch (e) {
    throw new Error('driver 读取失败（检查 --base 目录里有没有 driver.js）：' + DRIVER_PATH + ' — ' + e.message);
  }
  if (src.indexOf(DRIVER_MARKER) < 0) throw new Error('driver invalid: ' + DRIVER_PATH);
  try { fs.mkdirSync(BASE_DIR, { recursive: true }); } catch (e) { /* ignore */ }
  const cp = spawn(process.execPath, [DRIVER_PATH], {
    cwd: BASE_DIR, stdio: ['pipe', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { DS_WEB_BASE: BASE_DIR }),
  });
  const d = { cp, ready: false, seq: 0, pending: new Map(), buffer: '', errTail: '', consumers: new Map() };
  D = d;
  cp.stdout.setEncoding('utf8');
  cp.stdout.on('data', (c) => onData(d, c));
  cp.stderr.setEncoding('utf8');
  cp.stderr.on('data', (c) => {
    d.errTail = (d.errTail + c).slice(-4000);
    /* 转发 driver 日志（driver 的 log 用 console.error → stderr） */
    const lines = c.split('\n').filter((l) => l.trim());
    for (const l of lines) log('[driver] ' + l.trim());
  });
  cp.on('close', (code, signal) => {
    if (terminating) return;
    if (D === d && verification.ticket()) verification.end(verification.ticket().streamId, false);
    log('driver exited code=' + code + ' — respawn in 1.5s');
    for (const p of d.pending.values()) { clearTimeout(p.t); p.j(new Error('driver exited')); }
    d.pending.clear();
    for (const c of d.consumers.values()) c.end({ ok: false, error: 'driver exited' });
    d.consumers.clear();
    D = null; driverPromise = null;
    setTimeout(() => { ensureDriver().catch(() => {}); }, 1500);
  });
  return waitReady(d, 20000).then(() => { log('driver ready pid=' + cp.pid); return d; });
}

function onData(d, chunk) {
  d.buffer += chunk;
  let i;
  while ((i = d.buffer.indexOf('\n')) >= 0) {
    const line = d.buffer.slice(0, i);
    d.buffer = d.buffer.slice(i + 1);
    if (!line.trim()) continue;
    let m;
    try { m = JSON.parse(line); } catch (e) { continue; }
    if (m.id !== undefined && d.pending.has(m.id)) {
      const p = d.pending.get(m.id);
      d.pending.delete(m.id);
      clearTimeout(p.t);
      m.ok ? p.r(m.result) : p.j(asUpstreamError(m.error || 'driver error', m.retryAfter));
    } else if (m.event === 'ready') {
      d.ready = true;
    } else if (m.event === 'verification-wait' && D === d && d.consumers.has(m.streamId)) {
      verification.start(m);
    } else if (m.event === 'verification-ended' && D === d) {
      verification.finish(m.id, m.success === true);
    } else if (m.event === 'stream-delta' && m.streamId) {
      const c = d.consumers.get(m.streamId);
      if (c) c.push(m.delta || '');
    } else if ((m.event === 'stream-end' || m.event === 'conversation-state') && m.streamId) {
      if (m.event === 'stream-end') verification.end(m.streamId, m.ok);
      const c = d.consumers.get(m.streamId);
      // The gateway commits URL, returned call IDs and prompt versions together
      // after a successful final response. A navigation is not a receipt.
      if (c && m.event === 'stream-end') c.end({ ok: !!m.ok, error: m.error, result: m.result,
        toolCalls: m.toolCalls, conversationUrl: m.conversationUrl, retryAfter: m.retryAfter, receipt: m.receipt });
    }
  }
}

function waitReady(d, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (d.ready) return resolve();
    const t = setTimeout(() => reject(new Error('driver not ready: ' + (d.errTail || '').slice(-300))), timeoutMs);
    const iv = setInterval(() => { if (d.ready) { clearTimeout(t); clearInterval(iv); resolve(); } }, 200);
  });
}

function rpc(method, params, timeoutMs) {
  return ensureDriver().then((d) => new Promise((resolve, reject) => {
    const id = ++d.seq;
    const t = setTimeout(() => { d.pending.delete(id); reject(new Error('rpc timeout: ' + method)); }, timeoutMs || 120000);
    d.pending.set(id, { r: resolve, j: reject, t });
    try { d.cp.stdin.write(JSON.stringify({ id, method, params: params || {} }) + '\n'); }
    catch (e) { d.pending.delete(id); clearTimeout(t); reject(e); }
  }));
}

function makeConsumer(d, streamId) {
  const c = {
    q: [], w: [], ended: false, endInfo: null,
    push(delta) { if (this.ended) return; const w = this.w.shift(); if (w) w({ delta }); else this.q.push({ delta }); },
    end(info) { if (this.ended) return; this.ended = true; this.endInfo = info; const w = this.w.shift(); if (w) w(info); },
    next() { if (this.q.length) return Promise.resolve(this.q.shift()); if (this.ended) return Promise.resolve(this.endInfo || { ok: false }); return new Promise((r) => this.w.push(r)); },
  };
  d.consumers.set(streamId, c);
  return c;
}

/* ---------- 并发信号量 ---------- */
const sendProtection = createSendProtection(BASE_DIR);
function currentConfig() {
  const { gapSeconds, hourlyLimit } = sendProtection.readLimits();
  return { ...state, sendGapSeconds: gapSeconds, sendHourlyLimit: hourlyLimit };
}
const verification = require('./verification.js').verificationQueue(({ id, until }) => {
  if (process.platform !== 'linux') return;
  const child = spawn('notify-send', ['--app-name=DSWeb', '--action=show=打开原页',
    '--expire-time=60000', 'DeepSeek 需要人工验证', '请在原对话中完成验证，网关最多等待 60 秒。'],
    { stdio: ['ignore', 'pipe', 'ignore'], timeout: Math.max(1, until - Date.now()) });
  child.once('spawn', () => log('verification notification', JSON.stringify({ id })));
  child.on('error', () => log('系统通知不可用，请在面板查看验证状态'));
  child.stdout.once('data', data => {
    if (String(data).trim() === 'show' && verification.status()?.id === id)
      rpc('verificationAction', { id, action: 'show' }, 5000).catch(() => {});
  });
});
let gatewayBusy = false;
let waitingForGateway = false;
async function acquireSem(signal, { toolTurn = false, queueMs = 0, waitRateLimit = false, onWait } = {}) {
  if (signal?.aborted) throw signal.reason;
  const waitMs = Math.max(toolTurn ? 15000 : 0, Number(queueMs) || 0);
  let ticket = verification.ticket();
  if (waitingForGateway) throw protectionError(ticket ? 'QUEUE_UNSENT' : 'GATEWAY_BUSY');
  if (gatewayBusy && (ticket || waitMs > 0)) {
    waitingForGateway = true;
    try {
      onWait?.();
      const deadline = Date.now() + waitMs;
      while (gatewayBusy) {
        ticket ||= verification.ticket();
        verification.check(ticket, true);
        if (!ticket && Date.now() >= deadline) throw protectionError('GATEWAY_BUSY');
        await wait(50, undefined, { signal });
      }
      verification.check(ticket, false);
    } finally { waitingForGateway = false; }
  }
  if (signal?.aborted) throw signal.reason;
  if (gatewayBusy) throw protectionError('GATEWAY_BUSY');
  gatewayBusy = true;
  const release = () => { gatewayBusy = false; };
  try {
    try { sendProtection.check(); }
    catch (error) {
      if (error.code !== 'LOCAL_RATE_LIMIT') throw error;
      // Absorb a normal local gap without asking the client to retry.
      // Never delay/retry a provider rejection or an hourly limit here.
      if (!(toolTurn || waitRateLimit || error.recoveryWait || error.retryAfterMs <= 5000)) throw error;
      onWait?.();
      if (ticket && Date.now() + error.retryAfterMs >= ticket.until) throw protectionError('QUEUE_UNSENT');
      await wait(error.retryAfterMs, undefined, { signal });
      verification.check(ticket, false);
      sendProtection.check();
    }
    release.until = ticket?.until;
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

/* ---------- 提示词组装 ---------- */
/* 图片块 → 一个短标记（绝不返回空串）。
 *
 * 图片字节**不进文字**：它由 prepareImages 落盘、由驱动挂到网页版输入框。
 * 但标记必须留下 —— 早先这里 return ''，于是「工具结果里带的图」整块消失：
 * 模型看到的是「我调用 view_image 看了图」却没有图，就会**再调一次**，
 * 一轮一轮空转（用户看到的就是「有识图能力却总在调读图工具」）。
 * 地址仅用于准备附件，正文不包含 base64 或本地路径。 */
function imageRefOf(b) {
  const att = b.attachment;
  if (att) {
    if (typeof att.attachmentId === 'string' && att.attachmentId) return att.attachmentId;
    if (typeof att.id === 'string' && att.id) return att.id;
  }
  for (const key of ['image_url', 'imageUrl', 'url', 'path', 'file_path', 'filePath']) {
    const v = b[key];
    if (v && typeof v === 'object' && typeof v.url === 'string' && v.url.trim()) return v.url.trim();
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function blockText(b) {
  if (typeof b === 'string') return b;
  if (Array.isArray(b)) return b.map(blockText).filter(Boolean).join('\n');
  if (b && typeof b === 'object') {
    if (['text','input_text','output_text'].includes(b.type)) return b.text || '';
    if (b.type === 'tool-call') return '[调用工具 ' + (b.name || '?') + ']';
    if (b.type === 'tool-result') return '[工具结果] ' + String(blockText(b.content) || '');
    if (b.type === 'image' || b.type === 'input_image' || b.type === 'image_url') {
      return '[图片]';
    }
    return '';
  }
  return '';
}

/* ---------- 图片（多种客户端形态）----------
 * 网页版是「一个多模态模型」：输入框本身就能传图（accept 里含 png/jpg/webp…）。
 * 但驱动只能把**本地文件**塞进 input[type=file]，所以这里先把图片落成临时文件，
 * 再由 driver 用 CDP 上传。
 * 支持三种形态：
 *   - data: URL（base64，客户端本地上传的常见形态）
 *   - http(s) 远程地址
 *   - 本地文件路径 / file:// （Codex 的 input_image 常直接给路径）
 * 取图只认**新的一轮**（见 extractImageUrls）—— 与 buildContext 的增量策略保持一致。 */
/* ⚠️ 这里**不能**写 `var log = function(){}` 兜底。
 * var 会被提升到模块顶部、并且在执行到这里时**把真正的 log 覆盖成空函数** ——
 * 网关所有 log(...) 会静默变成空操作（表现为「日志里什么都没有」，比报错更难查）。
 * 单测要的兜底走另一条路：切片时由 vm 的沙箱上下文提供 log()（见 gateway-*.test.cjs）。 */

/* 图片中转目录：**必须由网关自己决定，不能用 os.tmpdir()**。
 *
 * 踩过：网关是被别的程序拉起的（DSH 会话、桌面控制台…），它会**继承启动者的 TEMP**。
 * 从 DSH 会话里重启过一次网关，`os.tmpdir()` 就变成了 DSH 的会话临时目录
 * （`...\Temp\dsh-7WCqXI`）—— 图片全落在那里，会话一清理图就没了；
 * 而且日志和 %TEMP% 里都翻不到，排查时极难定位。
 * 所以固定放在 BASE_DIR（= --base，本机是 %APPDATA%\DSWeb 中转站控制台\runtime）下，
 * 拿不到 BASE_DIR 再退回系统临时目录。 */
const IMAGE_DIR = (BASE_DIR ? path.join(BASE_DIR, 'images') : path.join(os.tmpdir(), 'dsweb-images'));
const IMAGE_MIME_EXT = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/webp': '.webp',
  'image/gif': '.gif', 'image/bmp': '.bmp', 'image/svg+xml': '.svg', 'image/avif': '.avif',
  'image/tiff': '.tiff', 'image/x-icon': '.ico', 'image/vnd.microsoft.icon': '.ico',
};
const IMAGE_MAX_BYTES = 12 * 1024 * 1024;

const IMAGE_MAX_COUNT = 8;

function urlFromImagePart(p) {
  if (!p || typeof p !== 'object') return '';
  /* chat 格式 {type:'image_url', image_url:{url}|'url'} */
  if (p.type === 'image_url') {
    const raw = p.image_url;
    const url = typeof raw === 'string' ? raw : (raw && raw.url) || '';
    return typeof url === 'string' ? url.trim() : '';
  }
  /* Responses 格式 {type:'input_image', image_url:'data:...'|'https://...'} —— Codex 走的就是这条 */
  if (p.type === 'input_image') {
    const raw = p.image_url !== undefined ? p.image_url : p.url;
    const url = typeof raw === 'string' ? raw : (raw && raw.url) || '';
    return typeof url === 'string' ? url.trim() : '';
  }
  /* 更宽的字段名兜底：有的客户端写 image / data */
  if (p.type === 'image') {
    const mime = p.mimeType || p.media_type || p.source?.media_type;
    const data = p.data || p.source?.data;
    if (IMAGE_MIME_EXT[mime] && typeof data === 'string' && !data.startsWith('data:')) {
      return 'data:' + mime + ';base64,' + data;
    }
    const url = p.url || p.image_url || p.data || '';
    return typeof url === 'string' ? url.trim() : '';
  }
  return '';
}

/* 一段内容里的图片引用（可能是字符串、部件数组，也可能是被字符串化的 JSON）。
 * 引用形态有三种：Responses/chat 的 URL、DSH 的 sha256 附件 id、本地文件路径。 */
function urlsInContent(content, out, depth) {
  if (depth > 4 || content == null) return;
  if (typeof content === 'string') {
    const s = content.trim();
    if (!s) return;
    /* function_call_output 的 output 可能是被字符串化的部件数组 ——
       只有看着像才解析，普通文本不做无谓开销 */
    if ((s[0] === '{' || s[0] === '[') && s.indexOf('image') >= 0) {
      try { urlsInContent(JSON.parse(s), out, depth + 1); } catch (e) { /* 普通文本，忽略 */ }
    }
    return;
  }
  if (Array.isArray(content)) { for (const item of content) urlsInContent(item, out, depth + 1); return; }
  if (typeof content !== 'object') return;
  if (content.type === 'function_call_output') { urlsInContent(content.output, out, depth + 1); return; }
  if (content.type === 'tool_result' || content.type === 'tool-result') { urlsInContent(content.content, out, depth + 1); return; }
  const url = urlFromImagePart(content);
  if (url) { out.push(url); return; }
  /* DSH 的图片块：{type:'image', attachment:{attachmentId:'sha256:…'}} —— 工具结果（如 view_image）
     里带的图就是这种。URL 函数认不出来，必须单独捞。 */
  if (content.type === 'image') {
    const ref = imageRefOf(content);
    if (ref) out.push(ref);
  }
}

/* 一轮（Responses input 的一项 / chat messages 的一条）里的图片引用。
 * 注意 tool 结果那一轮可能是 `content`（chat 协议）也可能是 `output`（Responses 协议），两边都看。 */
function urlsInTurn(turn) {
  const out = [];
  if (!turn || typeof turn !== 'object') return out;
  urlsInContent(turn.content, out, 0);
  if (turn.type === 'function_call_output' || turn.type === 'tool_result' || turn.type === 'tool-result') {
    urlsInContent(turn.output !== undefined ? turn.output : turn.content, out, 0);
  } else if (!Array.isArray(turn.content)) {
    /* Responses 允许把 input_image 直接摆在项顶层（无 content 数组） */
    const url = urlFromImagePart(turn);
    if (url) out.push(url);
    else if (turn.type === 'image') {
      const ref = imageRefOf(turn);
      if (ref) out.push(ref);
    }
  }
  return out;
}

/* 从后往前找「最近一次带图的那一批」。
 *
 * 为什么要倒着找而不是只看最后一项：Codex 一轮里会依次发「user 消息（带图）→
 * assistant → function_call_output」，只看最后一项会把它自己刚发的图判成旧图；
 * chat 协议更常见的是「用户贴图 → 助手回一句 → 用户补一句纯文字追问」，
 * 只看最后一条 user 消息同样会漏掉刚贴的那张图。 */
function latestImageUrls(items, imageCount) {
  if (!Array.isArray(items) || !items.length) return [];
  const batch = (t) => urlsInTurn(t).slice(0, imageCount);
  const isUser = (t) => t && typeof t === 'object' && (t.role === 'user' || t.type === 'message' && !t.role);
  /* 哪些轮里的图算「新的」：user（用户刚贴的）与 tool 结果（工具刚产出的）。
     纯 assistant 轮不算 —— 那是模型自己说过的旧内容、没有任何新图片字节，
     把它也算进来的话「用户贴图 → 助手回一句 → 用户纯文字追问」会反复重传同一张图。 */
  const isNewSource = (t) => {
    if (!t || typeof t !== 'object') return false;
    if (isUser(t)) return true;
    return t.role === 'tool' || t.type === 'function_call_output'
      || t.type === 'tool_result' || t.type === 'tool-result';
  };
  for (let i = items.length - 1; i >= 0; i--) {
    if (!isNewSource(items[i])) continue;
    const urls = batch(items[i]);
    if (urls.length) return urls;
  }
  return [];
}

/* 从负载里挑出本轮要上传到网页版的图片地址。
 *
 * ⚠️ 必须兼容两种协议：
 *   - Responses（Codex 接入，`/v1/responses`）：图片在 input 项的 `input_image` 里，
 *     根本不在 messages 里 —— 原先只扫 messages 的 image_url，等于把 Codex 的图全丢了。
 *   - chat（DSH 等）：图片在最后一条 user 消息的 `image_url` 里。
 *
 * 拿不到新一批图时退到「只要有就用」—— 宁可有重复，也不静默少发一张
 * （少发一张的表现正是「模型答得像模像样，其实没看图」）。 */
function extractImageUrls(payload) {
  /* `input` = 原生 Responses 请求（网关直接被调时）；`responses_input` = responses-adapter 转出来的
     原始结构（它会把 input 删掉、只留压平后的 messages，图片只活在原始结构里）。 */
  const fromInput = latestImageUrls((payload && (payload.responses_input || payload.input)), IMAGE_MAX_COUNT);
  if (fromInput.length) return fromInput;
  return latestImageUrls(payload && payload.messages, IMAGE_MAX_COUNT);
}

/* ---------- 图片投递台账：同一张图、同一条对话，**只上传一次** ----------
 *
 * 为什么需要：Codex / DSH 每轮把**完整对话历史**一起发过来，用户那张图会一直躺在 payload 里。
 * 而网页版页面本来就保留着历史（图已经在那个对话里了），再挂一次纯属重复上传 ——
 * 实测一整轮任务里同一张图被重传 10 次以上：
 *
 *   [10:02:31] 图片采集：1 张（来源 data URL）… images attached: 1
 *   [10:02:41] 图片采集：1 张（来源 data URL）… images attached: 1
 *   …每轮一次
 *
 * 坏处有三：每轮白等一次上传（实测某次慢 6 秒）、输入框里可能重复堆同一张图、
 * 以及把「这一轮到底有没有新图」这件事彻底搅浑（模型收到的提示词会一直说"本轮有图"）。
 *
 * 记账口径：
 *   - 键 = 对话 id（没有显式 id 时用 'default'），值 = 已上传过的图片内容指纹集合；
 *   - 指纹 = sha256(图片内容)，所以「同一张图重新发一次」也会被认出来 ——
 *     但**新对话**（换会话/迁移）台账是空的，会照常重传，不会丢图；
 *   - 只在**上传真的发生**之后记账（prepareImages 落盘成功即算），失败会让整轮抛错、不记账。 */
const IMAGE_LEDGER_MAX_CONVERSATIONS = 32;
const imageLedger = new Map(); /* conversationId -> Set<contentHash> */

function imageDigestOf(buf) {
  return require('crypto').createHash('sha256').update(buf).digest('hex');
}

function ledgerKey(payload) {
  /* ⚠️ 必须 trim：DSH / Codex 传来的 conversation_id 实测**带前导空格**
   * （日志里两种形态并存：`auto:40b344…` 与 `" auto:40b344…"`）。
   * 不 trim 的话同一个对话会被当成两个，台账对其中一份永远失效 —— 表现为
   * 「同一张图在某些轮里还是被重传」。 */
  return String((payload && (payload.conversation_id || payload.conversationId)) || 'default').trim().slice(0, 120);
}

/* 发生「换会话」（迁移）时必须强制重挂图片的对话集合。
 *
 * 为什么需要：迁移后网页版开了**新对话**，那个新对话里没有图 ——
 * 而台账以为"这张图早传过了"会把它跳过，于是正好丢图。
 *
 * ⚠️ 判据必须用「网页版会话 URL 换了」，**不能用 driver 的 conversationUrl='' 事件**：
 * 实测那个事件在「首次开新对话」时也会发（那时根本还没有 URL），
 * 于是每一轮都被当成迁移 → 台账每轮被清空 → 去重彻底失效
 * （2026-09-30 实测：`图片台账已重置（本对话发生过换会话）` 出现在没迁移的普通第二轮）。
 *
 * 改用：记住该对话**上一次真正用过的网页版 URL**，下次上报的 URL 与它不同 = 换了会话。
 * 首次记录（之前没有 URL）不算迁移。 */
const ledgerNeedsReflush = new Set();
const ledgerLastUrl = new Map(); /* conversationId -> 上一次用过的网页版会话 URL */

function markLedgerReflush(conversationId) {
  const key = String(conversationId || '').trim().slice(0, 120);
  if (key) ledgerNeedsReflush.add(key);
}

/* 用一次「网页版会话 URL」的观测判断是否发生了换会话，并顺手记下这次的 URL。
 * 返回 true 表示检测到换会话（调用方应清掉该对话的图片台账）。 */
function noteConversationUrl(conversationId, url) {
  const key = String(conversationId || '').trim().slice(0, 120);
  const next = String(url || '').trim();
  if (!key || !next) return false;
  const prev = ledgerLastUrl.get(key);
  ledgerLastUrl.set(key, next);
  if (ledgerLastUrl.size > IMAGE_LEDGER_MAX_CONVERSATIONS * 2) {
    const oldest = ledgerLastUrl.keys().next().value;
    if (oldest !== key) ledgerLastUrl.delete(oldest);
  }
  return !!prev && prev !== next;
}

function ledgerFor(key) {
  let set = imageLedger.get(key);
  if (!set) {    set = new Set();
    imageLedger.set(key, set);
    /* 简单封顶：超过就丢掉最早的一条（Map 保持插入序） */
    while (imageLedger.size > IMAGE_LEDGER_MAX_CONVERSATIONS) {
      const oldest = imageLedger.keys().next().value;
      if (oldest === key) break;
      imageLedger.delete(oldest);
    }
  }
  return set;
}

/* 本轮真正需要上传的图片：**先按内容指纹去重**（同一批里重复出现的也只传一张）。
 * 去重不跨请求 —— 「这张图以前传过没有」交给 prepareImages 里的台账判断，
 * 因为只有落盘成功才知道指纹。 */
function dedupeImageUrls(urls) {
  const seen = new Set();
  const out = [];
  for (const u of urls || []) {
    const key = String(u || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/* sha256 附件引用（DSH 的图片块用 `sha256:<hex>` 指向持久附件）→ 可上传的本地文件。
 *
 * 两条来源，按顺序兑现：
 *   1. 中转目录缓存 `att-<hex>.<ext>` —— 同一张图本轮之前已经出现过的那些（prepareImages 自举写入）；
 *   2. DSH 附件库 `<DSH_HOME>/attachments/v1/objects/<前两位>/<sha256>` ——
 *      工具结果（view_image / read_image 之类）带回来的图，字节在 DSH 手里，网关只能自己去取。
 *
 * ⚠️ DSH_HOME 不是必然存在：网关可能由桌面控制台拉起（那是干净环境，没有 DSH_HOME）。
 * 所以这里按 `DSWEB_ATTACHMENT_ROOTS` → `DSH_HOME` → `~/.dsh` 依次探测，
 * 只认「目录真的存在」的那个；都找不到就返回空串，由调用方给出可读的失败原因。 */
function attachmentCachePath(ref, scope = '') {
  const m = /^sha256:([0-9a-f]{8,})$/i.exec(String(ref || '').trim());
  if (!m) return '';
  const hex = m[1].toLowerCase();
  try {
    for (const name of fs.readdirSync(IMAGE_DIR)) {
      if (name.toLowerCase().startsWith('att-' + scope + hex + '.')) return path.join(IMAGE_DIR, name);
    }
  } catch (e) { /* 目录还不存在 */ }
  const roots = [];
  if (process.env.DSWEB_ATTACHMENT_ROOTS) roots.push(...String(process.env.DSWEB_ATTACHMENT_ROOTS).split(path.delimiter));
  if (process.env.DSH_HOME) roots.push(process.env.DSH_HOME);
  roots.push(path.join(os.homedir(), '.dsh'));
  for (const root of roots) {
    if (!root) continue;
    const file = path.join(root, 'attachments', 'v1', 'objects', hex.slice(0, 2), hex);
    try { if (fs.existsSync(file)) return file; } catch (e) { /* 继续找下一个根 */ }
  }
  return '';
}

/* 本地文件路径（Codex 的 input_image 常直接给 path，而不是 data URL）。
 * 必须排除一切带 scheme 的东西（data:/http:/ftp: …）—— 它们不是路径，
 * 而且 ftp: 这种不支持的协议要如实报「不支持的地址」，不能被当成相对路径去读盘。
 * 例外：`sha256:` 是 DSH 的附件引用，能从中转目录的缓存里兑现。 */
function localImagePath(url, scope) {
  const s = String(url || '').trim();
  if (!s || /\0/.test(s)) return '';
  /* DSH 附件引用：先查缓存，查不到返回空串（调用方会给出可读的失败原因） */
  if (/^sha256:/i.test(s)) return attachmentCachePath(s, scope);
  /* ⚠️ 必须先判盘符再判 scheme：`C:\...` 也匹配 `^[A-Za-z]...:`，
     顺序反了会把本地文件路径当成协议丢掉。 */
  const isWindows = /^[A-Za-z]:[\\/]/.test(s) || /^\\\\/.test(s);
  if (isWindows) return s;
  if (/^[A-Za-z][A-Za-z0-9+.\-]*:/.test(s)) {
    if (!/^file:\/\//i.test(s)) return '';
    try { return require('url').fileURLToPath(s); } catch (e) { return ''; }
  }
  const isPosix = /^\/(?:[^/]+\/)*[^/]+$/.test(s);
  return isPosix ? s : '';
}

/* 落盘成临时文件，返回路径数组（顺序与请求一致）。
 * 有任何一张失败就抛错 —— 静默少发一张图，模型会给出看着对、其实错的回答，
 * 那正是这次要修的问题，不能再犯。
 *
 * 台账过滤：同一张图、同一条对话只上传一次（见 imageLedger）。被跳过时会记一行日志，
 * 免得以后有人看到「采集到 1 张却一张都没上传」以为是 bug。 */
async function prepareImages(payload, turn) {
  // A fresh screenshot is an observation even when its bytes are unchanged.
  let raw;
  if (turn && Array.isArray(payload.responses_input)) {
    const source = payload.responses_input;
    const last = source.findLastIndex(i => i?.role === 'assistant' || i?.type === 'function_call');
    raw = source.slice(last + 1).flatMap(urlsInTurn);
  } else raw = turn ? turn.current.flatMap(urlsInTurn) : extractImageUrls(payload);
  if (turn && !payload.responses_input) {
    for (const m of turn.current) {
      if (Array.isArray(m.content) && m.content.some(b => ['input_image','image_url','image'].includes(b?.type)
          && !urlFromImagePart(b) && !imageRefOf(b))) throw new Error('IMAGE_PREPARE_FAILED: 图片缺少有效内容或附件引用');
    }
  }
  const urls = turn ? raw : dedupeImageUrls(raw);
  if (urls.length > IMAGE_MAX_COUNT) throw new Error('IMAGE_PREPARE_FAILED: 本轮图片超出数量上限');
  const key = ledgerKey(payload);
  const scope = turn ? imageDigestOf(Buffer.from(key)).slice(0, 24) + '-' : '';
  const ledger = turn ? new Set() : ledgerFor(key);
  /* 迁移过（页面被重置成新对话）→ 清掉台账，让本轮的图**强制重挂**：
     新对话里没有历史图，跳过就等于丢图。 */
  if (ledgerNeedsReflush.has(key)) {
    ledgerNeedsReflush.delete(key);
    if (ledger.size) {
      log('图片台账已重置（本对话发生过换会话，需重挂）：' + key);
      ledger.clear();
    }
  }
  /* 排障锚点：图片链路每一跳都要留痕。用户报「模型说我发的图看不见」时先 grep 这一行
     —— 有没有采到图、采到几张、被台账跳过几张，一眼就能分辨。 */
  log('图片采集：' + urls.length + ' 张（来源 '
    + (urls.length && /^data:/i.test(urls[0]) ? 'data URL' : urls.length ? String(urls[0]).slice(0, 60) : '无')
    + '）→ ' + IMAGE_DIR);
  if (!urls.length) return [];
  fs.mkdirSync(IMAGE_DIR, { recursive: true });
  /* 顺手清掉一小时前的旧图，别让中转目录越积越多。
     只删一小时前的 —— 新文件可能正在被驱动上传，删了会打断。 */
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(IMAGE_DIR)) {
      const p = path.join(IMAGE_DIR, name);
      if (now - fs.statSync(p).mtimeMs > 3600 * 1000) fs.unlinkSync(p);
    }
  } catch (e) { /* 清理失败不影响本次请求 */ }
  const paths = [];
  /* 先确认图片中转目录可写：写不进去就在这里响亮地失败。
     图片被静默丢掉的表现是「模型答得像模像样、其实没看图」，比报错难查得多。 */
  try {
    fs.mkdirSync(IMAGE_DIR, { recursive: true });
    fs.accessSync(IMAGE_DIR, fs.constants.W_OK);
  } catch (e) {
    throw new Error('IMAGE_PREPARE_FAILED: 图片中转目录不可写 ' + IMAGE_DIR + ' — ' + e.message);
  }
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    try {
      let buf;
      let ext = '.png';
      const rawPath = localImagePath(url, scope);
      const m = rawPath ? null : /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(url);
      if (rawPath) {
        /* 本地路径：直接读盘，保留原扩展名（driver 按扩展名/内容上传） */
        const abs = path.resolve(rawPath);
        if (!fs.existsSync(abs)) throw new Error('本地文件不存在：' + abs);
        const byExt = path.extname(abs).toLowerCase();
        if (byExt && byExt.length <= 6) ext = byExt;
        buf = fs.readFileSync(abs);
      } else if (m) {
        const mime = String(m[1] || 'image/png').toLowerCase().trim();
        ext = IMAGE_MIME_EXT[mime] ||
          (mime.startsWith('image/') ? '.' + mime.slice(6).replace(/[^a-z0-9]/g, '') : '.png');
        buf = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
      } else if (/^https?:\/\//i.test(url)) {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 15000);
        let res;
        try { res = await fetch(url, { signal: ctl.signal }); } finally { clearTimeout(timer); }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const mime = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (IMAGE_MIME_EXT[mime]) ext = IMAGE_MIME_EXT[mime];
        buf = Buffer.from(await res.arrayBuffer());
      } else {
        throw new Error(/^sha256:/i.test(url)
          ? '附件缓存里没有这张图（' + String(url).slice(0, 24) + '…）：这类图必须先由客户端以 data URL 或路径发过一次才能兑现'
          : '不支持的地址（只支持 data:、http(s)、本地文件路径与 sha256: 附件引用）');
      }
      if (!buf || !buf.length) throw new Error('内容为空');
      if (buf.length > IMAGE_MAX_BYTES) throw new Error('超过 ' + Math.round(IMAGE_MAX_BYTES / 1048576) + 'MB');
      /* 台账：这条对话里已经投递过同样字节的图 → 跳过上传。
       * 跳过是**正确行为**，不是丢图：网页版那个对话里图已经在历史里了，
       * 每轮再挂一次只会白等一次上传、把输入框堆满重复附件。 */
      const digest = imageDigestOf(buf);
      if (!turn && ledger.has(digest)) {
        log('图片跳过（台账已投递）：sha256=' + digest.slice(0, 12) + '… 第 ' + (i + 1) + '/' + urls.length + ' 张');
        continue;
      }
      const file = path.join(IMAGE_DIR, 'img-' + require('crypto').randomUUID() + ext);
      fs.writeFileSync(file, buf, {mode: 0o600, flag: 'wx'});
      paths.push(file);
      ledger.add(digest);
      /* 自举缓存：把这张图按内容散列存一份 `att-<sha256>.<ext>`，
         这样后续再遇到同一张图的 sha256 附件引用（工具结果里那一路）能直接兑现，
         不必要求客户端把图再发一遍。 */
      try {
        const cache = path.join(IMAGE_DIR, 'att-' + scope + digest + ext);
        if (!fs.existsSync(cache)) fs.writeFileSync(cache, buf, {mode: 0o600, flag: 'wx'});
      } catch (e) { /* 缓存失败不影响本次上传 */ }
    } catch (e) {
      throw new Error('IMAGE_PREPARE_FAILED: 第 ' + (i + 1) + '/' + urls.length + ' 张图片处理失败 — ' + e.message);
    }
  }
  log('图片已落盘 ' + paths.length + ' 张 → ' + IMAGE_DIR
    + (paths.length < urls.length ? '（另有 ' + (urls.length - paths.length) + ' 张因台账已投递而跳过）' : ''));
  return paths;
}

/* 客户端（Codex）自己的图片门槛：**model catalog** 里没有 image 模态时，
 * codex.exe 会把模型的 `view_image` 调用直接拒掉，回一句
 *   view_image is not allowed because you do not support image inputs
 * 模型于是只能回「我看不了图像」。
 * 关键：**图根本没发到网关**，网关平时完全看不到这件事（只有那句拒绝文本躺在下一轮的工具结果里）。
 * 所以这里主动把它捞出来吼一声 —— 否则每次都得去翻 rollout 才知道是客户端门槛（2026-10-16 踩过）。
 *
 * 返回 true 表示**这条对话历史里**还留着那句拒绝 —— 调用方据此往本轮 prompt 里补一句纠正。
 * 为什么光修客户端不够：网页版会话会一直保留那条工具输出，模型"记住"了自己看不见图，
 * 即使进程换成新 catalog 也只会继续用 ASCII 渲染/像素分析绕路，**根本不再去试 view_image**
 * （2026-10-16 实测：app-server 换新后模型仍拒绝读图，并自述"view_image 在这个会话里报错"）。 */
const CLIENT_VISION_BLOCK = /view_image is not allowed|do not support image inputs/i;
const VISION_CORRECTION = '[系统提示] 你的客户端**已支持图像输入**：历史里那条 '
  + '`view_image is not allowed because you do not support image inputs` 是旧配置（模型目录缺 image 模态）'
  + '导致的错误，现已修复。需要看图时**直接调用 view_image**（或请用户重新贴图），'
  + '不要再用 ASCII 渲染/像素分析替代读图；如果这次仍然被拒，再如实告诉用户。';
let visionWarnedAt = 0;
function warnIfVisionBlocked(payload) {
  const msgs = (payload && payload.messages) || [];
  let hit = false;
  /* ⚠️ 必须扫**整段历史**，不能只看最后几条：那句拒绝躺在几十轮之前，
   * 但它一直留在网页版会话里，模型每轮都能"看见"自己看不见图（实测 messages=541 时仍然生效）。
   * 只查**字符串** content（工具结果都是字符串）—— 快；数组型 content 走 blockText 太贵，
   * 只对最后 6 条兜底扫一遍。 */
  for (let i = msgs.length - 1; i >= 0; i--) {
    const content = msgs[i] && msgs[i].content;
    if (typeof content === 'string') { if (CLIENT_VISION_BLOCK.test(content)) { hit = true; break; } }
  }
  if (!hit) {
    for (const m of msgs.slice(-6)) {
      if (typeof m.content === 'string') continue;
      const text = blockText(m.content);
      if (text && CLIENT_VISION_BLOCK.test(text)) { hit = true; break; }
    }
  }
  if (!hit) return false;
  if (Date.now() - visionWarnedAt > 60000) { /* 同一轮多次重试不刷屏 */
    visionWarnedAt = Date.now();
    log('⚠️ 客户端拒绝了 view_image（"…do not support image inputs"）→ 这个模型在**客户端的 model catalog** 里缺 image 模态。'
      + ' 修法：`~/.codex/cc-switch-model-catalog.json` 的 `input_modalities` 加 `"image"`'
      + '（源头是 cc-switch 库 providers.settings_config.modelCatalog.models[].inputModalities，'
      + '用 tools/ccswitch-set-model-modalities.cjs 改），然后**重启 Codex app-server 进程**'
      + '（VS Code: Developer: Reload Window / 桌面端退出重开）—— catalog 只在进程启动时读一次；'
      + '⚠️ app-server 是**共享守护进程**，只刷新窗口不会重启它，得确认 codex.exe 的启动时间变了。'
      + ' 已同时往本轮 prompt 注入纠正句，好让模型别被历史里那句错误锁死。');
  }
  return true;
}

function buildContext(payload, turn = pickIncrement(payload.messages)) {
  let imageIndex = 0;
  const items = turn.current.map(m => {
    const label = m.role === 'tool' ? '[工具结果 ' + (m.tool_call_id || '?') + (m.is_error ? ' 失败' : '') + ']'
      : m.role === 'user' ? '[用户]' : '[' + m.role + ']';
    const count = Array.isArray(m.content) ? m.content.filter(b => ['input_image','image_url','image'].includes(b?.type)).length : 0;
    const positions = Array.from({length:count}, () => ++imageIndex);
    return { label: label + (count ? '（本轮图片 ' + positions.join(', ') + '）' : ''),
      text: blockText(m.content), tool: m.role === 'tool' };
  });
  labelResults(turn, items);
  if (warnIfVisionBlocked(payload)) items.unshift({ label: '', text: VISION_CORRECTION });
  return items;
}

const HANDOFF_MAX_CHARS = Number(process.env.DSWEB_HANDOFF_MAX_CHARS) || 2000000;
/* 截断时留给「开头」的比例 —— 任务目标、用户原话、约定都在开头 */
const HANDOFF_HEAD_RATIO = 0.25;

function buildHandoff(payload, options = {}) {
  let msgs = (payload && payload.messages) || [];
  if (options.excludeCurrent) msgs = options.turn.history;
  else if (msgs.length < 3) return ''; /* Legacy request compatibility. */
  const parts = [];
  for (const m of msgs) {
    let text = blockText(m.content);
    if (options.excludeCurrent && m.tool_calls?.length) text += '\n[历史工具调用] ' + JSON.stringify(m.tool_calls);
    if (m.tool_call_id) text = '[调用 ID: ' + m.tool_call_id + (m.is_error ? ' 失败' : '') + ']\n' + text;
    if (!text) continue;
    const tag = m.role === 'user' ? '[用户]' : m.role === 'assistant' ? '[助手]'
      : m.role === 'tool' ? '[工具结果]' : m.role === 'system' ? '[系统指令]' : '[' + m.role + ']';
    parts.push(tag + '\n' + text);
  }
  const text = parts.join('\n\n');
  return options.excludeCurrent ? text : truncateHandoff(text, HANDOFF_MAX_CHARS);
}

/* 头尾都留的截断：头 = 任务目标/约定，尾 = 最近进展 */
function truncateHandoff(text, cap) {
  const s = String(text || '');
  if (!s || s.length <= cap) return s;
  const headLen = Math.floor(cap * HANDOFF_HEAD_RATIO);
  const tailLen = cap - headLen;
  return s.slice(0, headLen)
    + '\n\n……（中间省略 ' + (s.length - cap) + ' 字符）……\n\n'
    + s.slice(-tailLen);
}

/* 工具循环中（messages 含 tool 结果）→ 保持网页版页面历史（不 newChat），只发增量；
 * 纯对话首轮 → 新会话（newChat 清历史，发最后 user 消息）。 */
function shouldResetChat(payload) {
  const msgs = payload.messages || [];
  const lastRoles = msgs.slice(-3).map((m) => m.role);
  return !lastRoles.includes('tool');
}

/* 图片提示词前缀：本轮已经带图时，把「图已经给你了」这件事说清楚。
 *
 * ⚠️ 措辞必须**只针对「已经在消息里的图」**，不能一刀切禁止读图工具 ——
 * 那条工具（view_image / read_image / describe_image…）此刻就印在同一段提示词的
 * 「可用工具」清单里，说「不许调用」等于自相矛盾，模型会在两句话之间摇摆：
 * 有时直接看图（对），有时还是去调工具（白烧一轮）。
 * 所以这里给的是**可判定的界限**：图在本条消息里 → 直接看；图只是磁盘上的路径 → 用读图工具读。
 *
 * 另外历史记录里可能出现「调用工具 view_image」的痕迹（那一步的结果就是本条附上的图），
 * 专门写一句免得模型以为还得再调一次。 */
function buildImageNote(count) {
  return [
    '【关于本轮的图片】',
    '本轮用户已把 ' + count + ' 张图片**直接附在这条消息里**了，你的视觉能力可以直接看到它们，'
      + '请直接观察图片内容并据此作答。',
    '判断标准（照这个来，不要凭猜测）：',
    '- 图已经附在消息里 → 直接看，不需要任何读图/看图工具（view_image / read_image / describe_image 等）；'
      + '那些工具只用来读取**只在磁盘上有路径、还没进到消息里**的图片文件。',
    '- 如果上文里出现过「调用工具 view_image」之类的痕迹：那一步的结果就是本条附上的这张图，'
      + '不要为了同一张图再调一次。',
    '不要要求用户重新描述图片内容或再发一次。',
  ].join('\n');
}

/* 工具提示词。
 *
 * ⚠️ 2026-10-30 现场（Claude Code 走 /v1/messages）：**116 个工具**、每轮 10 万 token 估算，
 * 网页版那边明显"降智"：简单命令也要重试几次才成功。原因不是模型变笨，是我们把
 * 116 个工具的**完整描述**全塞进提示词 —— 长到稀释了任务本身，而且工具多到选错。
 *
 * 所以这里做"预算制"：
 *   - 常用的（历史里刚用过的、名字在最近消息里出现过的、或基础文件/命令类）→ 详述（名字+参数+短描述）；
 *   - 其余 → 只列名字（一行塞多个），保证"名字必须逐字照抄"这句话仍然有效；
 *   - 描述一律截断，避免 MCP 工具那种几百字说明书。
 */
const TOOL_BASE_PRIORITY = ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'Task', 'TodoWrite', 'WebFetch',
  'NotebookEdit', 'MultiEdit', 'pwsh', 'bash', 'read', 'write', 'edit', 'web_search'];
const TOOL_MAX_DETAILED = Number(process.env.DSWEB_TOOL_MAX_DETAILED) || 24;
const TOOL_MAX_DESC = 110;

function normalizeToolName(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/* 从历史里挑"最近用过的工具"（最后 12 条消息里的 tool_calls + 消息正文里出现的名字） */
function recentToolNames(messages) {
  const names = new Set();
  const msgs = Array.isArray(messages) ? messages.slice(-12) : [];
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    for (const c of (Array.isArray(m.tool_calls) ? m.tool_calls : [])) {
      const n = c && c.function && c.function.name;
      if (n) names.add(n);
    }
    if (typeof m.content === 'string') {
      for (const t of TOOL_BASE_PRIORITY) if (m.content.includes(t)) names.add(t);
    }
  }
  return names;
}

function buildToolsText(tools, imageCount = 0, opts = {}) {
  const parts = [];
  if (imageCount > 0) parts.push(buildImageNote(imageCount));
  if (!tools || !tools.length) return parts.join('\n\n');
  const FENCE = '```';
  const specs = tools.map((t) => t.function || t).filter((fn) => fn && fn.name);
  const recent = new Set(recentToolNames(opts.messages));
  const maxDetailed = Math.max(4, Number(opts.maxDetailed) || TOOL_MAX_DETAILED);

  /* 排序：最近用过的 > 基础工具 > 其余（保持原顺序，稳定） */
  const rank = (fn) => {
    if (/cua|computer|screenshot|screen_capture/i.test(fn.name)) return -1;
    if (recent.has(fn.name)) return 0;
    const i = TOOL_BASE_PRIORITY.indexOf(fn.name);
    if (i >= 0) return 1 + i / 100;
    return 2;
  };
  const ordered = specs.map((fn, i) => ({ fn, i })).sort((a, b) => (rank(a.fn) - rank(b.fn)) || (a.i - b.i)).map((x) => x.fn);
  const detailed = ordered.slice(0, maxDetailed);
  const rest = ordered.slice(maxDetailed);

  const lines = [opts.rule || '如需工具，每轮只调用一个。', FENCE + 'tool_call', '{"name":"工具名","args":{"参数名":"值"}}', FENCE];
  if (opts.compact) {
    lines.push('本轮可用工具（* 为必填，其他参数沿用已提供的定义）');
    for (const fn of ordered) {
      if (/cua|computer|screenshot|screen_capture/i.test(fn.name)) {
        lines.push(JSON.stringify(fn));
        continue;
      }
      const req = fn.parameters?.required || [];
      const fields = recent.has(fn.name)
        ? [...new Set([...req, ...Object.keys(fn.parameters?.properties || {})])] : req;
      lines.push(fn.name + '(' + fields.map(k => k + (req.includes(k) ? '*' : '')).join(',') + ')');
    }
    return [...parts, lines.join('\n')].join('\n\n');
  }
  if (specs.length > maxDetailed) {
    lines.push('（工具共 ' + specs.length + ' 个：前 ' + maxDetailed + ' 个详述，其余只列名字——同样可以调用）', '');
  }
  lines.push('可用工具：');
  for (const fn of detailed) {
    if (/cua|computer|screenshot|screen_capture/i.test(fn.name)) {
      lines.push(JSON.stringify(fn));
      continue;
    }
    const desc = String(fn.description || '').replace(/\s+/g, ' ').trim();
    lines.push('- ' + fn.name + (desc ? ': ' + (desc.length > TOOL_MAX_DESC ? desc.slice(0, TOOL_MAX_DESC - 1) + '…' : desc) : ''));
    if (fn.parameters && fn.parameters.properties) {
      try {
        const props = fn.parameters.properties;
        const req = (fn.parameters.required) || [];
        lines.push('  参数: ' + Object.keys(props).map((k) => k + (req.includes(k) ? '(必填)' : '')).join(', '));
      } catch (e) { /* ignore */ }
    }
  }
  if (rest.length) {
    lines.push('', '其它可用工具（只列名字）: ' + rest.map((fn) => fn.name).join(', '));
  }
  parts.push(lines.join('\n'));
  return parts.join('\n\n');
}

/* ---------- SSE 输出 ---------- */
function sseHeaders(res) {
  cors(res);
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
}
function sseChunk(res, obj) { res.write('data: ' + JSON.stringify(obj) + '\n\n'); }

/* ---------- 核心：一次模型调用 ---------- */
const handleChatCompletion = createChatHandler({ acquireSem, ensureDriver,
  profileForNewRequest: async () => {
    const accounts = accountStore.load(BASE_DIR);
    if (!accounts.failover) return accounts.activeProfile;
    return (await rpc('accountForNewRequest', { headless: state.headless }, 180000)).profile;
  },
  rpc: (method, params, timeout) => rpc(method, method === 'streamAsk' ? { ...params, headless: state.headless,
    maxTurnsPerChat: state.maxTurnsPerChat, compactThresholdChars: state.compactThresholdChars,
    nativeSearchMode: state.nativeSearchMode } : params, timeout),
  makeConsumer, blockText, buildContext, buildHandoff, buildToolsText, prepareImages, sseHeaders, conversationStore, log });
const handleResponses = createResponsesHandler({ chatHandler: handleChatCompletion, responseState, cors, log });
/* Anthropic Messages 入口（Claude Code 用）：/v1/messages + /v1/messages/count_tokens */
const handleAnthropic = createAnthropicHandler({ chatHandler: handleChatCompletion, cors, log });
/* 官方 Search / Fetch 工具接口免费替代：/v1/tools/search + /v1/tools/fetch */
const { handleSearch: handleToolsSearch, handleFetch: handleToolsFetch } = createWebToolsHandlers({
  cors,
  log,
  getBackend: () => state.searchBackend,
  dswebSearchBatch: async (queries) => {
    const release = await acquireSem(undefined, { queueMs: 90000, waitRateLimit: true });
    try {
      const accounts = accountStore.load(BASE_DIR);
      const profile = accounts.activeProfile || 'default';
      const out = await rpc('webSearch', { queries, headless: state.headless, profile }, 60000);
      return Array.isArray(out?.results) ? out.results : [];
    } finally {
      release();
    }
  },
  browserFetch: async (url) => {
    if (!D || !D.ready) return null;
    return rpc('browserFetch', { url, timeoutMs: 12000 }, 20000);
  },
});

/* ---------- WorkBuddy 落盘模式（workbuddy-agent / localproxy，注册驱动用） ---------- */
const WB_REQ_DIR = path.join(__dirname, 'mock-api', 'requests');
const WB_RES_DIR = path.join(__dirname, 'mock-api', 'responses');
for (const d of [WB_REQ_DIR, WB_RES_DIR]) { try { fs.mkdirSync(d, { recursive: true }); } catch (e) { /* ignore */ } }
let wbSeq = 0;
function wbWaitResponse(seqId, timeoutMs) {
  const file = path.join(WB_RES_DIR, seqId + '.json');
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const iv = setInterval(() => {
      try {
        const r = JSON.parse(fs.readFileSync(file, 'utf8'));
        clearInterval(iv); resolve(r);
      } catch (e) {
        if (Date.now() - start > timeoutMs) { clearInterval(iv); reject(new Error('response timeout for ' + seqId)); }
      }
    }, 800);
  });
}
async function handleWorkBuddy(req, res, payload) {
  /* 唯一 seqId（时间戳 + 计数器），避免撞历史遗留文件 */
  const seqId = 'req-' + Date.now().toString(36) + '-' + (++wbSeq);
  fs.writeFileSync(path.join(WB_REQ_DIR, seqId + '.json'), JSON.stringify(payload, null, 2));
  log('WorkBuddy 模式: ' + seqId + ' 已落盘，等待回应');
  const response = await wbWaitResponse(seqId, 900000);
  const model = payload.model || 'workbuddy-agent';
  const created = Math.floor(Date.now() / 1000);
  const cid = 'chatcmpl-' + created;
  const toolCalls = (response.tool_calls || []).map((tc) => {
    const fn = tc.function || {};
    const name = fn.name || tc.name || '';
    const rawArgs = fn.arguments !== undefined ? fn.arguments : tc.arguments;
    const argsStr = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs || {});
    return { id: tc.id || 'call_' + created, type: 'function', function: { name, arguments: argsStr } };
  });
  if (payload.stream) {
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    const chunk = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
    chunk({ id: cid, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
    toolCalls.forEach((tc, i) => {
      chunk({ id: cid, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: tc.id, type: 'function', function: { name: tc.function.name, arguments: '' } }] }, finish_reason: null }] });
      const argStr = tc.function.arguments || '';
      for (let k = 0; k < argStr.length; k += 60) {
        chunk({ id: cid, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: argStr.slice(k, k + 60) } }] }, finish_reason: null }] });
      }
    });
    const content = response.content || '';
    for (let k = 0; k < content.length; k += 60) {
      chunk({ id: cid, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: content.slice(k, k + 60) }, finish_reason: null }] });
    }
    chunk({ id: cid, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }] });
    res.write('data: [DONE]\n\n');
    res.end();
  } else {
    sendJson(res, {
      id: cid, object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content: response.content || null, tool_calls: toolCalls.length ? toolCalls : undefined }, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
  }
}

/* ---------- HTTP 服务 ---------- */
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-DSWeb-Conversation-Id, X-Conversation-Id');
}
function sendJson(res, obj) {
  cors(res);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
/* 请求体上限。默认 32MB（原先是 8MB）。
 *
 * 为什么要放宽、以及为什么必须**回一个错误**再断：
 * Codex / DSH 每轮把**完整对话历史**发过来，一个跑了几百轮的长会话很容易超过 8MB。
 * 原来超限的处理是 `req.destroy()` —— **直接掐连接、一个字节的错误都不回**，
 * 客户端（Codex）只能报 `stream disconnected before completion: error sending request`，
 * 于是看起来像"网络问题/请求发不出去"，而网关日志里连一行都没有。
 * 2026-10-01 就是这么绕了很久：同样的两次失败都卡在 26.4 秒、请求从未到达。
 *
 * 现在的行为：超限时**先把 413 + 可读错误码发回客户端**，再关连接。
 *
 * ⚠️ 别写成先 `req.destroy()`：那会把连接直接掐掉，响应根本发不出去，
 * 客户端看到的仍然是 `write ECONNRESET`（= 原来的病），等于白改。
 * 正确做法是 `req.pause()` 停下来不读、只回包；客户端收到 413 后会自己断开，
 * 剩下的上传在这条连接上自然中止。 */
const MAX_BODY_BYTES = Number(process.env.DSWEB_MAX_BODY_BYTES) || 32 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    /* 先看 Content-Length：声明就超限的话**立刻拒绝**，不要一边读一边等。
       否则会死等客户端把（它其实不会发的）剩余字节发完 —— 实测双方互等到超时，
       客户端只看到"没响应"，又回到最难查的那种症状。 */
    const declared = Number(req.headers && req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      const e = new Error('请求体过大 (' + Math.round(declared / 1048576) + 'MB > 上限 '
        + Math.round(MAX_BODY_BYTES / 1048576) + 'MB)：这个对话的历史太长了，请开新对话或压缩历史');
      e.code = 'PAYLOAD_TOO_LARGE';
      e.statusCode = 413;
      try { req.resume(); } catch (err) { /* 继续读掉客户端已经发来的部分，避免它写阻塞 */ }
      reject(e);
      return;
    }
    const chunks = [];
    let size = 0;
    let overflowed = false;
    req.on('data', (c) => {
      if (overflowed) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        overflowed = true;
        /* 停止读取（不再吃内存），但**不销毁**：留着连接把 413 发出去 */
        try { req.pause(); } catch (e) { /* ignore */ }
        const e = new Error('请求体过大 (' + Math.round(size / 1048576) + 'MB > 上限 '
          + Math.round(MAX_BODY_BYTES / 1048576) + 'MB)：这个对话的历史太长了，请开新对话或压缩历史');
        e.code = 'PAYLOAD_TOO_LARGE';
        e.statusCode = 413;
        reject(e);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!overflowed) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', (e) => { if (!overflowed) reject(e); });
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  /* 容错：客户端把 baseURL 写成 http://127.0.0.1:5688/v1 时，SDK 仍会再拼 /v1/messages，
   * 于是路径变成 /v1/v1/messages。这里把重复的 /v1 收掉，省得用户改配置才能用。 */
  const p = u.pathname.replace(/^\/v1\/v1\//, '/v1/').replace(/\/+$/, '') || '/';
  try {
    if (req.method === 'OPTIONS') {
      cors(res);
      res.writeHead(204);
      return res.end();
    }
    /* 模型列表 */
    if (req.method === 'GET' && (p === '/v1/models' || p === '/models')) {
      return sendJson(res, { object: 'list', data: Object.entries(MODELS).map(([id, m]) => ({ id, object: 'model', owned_by: 'dsweb', name: m.name, context_length: 1_048_576 })) });
    }
    /* DeepSeek 官方 Search / Fetch 工具接口免费替代（兼容 DSH web-deepseek-api 自动推导及自定义 searchBaseURL） */
    if (req.method === 'POST' && (p === '/v1/tools/search' || p === '/tools/search' || p === '/v1/tools/search/search' || p === '/tools/search/search' || p === '/v1/search')) {
      const payload = JSON.parse((await readBody(req)) || '{}');
      return handleToolsSearch(req, res, payload);
    }
    if (req.method === 'POST' && (p === '/v1/tools/fetch' || p === '/tools/fetch' || p === '/v1/tools/fetch/fetch' || p === '/tools/fetch/fetch' || p === '/v1/fetch')) {
      const payload = JSON.parse((await readBody(req)) || '{}');
      return handleToolsFetch(req, res, payload);
    }
    /* OpenAI chat completions */
    if (req.method === 'POST' && p === '/v1/responses') {
      const payload = JSON.parse((await readBody(req)) || '{}');
      return handleResponses(req, res, payload);
    }
    /* Anthropic Messages（Claude Code）。注意要排在 chat 路由之前，别被误吞 */
    if (req.method === 'POST' && (p === '/v1/messages/count_tokens' || p === '/messages/count_tokens')) {
      const payload = JSON.parse((await readBody(req)) || '{}');
      return handleCountTokens(req, res, payload, cors);
    }
    if (req.method === 'POST' && (p === '/v1/messages' || p === '/messages')) {
      const payload = JSON.parse((await readBody(req)) || '{}');
      return handleAnthropic(req, res, payload);
    }
    if (req.method === 'POST' && (p === '/v1/chat/completions' || p === '/chat/completions')) {
      const payload = JSON.parse((await readBody(req)) || '{}');
      log('请求: model=' + (payload.model || '?') + ' msgs=' + (payload.messages || []).length + ' tools=' + ((payload.tools || []).length));
      /* 诊断：记录工具名列表（首次记录到 baseDir/tools.log） */
      try {
        const tlog = path.join(BASE_DIR, 'tools.log');
        if (!fs.existsSync(tlog)) {
          const names = (payload.tools || []).map((t) => {
            const fn = t.function || t;
            const props = (fn.parameters && fn.parameters.properties) || {};
            return fn.name + '(' + Object.keys(props).join(',') + ')';
          });
          fs.writeFileSync(tlog, '[' + (payload.model || '?') + '] ' + names.join(' | '));
          log('工具列表已记录: ' + tlog);
        }
      } catch (e) { /* ignore */ }
      if (payload.model === 'workbuddy-agent') {
        return handleWorkBuddy(req, res, payload);
      }
      return handleChatCompletion(req, res, payload);
    }
    if (req.method === 'POST' && p === '/verification/action') {
      if (req.headers.origin || req.headers['x-dsweb-action'] !== 'panel') {
        res.writeHead(403); return res.end();
      }
      const { id, action } = JSON.parse(await readBody(req));
      if (!id || verification.status()?.id !== id || !['show','cancel'].includes(action))
        return sendJson(res, { ok: false, error: '原验证已结束或已失效。' });
      const result = await rpc('verificationAction', { id, action }, 5000);
      log('verification action', JSON.stringify({ id, action }));
      return sendJson(res, result);
    }
    if (req.method === 'GET' && p === '/driver/health') {
      const ping = await rpc('ping', {}, 3500);
      return sendJson(res, { ok: ping?.pong === true, version: ping?.version });
    }
    if (req.method === 'GET' && p === '/send-protection') {
      return sendJson(res, { ok: true, ...sendProtection.status(), verification: verification.status(), busy: gatewayBusy, queued: waitingForGateway });
    }
    if (req.method === 'POST' && p === '/send-protection/resume') {
      // Desktop uses a non-simple header so web pages cannot trigger a resume via a form.
      if (req.headers.origin || req.headers['x-dsweb-resume'] !== 'confirmed') {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: '需要在本机控制台确认恢复。' }));
      }
      // Compatibility for older panels. Page prompts no longer latch a pause.
      return sendJson(res, { ok: true, ...sendProtection.status(), verification: verification.status(), busy: gatewayBusy, queued: waitingForGateway });
    }
    /* DeepSeek 自动登录凭据管理：仅监听本机同源请求，凭据交由 driver 用 Windows DPAPI 加密。 */
    if (req.method === 'GET' && p === '/login-settings') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(__dirname, 'login-settings.html'), 'utf8'));
    }
    if (req.method === 'GET' && p === '/login-credentials/status') {
      const status = await rpc('loginCredentialsStatus', { profile: 'default' }, 10000);
      return sendJson(res, { ok: true, ...status });
    }
    if (req.method === 'POST' && (p === '/login-credentials' || p === '/login-credentials/clear')) {
      let sameOrigin = false;
      try {
        const origin = new URL(req.headers.origin || '');
        sameOrigin = origin.protocol === 'http:' && origin.host === req.headers.host;
      } catch (error) { /* missing or invalid Origin */ }
      if (!sameOrigin) { res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify({ ok: false, error: '仅允许从本机同源登录管理页面提交。' })); }
      if (p === '/login-credentials/clear') {
        const result = await rpc('clearLoginCredentials', { profile: 'default' }, 15000);
        return sendJson(res, result);
      }
      const body = JSON.parse((await readBody(req)) || '{}');
      if (typeof body.account !== 'string' || typeof body.password !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify({ ok: false, error: '账号或密码格式无效。' }));
      }
      const result = await rpc('saveLoginCredentials', {
        profile: 'default', account: body.account, password: body.password
      }, 15000);
      return sendJson(res, result);
    }
    /* 登录 */
    if (req.method === 'POST' && p === '/login/open') {
      if (req.headers.origin || req.headers['x-dsweb-action'] !== 'panel') {
        res.writeHead(403); return res.end();
      }
      const result = await rpc('login', { openOnly: true }, 75000);
      return sendJson(res, result.ok ? result : { ok: false, error: '当前无头浏览器无法显示窗口。' });
    }
    if (req.method === 'GET' && (p === '/login')) {
      const result = await rpc('login', { profile: accountStore.load(BASE_DIR).activeProfile, openOnly: true }, 75000)
        .catch((e) => { log('打开登录窗口失败:', e.message); return null; });
      const message = result?.ok
        ? '请在网关的 Chrome 或 Edge 窗口中继续登录。若出现人机验证（hCaptcha），请在该窗口手动完成。登录完成后，网关会保存登录状态。'
        : result?.reason === 'headless'
          ? '网关浏览器正在后台运行。请在控制台关闭无头模式并重启网关，再打开登录页。'
          : '未能打开网关浏览器。请查看网关日志，再试一次。';
      res.writeHead(result?.ok ? 200 : result?.reason === 'headless' ? 409 : 503,
        { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>DeepSeek 网页版登录</title>' +
        '<body style="font-family:sans-serif;padding:24px;background:#17181c;color:#ddd">' +
        '<h2>DeepSeek 网页版登录</h2><p>' + message + '</p>' +
        '<p><a href="/login-settings">自动登录设置</a> · <a href="/accounts">多账号轮换</a> · <a href="/login-status">查看登录状态</a></p></body></html>');
    }
    if (req.method === 'GET' && (p === '/login-status')) {
      const login = await rpc('loginStatus', {}, 8000).catch(() => null);
      const status = !login ? 'unavailable'
        : login.verificationRequired ? 'verification_required'
          : login.needsLogin ? 'login_required' : login.hasChatInput ? 'signed_in' : 'loading';
      res.setHeader('Cache-Control', 'no-store');
      return sendJson(res, { ok: true, status, login: login || { needsLogin: true } });
    }
    /* 多账号：清单、登录指定账号、保存登录态、轮换开关 */
    if (req.method === 'GET' && p === '/accounts') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(__dirname, 'accounts.html'), 'utf8'));
    }
    if (req.method === 'GET' && p === '/accounts/list') {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(JSON.stringify({ ...await rpc('accountsList', {}, 8000), busy: gatewayBusy }));
    }
    const accountMethods = new Map([
      ['/accounts/configure', 'accountsConfigure'], ['/accounts/login', 'accountLogin'],
      ['/accounts/finish', 'accountFinish'],
    ]);
    if (req.method === 'POST' && accountMethods.has(p)) {
      const origin = req.headers.origin;
      if (origin !== 'http://' + req.headers.host &&
          (origin || req.headers['x-dsweb-accounts'] !== 'local')) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: '请从本机控制台管理账号。' }));
      }
      const body = JSON.parse((await readBody(req)) || '{}');
      if (gatewayBusy) throw protectionError('GATEWAY_BUSY');
      gatewayBusy = true;
      try {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.end(JSON.stringify(await rpc(accountMethods.get(p), body, 85000)));
      } finally { gatewayBusy = false; }
    }
    /* 校准 */
    if (p === '/calibrate/list') { let c = {}; try { c = JSON.parse(fs.readFileSync(CALIB_FILE, 'utf8')); } catch (e) { /* none */ } return sendJson(res, { ok: true, calibration: c }); }
    if (p === '/calibrate/record') { return sendJson(res, await rpc('calibrateRecord', {}, 20000)); }
    if (p === '/calibrate/collect') { const b = JSON.parse((await readBody(req)) || '{}'); return sendJson(res, await rpc('calibrateCollect', { pageId: b.pageId }, 15000)); }
    if (p === '/calibrate/close') { const b = JSON.parse((await readBody(req)) || '{}'); return sendJson(res, await rpc('calibrateClose', { pageId: b.pageId }, 10000)); }
    if (p === '/calibrate/save') { const b = JSON.parse((await readBody(req)) || '{}'); return sendJson(res, await rpc('calibrateSave', { key: b.key, clicks: b.clicks }, 10000)); }
    if (p === '/calibrate/apply') { const b = JSON.parse((await readBody(req)) || '{}'); return sendJson(res, await rpc('calibrateApply', { key: b.key, headless: state.headless }, 30000)); }
    /* 调试：thePage 的 DOM 结构（模型选择器诊断） */
    if (p === '/debug') {
      const insp = await rpc('inspect', {}, 10000).catch((e) => ({ error: e.message }));
      return sendJson(res, { ok: true, inspect: insp });
    }
    /* 配置 */
    if (p === '/config') {
      if (req.method === 'POST') {
        const b = JSON.parse((await readBody(req)) || '{}');
        let note = '';
        if (b.sendGapSeconds !== undefined || b.sendHourlyLimit !== undefined) {
          sendProtection.setLimits({ gapSeconds: b.sendGapSeconds, hourlyLimit: b.sendHourlyLimit });
        }
        if (b.nativeSearchMode !== undefined) {
          saveNativeSearchMode(b.nativeSearchMode);
          state.nativeSearchMode = b.nativeSearchMode;
        }
        if (b.searchBackend !== undefined) {
          saveSearchBackend(b.searchBackend);
          state.searchBackend = b.searchBackend;
        }
        if (b.headless !== undefined && b.headless !== state.headless) {
          note = '（headless 变更需重启网关并重新登录，会话将重置）';
        }
        if (b.headless !== undefined) state.headless = !!b.headless;
        // The send-protection policy always admits a single browser request.
        if (b.maxConcurrent !== undefined) state.maxConcurrent = 1;
        if (b.maxTurnsPerChat !== undefined) {
          /* 0 = 关闭主动换会话；2–500 = 主动阈值 */
          const v = parseInt(b.maxTurnsPerChat, 10);
          state.maxTurnsPerChat = Number.isFinite(v) ? (v <= 0 ? 0 : Math.min(500, v)) : 0;
        }
        if (b.compactThresholdChars !== undefined) {
          const v = parseInt(b.compactThresholdChars, 10);
          state.compactThresholdChars = Number.isFinite(v) ? (v <= 0 ? 0 : Math.max(1000, v)) : 0;
        }
        return sendJson(res, { ok: true, config: currentConfig(), note });
      }
      return sendJson(res, { ok: true, config: currentConfig() });
    }
    /* 未实现的路由：**记一行日志**再去 404。
     * 客户端"导入 API 失败"往往就是它在探测某个我们没实现的端点（/v1/organizations、
     * /v1/api_keys、/v1/models?… 之类），不记日志就永远只看到"导不进去"这四个字。 */
    log('未实现的路由: ' + req.method + ' ' + p + (u.search ? '?' + u.search.slice(1) : '')
      + ' | ua=' + String((req.headers && req.headers['user-agent']) || '').slice(0, 60));
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found: ' + p } }));
  } catch (e) {
    /* 请求体过大这类错误必须**如实回给客户端**（413 + 错误码）：
       以前是直接掐连接、什么都不回，客户端只能报「请求发不出去」，
       网关日志里也留不下痕迹 —— 断链最难查的就是这种。 */
    const status = e && e.statusCode ? e.statusCode : 400;
    const code = (e && e.code) || 'GATEWAY_ERROR';
    log('请求被拒 ' + code + ': ' + String(e.message || e).slice(0, 200));
    try {
      if (!res.headersSent) {
        cors(res);
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...retryHeaders(e) });
        res.end(JSON.stringify({ error: { message: String(e.message || e), type: 'invalid_request_error', code } }));
      } else {
        sendJson(res, { ok: false, error: String(e.message || e), code });
      }
    } catch (e2) { /* ignore */ }
  }
});

const LISTEN_HOST = process.env.DS_WEB_HOST || '127.0.0.1';
server.listen(PORT, LISTEN_HOST, () => {
  log('DeepSeek 网页版网关已监听 http://' + LISTEN_HOST + ':' + PORT + '/v1/');
  log('driver: ' + DRIVER_PATH + ' | baseDir: ' + BASE_DIR);
  log('模型: ' + Object.keys(MODELS).join(', '));
  log('配置: headless=' + state.headless + ' maxConcurrent=' + state.maxConcurrent + ' maxTurnsPerChat=' + state.maxTurnsPerChat);
  ensureDriver().catch((e) => log('driver 启动失败: ' + e.message));
});

// Keep the pipes open until the driver has released Chrome's profile lock.
function stopGateway() {
  if (terminating) return;
  terminating = true;
  server.close();
  const child = D?.cp;
  if (!child || child.exitCode !== null || child.signalCode !== null) return process.exit(0);
  child.once('close', () => process.exit(0));
  const timer = setTimeout(() => {
    log('驱动关闭超时');
    child.kill('SIGKILL');
    process.exit(1);
  }, 12000);
  timer.unref();
  child.stdin.end();
}
process.on('SIGINT', stopGateway);
process.on('SIGTERM', stopGateway);
