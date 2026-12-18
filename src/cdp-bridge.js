#!/usr/bin/env node
/* cdp-bridge.js —— 用 Chromium 自己的调试协议拿「原生画面」
 *
 * 为什么不用 noVNC：
 *   VNC 是把整个 Xvfb 桌面按 RFB 协议逐块重编码，1280x900 全屏、画质被压到 3/8，
 *   还有 200~600ms 的编码+传输延迟；而且只能绑在 tailnet 上，公网 Funnel 完全打不开。
 *
 * 这里改成直接问 Chromium：Page.captureScreenshot 出的是浏览器自己渲染的原生像素，
 * 实测 1280x900 JPEG 约 90KB、耗时 130ms，颜色和文字都是「真」的。
 * 点击/输入也用 CDP 的 Input.* 直接派发，等价于真人操作。
 *
 * 只监听 127.0.0.1，由 dsweb-admin(Flask) 带 Basic Auth 反向代理出去。
 */
'use strict';

const http = require('http');

const PORT = parseInt(process.env.CDP_BRIDGE_PORT || '5692', 10);
const HOST = process.env.CDP_BRIDGE_HOST || '127.0.0.1';
const CDP = process.env.CDP_HTTP || 'http://127.0.0.1:19123';
const MAX_CONN = 3;

/** targetId -> { ws, id, pending, targetId } */
const pool = new Map();
/** 用户当前选中的页面；为空则自动挑一个 */
let pinned = null;

// ───────────────────────── CDP 基础 ─────────────────────────

async function listTargets() {
  const r = await fetch(CDP + '/json/list', { signal: AbortSignal.timeout(4000) });
  const all = await r.json();
  return all
    .filter((t) => t.type === 'page')
    .map((t) => ({ id: t.id, title: t.title, url: t.url, ws: t.webSocketDebuggerUrl }));
}

function dropConn(id) {
  const c = pool.get(id);
  if (!c) return;
  pool.delete(id);
  try { c.ws.close(); } catch (e) { /* ignore */ }
}

async function openConn(target) {
  const alive = pool.get(target.id);
  if (alive && alive.ws.readyState === 1) return alive;
  if (alive) dropConn(target.id);
  while (pool.size >= MAX_CONN) dropConn(pool.keys().next().value);

  const ws = new WebSocket(target.ws);
  const conn = { ws, id: 0, pending: new Map(), targetId: target.id };

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP 连接超时')), 8000);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('CDP 连接失败')); };
  });

  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    const slot = conn.pending.get(msg.id);
    if (!slot) return;
    conn.pending.delete(msg.id);
    slot.resolve(msg);
  };
  ws.onclose = () => { if (pool.get(target.id) === conn) pool.delete(target.id); };

  await ready;
  pool.set(target.id, conn);
  return conn;
}

function send(conn, method, params) {
  return new Promise((resolve, reject) => {
    const id = ++conn.id;
    const timer = setTimeout(() => {
      if (conn.pending.delete(id)) reject(new Error(method + ' 超时'));
    }, 20000);
    conn.pending.set(id, {
      resolve: (m) => { clearTimeout(timer); resolve(m); },
      reject,
    });
    conn.ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
}

async function pickTarget() {
  const targets = await listTargets();
  if (!targets.length) throw new Error('Chromium 没有可用页面');
  if (pinned) {
    const hit = targets.find((t) => t.id === pinned);
    if (hit) return hit;
    pinned = null;
  }
  return targets[0];
}

// ───────────────────────── HTTP ─────────────────────────

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { resolve({}); }
    });
  });
}

function json(res, obj, code) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code || 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function jpeg(res, buf) {
  res.writeHead(200, {
    'Content-Type': 'image/jpeg',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

const QUALITY = 72;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;

  try {
    // 页面列表
    if (path === '/pages') {
      const targets = await listTargets();
      const cur = pinned || (targets[0] && targets[0].id) || null;
      return json(res, {
        ok: true,
        current: cur,
        pages: targets.map((t) => ({ id: t.id, title: t.title, url: t.url })),
      });
    }

    // 切换页面
    if (path === '/select' && req.method === 'POST') {
      const body = await readBody(req);
      const id = String(body.id || '');
      const targets = await listTargets();
      if (!targets.some((t) => t.id === id)) return json(res, { ok: false, error: '页面不存在' }, 404);
      pinned = id;
      return json(res, { ok: true, current: id });
    }

    // 截图（原生像素）
    if (path === '/shot') {
      const target = await pickTarget();
      const conn = await openConn(target);
      const r = await send(conn, 'Page.captureScreenshot', {
        format: 'jpeg', quality: QUALITY, captureBeyondViewport: false, fromSurface: true,
      });
      if (!r.result || !r.result.data) {
        return json(res, { ok: false, error: '截图失败' }, 502);
      }
      return jpeg(res, Buffer.from(r.result.data, 'base64'));
    }

    // 页面尺寸 / 标题
    if (path === '/info') {
      const target = await pickTarget();
      const conn = await openConn(target);
      const r = await send(conn, 'Runtime.evaluate', {
        expression: 'JSON.stringify({w:innerWidth,h:innerHeight,dpr:devicePixelRatio,title:document.title,url:location.href})',
        returnByValue: true,
      });
      let info = {};
      try { info = JSON.parse(r.result.result.value); } catch (e) { /* ignore */ }
      return json(res, { ok: true, id: target.id, ...info });
    }

    // 点击
    if (path === '/click' && req.method === 'POST') {
      const b = await readBody(req);
      const x = Number(b.x), y = Number(b.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return json(res, { ok: false, error: '坐标非法' }, 400);
      const target = await pickTarget();
      const conn = await openConn(target);
      const button = b.button === 'right' ? 'right' : 'left';
      const common = { x, y, button, clickCount: 1, buttons: button === 'right' ? 2 : 1 };
      await send(conn, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
      await send(conn, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...common });
      await send(conn, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...common, buttons: 0 });
      return json(res, { ok: true });
    }

    // 滚动
    if (path === '/scroll' && req.method === 'POST') {
      const b = await readBody(req);
      const x = Number(b.x) || 640;
      const y = Number(b.y) || 450;
      const dy = Number(b.dy) || 0;
      const dx = Number(b.dx) || 0;
      const target = await pickTarget();
      const conn = await openConn(target);
      await send(conn, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy, button: 'none', buttons: 0,
      });
      return json(res, { ok: true });
    }

    // 输入文本（走 insertText，中文/emoji 都支持）
    if (path === '/type' && req.method === 'POST') {
      const b = await readBody(req);
      const text = String(b.text || '').slice(0, 4000);
      if (!text) return json(res, { ok: false, error: '空文本' }, 400);
      const target = await pickTarget();
      const conn = await openConn(target);
      await send(conn, 'Input.insertText', { text });
      return json(res, { ok: true });
    }

    // 特殊按键（Enter / Backspace / Tab / Escape / 方向键）
    if (path === '/key' && req.method === 'POST') {
      const b = await readBody(req);
      const map = {
        Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
        Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
        Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
        Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
        ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
        ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
        ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
        ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
        PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
        PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
        Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
        End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
      };
      const key = String(b.key || '');
      const spec = map[key];
      if (!spec) return json(res, { ok: false, error: '不支持的按键' }, 400);
      const target = await pickTarget();
      const conn = await openConn(target);
      await send(conn, 'Input.dispatchKeyEvent', { type: 'keyDown', ...spec });
      await send(conn, 'Input.dispatchKeyEvent', { type: 'keyUp', ...spec, text: undefined });
      return json(res, { ok: true });
    }

    // 强制重载页面
    if (path === '/reload' && req.method === 'POST') {
      const target = await pickTarget();
      const conn = await openConn(target);
      await send(conn, 'Page.reload', { ignoreCache: false });
      return json(res, { ok: true });
    }

    return json(res, { ok: false, error: '未知接口' }, 404);
  } catch (err) {
    return json(res, { ok: false, error: String(err.message || err).slice(0, 300) }, 500);
  }
});

server.listen(PORT, HOST, () => {
  console.log('cdp-bridge listening on http://' + HOST + ':' + PORT + '  (CDP ' + CDP + ')');
});

process.on('SIGTERM', () => { for (const id of [...pool.keys()]) dropConn(id); server.close(() => process.exit(0)); });
process.on('SIGINT', () => { for (const id of [...pool.keys()]) dropConn(id); server.close(() => process.exit(0)); });
