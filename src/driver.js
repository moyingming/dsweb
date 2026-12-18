'use strict';
/* deepseek-web-driver.js — dependency-free DeepSeek Web agent driver.
 * Talks to a real Chrome/Edge via raw CDP over a hand-rolled WebSocket.
 * Controlled by the DSH host plugin through JSON-lines RPC on stdio.
 * Implements: model modes (quick/expert/vision), deep-think & web-search
 * toggles, multi-window concurrent tasks, tool-call agent loop, and an
 * anti-limit engine (context compression, chat migration, account session management).
 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execSync } = require('child_process');

/* v1.2 万能格式兜底：DSML/XML 工具标记解析 + 正文净化（与网关提示词双保险） */
/* v1.3 旁白推进（防"已停止"）+ 全链路中文约束 */
/* v1.4 旁白推进强化：短文本一律判定旁白（不看出头）+ 预算 2 次 + 具体示例纠正 */
/* v1.5 长英文旁白也推进（行动意向判定）+ 每消息中文锚点 + 英文回复自动打回重述 */
/* v1.6 服务器繁忙/限流识别：网页版"暂时不可用"不再静默当空回复——退避重试+显式报错 */
/* v1.7 必填参数守卫 + v1.8 会话连续性（繁忙/空重试不再 newChat，防高频新建触发风控） */
/* v1.13 工具围栏标签漂移兜底（```call）→ v1.14 改成**形状匹配**：
 *       第一版枚举单数 call，立刻被复数 ```calls 绕过；现在按标签形状（可选分隔符+可选复数 s）
 *       识别，并新增「工具围栏标签漂移」诊断日志（见 stream-output.js） */
const VERSION = '1.32.2';
const { createSendProtection, protectionError } = require('./send-protection.js');
const loginAutofill = require('./login-autofill.js');
const accountStore = require('./account-store.js');
const { prepareSubmission, inspectComposer } = require('./composer.js');
const verification = require('./verification.js');
const { splitReply, validateToolBlocks, TextCursor, snapshotExpression, createStreamBudget } = require('./stream-output.js');
const DS_URL = 'https://chat.deepseek.com/';

/* ------------------------------------------------------------------ */
/* logging                                                             */
/* ------------------------------------------------------------------ */
function log(...a) { console.error('[dsweb]', ...a); }
function logErr(...a) { console.error('[dsweb][err]', ...a); }

/* ------------------------------------------------------------------ */
/* config                                                              */
/* ------------------------------------------------------------------ */
const DEFAULTS = {
  headless: false,
  maxConcurrent: 1, /* v3.2 串行化 */
  // 0 disables proactive migration; only an explicit web-side limit signal migrates.
  maxTurnsPerChat: 0,
  compactThresholdChars: 0,
  maxOutputLength: 8000,
  responseTimeoutMs: 360000,
  stableDelayMs: 4000,
  sendDelayMs: 400,
  maxIterations: 40,
  maxMigrations: 24,
  maxQuotaBackoffRetries: 3,
  profiles: [{ name: 'default', headless: false }],
  chromePath: process.env.DS_WEB_CHROME || '',
  baseDir: process.env.DS_WEB_BASE || path.join(os.homedir(), '.dsweb'),
};
let CFG = JSON.parse(JSON.stringify(DEFAULTS));
const FIXED_CDP_PORT = (() => {
  const n = parseInt(process.env.DS_WEB_CDP_PORT || '0', 10);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 0;
})();
const sendProtection = () => createSendProtection(CFG.baseDir);

function restrictSend(retryAfter) {
  const guard = sendProtection();
  guard.pause('CHAT_RATE_LIMITED', retryAfter);
  throw protectionError('CHAT_RATE_LIMITED', guard.status().nextSendAt);
}

function checkPageRestriction(signal, pageId) {
  if (signal?.kind === 'rateLimit') restrictSend();
  if (signal?.kind === 'quota') throw protectionError('CHAT_QUOTA_EXHAUSTED');
  if (signal?.kind === 'captcha') {
    rememberVerificationPage(pageId);
    log('verification prompt', JSON.stringify({ pageId, where: signal.where || 'login' }));
    throw protectionError('CHAT_CAPTCHA_REQUIRED');
  }
  if (signal?.kind === 'tooLong') throw protectionError('CHAT_PROMPT_TOO_LONG');
}

async function observeCompletionRateLimit(pageId, onLimit) {
  const cdp = browser.cdp;
  const sessionId = pageInfo(pageId)?.sessionId;
  if (!cdp?.on || !sessionId) return () => {};
  try { await cdp.call('Network.enable', {}, sessionId); } catch { return () => {}; }
  return cdp.on((event) => {
    const response = event.params?.response;
    if (event.method !== 'Network.responseReceived' || event.sessionId !== sessionId || response?.status !== 429) return;
    let url;
    try { url = new URL(response.url); } catch { return; }
    if (url.origin !== 'https://chat.deepseek.com' || url.pathname !== '/api/v0/chat/completion') return;
    const header = Object.entries(response.headers || {}).find(([key]) => key.toLowerCase() === 'retry-after');
    try { restrictSend(header?.[1]); } catch (error) { onLimit(error); }
  });
}


/* 单轮 streamAsk 的两个时间预算（毫秒）。
 * 历史 bug：这里只有一个「整轮 360s」的硬上限，于是**任何**超过 6 分钟的网页版生成
 * 都会被拦腰砍断 —— 客户端（Codex）收到 stream error 就把已渲染的半截正文留在屏幕上，
 * 再弹 "Reconnecting 1/5" 重发整轮（用户看到的现象就是「老是截断」）。
 * 现在拆成两个：
 *   IDLE  —— 「没有进展」才能算超时。网页还在 generating、或正文还在变长，就不断续期。
 *   TOTAL —— 绝对上限，防止网页卡在 generating 状态永远不结束。
 * ⚠️ 改 TOTAL 必须同步 gateway-stream.js 的看门狗（它要**大于** TOTAL，否则网关会先掐）。 */
const STREAM_IDLE_MS = Math.max(30000, parseInt(process.env.DSWEB_STREAM_IDLE_MS, 10) || 360000);
const STREAM_TOTAL_MS = Math.max(STREAM_IDLE_MS, parseInt(process.env.DSWEB_STREAM_TOTAL_MS, 10) || 1800000);

function profileDir(name) { return path.join(CFG.baseDir, 'profiles', String(name || 'default')); }
function effectiveHeadless(profile) { return profile && profile.headless !== undefined ? profile.headless : CFG.headless; }

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/* v1.9c-b：向固定调试端口请求 /json/version 拿 webSocketDebuggerUrl
 * （Chrome 152 偶发不落 DevToolsActivePort 文件时的兜底；重试 n 次） */
function fetchDevToolsWs(port, tries) {
  const n = tries || 6;
  return new Promise((resolve) => {
    let i = 0;
    const tick = () => {
      const req = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout: 3000 }, (res) => {
        let s = '';
        res.on('data', (c) => { s += c; });
        res.on('end', () => {
          try { const j = JSON.parse(s); if (j && j.webSocketDebuggerUrl) return resolve(j.webSocketDebuggerUrl); } catch (e) { /* ignore */ }
          if (++i < n) setTimeout(tick, 2000); else resolve(null);
        });
      });
      req.on('timeout', () => { req.destroy(); if (++i < n) setTimeout(tick, 2000); else resolve(null); });
      req.on('error', () => { if (++i < n) setTimeout(tick, 2000); else resolve(null); });
    };
    tick();
  });
}

/* ------------------------------------------------------------------ */
/* 登录态快照/恢复：DeepSeek 网页版没有"保持登录"复选框，登录态只由      */
/* 浏览器 Cookie 承载。运行中的 Chrome 会把 Cookies 库加排他锁并用新的  */
/* session key 重加密，直接拷贝/改名/置换文件都会被拒绝，文件级备份在此  */
/* 环境不可行。因此改用 CDP：浏览器关闭前用 Storage.getCookies 把登录    */
/* Cookie 导出成 JSON 存到插件目录；下次启动连上 Chrome 后用             */
/* Storage.setCookies 原样注回。不依赖保存密码、不依赖任何复选框，       */
/* session cookie 也能保住（注回的 cookie 在当前会话内有效直到它自身     */
/* 到期）。若 CDP 方法不可用则跳过，不影响正常登录。                    */
/* ------------------------------------------------------------------ */
function loginBackupDir(profileName) {
  return path.join(CFG.baseDir, 'login-backup', String(profileName || 'default'));
}
function loginBackupFile(profileName) {
  return path.join(loginBackupDir(profileName), 'cookies.json');
}
async function snapshotLoginState(profileName, cdp) {
  if (process.env.DSWEB_LEGACY_COOKIE_BACKUP !== '1' || profileName !== 'default') return;
  if (!cdp) cdp = browser.cdp;
  if (!cdp) return;
  let cookies = null;
  try {
    const r = await cdp.call('Storage.getCookies', {}, undefined, 2000);
    if (r && Array.isArray(r.cookies) && r.cookies.length) cookies = r.cookies;
  } catch (e) { log('cookie snapshot failed: ' + (e && e.message)); return; }
  if (!cookies) return;
  try {
    const file = loginBackupFile(profileName || 'default');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cookies));
    log('cookie snapshot saved: ' + cookies.length + ' cookies (profile=' + (profileName || 'default') + ')');
  } catch (e) { /* ignore */ }
}
async function restoreLoginState(profileName) {
  if (process.env.DSWEB_LEGACY_COOKIE_BACKUP !== '1' || profileName !== 'default') return;
  const file = loginBackupFile(profileName || 'default');
  if (!fs.existsSync(file)) return;
  const cdp = browser.cdp;
  if (!cdp) return;
  let cookies = null;
  try { cookies = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return; }
  if (!Array.isArray(cookies) || !cookies.length) return;
  try {
    await cdp.call('Storage.setCookies', { cookies });
    log('cookie snapshot restored: ' + cookies.length + ' cookies (profile=' + (profileName || 'default') + ')');
  } catch (e) { log('cookie restore failed: ' + (e && e.message)); }
}

/* ------------------------------------------------------------------ */
/* stdio JSON-lines RPC                                                */
/* ------------------------------------------------------------------ */
const pending = new Map();
let rpcSeq = 0;

function send(obj) {
  try { process.stdout.write(JSON.stringify(obj) + '\n'); }
  catch (e) { logErr('stdout write failed', e.message); }
}
function respond(id, ok, result, error) {
  if (ok) send({ id, ok: true, result });
  else send({ id, ok: false, error: String(error && error.message || error), retryAfter: error?.retryAfter });
}
function emitEvent(name, payload) { send({ event: name, ...(payload || {}) }); }

const handlers = {};

function readLine(buf) {
  const i = buf.indexOf('\n');
  if (i < 0) return null;
  const line = buf.slice(0, i).toString('utf8').trim();
  const rest = buf.slice(i + 1);
  return { line, rest };
}

const RUN_ONCE = process.argv[2] === '--run';

let stdinBuf = Buffer.alloc(0);
if (!RUN_ONCE) {
  process.stdin.on('data', (chunk) => {
    stdinBuf = Buffer.concat([stdinBuf, chunk]);
    for (;;) {
      const r = readLine(stdinBuf);
      if (!r) break;
      stdinBuf = r.rest;
      if (!r.line) continue;
      let msg;
      try { msg = JSON.parse(r.line); } catch (e) { logErr('bad rpc line', e.message); continue; }
      if (msg && msg.id !== undefined && msg.method) {
        const h = handlers[msg.method];
        if (!h) { respond(msg.id, false, null, new Error('unknown method: ' + msg.method)); continue; }
        Promise.resolve()
          .then(() => h(msg.params || {}, msg))
          .then((res) => respond(msg.id, true, res === undefined ? null : res))
          .catch((err) => respond(msg.id, false, null, err));
      }
    }
  });
  process.stdin.on('end', () => { shutdown(0); });
}
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('uncaughtException', (e) => { logErr('uncaught', e.stack || e.message); });

// SIGTERM and stdin EOF may arrive together. Only the first call owns browser cleanup.
let shuttingDown = false;
async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  /* 优雅关闭引擎 Chrome（承载登录态）：先经 CDP Browser.close 让 Chrome 自行退出并落盘会话 Cookie，再兜底强杀 */
  try { await closeBrowser(); } catch (e) { /* ignore */ }
  /* 登录/校准窗口(dashboard)是独立、可丢弃的资料，直接回收即可 */
  try {
    if (dwindow.proc && dwindow.proc.pid) {
      if (process.platform === 'win32') execSync('taskkill /pid ' + dwindow.proc.pid + ' /T /F', { stdio: 'ignore', timeout: 10000 });
      else dwindow.proc.kill('SIGKILL');
    }
  } catch (e) { /* ignore */ }
  process.exit(code);
}

/* 供网关在退出前主动调用：优雅关闭浏览器后再退出 driver 进程（stdin EOF / SIGTERM / SIGINT 也走这里） */
handlers['shutdown'] = async (params) => { await shutdown(0); };

/* ------------------------------------------------------------------ */
/* minimal WebSocket client (RFC6455) over a raw socket               */
/* ------------------------------------------------------------------ */
function wsConnect(wsUrl, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(wsUrl); } catch (e) { return reject(new Error('bad ws url: ' + wsUrl)); }
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: u.hostname,
      port: u.port || 80,
      path: (u.pathname || '/') + (u.search || ''),
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    });
    const timer = setTimeout(() => { req.destroy(); reject(new Error('ws connect timeout')); }, timeoutMs);
    req.on('upgrade', (res, socket) => {
      clearTimeout(timer);
      const client = makeWsClient(socket);
      resolve(client);
    });
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.end();
  });
}

function makeWsClient(socket) {
  const client = {
    socket,
    buffer: Buffer.alloc(0),
    listeners: [],
    onMessage(fn) { client.listeners.push(fn); return () => { client.listeners = client.listeners.filter((x) => x !== fn); }; },
    sendText(text) {
      const payload = Buffer.from(text, 'utf8');
      const mask = crypto.randomBytes(4);
      let header;
      if (payload.length < 126) {
        header = Buffer.from([0x81, 0x80 | payload.length]);
      } else if (payload.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81; header[1] = 0x80 | 126;
        header.writeUInt16BE(payload.length, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x81; header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(payload.length), 2);
      }
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
      socket.write(Buffer.concat([header, mask, masked]));
    },
    close() { try { socket.end(); } catch (e) { /* ignore */ } },
  };
  socket.on('data', (chunk) => {
    client.buffer = Buffer.concat([client.buffer, chunk]);
    try { client._parse(); } catch (e) { logErr('ws parse error', e.message); }
  });
  socket.on('error', (e) => { logErr('ws socket error', e.message); });
  socket.on('close', () => { for (const l of [...client.listeners]) { try { l({ method: '_closed', params: {} }); } catch (e) { /* ignore */ } } });
  client._parse = () => {
    for (;;) {
      const buf = client.buffer;
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (buf.length < 10) return; const big = buf.readBigUInt64BE(2); if (big > BigInt(2147483647)) throw new Error('frame too large'); len = Number(big); offset = 10; }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const maskKey = masked ? buf.slice(offset, offset + 4) : null;
      offset += maskLen;
      let payload = buf.slice(offset, offset + len);
      if (maskKey) { payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] = payload[i] ^ maskKey[i & 3]; }
      client.buffer = buf.slice(offset + len);
      if (opcode === 1 || (opcode === 0 && client._frag)) {
        client._frag = client._frag || { text: '' };
        client._frag.text += payload.toString('utf8');
        if (fin) {
          const text = client._frag.text;
          client._frag = null;
          let m;
          try { m = JSON.parse(text); } catch (e) { logErr('bad cdp json', e.message); continue; }
          for (const l of [...client.listeners]) { try { l(m); } catch (e) { logErr('listener error', e.message); } }
        }
      } else if (opcode === 9) { /* ping -> pong (empty payload, masked) */
        socket.write(Buffer.from([0x8a, 0x80, 0, 0, 0, 0]));
      } else if (opcode === 8) { try { socket.end(); } catch (e) { /* ignore */ } }
    }
  };
  return client;
}

/* ------------------------------------------------------------------ */
/* CDP client                                                          */
/* ------------------------------------------------------------------ */
class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = [];
    ws.onMessage((m) => this._onMessage(m));
  }
  _onMessage(m) {
    if (m.id !== undefined) {
      const p = this.pending.get(m.id);
      if (p) {
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message || 'cdp error'));
        else p.resolve(m.result || {});
      }
    } else {
      if (m.method === '_closed' || m.method === 'Target.detachedFromTarget') {
        for (const [id, pending] of this.pending) {
          if (m.method !== '_closed' && (!pending.sessionId || pending.sessionId !== m.params?.sessionId)) continue;
          this.pending.delete(id);
          pending.reject(new Error('STREAM_PAGE_LOST: 原标签页已关闭'));
        }
      }
      for (const l of [...this.listeners]) { try { l(m); } catch (e) { logErr('cdp listener error', e.message); } }
    }
  }
  call(method, params = {}, sessionId, timeoutMs = 60000) {
    const id = ++this.seq;
    let timer;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, sessionId });
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      try { this.ws.sendText(JSON.stringify(msg)); }
      catch (e) { this.pending.delete(id); reject(e); }
      timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('CDP call timeout (' + timeoutMs + 'ms): ' + method));
      }, timeoutMs);
      timer.unref?.();
    }).finally(() => clearTimeout(timer));
  }
  on(listener) { this.listeners.push(listener); return () => { this.listeners = this.listeners.filter((l) => l !== listener); }; }
}

/* ------------------------------------------------------------------ */
/* Chrome discovery & browser lifecycle                                */
/* ------------------------------------------------------------------ */
function findChrome() {
  if (CFG.chromePath) return CFG.chromePath;
  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const la = process.env['LOCALAPPDATA'] || '';
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(la, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(la, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge');
  }
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch (e) { /* ignore */ } }
  return null;
}

async function waitForFile(file, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
          /* v2.4 浏览器死亡自愈：外部关闭/冻结/被杀导致 19123 无监听时，
           * 不干等 60s CDP 超时——立即重启浏览器并重建页面，继续等回复 */
          if (++probeCount % 6 === 0) {
            const alive2 = !!browser.cdp && browser.proc?.exitCode === null;
            if (!alive2) {
              log('浏览器已退出 → 自动重启浏览器+重建页面');
              browser.proc = null; browser.cdp = null; browser.ws = null; browser.pages.clear();
              try { await ensureBrowser(profile); pageId = await ensurePage(profile); } catch (eRel) { log('自愈重启失败: ' + (eRel && eRel.message)); }
            }
          }
    try { if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8'); } catch (e) { /* ignore */ }
    await sleep(200);
  }
  return null;
}

const browser = {
  proc: null,
  profile: null,
  cdp: null,
  ws: null,
  pages: new Map(), // pageId -> { targetId, sessionId, url }
  pageSeq: 0,
  launching: null,
};

async function launchBrowser(profile) {
  /* 单一常驻浏览器原则：只要 profile 相同就复用同一 Chrome 实例，
   * 绝不因 headless 参数差异重建（重建会导致 DeepSeek 会话 cookie 丢失）。
   * 首次启动的 headless 状态决定窗口可见性；登录/推理/校准共用该实例。 */
  if (browser.profile && browser.profile.name === profile.name && browser.cdp) return;
  if (browser.launching) await browser.launching.catch(() => {});
  if (browser.profile && browser.profile.name === profile.name && browser.cdp) return;
  const launch = (async () => {
    await closeBrowser({ keepConversation: browser.profile?.name === profile.name });
    const chrome = findChrome();
    if (!chrome) throw new Error('Chrome/Edge not found. Set DS_WEB_CHROME or install Chrome/Edge.');
    const dir = profileDir(profile.name);
    fs.mkdirSync(dir, { recursive: true });
    const headless = effectiveHeadless(profile);
    const managedWindow = !headless && process.platform !== 'darwin';
    if (FIXED_CDP_PORT > 0) {
      try {
        const ws0 = await fetchDevToolsWs(FIXED_CDP_PORT, 1);
        if (ws0) {
          log('launch: ' + FIXED_CDP_PORT + ' 已有运行中的实例 → 附着复用');
          const ws = await wsConnect(ws0, 15000);
          const cdp = new CdpClient(ws);
          browser.cdp = cdp;
          cdp.on(event => {
            if (browser.cdp !== cdp || event.method !== 'Target.detachedFromTarget') return;
            for (const [id, page] of browser.pages) {
              if (page.sessionId !== event.params?.sessionId) continue;
              browser.pages.delete(id);
              if (!browser.pages.size && managedWindow) browser.firstWindow = 'minimized';
              break;
            }
          });
          browser.ws = ws;
          browser.profile = profile;
          browser.firstWindow = null;
          log('cdp attached', ws0);
          await restoreLoginState(profile.name);
          return;
        }
      } catch (eAt) { log('attach 尝试失败: ' + (eAt && eAt.message)); }
    }
    const portFile = path.join(dir, 'DevToolsActivePort');
    const readPortFile = () => {
      try { return fs.readFileSync(portFile, 'utf8'); } catch { return ''; }
    };
    let lastErr;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (shuttingDown) throw new Error('driver is shutting down');
      const previousPort = readPortFile();
      const args = [
        chrome,
        '--user-data-dir=' + dir,
        '--remote-debugging-port=' + (FIXED_CDP_PORT || 0),
        '--remote-debugging-address=127.0.0.1',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,900',
        /* ⚠️ 2026-10-13 关键：Chrome 认为窗口「被遮挡/最小化/不在前台」时会**冻结渲染**，
         * 而网页版在 visibilityState=hidden 下**一个消息节点都不渲染** → 驱动读不到回复
         * → 流跑到超时或报 STREAM_ERROR（实测 durationMs=66862, sentCharacters=0）。
         * 触发场景非常日常：用户切去点 Clash Verge 的开关、或把网关窗口最小化。
         * 实测证据：两个 deepseek 页面都是 hidden/focus=false，窗口只有一个且已切到后台。
         * 这三个开关让它无论前后台都保持渲染。
         * （另一处 standalone 启动器 2668-2670 行本来就有这三条，这里补的是主启动器漏掉的；
         *   再多带一个 CalculateNativeWinOcclusion —— 它是「窗口被遮挡」检测的本体。） */
        '--disable-features=Translate,OptimizationHints,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        DS_URL,
      ];
      if (headless) args.splice(1, 0, '--headless=new');
      else if (managedWindow) args.splice(-1, 1, '--no-startup-window');
      log('launching', chrome, 'headless=' + headless, 'profile=' + profile.name, 'cdpPort=' + (FIXED_CDP_PORT || 'auto'), 'attempt=' + attempt);
      const proc = spawn(args[0], args.slice(1), { stdio: 'ignore' });
      browser.proc = proc;
      proc.on('error', (e) => { logErr('browser spawn error', e.message); });
      proc.on('exit', (code) => {
        log('browser exited', code);
        if (browser.proc !== proc) return;
        browser.proc = null;
        browser.cdp = null;
        browser.ws = null;
        browser.pages.clear();
        /* v3.22 修复A: 浏览器退出时在途流永远等不到页面事件 → 网关 consumer 挂死、
         * DSH 界面永久"等待AI回复"。立即对所有未完成流广播 stream-end(error),
         * 让网关立刻收尾返回(部分内容+错误标记)。 */
        try {
          for (const [sid, st] of streamStates.entries()) {
            if (st && !st.stopped) {
              st.stopped = true;
              st.error = 'browser exited during stream (code=' + code + ')';
              emitEvent('stream-end', { streamId: sid, error: 'browser exited during stream' });
              log('v3.22 stream abort on browser exit: ' + sid);
            }
          }
        } catch (e) { logErr('stream abort broadcast failed', e.message); }
      });
      let wsUrl;
      for (let w = 0; w < 80 && browser.proc === proc; w++) {
        const currentPort = readPortFile();
        if (currentPort && currentPort !== previousPort) {
          const [port, endpoint] = currentPort.trim().split(/\r?\n/);
          if (/^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535 &&
              /^\/devtools\/browser\/[\w-]+$/.test(endpoint || '')) {
            wsUrl = 'ws://127.0.0.1:' + port + endpoint;
            break;
          }
        }
        if (FIXED_CDP_PORT > 0 && w >= 4 && w % 4 === 0) {
          const j = await fetchDevToolsWs(FIXED_CDP_PORT, 1);
          if (j) { wsUrl = j; break; }
        }
        await sleep(250);
      }
      if (!wsUrl) {
        if (process.platform === 'linux' && proc.exitCode === 21) {
          throw new Error('Chrome 登录目录已被占用，请先关闭正在使用该目录的 DSWeb 浏览器再重试。');
        }
        lastErr = new Error('browser did not expose DevTools port (profile: ' + profile.name + ')');
        await closeBrowser();
        await sleep(1200);
        continue;
      }
      try {
        const ws = await wsConnect(wsUrl, 15000);
        if (browser.proc !== proc) { ws.close(); throw new Error('browser exited during startup'); }
        const cdp = new CdpClient(ws);
        browser.cdp = cdp;
        cdp.on(event => {
          if (browser.cdp !== cdp || event.method !== 'Target.detachedFromTarget') return;
          for (const [id, page] of browser.pages) {
            if (page.sessionId !== event.params?.sessionId) continue;
            browser.pages.delete(id);
            if (!browser.pages.size && managedWindow) browser.firstWindow = 'minimized';
            break;
          }
        });
        browser.ws = ws;
        browser.profile = profile;
        browser.firstWindow = managedWindow ? (profile.manual ? 'normal' : 'minimized') : null;
        log('cdp connected', wsUrl);
        await restoreLoginState(profile.name);
        return;
      } catch (e) {
        lastErr = e;
        await closeBrowser();
        await sleep(1200);
      }
    }
    throw lastErr || new Error('browser launch failed');
  })();
  browser.launching = launch;
  try { await launch; } finally { browser.launching = null; }
}

async function closeBrowser({ keepConversation = false } = {}) {
  const proc = browser.proc;
  const cdp = browser.cdp;
  const profileName = browser.profile && browser.profile.name;
  browser.proc = null;
  browser.cdp = null;
  browser.ws = null;
  browser.pages.clear();
  browser.pageSeq = 0;
  if (profileName) resetPageState(keepConversation);
  if (proc && proc.pid) {
    /* 关闭前先快照登录态：浏览器仍在运行且 cdp 尚未置空，
     * 用 Storage.getCookies 导出登录 Cookie 到插件目录。
     * Cookie 库文件在运行中被排他锁+加密，文件级备份不可行，只能走 CDP。 */
    if (cdp) { try { await snapshotLoginState(profileName, cdp); } catch (e) { /* ignore */ } }
    /* 优先优雅关闭：让 Chrome 自行退出并落盘会话 Cookie，
     * 避免强杀(TaskKill /F、SIGKILL)导致 DeepSeek 登录态丢失、重启后必须重新登录。 */
    let graceful = false;
    try {
      // Leave room for Chrome to flush its profile within the gateway's 12s shutdown budget.
      if (cdp) {
        try { await cdp.call('Browser.close', {}, undefined, 2000); }
        catch {
          if (process.platform !== 'win32' && proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM');
        }
      }
      await new Promise((res) => {
        if (proc.exitCode !== null || proc.signalCode !== null) { graceful = true; res(); return; }
        const t = setTimeout(() => { res(); }, 4000);
        proc.on('exit', () => { clearTimeout(t); graceful = true; res(); });
      });
    } catch (e) { /* ignore */ }
    if (!graceful) {
      try {
        if (process.platform === 'win32') {
          execSync('taskkill /pid ' + proc.pid + ' /T /F', { stdio: 'ignore', timeout: 10000 });
        } else {
          proc.kill('SIGKILL');
        }
      } catch (e) {
        try { proc.kill(); } catch (e2) { /* ignore */ }
      }
    }
  }
  await sleep(600);
}

async function ensureBrowser(profile) {
  const p = profile || CFG.profiles[0] || { name: 'default', headless: CFG.headless };
  await launchBrowser(p);
  return browser;
}

/* ------------------------------------------------------------------ */
/* page management                                                     */
/* ------------------------------------------------------------------ */
async function newPage(opts) {
  const cdp = browser.cdp;
  if (!cdp) throw new Error('browser not running');
  const params = { url: 'https://chat.deepseek.com/' };
  if (opts?.newWindow) params.newWindow = true;
  else if (!opts?.foreground) params.background = true;
  // Create the first window already minimized. Never re-minimize a window the user opened.
  if (browser.firstWindow) Object.assign(params, {
    newWindow: true, background: browser.firstWindow === 'minimized', windowState: browser.firstWindow
  });
  const t = await cdp.call('Target.createTarget', params);
  browser.firstWindow = null;
  const targetId = t.targetId;
  const att = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
  const sessionId = att.sessionId;
  const pageId = 'p' + (++browser.pageSeq);
  browser.pages.set(pageId, { targetId, sessionId, url: 'https://chat.deepseek.com/' });
  await cdp.call('Runtime.enable', {}, sessionId);
  await cdp.call('Page.enable', {}, sessionId);
  await cdp.call('DOM.enable', {}, sessionId);
  // 后台标签在登录检查之前就需要渲染输入框。
  if (params.background) await ensurePageVisible(pageId);
  return pageId;
}

function pageInfo(pageId) { return browser.pages.get(pageId); }

/* 只在标签内部模拟焦点，让网页继续渲染。自动请求不能激活桌面窗口。 */
async function ensurePageVisible(pageId) {
  const p = pageInfo(pageId);
  if (!p) return false;
  let vis = null;
  try { vis = await evalJs(pageId, 'document.visibilityState'); } catch (e) { return false; }
  if (vis === 'visible') return false;
  try {
    await browser.cdp.call('Emulation.setFocusEmulationEnabled', { enabled: true }, p.sessionId);
  } catch (e) {
    logErr('background rendering unavailable', e.message);
    return false;
  }
  if (await evalJs(pageId, 'document.visibilityState').catch(() => '') === 'visible') return true;
  await sleep(600);
  try { return (await evalJs(pageId, 'document.visibilityState')) === 'visible'; } catch (e) { return false; }
}

async function closePage(pageId) {
  const p = pageInfo(pageId);
  if (!p) return;
  browser.pages.delete(pageId);
  try { await browser.cdp.call('Target.closeTarget', { targetId: p.targetId }); } catch (e) { /* ignore */ }
  /* 保活：若没有任何页面了，补一个 about:blank 标签，避免 Chrome 窗口关闭导致进程退出、会话丢失 */
  if (browser.pages.size === 0 && browser.proc) {
    try { await newPage(); } catch (e) { /* ignore */ }
  }
}

async function evalJs(pageId, expression, opts) {
  const p = pageInfo(pageId);
  if (!p) throw new Error('page gone');
  const params = { expression, returnByValue: true, awaitPromise: true };
  if (opts && opts.userGesture) params.userGesture = true;
  const r = await browser.cdp.call('Runtime.evaluate', params, p.sessionId);
  if (r.exceptionDetails) {
    const ex = r.exceptionDetails.exception;
    throw new Error('page eval: ' + (ex ? (ex.description || ex.value) : r.exceptionDetails.text));
  }
  return r.result && r.result.value;
}

async function navigate(pageId, url) {
  const p = pageInfo(pageId);
  if (!p) throw new Error('page gone');
  await browser.cdp.call('Page.navigate', { url }, p.sessionId);
  await waitReady(pageId, 30000);
}

async function waitReady(pageId, timeoutMs) {
  const start = Date.now();
  for (;;) {
    if (Date.now() - start > timeoutMs) return false;
    try {
      const st = await evalJs(pageId, '(() => { return { ready: document.readyState, hasBody: !!document.body, title: (document.title||"").slice(0,80) }; })()');
      if (st && st.hasBody) return true;
    } catch (e) { /* page mid-nav */ }
    await sleep(300);
  }
}

async function waitFor(pageId, expression, timeoutMs, intervalMs) {
  const start = Date.now();
  for (;;) {
    if (Date.now() - start > timeoutMs) return null;
    try {
      const v = await evalJs(pageId, expression);
      if (v) return v;
    } catch (e) { /* keep polling */ }
    await sleep(intervalMs || 300);
  }
}

/* ------------------------------------------------------------------ */
/* 网页版「发不出去」提示的分类规则                                      */
/* ------------------------------------------------------------------ */
/* 单一真源：Node 侧（决定动作）与页面侧（EXPR.limitSignal 负责识别）共用同一份。
 * 顺序即优先级 —— messageLimit 必须排在 quota 之前，否则「达到上限」会被 quota 抢走。
 * 文案都从网页版自己的 main.js 里挖出来的（i18n 键写在注释里），改版时照同样方式重挖。 */
const LIMIT_RULES = [
  /* COMPLETION_ERROR_CODE.MAX_MESSAGE_COUNT_REACHED = 3 → i18n hintMaxMessageCount */
  ['messageLimit', '消息数量达到上限|请开启新对话|Message limit reached'],
  /* Only explicit verification wording. Product names also appear in coding tasks. */
  ['captcha', '验证码|人机验证|安全验证|请完成.{0,6}验证|滑动.{0,4}验证|拖动.{0,4}(滑块|验证)'
    + '|开启\\s*(JavaScript|JS)\\s*和\\s*Cookie'
    + '|(cloudflare|challenge|captcha|turnstile|hcaptcha|recaptcha)[\\s_-]*(verif\\w*|challenge|check|required|failed|please)'
    + '|verif\\w*[\\s_-]*(required|needed|failed)|checking your browser|just a moment'
    + '|enable (javascript|js) and cookies'],
  /* i18n completionPromptTooLongToast —— 换会话解决不了，交接上下文反而更长 */
  ['tooLong', '输入的信息过长|信息过长，请调整|prompt too long|message too long'],
  /* i18n completionServerBusyToast / hintFallback —— 等一会儿会好。
   * ⚠️ 2026-10-13 前移到 quota 之前：`busy` 的文案是具体短句，而 quota 里的
   * `rate limit` 太泛化（模型正文里的 "IP-based rate limiting" 就会被它命中）。
   * 「先具体、后泛化」的顺序能避免把正文当限额。 */
  ['rateLimit', '操作过于频繁|请求过于频繁|请求太频繁|too many requests|rate limit(?:ed| reached| exceeded)'],
  ['busy', '服务器繁忙|服务器暂时不可用|请稍后再试|消息未能发送'],
  /* i18n operationTooFastToast / 账号级额度 —— 暂停等待确认 */
  ['quota', '(今日|当天|当前).{0,10}(次数|对话|提问|消息).{0,10}(用完|耗尽|上限|受限)'
    + '|次数.{0,8}(用完|耗尽|上限|受限)|额度.{0,6}(用完|耗尽|不足)'
    + '|quota exceeded'],
  /* i18n hintNetworkError */
  ['network', '请检查网络|网络异常|network error|failed to fetch'],
];
/* kind → 动作。migrate=换会话+补上下文；wait=原地退避等待；fatal=直接报错给客户端 */
const SIGNAL_ACTION = { messageLimit: 'migrate', quota: 'fatal', rateLimit: 'fatal', tooLong: 'fatal', captcha: 'fatal', busy: 'wait', network: 'wait' };
const SIGNAL_ERROR = {
  rateLimit: 'CHAT_RATE_LIMITED: 网页提示操作过于频繁',
  tooLong: 'CHAT_PROMPT_TOO_LONG: 网页版提示输入过长，请缩短上下文后重试',
  captcha: 'CHAT_CAPTCHA_REQUIRED: 网页版要求人机验证，请在浏览器窗口手动完成后重试',
  quota: 'CHAT_QUOTA_EXHAUSTED: 网页版账号额度已耗尽，换会话无效',
};

/* ------------------------------------------------------------------ */
/* DOM expressions (ported from deepseek-browser-agent)                */
/* ------------------------------------------------------------------ */
const EXPR = {
  messageCount: `(() => {
    /* 新版 DeepSeek：ds-virtual-list 内每个消息一个 child；旧选择器兜底 */
    try {
      const vls = Array.from(document.querySelectorAll('.ds-virtual-list-visible-items'));
      for (const vl of vls) { if (vl.children && vl.children.length) return vl.children.length; }
    } catch (e) { /* ignore */ }
    const cands = ['.ds-message','.ds-assistant-message-main-content','[class*="assistant"][class*="message"]','[data-role="assistant"]','[class*="markdown-content"]','[class*="chat-message"]','[class*="message-bubble"]'];
    for (const s of cands) { const els = document.querySelectorAll(s); if (els.length) return els.length; }
    return document.querySelectorAll('[class*="message"]').length;
  })()`,

  /* 会话真实规模。
   * 网页版消息列表是**虚拟列表**，DOM 里只保留可视区那几条 ——
   * messageCount 在长会话里恒为个位数（实测 286 条消息的会话只数到 4~5），
   * 拿它做「超过 maxTurnsPerChat 就迁移」的判据永远不成立，
   * 于是一路涨到网页版自己的上限、然后所有请求都发不出去。
   *
   * data-virtual-list-item-key 是**消息 id**：正数 = 服务端确认的 id（按会话递增），
   * 负数 = 本地乐观消息（网页版代码里是 `let r=-2, s=()=>r--` 生成的）。
   * 所以最大的正数 id ≈ 这个会话的消息总数。
   * 实测：全新 1 轮 → key `-2,2`（2 条）；某会话 → `13,14,15,16`（16 条）；
   *       长会话 → `282,-282,284,-284,286`（286 条）。 */
  chatSize: `(() => {
    try {
      /* 页面里有**两个** .ds-virtual-list-visible-items：消息列表 + 侧栏会话列表，
       * 全局查会被侧栏污染 —— 只认「含消息节点」的那个。 */
      const lists = Array.from(document.querySelectorAll('.ds-virtual-list-visible-items'));
      const scope = lists.find((el) => el.querySelector('.ds-message, .ds-assistant-message-main-content, .ds-markdown'))
        || document;
      const ids = Array.from(scope.querySelectorAll('[data-virtual-list-item-key]'))
        .map((e) => parseInt(e.getAttribute('data-virtual-list-item-key'), 10))
        .filter((n) => !isNaN(n));
      if (ids.length) {
        let maxPos = 0;
        for (const n of ids) { if (n > maxPos) maxPos = n; }
        /* 只有本地临时消息（负数 id）时退回渲染条数 */
        const messages = maxPos || ids.length;
        return { messages: messages, turns: Math.ceil(messages / 2), rendered: ids.length };
      }
    } catch (e) { /* fallthrough */ }
    return { messages: 0, turns: 0, rendered: 0 };
  })()`,

  /* 网页版「发不出去」提示的分类检测。
   *
   * 为什么不用 document.body.innerText：**助手回复正文也在里面** ——
   * 「上下文过长」「对话已满」这类词一旦出现在正文里，就会把正常会话误判成额度耗尽、
   * 平白换掉一个还能用的会话。
   *
   * 判据只认**短的叶子文本**（UI 提示都是短句；正文是长文本，天然被长度上限挡掉），
   * 并且整棵排除消息列表子树 —— 我们自己注入的交接上下文就在 user 消息里。
   *
   * 返回 { kind, where, evidence } 或 null；where ∈ toast|composer|chrome。
   * 规则表在 Node 侧（LIMIT_RULES），注入进来，保证两边同一份。 */
  limitSignal: `(() => {
    const RULES = ${JSON.stringify(LIMIT_RULES)};
    const norm = (s) => String(s || '').replace(/[ \\n\\r\\t]+/g, ' ').trim();
    /* 消息列表 = 含消息节点的那个虚拟列表（另一个是侧栏会话列表） */
    const lists = Array.from(document.querySelectorAll('.ds-virtual-list-visible-items'));
    const msgList = lists.find((el) => el.querySelector('.ds-message, .ds-markdown, [class*="assistant-message"]')) || null;
    const inMsg = (el) => {
      if (msgList && msgList.contains(el)) return true;
      return !!(el.closest && el.closest('.ds-message, .ds-markdown, [class*="assistant-message"], [class*="think-content"]'));
    };
    const inInput = (el) => !!(el.closest && el.closest('textarea, [contenteditable="true"]'));

    /* 侧栏（会话列表）必须整块排除：它的**预览文字**里可能就挂着某个旧对话的最后一句
     * 「消息数量达到上限」，扫描时会被当成"当前对话已满"。
     * 2026-10-26 实测：where="chrome"、turns=0、messages=0 的迁移全是这么来的 ——
     * 刚建的新对话立刻被判满、又换一个新的，网页版容量完全没用上。 */
    const otherList = lists.find((l) => l !== msgList) || null;
    const inSidebar = (el) => {
      if (!el || !el.closest) return false;
      if (otherList && otherList.contains(el)) return true;
      if (el.closest('a[href*="/a/chat/s/"]')) return true;
      return !!el.closest('nav, aside, [class*="sidebar" i], [class*="side-bar" i], [class*="history" i], [class*="conversation-list" i], [class*="conversationList" i]');
    };

    /* 输入区容器：从 textarea 往上走，**一旦会包住消息列表就停**。
     * 不这样拦会出大问题：交接上下文是作为 user 消息发出去的，
     * 一旦消息列表被算进「输入区」，检测就会命中我们自己写的那句
     * 「…达到消息数上限…」→ 判定额度耗尽 → 再换会话 → 再注入 → 无限自我触发。
     * 而且每次都在发送后几百毫秒就换页面，刚发出去的消息被连带丢弃，
     * 回复永远等不到（一个 bug 造出「反复迁移」+「拿不到回复」两个症状）。 */
    const ta = document.querySelector('textarea[placeholder]') || document.querySelector('textarea');
    let composer = null;
    for (let el = ta; el && el !== document.body; el = el.parentElement) {
      if (msgList && el.contains(msgList)) break;
      if (el.querySelector && el.querySelector('.ds-message, .ds-markdown')) break;
      composer = el;
    }

    const scan = (where, text) => {
      if (!text) return null;
      for (const pair of RULES) {
        const m = text.match(new RegExp(pair[1], 'i'));
        // Page copy can mention a CAPTCHA without asking the user to solve one.
        // Actual verification widgets are checked independently by loginState.
        if (m && pair[0] === 'captcha' && where !== 'toast' &&
            !/(?:请|需要|必须|开始|完成|拖动|滑动|点击|输入).{0,12}(?:验证|滑块)|验证(?:失败|未通过)|verify (?:that )?you are human|verification required|captcha required/i.test(text)) continue;
        if (m) return { kind: pair[0], where: where, evidence: String(m[0]).slice(0, 80) };
      }
      return null;
    };

    // Scan rendered UI only. Live regions can wrap the entire chat or hidden templates.
    const visible = (el) => el.checkVisibility
      ? el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      : el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
    const ui = (el) => !inMsg(el) && !inInput(el) && !inSidebar(el) &&
      !el.closest('script, style, template, noscript, pre, code, [data-role="user"], [data-role="assistant"]');
    // innerText can still include transparent descendants. Exclude each hidden
    // branch while preserving text split over multiple inline elements.
    const promptText = (el) => {
      if (!ui(el) || !visible(el)) return '';
      return Array.from(el.childNodes, n => n.nodeType === 3 ? n.nodeValue :
        n.nodeType === 1 ? promptText(n) : '').join('');
    };
    const notices = document.querySelectorAll(
      '[role="alert"], [role="alertdialog"], [role="dialog"], [aria-live], [class*="toast" i], [class*="hint" i], [class*="tip" i], [class*="notification" i]'
    );
    const toastHit = scan('toast', Array.from(notices, el => norm(promptText(el)).slice(0, 200)).join('\\n'));
    if (toastHit) return toastHit;

    /* 2) 短叶子文本：排除消息列表子树与输入框内部 */
    const inComposer = [], elsewhere = [];
    for (const el of (document.body ? document.body.querySelectorAll('*') : [])) {
      if (el.children && el.children.length) continue; /* 只看叶子，避免整块 subtree 重复计入 */
      const t = norm(el.textContent);
      if (!t || t.length > 120 || !ui(el) || !visible(el)) continue;
      (composer && composer.contains(el) ? inComposer : elsewhere).push(t);
      if (inComposer.length + elsewhere.length > 400) break;
    }
    return scan('composer', inComposer.join('\\n')) || scan('chrome', elsewhere.join('\\n'));
  })()`,

  extractLast: `(() => { try { 
    // code-block chrome we never want: copy/download/run buttons and the language pill (e.g. "tool_call").
    // Only skip *leaf* elements by exact text, or button elements with copy/download class — never skip
    // a whole subtree based on a broad class name (that would drop real content).
    function isChrome(el) {
      const tag = el.tagName.toLowerCase();
      if (tag === 'button') {
        const cls = String(el.className || '').toLowerCase();
        if (cls.includes('copy') || cls.includes('download') || cls.includes('clipboard') || cls.includes('action')) return true;
      }
      if (el.children.length === 0) {
        const t = (el.textContent || '').trim();
        if (['复制','下载','Copy','Run','Insert','Edit','tool_call','json'].includes(t)) return true;
      }
      return false;
    }
    const BLOCK = { p: 1, div: 1, li: 1, h1: 1, h2: 1, h3: 1, h4: 1, h5: 1, h6: 1, ul: 1, ol: 1, blockquote: 1, hr: 1, table: 1, tr: 1, section: 1, article: 1, br: 1 };
    function tableToMarkdown(table) {
      const rows = Array.from(table.querySelectorAll('tr'));
      if (!rows.length) return '';
      const cellText = (cell) => {
        const out = [];
        walk(cell, out);
        return out.join('').replace(/\\|/g, '\\|').replace(/\\n+/g, ' ').trim();
      };
      const lines = [];
      rows.forEach((tr, i) => {
        const cells = Array.from(tr.querySelectorAll('td,th'));
        if (!cells.length) return;
        lines.push('| ' + cells.map(cellText).join(' | ') + ' |');
        if (i === 0) lines.push('|' + cells.map(() => ' --- ').join('|') + '|');
      });
      return lines.join('\\n');
    }
    function walk(node, out, skipThink) {
      if (!node) return;
      if (node.nodeType === 3) { out.push(node.textContent); return; }
      if (node.nodeType !== 1) return;
      if (false && skipThink) { try { const nft = (node.textContent || '').trim(); if (nft.indexOf('已思考') === 0) return; } catch (eTk) { /* ignore */ } }
      /* v2.3 思考块剥离：网页版「已思考」在 .ds-think-content 折叠容器里，
       * textContent 会捞进正文——遇到该 class 整块跳过（仅影响提取，不改网页）。 */
      try { const clN = String(node.className || ''); if (clN.indexOf('ds-think-content') !== -1) return; } catch (eTh) { /* ignore */ }
      const tag = node.tagName.toLowerCase();
      if (isChrome(node) && tag !== 'pre' && tag !== 'code') return;
      if (tag === 'pre') {
        const codeEl = node.querySelector('code') || node;
        const cls = codeEl.className || '';
        const lang = (cls.match(/language-([\\S]+)/) || [])[1] || '';
        out.push('\\n\`\`\`' + lang + '\\n' + (codeEl.textContent || '') + '\\n\`\`\`\\n');
        return;
      }
      if (tag === 'code') {
        const pt = node.parentElement ? node.parentElement.tagName.toLowerCase() : '';
        if (pt !== 'pre') out.push('\`' + (node.textContent || '') + '\`');
        return;
      }
      if (tag === 'table') { try { out.push('\\n' + tableToMarkdown(node) + '\\n'); } catch (eTab) { out.push('\\n' + (node.innerText || '') + '\\n'); } return; }
      const isBlock = !!BLOCK[tag];
      if (isBlock) out.push('\\n');
      for (const ch of node.childNodes) walk(ch, out, skipThink);
      if (isBlock) out.push('\\n');
    }
    function fullText(el, skipThink) {
      const out = [];
      walk(el, out, skipThink);
      let s = out.join('').trim();
      /* DeepSeek 网页版偶尔把内部安全审核结果混进正文：
       * <ds_safety>[用户未成年]否 [分类]其他[判定]... [规则]无</ds_safety>Safe */
      if (s.indexOf('ds_safety') !== -1) {
        s = s.replace(/<ds_safety>[\s\S]*?<\/ds_safety>\s*(?:Safe|Unsafe)?/gi, '');
        s = s.replace(/<\/?ds_safety>/gi, '');
        s = s.replace(/^\s*(?:Safe|Unsafe)\s*$/i, '');
      }
      return s.trim();
    }
    function findRoot() {
      /* 新版 DeepSeek：消息在 ds-virtual-list 虚拟列表内（css-module 哈希类名，
       * 旧的 .ds-assistant-message-main-content/.ds-markdown 选择器已失效）。
       * 取最后一个有文本的消息项；跳过我们注入的 [用户]/[助手]/[工具结果] 角色气泡。 */
      try {
        const vls = Array.from(document.querySelectorAll('.ds-virtual-list-visible-items'));
        for (const vl of vls) {
          if (!vl.children || !vl.children.length) continue;
          const items = Array.from(vl.children);
          for (let i = items.length - 1; i >= 0; i--) {
            const t = (items[i].innerText || '').trim();
            if (t.length <= 5) continue;
            if (/^(\[用户\]|\[助手\]|\[工具[^\\n]*\]|\[系统指令\])/.test(t)) continue;
            if (items[i].querySelector('textarea, input[type="text"]')) continue;
            return items[i];
          }
        }
      } catch (e) { /* fall through */ }
      const direct = ['.ds-assistant-message-main-content','[class*="assistant-message-main"]','.ds-markdown','[class*="assistant"] [class*="markdown"]','[class*="assistant"] [class*="content"]','[data-role="assistant"] [class*="content"]','[class*="ai-message"] [class*="content"]','[class*="bot-message"] [class*="content"]','[class*="response-content"]'];
      for (const s of direct) { const els = document.querySelectorAll(s); if (els.length) { const el = els[els.length - 1]; if ((el.textContent || '').length > 10) return el; } }
      return null;
    }
    const root = findRoot();
    if (root) {
      let t = fullText(root, true);
      if (!(t.length > 10)) t = fullText(root, false); /* v1.9b 思考块剥离失败时回退原文 */
      if (t.length > 10) return t;
    }
    const md = document.querySelectorAll('[class*="markdown"], [class*="prose"], [class*="rendered"]');
    if (md.length) { let t = fullText(md[md.length - 1], true); if (!(t.length > 10)) t = fullText(md[md.length - 1], false); if (t.length > 10) return t; }
    const blocks = Array.from(document.querySelectorAll('[class*="message"], [class*="chat-item"], [class*="turn"]'));
    const cands = blocks.filter((el) => {
      const cls = String(el.className || '').toLowerCase();
      return !cls.includes('input') && !cls.includes('user') && !el.querySelector('textarea, input[type="text"]') && ((el.innerText || '').length > 20);
    });
    if (cands.length) { let t = fullText(cands[cands.length - 1], true); if (!(t.length > 10)) t = fullText(cands[cands.length - 1], false); return t; }
    return '';
   } catch (eX) { try { return document.body.innerText.slice(-3000); } catch (eY) { return ""; } } 
 })()`,
  /* 是否正在生成。
   *
   * 新版网页版（data-rspack 前端重写后）的判定要点，2026-09-21 实测确认：
   *  - 发送按钮变成 div[role=button]，**没有 aria-label / title / data-testid**，
   *    类名是 CSS Module 哈希，旧的那批 stop/loader 选择器基本落空；
   *  - 类名 ds-loading 只在"思考阶段"出现约 1 秒，正文流式阶段就消失了 ——
   *    单靠它会把整个流式阶段误判成"已结束"，导致回复被截断（实测截成 "#"）；
   *  - 唯一贯穿整个生成过程的信号是**输入区主按钮的图标**：
   *      空闲（发送）  M8.3125 0.980206C8.66767 ...
   *      思考中        M34,18 C34,9.163444 ...      （容器带 ds-loading）
   *      流式中        M2 4.88C2 3.68009 ...        （停止方块）
   *    只认已知图标；未知图标或找不到输入区时返回 null，不能据此结束。
   * 旧的 stop/loader 判据保留在后，兼容老版页面。 */
  generating: `(() => {
    const SEND_ICON = 'M8.3125 0.980206C8.66767 1.05312';
    const STOP_ICON = 'M2 4.88C2 3.68009';
    const THINK_ICON = 'M34,18 C34,9.163444';
    const visible = (el) => {
      if (!el || el.hidden || el.closest('[hidden], [aria-hidden="true"]')) return false;
      for (let node = el; node; node = node.parentElement) {
        const cs = window.getComputedStyle(node);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
      }
      return el.getClientRects().length > 0;
    };
    let idle = false;
    try {
      const ta = Array.from(document.querySelectorAll('textarea, [contenteditable="true"][role="textbox"]')).find(visible);
      let box = ta;
      for (let i = 0; i < 6 && box && box.parentElement; i++) {
        box = box.parentElement;
        const buttons = Array.from(box.querySelectorAll('[class*="ds-button--primary"]')).filter(visible);
        if (!buttons.length) continue;
        for (const button of buttons) {
          for (const path of button.querySelectorAll('svg path')) {
            const d = String(path.getAttribute('d') || '').trim();
            if (d.startsWith(STOP_ICON) || d.startsWith(THINK_ICON)) return true;
            if (d.startsWith(SEND_ICON)) idle = true;
          }
        }
        break;
      }
    } catch (e) { /* 落到下面的旧判据 */ }
    const stopSels = ['button[aria-label*="Stop" i]','button[aria-label*="停止" i]','[class*="stop-gen"]','[class*="stopGen"]','[class*="generating"]','[class*="stop"][class*="send"]','button[class*="stop"]','[aria-label*="停止" i]'];
    for (const s of stopSels) { if (Array.from(document.querySelectorAll(s)).some(visible)) return true; }
    const loaderSels = ['[class*="typing"]','[class*="loading"]:not(.site_logo_loading)','[class*="spinner"]','[class*="blink"]','[class*="cursor"]','[class*="pulsing"]','svg[class*="spinner"]'];
    for (const s of loaderSels) { if (Array.from(document.querySelectorAll(s)).some(visible)) return true; }
    return idle ? false : null;
  })()`,

  findInput: `(() => {
    const sels = ['#chat-input','textarea[placeholder]','textarea','[contenteditable="true"][role="textbox"]','[contenteditable="true"]'];
    for (const s of sels) {
      const el = document.querySelector(s);
      if (el) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return { found: true, tag: el.tagName.toLowerCase(), editable: el.isContentEditable === true };
      }
    }
    return { found: false };
  })()`,

  clickSend: `(() => {
    const sels = ['button[aria-label*="Send" i]','button[aria-label*="send" i]','[data-testid="send-button"]','button[type="submit"]','[class*="send-btn"]','[class*="sendBtn"]','[class*="send-button"]'];
    for (const s of sels) { const el = document.querySelector(s); if (el) { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0 && !el.disabled) { el.click(); return true; } } }
    /* 新版：发送键是 div[role=button]，没有 aria-label，类名是哈希，旧选择器全部落空，
       只能按结构定位——textarea 往上 6 层内的 ds-button--primary 圆形按钮。
       关键：仅当它显示"发送箭头"图标时才点；生成期间同一个按钮会变成停止键，误点会打断生成。 */
    const SEND_ICON = 'M8.3125 0.980206C8.66767 1.05312';
    try {
      const ta = document.querySelector('textarea[placeholder]');
      let box = ta;
      for (let i = 0; i < 6 && box && box.parentElement; i++) box = box.parentElement;
      const btn = box ? box.querySelector('[class*="ds-button--primary"][class*="ds-button--circle"]') : null;
      if (btn) {
        const p = btn.querySelector('svg path');
        const d = p ? String(p.getAttribute('d') || '') : '';
        const r = btn.getBoundingClientRect();
        if (d.indexOf(SEND_ICON) === 0 && r.width > 0 && r.height > 0) { btn.click(); return true; }
      }
    } catch (e) { /* 落到 Enter 兜底 */ }
    return false;
  })()`,

  clickNewChat: `(() => {
    const sels = ['button[aria-label*="New chat" i]','button[aria-label*="New conversation" i]','a[href="/"][aria-label]','[data-testid="new-chat"]','[class*="new-chat"]','[class*="newChat"]','button[aria-label*="新对话"]','button[aria-label*="新建对话"]','[class*="newChatButton"]'];
    for (const s of sels) { const el = document.querySelector(s); if (el) { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) { el.click(); return true; } } }
    /* 新版：侧栏按钮文字是"开启新对话"，没有 aria-label，类名是哈希，只能按文字找 */
    const labels = ['开启新对话','新对话','新建对话','New chat'];
    const cands = Array.from(document.querySelectorAll('div[class*="ds-button"], [role="button"], button, a, li, span'));
    for (const el of cands) {
      const t = (el.innerText || el.textContent || '').trim();
      if (!t || t.length > 12 || labels.indexOf(t) < 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) { el.click(); return true; }
    }
    return false;
  })()`,

  loginState: `(() => {
    const url = window.location.href;
    const body = (document.body && document.body.innerText) || '';
    const hasPwd = !!document.querySelector('input[type="password"], input[name*="pass" i], input[type="email"]');
    const chatInput = !!document.querySelector('#chat-input, textarea[placeholder], textarea, [contenteditable="true"]');
    const authPath = /^\\/(?:a\\/)?(?:auth|login|sign(?:[_-]?in)?)(?:\\/|$)/i.test(location.pathname);
    const loginBtns = Array.from(document.querySelectorAll('button, [role="button"], [type="submit"], a'))
      .filter((el) => {
        const t = ((el.textContent || el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '')).trim();
        return /^(登\s*录|登\s*入|立即登录|Log\s*in|Sign\s*in)$/i.test(t) || /log\s*in|sign\s*in/i.test(t);
      })
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
      .length;
    /* 判未登录：URL 在 /auth|/login|/sign 路径，或出现密码/登录框，
     * 或（无聊天输入框 且 页面存在显式登录按钮）。
     * 不再用"整个 body 文本含'登录'字样"——真实聊天页的历史消息里常含这些字，会误伤。 */
    const loginForm = authPath || hasPwd || (!chatInput && loginBtns > 0);
    const verificationRequired = ${loginAutofill.buildVerificationExpression('loginForm || !chatInput')};
    return {
      needsLogin: loginForm || verificationRequired,
      verificationRequired,
      sessionExpired: authPath && !chatInput && hasPwd &&
        /登录(?:状态|会话)?(?:已|已经)?(?:过期|失效)|session (?:has )?expired|login (?:has )?expired/i.test(body),
      url: url,
      hasChatInput: chatInput,
      hasPwdInput: hasPwd,
      loginBtns,
      bodySnippet: body.slice(0, 200),
    };
  })()`,

  buttons: `(() => {
    const els = Array.from(document.querySelectorAll('button, [role="button"], [class*="toggle"], [class*="switch"], label'));
    const seen = [];
    const out = [];
    for (const el of els) {
      const txt = (el.innerText || el.textContent || '').trim();
      if (!txt) continue;
      const key = txt.slice(0, 40);
      if (seen.includes(key)) continue;
      seen.push(key);
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      out.push({ text: txt.slice(0, 80), aria: el.getAttribute('aria-pressed'), cls: String(el.className || '').slice(0, 60), tag: el.tagName.toLowerCase() });
    }
    return out;
  })()`,

  clickText: (labels) => `(() => {
    const labels = ${JSON.stringify(labels)};
    const els = Array.from(document.querySelectorAll('button, [role="button"], [class*="toggle"], [class*="switch"], [class*="option"], [class*="menu-item"], div[class*="model"], span[class*="model"]'));
    for (const lab of labels) {
      const needle = String(lab).toLowerCase();
      for (const el of els) {
        const txt = ((el.innerText || el.textContent || '').trim() || '').toLowerCase();
        if (txt && (txt === needle || txt.includes(needle))) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) { el.click(); return { clicked: true, matched: lab, text: txt.slice(0, 60) }; }
        }
      }
    }
    return { clicked: false };
  })()`,

  domDebug: `(() => {
    const classFreq = {};
    document.querySelectorAll('*').forEach((el) => { el.classList.forEach((c) => { if (/message|chat|input|send|stop|markdown|content|assistant|user|bot|model|toggle|think/i.test(c)) classFreq[c] = (classFreq[c] || 0) + 1; }); });
    const inputs = Array.from(document.querySelectorAll('textarea, [contenteditable]')).map((e) => ({ tag: e.tagName, id: e.id || null, cls: String(e.className || '').slice(0, 80), ph: e.placeholder || null, editable: e.isContentEditable, visible: e.offsetParent !== null }));
    return { url: window.location.href, title: document.title, classes: Object.entries(classFreq).sort((a, b) => b[1] - a[1]).slice(0, 50), inputs };
  })()`,

  modelBadge: `(() => {
    const sels = ['[class*="model-name"]','[class*="modelName"]','[class*="model-name-display"]','[class*="model-select"]','[class*="modelSelect"]','[class*="model"] button','button[class*="model"]'];
    for (const s of sels) { const el = document.querySelector(s); if (el) { const t = (el.innerText || el.textContent || '').trim(); if (t) { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) return { text: t.slice(0, 60), tag: el.tagName.toLowerCase() }; } } }
    const all = Array.from(document.querySelectorAll('button, [role="button"]'));
    for (const el of all) { const t = (el.innerText || el.textContent || '').trim(); if (t && /deepseek|r1|v3|ocr|模型/i.test(t)) { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) return { text: t.slice(0, 60), tag: el.tagName.toLowerCase() }; } }
    return { text: '', tag: '' };
  })()`,

  setFileInput: (sel) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); return !!el; })()`,
  /* 输入区里已挂上的图片附件数量。
   * 新版网页版把待发送的图片渲染成 img[src^="blob:"]（实测约 64x64 缩略图），
   * 类名是 CSS Module 哈希、没有 aria-label，所以只能按 blob 前缀数。 */
  countBlobImages: `(() => Array.from(document.querySelectorAll('img'))
    .filter((e) => String(e.src || '').indexOf('blob:') === 0 && e.getBoundingClientRect().width > 8).length)()`,
};

/* ------------------------------------------------------------------ */
/* chat operations                                                     */
/* ------------------------------------------------------------------ */
// Keep transient browser errors out of the login history. Persist only confirmed transitions.
const loginStateByProfile = new Map();
let loginPollInFlight = false;
const loginCredentialsCache = new Map();
const autoLoginAttemptAt = new Map();
const autoLoginGraceUntil = new Map();
const autoLoginInFlight = new Set();
const autoLoginManualRequired = new Set();
let verificationPage = null;
let lastTaskPage = null;
let activeVerification = null;

async function showPage(page) {
  const cdp = browser.cdp;
  if (page.targetId) {
    const { windowId, bounds } = await cdp.call('Browser.getWindowForTarget', { targetId: page.targetId });
    if (bounds.windowState === 'minimized') {
      await cdp.call('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    }
  }
  await cdp.call('Page.bringToFront', {}, page.sessionId);
}


function rememberVerificationPage(pageId) {
  const page = pageInfo(pageId);
  if (page) verificationPage = { id: pageId, page };
}

function loginStatusPage() {
  if (verificationPage && pageInfo(verificationPage.id) === verificationPage.page) return verificationPage.id;
  if (lastTaskPage && pageInfo(lastTaskPage.id) === lastTaskPage.page) return lastTaskPage.id;
  if (thePage && pageInfo(thePage)) return thePage;
  return browser.pages.keys().next().value;
}

async function readLoginStatus(pageId) {
  const login = await evalJs(pageId, EXPR.loginState);
  if (login && !login.verificationRequired && verificationPage?.id === pageId &&
      verificationPage.page === pageInfo(pageId)) {
    const signal = await trustedLimitSignal(pageId, await pageLimitSignal(pageId));
    if (signal?.kind === 'captcha') return { ...login, needsLogin: true, verificationRequired: true };
  }
  return login;
}

function getLoginCredentials(profileName) {
  const key = String(profileName || 'default');
  if (loginCredentialsCache.has(key)) return loginCredentialsCache.get(key);
  let credentials = null;
  try { credentials = loginAutofill.loadCredentials(CFG.baseDir, key); }
  catch (error) { log('auto login credentials unavailable:', error && error.message); }
  loginCredentialsCache.set(key, credentials);
  return credentials;
}

function autoLoginGraceActive(profileName) {
  return (autoLoginGraceUntil.get(String(profileName || 'default')) || 0) > Date.now();
}

async function attemptAutomaticLogin(pageId, profileName, force) {
  const key = String(profileName || 'default');
  if (autoLoginInFlight.has(key)) return { attempted: false, reason: 'in_flight' };
  if (!force && autoLoginGraceActive(key)) return { attempted: false, reason: 'pending' };
  if (Date.now() - (autoLoginAttemptAt.get(key) || 0) < 90000) return { attempted: false, reason: 'cooldown' };
  const credentials = getLoginCredentials(key);
  if (!credentials) return { attempted: false, reason: 'not_configured' };
  autoLoginInFlight.add(key);
  try {
    const login = await readLoginStatus(pageId);
    if (!login || login.needsLogin !== true) return { attempted: false, reason: 'not_logged_out' };
    autoLoginAttemptAt.set(key, Date.now());
    autoLoginGraceUntil.set(key, Date.now() + 45000);
    const result = await evalJs(pageId, loginAutofill.buildAutoLoginExpression(credentials.account, credentials.password));
    if (result && result.status === 'submitted') {
      autoLoginAttemptAt.set(key, Date.now());
      autoLoginGraceUntil.set(key, Date.now() + 45000);
      autoLoginManualRequired.delete(key);
      log('auto login submitted; waiting for DeepSeek to confirm authentication (profile=' + key + ')');
      return { attempted: true, submitted: true };
    }
    if (result && result.status === 'human_verification') {
      autoLoginAttemptAt.set(key, Date.now());
      autoLoginGraceUntil.delete(key);
      autoLoginManualRequired.add(key);
      rememberVerificationPage(pageId);
      log('auto login paused: human verification required (profile=' + key + ')');
      return { attempted: true, humanVerification: true };
    }
    if (result && result.status === 'button_disabled') {
      autoLoginAttemptAt.set(key, Date.now());
      autoLoginManualRequired.add(key);
      log('auto login paused: login button is not ready (profile=' + key + ')');
    } else {
      autoLoginAttemptAt.set(key, Date.now());
      autoLoginManualRequired.add(key);
      log('auto login paused: login form not recognized (profile=' + key + ', status=' + ((result && result.status) || 'unknown') + ')');
    }
    return { attempted: false, reason: (result && result.status) || 'unknown' };
  } catch (error) {
    log('auto login attempt failed:', error && error.message);
    return { attempted: false, reason: 'error' };
  } finally {
    autoLoginInFlight.delete(key);
  }
}

function recordChatLoginState(profileName, login) {
  const state = login?.needsLogin === true ? 'login_required'
    : login?.hasChatInput === true && login?.needsLogin === false ? 'signed_in' : null;
  if (!state) return null;
  const previous = loginStateByProfile.get(profileName) || null;
  if (previous === state) return { state, previous, changed: false };
  loginStateByProfile.set(profileName, state);
  const event = { time: new Date().toISOString(), profile: profileName, previous, state };
  log('login state', JSON.stringify(event));
  try {
    fs.appendFileSync(path.join(CFG.baseDir, 'login-events.jsonl'), JSON.stringify(event) + '\n', 'utf8');
  } catch (err) {
    log('login state log write failed:', err.code || 'UNKNOWN');
  }
}

async function pollChatLoginState() {
  if (loginPollInFlight || !browser.cdp || !browser.profile) return;
  const cdp = browser.cdp;
  const profileName = browser.profile.name;
  const pageId = loginStatusPage();
  if (!pageId) return;
  loginPollInFlight = true;
  try {
    const login = await readLoginStatus(pageId);
    if (browser.cdp === cdp && browser.profile?.name === profileName) {
      recordChatLoginState(profileName, login);
      /* Auto-login is triggered by an active gateway request, not this background status poll. */
      if (login?.verificationRequired) {
        rememberVerificationPage(pageId);
      } else if (login?.needsLogin === false && login.hasChatInput === true) {
        if (!activeVerification && verificationPage?.id === pageId) verificationPage = null;
        autoLoginGraceUntil.delete(profileName);
        autoLoginAttemptAt.delete(profileName);
        autoLoginManualRequired.delete(profileName);
      }
    }
  } catch (err) { /* Browser unavailable for this sample. */ }
  finally { loginPollInFlight = false; }
}

