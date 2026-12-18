#!/usr/bin/env node
/**
 * dsweb-router —— DeepSeek Web 多账号轮换器
 *
 * 目标：三个服务（volunteer-bot / openclaw / dsh-web）只认一个地址，
 *       由本进程在 5688（账号1）与 5692（账号2）之间轮换，
 *       哪个号能用就用哪个；某个号挂了自动跳过并在冷却后回切。
 *
 * 判定一个号"能用"需要两个条件同时成立：
 *   1) 网关进程活着      → GET /v1/models 返回 200
 *   2) 浏览器已登录      → CDP /json/list 里存在会话页，且没有 sign_in 页
 *
 * 路由策略：
 *   - 默认轮询（round-robin）：连续请求交替打到两个号，天然二并发分流
 *   - 上游连接失败 / 5xx → 立刻换另一个号重试（最多试完所有上游）
 *   - 失败的上游进入冷却（默认 90s，连续失败翻倍到 300s 封顶）
 *   - 全部不可用时 fail-open：挑冷却最早结束的那个硬上，而不是直接报错
 *
 * 环境变量：
 *   ROUTER_KEY        上游鉴权 key（转发时使用，缺省读取 DSWEB_API_KEY）
 *   ROUTER_PORT       端口，默认 5700
 *   ROUTER_COOLDOWN   冷却毫秒，默认 90000
 *   ROUTER_HEALTH_MS  健康检查间隔，默认 25000
 *   ROUTER_STICKY     设为 1 则按请求体指纹粘会话，只在故障时切换
 */
'use strict';

const http = require('http');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const PORT = parseInt(process.env.ROUTER_PORT || '5700', 10);
const API_KEY = (process.env.ROUTER_KEY || process.env.DSWEB_API_KEY || '').trim();
const COOLDOWN_MS = parseInt(process.env.ROUTER_COOLDOWN || '90000', 10);
const COOLDOWN_MAX = 300000;
const HEALTH_MS = parseInt(process.env.ROUTER_HEALTH_MS || '25000', 10);
const STICKY = process.env.ROUTER_STICKY === '1';
const MAX_BODY = 64 * 1024 * 1024;
const UPSTREAM_TIMEOUT = 300000;
const TOOL_RETRY_MAX_SECONDS = 15;

/* Optional ROUTER_EXTRA_ACCOUNTS: [{"port":5693,"cdp":19125}].
 * Each entry must correspond to an independently signed-in gateway. */
function appendAccounts(defaults) {
  const additional = JSON.parse(process.env.ROUTER_EXTRA_ACCOUNTS || '[]');
  if (!Array.isArray(additional)) throw new Error('ROUTER_EXTRA_ACCOUNTS must be a JSON array');
  const used = new Set([PORT, ...defaults.flatMap(({ port, cdp }) => [port, cdp])]);
  return defaults.concat(additional.map((entry, i) => {
    const { port, cdp } = entry || {};
    for (const value of [port, cdp]) {
      if (!Number.isInteger(value) || value < 1 || value > 65535 || used.has(value)) {
        throw new Error('Invalid or duplicate port in ROUTER_EXTRA_ACCOUNTS entry ' + (i + 1));
      }
      used.add(value);
    }
    const index = defaults.length + i + 1;
    return { id: 'acct' + index, name: '账号' + index, host: defaults[0].host, port, cdp };
  }));
}

const UPSTREAMS = appendAccounts([
  { id: 'acct1', name: '账号1', host: '127.0.0.1', port: parseInt(process.env.ROUTER_ACCT1_PORT || '5688', 10), cdp: parseInt(process.env.ROUTER_ACCT1_CDP || '19123', 10) },
  { id: 'acct2', name: '账号2', host: '127.0.0.1', port: parseInt(process.env.ROUTER_ACCT2_PORT || '5692', 10), cdp: parseInt(process.env.ROUTER_ACCT2_CDP || '19124', 10) },
]).map((u) => ({
  ...u,
  up: false,          // 网关进程可达
  loggedIn: false,    // 浏览器已登录
  checked: false,     // 是否已完成过一次健康检查
  cooldownUntil: 0,
  fails: 0,           // 连续失败次数
  lastErr: '',
  lastOkAt: 0,
  served: 0,          // 累计服务请求数
  failTotal: 0,
  inflight: 0,        // 正在处理的请求数（负载感知用）
}));

let rr = 0;           // 轮询指针
const stickyMap = new Map(); // Legacy callers that only send a session header.
const bindingPath = process.env.ROUTER_BOT_BINDINGS || path.join(__dirname, 'router-bot-bindings.json');
const botBindings = new Map();
const pendingBotRequests = new Set();
try {
  const data = JSON.parse(fs.readFileSync(bindingPath, 'utf8'));
  for (const [id, binding] of Object.entries(data)) {
    if (/^[a-zA-Z0-9:_-]{1,128}$/.test(id) &&
        /^acct[1-9][0-9]*$/.test(binding?.account) &&
        /^[a-zA-Z0-9:_-]{1,180}$/.test(binding?.conversation)) {
      botBindings.set(id, {
        account: binding.account, conversation: binding.conversation, provisional: binding.provisional === true,
      });
    }
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

function ts() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function log(...a) { console.log(`[${ts()}]`, ...a); }

/* ---------------- 健康检查 ---------------- */

function httpGet(opts, timeout) {
  return new Promise((resolve) => {
    const req = http.request({ ...opts, method: 'GET', timeout }, (res) => {
      let buf = '';
      res.on('data', (c) => { if (buf.length < 200000) buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: buf }));
      res.on('error', () => resolve({ status: 0, body: '' }));
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', () => resolve({ status: 0, body: '' }));
    req.end();
  });
}

async function checkUpstream(u) {
  const models = await httpGet({
    host: u.host, port: u.port, path: '/v1/models',
    headers: API_KEY ? { Authorization: 'Bearer ' + API_KEY } : {},
  }, 8000);
  u.up = models.status === 200 && models.body.indexOf('deepseek') >= 0;

  if (!u.up) {
    u.loggedIn = false;
    u.lastErr = 'gateway down (status=' + models.status + ')';
    u.checked = true;
    return;
  }

  // 登录态：优先查网关 /login-status，准确识别网页验证弹窗与掉登录
  const loginRes = await httpGet({
    host: u.host, port: u.port, path: '/login-status',
    headers: API_KEY ? { Authorization: 'Bearer ' + API_KEY } : {},
  }, 4000);
  if (loginRes.status === 200) {
    try {
      const j = JSON.parse(loginRes.body);
      const st = j && j.status;
      const lg = (j && j.login) || {};
      if (st === 'verification_required' || lg.verificationRequired === true) {
        u.loggedIn = false;
        u.lastErr = 'verification_required (需人工完成网页验证)';
        u.checked = true;
        return;
      }
      if (st === 'signed_out' || lg.sessionExpired === true) {
        u.loggedIn = false;
        u.lastErr = 'not signed in (会话已过期)';
        u.checked = true;
        return;
      }
      if (st === 'signed_in' || lg.needsLogin === false) {
        u.loggedIn = true;
        u.lastErr = '';
        u.checked = true;
        return;
      }
    } catch (e) { /* 回退到 CDP 探测 */ }
  }

  // 冷启动未拉起浏览器（unavailable）或探测异常时，回退看 CDP 页面
  const cdp = await httpGet({ host: '127.0.0.1', port: u.cdp, path: '/json/list' }, 6000);
  let hasConv = false, hasSignIn = false;
  if (cdp.status === 200) {
    try {
      const pages = JSON.parse(cdp.body).filter((t) => t.type === 'page').map((t) => t.url || '');
      hasConv = pages.some((s) => s.indexOf('/a/chat/s/') >= 0);
      hasSignIn = pages.some((s) => s.indexOf('sign_in') >= 0);
    } catch (e) { /* 解析失败按未知处理 */ }
  }
  u.loggedIn = hasConv ? true : (hasSignIn ? false : true);
  if (!u.loggedIn) u.lastErr = 'not signed in (CDP 停在 sign_in)';
  u.checked = true;
}

async function healthLoop() {
  await Promise.all(UPSTREAMS.map(checkUpstream));
  const line = UPSTREAMS.map((u) => {
    const st = u.up ? (u.loggedIn ? 'OK' : 'NO-LOGIN') : 'DOWN';
    return `${u.name}=${st}${u.cooldownUntil > Date.now() ? '(cooldown)' : ''}`;
  }).join('  ');
  log('[health]', line);
  setTimeout(healthLoop, HEALTH_MS);
}

/* ---------------- 选择上游 ---------------- */

function isUsable(u) {
  return u.up && u.loggedIn && u.cooldownUntil <= Date.now();
}

function pick(exclude, allowUnavailable = true) {
  const skip = exclude || new Set();
  const cand = UPSTREAMS.filter((u) => !skip.has(u.id));

  if (STICKY && skip.size === 0 && stickyMap.size) { /* 粘性模式走 handle 里单独逻辑 */ }

  const live = cand.filter(isUsable);
  if (live.length) {
    /* 负载感知：先挑 inflight 最小的那批，再在其中轮询。
     * 这样两个请求会分到两个账号，而不是全压在同一个上。 */
    const minLoad = Math.min.apply(null, live.map((u) => u.inflight || 0));
    const idle = live.filter((u) => (u.inflight || 0) === minLoad);
    for (let i = 0; i < UPSTREAMS.length; i++) {
      const idx = (rr + i) % UPSTREAMS.length;
      const u = UPSTREAMS[idx];
      if (idle.indexOf(u) >= 0) { rr = (idx + 1) % UPSTREAMS.length; return u; }
    }
    return idle[0];
  }
  // 没有健康上游：挑冷却最早结束的硬上（fail-open），别让请求直接死掉
  if (allowUnavailable && cand.length) {
    return cand.slice().sort((a, b) => a.cooldownUntil - b.cooldownUntil)[0];
  }
  return null;
}

function markFail(u, reason) {
  u.fails += 1;
  u.failTotal += 1;
  u.lastErr = String(reason || 'error').slice(0, 160);
  const cd = Math.min(COOLDOWN_MS * Math.pow(2, Math.max(0, u.fails - 1)), COOLDOWN_MAX);
  u.cooldownUntil = Date.now() + cd;
  log(`[fail] ${u.name} ${u.lastErr} → 冷却 ${Math.round(cd / 1000)}s`);
}

function markOk(u) {
  u.fails = 0;
  u.lastOkAt = Date.now();
  u.served += 1;
}

/* ---------------- 请求转发 ---------------- */

function statusPayload() {
  const now = Date.now();
  return {
    router: 'dsweb-router',
    port: PORT,
    mode: STICKY ? 'sticky' : 'round-robin',
    now: ts(),
    upstreams: UPSTREAMS.map((u) => ({
      id: u.id,
      name: u.name,
      addr: `${u.host}:${u.port}`,
      gateway: u.up ? 'up' : 'down',
      login: u.loggedIn ? 'in' : 'out',
      usable: isUsable(u),
      cooldownSec: u.cooldownUntil > now ? Math.ceil((u.cooldownUntil - now) / 1000) : 0,
      served: u.served,
      inflight: u.inflight || 0,
      failTotal: u.failTotal,
      lastErr: u.lastErr,
      lastOk: u.lastOkAt ? new Date(u.lastOkAt).toLocaleString('zh-CN') : '-',
    })),
  };
}

function statusPage() {
  const d = statusPayload();
  const rows = d.upstreams.map((u) => {
    const color = u.usable ? '#16a34a' : (u.gateway === 'up' ? '#d97706' : '#dc2626');
    const label = u.usable ? '可用' : (u.gateway === 'up' ? (u.login === 'out' ? '未登录' : '冷却中') : '离线');
    return `<tr>
      <td style="padding:10px 14px;border-bottom:1px solid #1e293b">${u.name}</td>
      <td style="padding:10px 14px;border-bottom:1px solid #1e293b;color:#94a3b8">${u.addr}</td>
      <td style="padding:10px 14px;border-bottom:1px solid #1e293b"><b style="color:${color}">${label}</b></td>
      <td style="padding:10px 14px;border-bottom:1px solid #1e293b;text-align:right">${u.served}</td>
      <td style="padding:10px 14px;border-bottom:1px solid #1e293b;text-align:right">${u.failTotal}</td>
      <td style="padding:10px 14px;border-bottom:1px solid #1e293b;color:#94a3b8;font-size:12px">${u.lastErr || '-'}</td>
    </tr>`;
  }).join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="5">
<title>DSWeb 账号轮换器</title></head>
<body style="margin:0;background:#0b1220;color:#e2e8f0;font:14px/1.6 -apple-system,'Segoe UI','Microsoft YaHei',sans-serif">
<div style="max-width:900px;margin:0 auto;padding:32px 20px">
  <h1 style="font-size:20px;margin:0 0 4px">DSWeb 账号轮换器</h1>
  <p style="margin:0 0 22px;color:#94a3b8;font-size:13px">端口 ${d.port} · 策略 ${d.mode} · ${d.now}</p>
  <table style="width:100%;border-collapse:collapse;background:#111a2e;border-radius:10px;overflow:hidden">
    <thead><tr style="background:#16233c;text-align:left">
      <th style="padding:10px 14px;font-weight:600">账号</th>
      <th style="padding:10px 14px;font-weight:600">上游</th>
      <th style="padding:10px 14px;font-weight:600">状态</th>
      <th style="padding:10px 14px;font-weight:600;text-align:right">已服务</th>
      <th style="padding:10px 14px;font-weight:600;text-align:right">失败</th>
      <th style="padding:10px 14px;font-weight:600">最近错误</th>
    </tr></thead><tbody>${rows}</tbody>
  </table>
  <p style="color:#64748b;font-size:12px;margin-top:18px">每 5 秒自动刷新 · JSON: <code style="color:#94a3b8">/status</code></p>
</div></body></html>`;
}

function isToolContinuation(req, body) {
  if (req.method !== 'POST' || !['/v1/chat/completions', '/chat/completions'].includes(req.url.split('?')[0])) return false;
  try {
    const { messages } = JSON.parse(body);
    return Array.isArray(messages) && messages.at(-1)?.role === 'tool';
  } catch {
    return false;
  }
}

const BOT_TEMPORARY_CODES = new Set(['LOCAL_RATE_LIMIT', 'LOCAL_HOURLY_LIMIT', 'QUEUE_UNSENT', 'GATEWAY_BUSY', 'CONVERSATION_BUSY']);
const BOT_RETRY_CODES = new Set([
  'ACCOUNT_SETUP_ACTIVE', 'ACCOUNT_NO_READY', 'CHAT_RATE_LIMITED', 'CHAT_QUOTA_EXHAUSTED',
  'CHAT_LOGIN_REQUIRED', 'CONVERSATION_LOGIN_REQUIRED', 'PROTECTION_STATE_ERROR',
]);

function shortConversation(id) {
  return id.includes(':m:') ? id.slice(-12) : id.slice(0, 22);
}

function routeLog(event, context, extra = {}) {
  log('[bot route] ' + JSON.stringify({ event, session: context?.id?.slice(0, 22), ...extra }));
}

function writeBotBinding(context, binding) {
  const current = botBindings.get(context.id);
  if (current?.account === binding?.account &&
      current?.conversation === binding?.conversation &&
      Boolean(current?.provisional) === Boolean(binding?.provisional)) return true;
  const updated = Object.fromEntries(botBindings);
  if (binding) updated[context.id] = binding;
  else delete updated[context.id];
  const tmp = bindingPath + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(updated), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, bindingPath);
    if (binding) botBindings.set(context.id, binding);
    else botBindings.delete(context.id);
    return true;
  } catch (error) {
    routeLog('binding_write_failed', context, { account: binding?.account, reason: error.code || 'write_failed' });
    return false;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* renamed or absent */ }
  }
}

function reserveBotBinding(context, account, conversation) {
  const prior = botBindings.get(context.id);
  if (prior?.account === account && prior?.conversation === conversation) return () => true;
  if (!writeBotBinding(context, { account, conversation, provisional: true })) return null;
  // Only call this when the request is known not to have been accepted.
  return () => writeBotBinding(context, prior);
}

function saveBotBinding(context, account, conversation) {
  return writeBotBinding(context, { account, conversation, provisional: false });
}

function sendBotUnavailable(res, context, reason, busy) {
  if (res.destroyed || res.writableEnded) return;
  routeLog(busy ? 'hold' : 'fallback', context, { account: context.bound?.account, reason });
  res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: {
    code: busy ? 'DSWEB_BUSY' : 'NO_DSWEB_ACCOUNT',
    message: busy ? '原 DeepSeek 会话暂时忙，请稍后重试' : '当前没有可用的 DeepSeek 账号',
    type: 'upstream_error',
  } }));
}

async function botReadiness(u, allowToolGap) {
  if (u.cooldownUntil > Date.now()) return { u, reason: 'gateway_cooldown' };
  const endpoint = { host: u.host, port: u.port,
    headers: API_KEY ? { Authorization: 'Bearer ' + API_KEY } : {} };
  const result = await httpGet({ ...endpoint, path: '/send-protection' }, 1200);
  if (result.status !== 200) {
    return u.checked && !u.up ? { u, reason: 'gateway_down' }
      : { u, reason: 'health_unconfirmed', busy: true };
  }
  try {
    const state = JSON.parse(result.body);
    if (state.ok !== true || typeof state.busy !== 'boolean') return { u, reason: 'health_unconfirmed', busy: true };
    if (state.pause) return { u, reason: /^[A-Z_]+$/.test(state.pause.code) ? state.pause.code : 'account_paused' };
    if (state.busy || u.inflight) return { u, reason: 'gateway_busy', busy: true };
    if (state.hourlyLimited) return { u, reason: 'local_hourly_limit', busy: true };
    if (Number(state.nextSendAt) > Date.now() && !allowToolGap) return { u, reason: 'local_send_gap', busy: true };
    if (!u.up || !u.loggedIn) {
      const login = await httpGet({ ...endpoint, path: '/login-status' }, 1200);
      const needsLogin = login.status === 200 ? JSON.parse(login.body)?.login?.needsLogin : undefined;
      if (needsLogin === true) return { u, reason: 'sign_in_required' };
      if (needsLogin !== false) return { u, reason: 'health_unconfirmed', busy: true };
      u.up = true;
      u.loggedIn = true;
    }
    return { u, ready: true };
  } catch {
    return { u, reason: 'health_unconfirmed', busy: true };
  }
}

async function routeBot(req, body, res, context) {
  const { bound, tried } = context;
  if (context.background && (!bound || bound.provisional)) {
    return sendBotUnavailable(res, context, 'background_requires_existing_session', true);
  }
  const origin = bound && UPSTREAMS.find(u => u.id === bound.account);
  let primary;
  if (origin && !tried.has(origin.id)) {
    primary = await botReadiness(origin, isToolContinuation(req, body));
    if (res.destroyed || res.writableEnded) return;
    if (primary.busy || (primary.ready && origin.inflight)) {
      return sendBotUnavailable(res, context, primary.reason || 'gateway_busy', true);
    }
    if (primary.ready) {
      routeLog('resume', context, { account: origin.id, conversation: shortConversation(bound.conversation) });
      tried.add(origin.id);
      proxy(origin, req, body, res, tried, false, context, bound.conversation);
      return;
    }
    context.reason = primary.reason;
    routeLog('skip', context, { account: origin.id, reason: primary.reason });
  }
  if (context.background) return sendBotUnavailable(res, context, 'background_requires_existing_session', true);
  const candidates = UPSTREAMS.filter(u => u !== origin && !tried.has(u.id));
  const checks = await Promise.all(candidates.map(u => botReadiness(u, false)));
  if (res.destroyed || res.writableEnded) return;
  for (const check of checks) {
    if (!check.ready) routeLog('skip', context, { account: check.u.id, reason: check.reason });
  }
  const ready = checks.filter(check => check.ready && !check.u.inflight && isUsable(check.u)).map(check => check.u);
  const excluded = new Set(UPSTREAMS.filter(u => !ready.includes(u)).map(u => u.id));
  const next = pick(excluded, false);
  if (!next) {
    const busy = context.busy || checks.some(check => check.busy || (check.ready && check.u.inflight));
    return sendBotUnavailable(res, context, busy ? 'available_accounts_busy' : (context.reason || 'accounts_unavailable'), busy);
  }
  // Keep one destination conversation for each original binding and backup.
  const generation = bound && createHash('sha256').update(bound.conversation + '\0' + next.id).digest('hex').slice(0, 24);
  const conversation = bound ? context.id + ':m:' + generation : context.id;
  routeLog(bound ? 'migrate' : (tried.size ? 'retry' : 'new'), context, {
    account: next.id, from: bound?.account, reason: context.reason,
    conversation: shortConversation(conversation),
  });
  tried.add(next.id);
  proxy(next, req, body, res, tried, false, context, conversation);
}

function proxy(u, req, body, res, tried, waitedForTool = false, bot = null, conversation = '') {
  const releaseReservation = bot && !bot.background ? reserveBotBinding(bot, u.id, conversation) : () => true;
  if (!releaseReservation) return sendBotUnavailable(res, bot, 'binding_write_failed', true);
  u.inflight = (u.inflight || 0) + 1;
  let _dec = false;
  const releaseSlot = () => {
    if (_dec) return;
    _dec = true;
    u.inflight = Math.max(0, (u.inflight || 1) - 1);
  };
  res.on('close', releaseSlot);
  res.on('finish', releaseSlot);

  const headers = Object.assign({}, req.headers);
  delete headers['x-forwarded-for'];
  if (bot && conversation) headers['x-dsweb-conversation-id'] = conversation;
  headers.host = `${u.host}:${u.port}`;
  if (API_KEY) headers.authorization = 'Bearer ' + API_KEY;
  headers['content-length'] = Buffer.byteLength(body);

  const canRetry = req.method === 'GET' || req.method === 'HEAD';
  let settled = false;
  const pr = http.request({
    host: u.host, port: u.port, path: req.url, method: req.method,
    headers, timeout: UPSTREAM_TIMEOUT,
  }, (pres) => {
    if (bot && pres.statusCode >= 400) {
      settled = true;
      const chunks = [];
      let size = 0;
      pres.on('data', chunk => {
        size += chunk.length;
        if (size <= 65536) chunks.push(chunk);
      });
      pres.on('error', error => res.destroy(error));
      pres.on('end', () => {
        if (res.destroyed || res.writableEnded) return;
        const responseBody = Buffer.concat(chunks);
        let code;
        try { if (size <= 65536) code = JSON.parse(responseBody).error?.code; } catch { /* terminal error */ }
        if (BOT_TEMPORARY_CODES.has(code) && bot.bound?.account === u.id) {
          releaseSlot();
          sendBotUnavailable(res, bot, releaseReservation() ? code : 'binding_write_failed', true);
          return;
        }
        if (BOT_RETRY_CODES.has(code) || BOT_TEMPORARY_CODES.has(code)) {
          releaseSlot();
          if (!releaseReservation()) return sendBotUnavailable(res, bot, 'binding_write_failed', true);
          bot.reason = code;
          bot.busy ||= BOT_TEMPORARY_CODES.has(code);
          routeLog('rejected', bot, { account: u.id, reason: code });
          void routeBot(req, body, res, bot);
          return;
        }
        routeLog('terminal', bot, { account: u.id, reason: /^[A-Z_]+$/.test(code || '') ? code : 'HTTP_' + pres.statusCode });
        if (size > 65536) {
          res.writeHead(502);
          res.end();
          return;
        }
        res.writeHead(pres.statusCode, pres.headers);
        res.end(responseBody);
      });
      return;
    }
    const retryAfter = Number(pres.headers['retry-after']);
    if (pres.statusCode === 429 && !waitedForTool &&
        Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= TOOL_RETRY_MAX_SECONDS &&
        isToolContinuation(req, body)) {
      // Only the local pre-send guard guarantees this tool result was not submitted.
      settled = true;
      const chunks = [];
      pres.on('data', chunk => chunks.push(chunk));
      pres.on('error', error => res.destroy(error));
      pres.on('end', () => {
        if (res.destroyed || res.writableEnded) return;
        const responseBody = Buffer.concat(chunks);
        let code;
        try { code = JSON.parse(responseBody).error?.code; } catch { /* return original 429 */ }
        if (code !== 'LOCAL_RATE_LIMIT') {
          res.writeHead(429, pres.headers);
          res.end(responseBody);
          return;
        }
        log('[tool] ' + u.id + ' waiting ' + retryAfter + 's for local send spacing');
        const timer = setTimeout(() => {
          releaseSlot();
          if (!res.destroyed && !res.writableEnded) proxy(u, req, body, res, tried, true);
        }, retryAfter * 1000 + 100);
        res.once('close', () => clearTimeout(timer));
      });
      return;
    }
    // Only read requests may be repeated against a second gateway.
    if (canRetry && pres.statusCode >= 500 && pres.statusCode !== 501 && !res.headersSent) {
      let b = '';
      pres.on('data', (c) => { if (b.length < 400) b += c; });
      pres.on('end', () => {
        if (settled) return;
        settled = true;
        markFail(u, 'HTTP ' + pres.statusCode + ' ' + b.replace(/\s+/g, ' ').slice(0, 100));
        retry();
      });
      return;
    }
    settled = true;
    res.writeHead(pres.statusCode || 502, pres.headers);
    pres.on('error', (error) => res.destroy(error));
    pres.pipe(res);
    pres.on('end', () => {
      if (pres.statusCode < 400) markOk(u);
      if (bot && pres.statusCode === 200 && pres.complete && !res.destroyed) {
        saveBotBinding(bot, u.id, conversation);
        routeLog('completed', bot, { account: u.id });
      }
    });
  });

  function retry() {
    if (res.headersSent || res.writableEnded) { try { res.destroy(); } catch (e) {} return; }
    const next = pick(tried);
    if (!next) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: { message: '所有 DeepSeek 账号均不可用', type: 'upstream_error' } }));
    }
    log(`[switch] ${u.name} → ${next.name}`);
    tried.add(u.id);
    proxy(next, req, body, res, tried);
  }

  pr.on('timeout', () => pr.destroy(new Error('upstream timeout')));
  pr.on('error', (e) => {
    if (settled) return;
    settled = true;
    if (res.destroyed || res.writableEnded) return;
    markFail(u, e.code || e.message);
    if (bot && e.code === 'ECONNREFUSED') {
      releaseSlot();
      if (!releaseReservation()) return sendBotUnavailable(res, bot, 'binding_write_failed', true);
      bot.reason = 'gateway_refused';
      routeLog('rejected', bot, { account: u.id, reason: bot.reason });
      void routeBot(req, body, res, bot);
      return;
    }
    if (bot) routeLog('terminal', bot, { account: u.id, reason: 'SEND_UNCONFIRMED' });
    if (canRetry) return retry();
    if (res.headersSent) return res.destroy();
    const unavailable = e.code === 'ECONNREFUSED';
    const code = unavailable ? 'GATEWAY_UNAVAILABLE' : 'SEND_UNCONFIRMED';
    const message = unavailable
      ? '选定的网关暂时无法连接，请稍后重试。'
      : '网关连接中断，无法确认请求是否已提交，请先查看原会话。';
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: { code, message, type: 'upstream_error' } }));
  });
  res.on('close', () => { try { pr.destroy(); } catch (e) {} });
  pr.end(body);
}

function handle(req, res) {
  if (req.method === 'GET' && (req.url === '/status' || req.url === '/')) {
    if (req.url === '/status') {
      const body = JSON.stringify(statusPayload(), null, 2);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(body);
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(statusPage());
  }

  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BODY) { req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    if (req.method === 'POST' && req.headers['x-dsweb-route'] === 'qq-bot' &&
        ['/v1/chat/completions', '/chat/completions'].includes(req.url.split('?')[0])) {
      const requested = String(req.headers['x-dsweb-conversation-id'] || '');
      const sid = String(req.headers['x-session-id'] || '');
      const id = /^[a-zA-Z0-9:_-]{1,128}$/.test(requested) ? requested :
        (sid ? 'qq-legacy:' + createHash('sha256').update(sid).digest('hex').slice(0, 40) : '');
      const background = req.headers['x-dsweb-background'] === '1';
      const context = { id, bound: botBindings.get(id), tried: new Set(), reason: '', busy: false, background };
      if (!id) return sendBotUnavailable(res, context, 'missing_conversation_id', true);
      if (pendingBotRequests.has(id)) return sendBotUnavailable(res, context, 'conversation_inflight', true);
      pendingBotRequests.add(id);
      res.once('close', () => pendingBotRequests.delete(id));
      void routeBot(req, body, res, context);
      return;
    }
    let u = null;
    /* 会话粘性：按 X-Session-Id（群号/QQ号）固定账号。
     * 同一会话始终用同一个 DeepSeek 账号，避免上下文和风格分裂。
     * 绑定的账号不可用时才改派，并记录新绑定。 */
    const sid = String(req.headers['x-session-id'] || '').trim();
    if (sid) {
      const bound = stickyMap.get(sid);
      if (bound) {
        u = UPSTREAMS.find((x) => x.id === bound && isUsable(x)) || null;
        if (!u) log(`[sticky] ${sid} 绑定的 ${bound} 不可用，改派`);
      }
    }
    if (!u) {
      u = pick(new Set());
      if (sid && u) {
        stickyMap.set(sid, u.id);
        log(`[sticky] ${sid} -> ${u.name}`);
      }
    }
    if (!u) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: { message: '没有可用的 DeepSeek 账号', type: 'upstream_error' } }));
    }
    proxy(u, req, body, res, new Set([u.id]));
  });
}

/* ---------------- 启动 ---------------- */

function listen(addr) {
  const s = http.createServer(handle);
  s.requestTimeout = 0;
  s.headersTimeout = 65000;
  s.keepAliveTimeout = 120000;
  s.on('error', (e) => log(`[listen] ${addr}:${PORT} 失败 ${e.code}`));
  s.listen(PORT, addr, () => log(`[listen] http://${addr}:${PORT}`));
}

log(`dsweb-router 启动 port=${PORT} mode=${STICKY ? 'sticky' : 'round-robin'} key=${API_KEY ? 'set' : 'MISSING'}`);
listen('127.0.0.1');
listen('127.0.0.1');
healthLoop();
