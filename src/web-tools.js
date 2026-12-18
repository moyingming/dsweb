'use strict';
/* web-tools.js — DeepSeek 官方 Search / Fetch API 的本地免费替代实现（零外部依赖）。
 *
 * 兼容官方接口协议：
 *   POST /v1/tools/search  → { results: [{ rerank_score, title, url, snippet, summary, content }] }
 *   POST /v1/tools/fetch   → { title, content }
 *
 * 两全其美混合架构（hybrid，默认）：
 *   1. 优先走 DeepSeek 网页版「智能搜索」（driver.webSearch 截流即停，拿官方同源 SEARCH 结果）；
 *   2. 10 分钟本地 TTL 缓存：重复/相近查询 0ms 命中，零网页请求；
 *   3. 300ms 并发合批（Coalescing）：同一轮并发到达的多个搜索自动合并为 1 次网页版搜索，
 *      DeepSeek 原生多 query 召回后再按各自 query 重排拆回；
 *   4. 网页版掉登录/验证码/限流/无搜索结果时自动无缝回退到直连聚合引擎（Bing/DDG/360）+ 摘要增强；
 *   5. /v1/tools/fetch 两级抓取：静态页直连 HTTP 秒转 Markdown；JS 渲染空壳页或基础 403 自动回退
 *      Chrome 临时标签渲染提取（不碰 chat.deepseek.com，不占发送保护）。
 */
const { retryHeaders } = require('./send-protection.js');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const zlib = require('node:zlib');
const { execFile } = require('node:child_process');

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_SEARCH_TIMEOUT_MS = Math.max(3000, parseInt(process.env.DSWEB_SEARCH_TIMEOUT_MS, 10) || 12000);
const DEFAULT_FETCH_TIMEOUT_MS = Math.max(3000, parseInt(process.env.DSWEB_FETCH_TIMEOUT_MS, 10) || 15000);
const DEFAULT_CACHE_TTL_MS = Math.max(0, parseInt(process.env.DSWEB_SEARCH_CACHE_TTL_MS, 10) || 10 * 60 * 1000);
const DEFAULT_COALESCE_MS = Math.max(0, parseInt(process.env.DSWEB_SEARCH_COALESCE_MS, 10) || 300);
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const MAX_URL_LEN = 8192;
const MAX_QUERY_LEN = 512;
const MAX_CONTENT_CHARS = 48000;
const SEARCH_BACKENDS = new Set(['hybrid', 'dsweb', 'direct']);

function toolError(code, message, statusCode = 400) {
  return Object.assign(new Error(code + ': ' + message), { code, statusCode });
}

/* ---------- HTML 实体解码与基础文本工具 ---------- */
const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®', trade: '™',
  middot: '·', bull: '•', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  laquo: '«', raquo: '»', times: '×', divide: '÷', plusmn: '±', deg: '°',
  ensp: ' ', emsp: ' ', thinsp: ' ', zwnj: '', zwj: '',
};

function decodeHtmlEntities(input) {
  return String(input || '').replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (full, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
      try { return String.fromCodePoint(code); } catch { return ''; }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named !== undefined ? named : full;
  });
}

function stripTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' '))
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateText(text, maxChars) {
  const s = String(text || '').trim();
  if (!s || s.length <= maxChars) return s;
  return s.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…';
}

/* ---------- 字符集解码（UTF-8 / GB18030 / GBK / Big5 等） ---------- */
function detectCharset(contentType, buf) {
  const ctMatch = /charset\s*=\s*["']?([a-zA-Z0-9._-]+)/i.exec(String(contentType || ''));
  let raw = ctMatch ? ctMatch[1] : '';
  if (!raw && buf && buf.length) {
    const head = buf.slice(0, 2048).toString('latin1');
    const meta1 = /<meta[^>]+charset\s*=\s*["']?([a-zA-Z0-9._-]+)/i.exec(head);
    const meta2 = /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([a-zA-Z0-9._-]+)/i.exec(head);
    raw = (meta1 && meta1[1]) || (meta2 && meta2[1]) || '';
  }
  const label = String(raw || 'utf-8').trim().toLowerCase();
  if (label === 'gb2312' || label === 'gbk' || label === 'x-gbk' || label === 'cp936') return 'gb18030';
  return label || 'utf-8';
}

function decodeBuffer(buf, contentType) {
  if (!buf || !buf.length) return '';
  const charset = detectCharset(contentType, buf);
  try {
    return new TextDecoder(charset, { fatal: false }).decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

/* ---------- 代理探测与纯 Node HTTP/HTTPS 请求 ---------- */
let cachedWinProxy = { at: 0, url: '' };

function shouldBypassProxy(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true;
  const noProxy = String(process.env.NO_PROXY || process.env.no_proxy || '').trim();
  if (!noProxy) return false;
  for (const part of noProxy.split(',')) {
    const entry = part.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    const clean = entry.replace(/^\./, '');
    if (host === clean || host.endsWith('.' + clean)) return true;
  }
  return false;
}

function envProxyFor(targetUrl) {
  const u = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl;
  if (shouldBypassProxy(u.hostname)) return '';
  const explicit = process.env.DSWEB_SEARCH_PROXY;
  if (explicit) return explicit.trim();
  if (u.protocol === 'https:') {
    return String(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '').trim();
  }
  return String(process.env.HTTP_PROXY || process.env.http_proxy || '').trim();
}

function detectWindowsSystemProxy() {
  if (process.platform !== 'win32') return Promise.resolve('');
  if (Date.now() - cachedWinProxy.at < 60000) return Promise.resolve(cachedWinProxy.url);
  return new Promise((resolve) => {
    execFile('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { timeout: 2000, windowsHide: true }, (err, stdout) => {
        cachedWinProxy.at = Date.now();
        if (err || !stdout) { cachedWinProxy.url = ''; return resolve(''); }
        const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(stdout);
        const server = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
        if (!enabled || !server) { cachedWinProxy.url = ''; return resolve(''); }
        let raw = server[1].trim();
        if (raw.includes('=')) {
          const httpsPart = /https=([^;\s]+)/i.exec(raw) || /http=([^;\s]+)/i.exec(raw);
          raw = httpsPart ? httpsPart[1].trim() : '';
        }
        if (!raw) { cachedWinProxy.url = ''; return resolve(''); }
        if (!/^https?:\/\//i.test(raw)) raw = 'http://' + raw;
        try {
          const parsed = new URL(raw);
          cachedWinProxy.url = parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : '';
        } catch {
          cachedWinProxy.url = '';
        }
        resolve(cachedWinProxy.url);
      });
  });
}

function openProxyTunnel(proxyUrl, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = new URL(proxyUrl);
    const mod = p.protocol === 'https:' ? https : http;
    const auth = p.username ? 'Basic ' + Buffer.from(decodeURIComponent(p.username) + ':' + decodeURIComponent(p.password || '')).toString('base64') : '';
    const headers = { Host: targetHost + ':' + targetPort };
    if (auth) headers['Proxy-Authorization'] = auth;
    const req = mod.request({
      host: p.hostname,
      port: Number(p.port) || (p.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: targetHost + ':' + targetPort,
      headers,
    });
    const timer = setTimeout(() => { req.destroy(new Error('proxy connect timeout')); }, timeoutMs);
    req.on('connect', (res, socket) => {
      clearTimeout(timer);
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error('proxy CONNECT failed: HTTP ' + res.statusCode));
        return;
      }
      resolve(socket);
    });
    req.on('error', (err) => { clearTimeout(timer); reject(err); });
    req.end();
  });
}

function decompressBuffer(buf, encoding) {
  const enc = String(encoding || '').toLowerCase().trim();
  if (!buf.length || !enc || enc === 'identity') return buf;
  try {
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
    if (enc.includes('gzip')) return zlib.gunzipSync(buf);
    if (enc.includes('deflate')) {
      try { return zlib.inflateSync(buf); } catch { return zlib.inflateRawSync(buf); }
    }
  } catch { /* 返回原始字节兜底 */ }
  return buf;
}

async function rawRequestOnce(urlStr, options = {}) {
  const u = new URL(urlStr);
  const method = options.method || 'GET';
  const timeoutMs = options.timeoutMs || DEFAULT_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes || DEFAULT_MAX_BYTES;
  const body = options.body || null;
  const headers = Object.assign({
    'User-Agent': DEFAULT_UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': options.acceptLanguage || 'zh-CN,zh;q=0.9,en;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br',
  }, options.headers || {});
  if (body && !headers['Content-Length']) headers['Content-Length'] = String(Buffer.byteLength(body));

  const proxyUrl = options.proxyUrl !== undefined ? options.proxyUrl : envProxyFor(u);
  const useProxy = !!proxyUrl && !shouldBypassProxy(u.hostname);

  if (useProxy && u.protocol === 'https:') {
    const port = Number(u.port) || 443;
    const tunnel = await openProxyTunnel(proxyUrl, u.hostname, port, timeoutMs);
    const tlsSocket = tls.connect({ socket: tunnel, servername: u.hostname });
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => { if (!settled) { settled = true; clearTimeout(timer); fn(val); } };
      const timer = setTimeout(() => { req.destroy(new Error('request timeout')); }, timeoutMs);
      const req = https.request({
        host: u.hostname,
        port,
        path: u.pathname + u.search,
        method,
        headers,
        createConnection: () => tlsSocket,
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size <= maxBytes) chunks.push(c);
          else res.destroy();
        });
        res.on('end', () => {
          const buf = decompressBuffer(Buffer.concat(chunks), res.headers['content-encoding']);
          done(resolve, { status: res.statusCode || 0, headers: res.headers, buffer: buf, url: u.toString() });
        });
        res.on('close', () => {
          if (!settled && chunks.length) {
            const buf = decompressBuffer(Buffer.concat(chunks), res.headers['content-encoding']);
            done(resolve, { status: res.statusCode || 0, headers: res.headers, buffer: buf, url: u.toString() });
          }
        });
        res.on('error', (err) => done(reject, err));
      });
      req.on('error', (err) => done(reject, err));
      if (body) req.write(body);
      req.end();
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => { if (!settled) { settled = true; clearTimeout(timer); fn(val); } };
    let reqOpts;
    let mod;
    if (useProxy && u.protocol === 'http:') {
      const p = new URL(proxyUrl);
      mod = p.protocol === 'https:' ? https : http;
      const pHeaders = Object.assign({}, headers, { Host: u.host });
      if (p.username) {
        pHeaders['Proxy-Authorization'] = 'Basic ' + Buffer.from(decodeURIComponent(p.username) + ':' + decodeURIComponent(p.password || '')).toString('base64');
      }
      reqOpts = {
        host: p.hostname,
        port: Number(p.port) || (p.protocol === 'https:' ? 443 : 80),
        path: u.toString(),
        method,
        headers: pHeaders,
      };
    } else {
      mod = u.protocol === 'https:' ? https : http;
      reqOpts = {
        hostname: u.hostname,
        port: u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers,
      };
    }
    const req = mod.request(reqOpts, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size <= maxBytes) chunks.push(c);
        else res.destroy();
      });
      res.on('end', () => {
        const buf = decompressBuffer(Buffer.concat(chunks), res.headers['content-encoding']);
        done(resolve, { status: res.statusCode || 0, headers: res.headers, buffer: buf, url: u.toString() });
      });
      res.on('close', () => {
        if (!settled && chunks.length) {
          const buf = decompressBuffer(Buffer.concat(chunks), res.headers['content-encoding']);
          done(resolve, { status: res.statusCode || 0, headers: res.headers, buffer: buf, url: u.toString() });
        }
      });
      res.on('error', (err) => done(reject, err));
    });
    const timer = setTimeout(() => { req.destroy(new Error('request timeout')); }, timeoutMs);
    req.on('error', (err) => done(reject, err));
    if (body) req.write(body);
    req.end();
  });
}

async function requestUrl(urlStr, options = {}) {
  const maxRedirects = options.maxRedirects !== undefined ? options.maxRedirects : 5;
  let current = urlStr;
  let method = options.method || 'GET';
  let body = options.body || null;
  let proxyUrl = options.proxyUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let res;
    try {
      res = await rawRequestOnce(current, { ...options, method, body, proxyUrl });
    } catch (err) {
      if (proxyUrl === undefined && !envProxyFor(current) && process.platform === 'win32' && !shouldBypassProxy(new URL(current).hostname)) {
        const winProxy = await detectWindowsSystemProxy();
        if (winProxy) {
          proxyUrl = winProxy;
          res = await rawRequestOnce(current, { ...options, method, body, proxyUrl });
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location && hop < maxRedirects) {
      current = new URL(res.headers.location, current).toString();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET';
        body = null;
      }
      continue;
    }
    return {
      status: res.status,
      headers: res.headers,
      buffer: res.buffer,
      text: decodeBuffer(res.buffer, res.headers['content-type']),
      url: current,
    };
  }
  throw toolError('FETCH_TOO_MANY_REDIRECTS', '重定向次数过多', 502);
}

/* ---------- URL 解码与清洗 ---------- */
function decodeBingUrl(rawUrl) {
  const s = decodeHtmlEntities(String(rawUrl || '').trim());
  if (!s) return '';
  try {
    const u = new URL(s);
    if (/(?:^|\.)bing\.com$/i.test(u.hostname) && u.pathname.startsWith('/ck/a')) {
      const encoded = u.searchParams.get('u') || '';
      if (encoded.startsWith('a1')) {
        let b64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/');
        while (b64.length % 4) b64 += '=';
        const decoded = Buffer.from(b64, 'base64').toString('utf8').trim();
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    }
    return u.toString();
  } catch {
    return '';
  }
}

function decodeDuckDuckGoUrl(rawUrl) {
  const s = decodeHtmlEntities(String(rawUrl || '').trim());
  if (!s) return '';
  try {
    const full = s.startsWith('//') ? 'https:' + s : s;
    const u = new URL(full, 'https://duckduckgo.com');
    const uddg = u.searchParams.get('uddg');
    if (uddg && /^https?:\/\//i.test(uddg)) return uddg;
    if (/^https?:\/\//i.test(u.toString()) && !/(?:^|\.)duckduckgo\.com$/i.test(u.hostname)) return u.toString();
    return '';
  } catch {
    return '';
  }
}

function isUsableResultUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    if (!h) return false;
    if (h === 'chat.deepseek.com') return false;
    if ((h === 'www.bing.com' || h === 'cn.bing.com' || h === 'bing.com') &&
      (/^\/(?:search|ck\/|aclick|images|videos|news|maps|shop|rewards)/i.test(u.pathname))) return false;
    if ((h === 'duckduckgo.com' || h.endsWith('.duckduckgo.com')) && /^\/(?:l\/|y\.js|html|lite)/i.test(u.pathname)) return false;
    if ((h === 'www.so.com' || h === 'so.com') && /^\/(?:link|s\b)/i.test(u.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

function dedupeUrlKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const keep = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (/^(?:utm_|spm|from|ref|fbclid|gclid|msclkid|yclid|_hs|mc_)/i.test(k)) continue;
      keep.push([k, v]);
    }
    keep.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const qs = keep.length ? '?' + keep.map(([k, v]) => k + '=' + v).join('&') : '';
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    return u.hostname.toLowerCase().replace(/^www\./, '') + pathname + qs;
  } catch {
    return String(rawUrl || '').trim();
  }
}

/* ---------- DeepSeek 网页版 SSE 搜索结果收集器 ---------- */
/* 兼容 DeepSeek 网页端 /api/v0/chat/completion 的各种 SSE 载荷形态：
 *   - JSON-Patch APPEND/SET: { p: "response/fragments", o: "APPEND", v: [{ type: "SEARCH", results: [...] }] }
 *   - JSON-Patch 路径更新:   { p: "response/fragments/0/results", o: "APPEND", v: [{ url, title, snippet, cite_index }] }
 *   - JSON-Patch BATCH:      { p: "response", o: "BATCH", v: [...] }
 *   - 完整快照或旧版形态:    { v: { response: { fragments: [...] } } } / { search_results: [...] } / { citations: [...] }
 */
function createDeepSeekSearchCollector() {
  const byUrl = new Map();
  const state = {
    sawSearch: false,
    searchDone: false,
    streamDone: false,
    queries: [],
    results: [],
    lastResultAt: 0,
  };

  function addResult(node) {
    if (!node || typeof node !== 'object') return;
    const rawUrl = typeof node.url === 'string' ? node.url.trim()
      : (typeof node.link === 'string' ? node.link.trim() : '');
    if (!isUsableResultUrl(rawUrl)) return;
    const title = String(node.title || node.site_name || '').replace(/\s+/g, ' ').trim();
    const snippet = String(node.snippet || node.description || node.summary || node.content || '').replace(/\s+/g, ' ').trim();
    const summary = String(node.summary || node.snippet || node.description || '').replace(/\s+/g, ' ').trim();
    if (!title && !snippet) return;
    const key = dedupeUrlKey(rawUrl);
    const existing = byUrl.get(key);
    const citeIndex = Number.isFinite(Number(node.cite_index)) ? Number(node.cite_index) : undefined;
    const nativeScore = Number.isFinite(Number(node.rerank_score)) ? Number(node.rerank_score)
      : (Number.isFinite(Number(node.score)) ? Number(node.score) : undefined);
    const publishedAt = node.published_at !== undefined ? node.published_at : undefined;
    if (existing) {
      if (title.length > existing.title.length) existing.title = title;
      if (snippet.length > existing.snippet.length) existing.snippet = snippet;
      if (summary.length > existing.summary.length) existing.summary = summary;
      if (citeIndex !== undefined && existing.cite_index === undefined) existing.cite_index = citeIndex;
      if (nativeScore !== undefined && existing.nativeScore === undefined) existing.nativeScore = nativeScore;
      return;
    }
    const item = {
      url: rawUrl,
      title: title || (() => { try { return new URL(rawUrl).hostname; } catch { return rawUrl; } })(),
      snippet,
      summary,
      cite_index: citeIndex,
      nativeScore,
      published_at: publishedAt,
    };
    byUrl.set(key, item);
    state.results.push(item);
    state.sawSearch = true;
    state.lastResultAt = Date.now();
  }

  function walk(node, depth = 0, parentPath = '') {
    if (depth > 10 || node == null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1, parentPath);
      return;
    }
    const p = typeof node.p === 'string' ? node.p : parentPath;
    const type = typeof node.type === 'string' ? node.type.toUpperCase() : '';
    const status = typeof node.status === 'string' ? node.status.toUpperCase() : '';
    if (type === 'SEARCH' || type === 'WEB_SEARCH' || type === 'READ_LINK') {
      state.sawSearch = true;
      if (Array.isArray(node.queries)) {
        for (const q of node.queries) {
          const text = typeof q === 'string' ? q : (q && (q.query || q.text));
          if (text && !state.queries.includes(text)) state.queries.push(String(text));
        }
      }
      if (status === 'FINISHED' || status === 'COMPLETED' || status === 'DONE') {
        if (state.results.length > 0) state.searchDone = true;
      }
    } else if ((type === 'RESPONSE' || type === 'THINK' || type === 'ANSWER') && state.results.length > 0) {
      state.searchDone = true;
    }
    if (typeof node.p === 'string' && /fragments\/\d+\/status$/i.test(node.p) &&
      typeof node.v === 'string' && /^(?:FINISHED|COMPLETED|DONE)$/i.test(node.v) && state.results.length > 0) {
      state.searchDone = true;
    }
    if (typeof node.p === 'string' && /fragments\/\d+\/content$/i.test(node.p) && state.results.length > 0) {
      state.searchDone = true;
    }
    if (typeof node.url === 'string' && (node.title !== undefined || node.snippet !== undefined ||
      node.cite_index !== undefined || node.site_name !== undefined || node.published_at !== undefined)) {
      addResult(node);
    }
    for (const key of ['results', 'search_results', 'web_results', 'citations', 'sources', 'fragments', 'v', 'response', 'search', 'choices', 'delta', 'message', 'data']) {
      if (node[key] !== undefined && node[key] !== null && typeof node[key] === 'object') {
        walk(node[key], depth + 1, p);
      }
    }
  }

  function feedLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed.startsWith('data:')) return;
    const raw = trimmed.slice(5).trim();
    if (!raw || raw === '[DONE]') {
      if (raw === '[DONE]') state.streamDone = true;
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      walk(parsed, 0, '');
    } catch { /* 非 JSON 行忽略 */ }
  }

  function feedSseText(chunk) {
    for (const line of String(chunk || '').split(/\r?\n/)) feedLine(line);
  }

  function feedObject(obj) {
    walk(obj, 0, '');
  }

  return { state, feedLine, feedSseText, feedObject };
}

/* ---------- 搜索引擎解析器（直连兜底引擎） ---------- */
function parseBingHtml(html) {
  const results = [];
  const src = String(html || '');
  const parts = src.split(/<li\b[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>/i).slice(1);
  for (const part of parts) {
    const endIdx = part.search(/<\/li>\s*(?:<li\b|<\/ol>|$)/i);
    const block = endIdx >= 0 ? part.slice(0, endIdx) : part.slice(0, 8000);
    const h2Match = /<h2\b[^>]*>([\s\S]*?)<\/h2>/i.exec(block);
    if (!h2Match) continue;
    const linkMatch = /<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(h2Match[1]);
    if (!linkMatch) continue;
    const url = decodeBingUrl(linkMatch[1]);
    const title = stripTags(linkMatch[2]);
    if (!title || !isUsableResultUrl(url)) continue;

    let snippet = '';
    const captionMatch = /<div\b[^>]*class="[^"]*\bb_caption\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
    const snippetScope = captionMatch ? captionMatch[1] : block.slice(h2Match.index + h2Match[0].length);
    const pMatch = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(snippetScope);
    if (pMatch) snippet = stripTags(pMatch[1]);
    if (!snippet) {
      const altMatch = /<div\b[^>]*class="[^"]*\bb_(?:snippet|lineclamp\d+|algoSlug)[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
      if (altMatch) snippet = stripTags(altMatch[1]);
    }
    snippet = snippet.replace(/^网页\s*/, '').replace(/^Web\s+/i, '').replace(/\s*[….]*\s*(?:阅读更多|Read more)\s*$/i, '').trim();
    results.push({ title, url, snippet });
  }
  return results;
}

function parseBingRss(xml) {
  const results = [];
  const src = String(xml || '');
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  const tagText = (block, name) => {
    const re = new RegExp('<' + name + '\\b[^>]*>([\\s\\S]*?)<\\/' + name + '>', 'i');
    const hit = re.exec(block);
    if (!hit) return '';
    let v = hit[1].trim();
    const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(v);
    if (cdata) v = cdata[1];
    return decodeHtmlEntities(v).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  };
  while ((m = itemRe.exec(src))) {
    const block = m[1];
    const title = tagText(block, 'title');
    const rawLink = tagText(block, 'link');
    const url = decodeBingUrl(rawLink);
    const snippet = tagText(block, 'description');
    if (!title || !isUsableResultUrl(url)) continue;
    results.push({ title, url, snippet });
  }
  return results;
}

function parseDuckDuckGoHtml(html) {
  const results = [];
  const src = String(html || '');
  const linkRe = /<a\b[^>]*class=["'][^"']*\bresult__a\b[^"']*["'][^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(src))) {
    const url = decodeDuckDuckGoUrl(m[1]);
    const title = stripTags(m[2]);
    if (!title || !isUsableResultUrl(url)) continue;
    const after = src.slice(m.index + m[0].length, m.index + m[0].length + 2500);
    const snipMatch = /<(?:a|div|span)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(after);
    const snippet = snipMatch ? stripTags(snipMatch[1]) : '';
    results.push({ title, url, snippet });
  }
  if (results.length) return results;
  const liteRe = /<a\b[^>]*class="[^"]*\bresult-link\b[^"]*"[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = liteRe.exec(src))) {
    const url = decodeDuckDuckGoUrl(m[1]);
    const title = stripTags(m[2]);
    if (!title || !isUsableResultUrl(url)) continue;
    const after = src.slice(m.index + m[0].length, m.index + m[0].length + 2000);
    const snipMatch = /<td\b[^>]*class="[^"]*\bresult-snippet\b[^"]*"[^>]*>([\s\S]*?)<\/td>/i.exec(after);
    const snippet = snipMatch ? stripTags(snipMatch[1]) : '';
    results.push({ title, url, snippet });
  }
  return results;
}

function parseSoHtml(html) {
  const results = [];
  const src = String(html || '');
  const parts = src.split(/<li\b[^>]*class="[^"]*\bres-list\b[^"]*"[^>]*>/i).slice(1);
  for (const part of parts) {
    const endIdx = part.search(/<\/li>\s*(?:<li\b|<\/ul>|$)/i);
    const block = endIdx >= 0 ? part.slice(0, endIdx) : part.slice(0, 6000);
    const h3Match = /<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(block);
    if (!h3Match) continue;
    const aMatch = /<a\b([^>]*)>([\s\S]*?)<\/a>/i.exec(h3Match[1]);
    if (!aMatch) continue;
    const attrs = aMatch[1];
    const mdurl = /\bdata-mdurl="([^"]+)"/i.exec(attrs);
    const href = /\bhref="([^"]+)"/i.exec(attrs);
    const rawUrl = decodeHtmlEntities((mdurl && mdurl[1]) || (href && href[1]) || '');
    const title = stripTags(aMatch[2]);
    if (!title || !isUsableResultUrl(rawUrl)) continue;
    const snipMatch = /<(?:p|div)\b[^>]*class="[^"]*\b(?:res-desc|g-mohe-desc)\b[^"]*"[^>]*>([\s\S]*?)<\/(?:p|div)>/i.exec(block);
    const snippet = snipMatch ? stripTags(snipMatch[1]) : '';
    results.push({ title, url: rawUrl, snippet });
  }
  return results;
}

function parseSearxngJson(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const list = Array.isArray(data && data.results) ? data.results : [];
  const out = [];
  for (const item of list) {
    const url = String(item?.url || '').trim();
    const title = String(item?.title || '').trim();
    const snippet = String(item?.content || item?.snippet || '').replace(/\s+/g, ' ').trim();
    if (!title || !isUsableResultUrl(url)) continue;
    out.push({ title, url, snippet });
  }
  return out;
}

/* ---------- HTML → Clean Markdown（用于 /v1/tools/fetch 与 need_content） ---------- */
function resolveLink(href, baseUrl) {
  const raw = decodeHtmlEntities(String(href || '').trim());
  if (!raw || /^(?:javascript|mailto|tel|data|#):?/i.test(raw)) return '';
  try {
    return baseUrl ? new URL(raw, baseUrl).toString() : raw;
  } catch {
    return raw;
  }
}

function extractHtmlTitle(html, baseUrl) {
  const src = String(html || '');
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(src);
  if (titleMatch) {
    const t = stripTags(titleMatch[1]);
    if (t) return t;
  }
  const ogMatch = /<meta\b[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i.exec(src) ||
    /<meta\b[^>]*content=["']([^"']+)["'][^>]*property=["']og:title["']/i.exec(src);
  if (ogMatch) {
    const t = decodeHtmlEntities(ogMatch[1]).trim();
    if (t) return t;
  }
  const h1Match = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(src);
  if (h1Match) {
    const t = stripTags(h1Match[1]);
    if (t) return t;
  }
  if (baseUrl) {
    try { return new URL(baseUrl).hostname; } catch { /* ignore */ }
  }
  return '';
}

function pickMainHtml(html) {
  let body = String(html || '');
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(body);
  if (bodyMatch) body = bodyMatch[1];
  for (const tag of ['article', 'main']) {
    const re = new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'gi');
    let best = '';
    let m;
    while ((m = re.exec(body))) {
      const candidate = m[1];
      if (stripTags(candidate).length > stripTags(best).length) best = candidate;
    }
    if (stripTags(best).length >= 200) return best;
  }
  return body;
}

function convertTableToMarkdown(tableHtml, baseUrl) {
  const rows = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let tr;
  while ((tr = trRe.exec(tableHtml))) {
    const cells = [];
    const cellRe = /<(t[hd])\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let c;
    while ((c = cellRe.exec(tr[1]))) {
      const text = convertInlineHtml(c[2], baseUrl).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
      cells.push(text);
    }
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return '';
  const cols = Math.max(...rows.map((r) => r.length));
  const pad = (r) => Array.from({ length: cols }, (_, i) => r[i] || '');
  const header = '| ' + pad(rows[0]).join(' | ') + ' |';
  const sep = '| ' + Array.from({ length: cols }, () => '---').join(' | ') + ' |';
  const body = rows.slice(1).map((r) => '| ' + pad(r).join(' | ') + ' |');
  return '\n\n' + [header, sep, ...body].join('\n') + '\n\n';
}

function convertInlineHtml(fragment, baseUrl) {
  let s = String(fragment || '');
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) => {
    const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim();
    return code ? '`' + code.replace(/`/g, '\\`') + '`' : '';
  });
  s = s.replace(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
    const text = stripTags(inner);
    const url = resolveLink(href, baseUrl);
    if (!text) return url ? url : '';
    if (!url || url === text) return text;
    return '[' + text.replace(/\[/g, '\\[').replace(/\]/g, '\\]') + '](' + url + ')';
  });
  s = s.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_, inner) => {
    const t = stripTags(inner);
    return t ? '**' + t + '**' : '';
  });
  s = s.replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_, inner) => {
    const t = stripTags(inner);
    return t ? '*' + t + '*' : '';
  });
  s = s.replace(/<img\b[^>]*>/gi, (tag) => {
    const alt = /\balt=["']([^"']+)["']/i.exec(tag);
    return alt && alt[1].trim() ? '[图片: ' + decodeHtmlEntities(alt[1].trim()) + ']' : '';
  });
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  return decodeHtmlEntities(s);
}

function htmlToMarkdown(html, baseUrl = '') {
  const title = extractHtmlTitle(html, baseUrl);
  let s = pickMainHtml(html);

  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<(script|style|noscript|template|svg|iframe|canvas|object|embed|nav|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

  const codeBlocks = [];
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => {
    const codeTag = /<code\b([^>]*)>([\s\S]*?)<\/code>/i.exec(inner);
    const attrs = codeTag ? codeTag[1] : '';
    const langMatch = /(?:language|lang)-([a-zA-Z0-9_+#-]+)/i.exec(attrs);
    const lang = langMatch ? langMatch[1] : '';
    const rawCode = decodeHtmlEntities((codeTag ? codeTag[2] : inner).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''))
      .replace(/\r\n/g, '\n')
      .replace(/^\n+|\n+$/g, '');
    const token = '\n\n@@DSWEB_CODE_BLOCK_' + codeBlocks.length + '@@\n\n';
    codeBlocks.push('```' + lang + '\n' + rawCode + '\n```');
    return token;
  });

  s = s.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_, inner) => convertTableToMarkdown(inner, baseUrl));
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => {
    const t = convertInlineHtml(inner, baseUrl).replace(/\s+/g, ' ').trim();
    return t ? '\n\n' + '#'.repeat(Number(level)) + ' ' + t + '\n\n' : '';
  });
  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner) => {
    const t = convertInlineHtml(inner, baseUrl).replace(/\r\n/g, '\n').trim();
    if (!t) return '';
    return '\n\n' + t.split('\n').map((line) => '> ' + line.trim()).join('\n') + '\n\n';
  });
  s = s.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => {
    const t = convertInlineHtml(inner, baseUrl).replace(/\s+/g, ' ').trim();
    return t ? '\n- ' + t : '';
  });
  s = s.replace(/<hr\s*\/?>/gi, '\n\n---\n\n');
  s = s.replace(/<\/?(?:p|div|section|header|article|main|ul|ol|dl|dt|dd|figure|figcaption|tr)\b[^>]*>/gi, '\n\n');
  s = convertInlineHtml(s, baseUrl);

  s = s.replace(/\r\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  for (let i = 0; i < codeBlocks.length; i++) {
    s = s.replace('@@DSWEB_CODE_BLOCK_' + i + '@@', codeBlocks[i]);
  }

  return { title, content: s };
}

function looksLikeJsShell(rawHtml, extractedContent) {
  if (String(extractedContent || '').trim().length >= 200) return false;
  const html = String(rawHtml || '');
  return /<div\b[^>]*id=["'](?:root|app|__next|__nuxt)["']/i.test(html) ||
    /<noscript\b[^>]*>[\s\S]*?(?:javascript|js|enable|开启)/i.test(html) ||
    (/<script\b/i.test(html) && String(extractedContent || '').trim().length < 60);
}

/* ---------- 两级网页抓取（/v1/tools/fetch 核心） ---------- */
function validateFetchUrl(rawUrl) {
  if (typeof rawUrl !== 'string') throw toolError('INVALID_URL', 'url 必须为字符串。', 400);
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LEN) {
    throw toolError('INVALID_URL', 'url 不能为空且长度不能超过 ' + MAX_URL_LEN + ' 字符。', 400);
  }
  let parsed;
  try { parsed = new URL(trimmed); } catch {
    throw toolError('INVALID_URL', 'url 格式无效，必须为合法的 http 或 https 地址。', 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw toolError('INVALID_URL', 'url 仅支持 http 或 https 协议。', 400);
  }
  if (!parsed.hostname) throw toolError('INVALID_URL', 'url 缺少主机名。', 400);
  if (parsed.username || parsed.password) {
    throw toolError('INVALID_URL', 'url 不允许包含用户名或密码。', 400);
  }
  return parsed.toString();
}

async function fetchWebPage(rawUrl, options = {}) {
  const url = validateFetchUrl(rawUrl);
  const httpFetch = options.request || requestUrl;
  const browserFetch = options.browserFetch;
  const log = options.log || (() => {});
  const timeoutMs = options.timeoutMs || DEFAULT_FETCH_TIMEOUT_MS;
  const maxChars = options.maxChars || MAX_CONTENT_CHARS;

  const tryBrowserFallback = async (reason) => {
    if (typeof browserFetch !== 'function') return null;
    try {
      const rendered = await browserFetch(url);
      if (!rendered || !rendered.html) return null;
      const converted = htmlToMarkdown(rendered.html, rendered.finalUrl || url);
      const title = converted.title || String(rendered.title || '').trim();
      let content = converted.content;
      if (!content.trim()) return null;
      if (content.length > maxChars) content = content.slice(0, maxChars).trimEnd() + '\n\n…（内容已截断）';
      log('tools/fetch 浏览器渲染兜底成功 (' + reason + '): ' + url.slice(0, 80) + ' chars=' + content.length);
      return { title, content };
    } catch (e) {
      log('tools/fetch 浏览器渲染兜底跳过: ' + e.message);
      return null;
    }
  };

  let res;
  try {
    res = await httpFetch(url, { timeoutMs, acceptLanguage: options.acceptLanguage || 'zh-CN,zh;q=0.9,en;q=0.8' });
  } catch (err) {
    const fallback = await tryBrowserFallback('network-error');
    if (fallback) return fallback;
    if (err.statusCode) throw err;
    const isTimeout = /timeout|abort/i.test(String(err.message || ''));
    throw toolError(isTimeout ? 'FETCH_TIMEOUT' : 'FETCH_FAILED', '抓取网页失败: ' + err.message, isTimeout ? 504 : 502);
  }

  if (res.status >= 400) {
    if (res.status === 401 || res.status === 403 || res.status === 503) {
      const fallback = await tryBrowserFallback('http-' + res.status);
      if (fallback) return fallback;
    }
    throw toolError('FETCH_HTTP_ERROR', '目标网页返回 HTTP ' + res.status, res.status === 404 ? 404 : 502);
  }

  const contentType = String(res.headers['content-type'] || '').toLowerCase();
  if (/^(?:image|audio|video)\/|application\/(?:octet-stream|pdf|zip|gzip|x-tar|vnd\.)/.test(contentType)) {
    throw toolError('FETCH_UNSUPPORTED_CONTENT', '不支持的二进制内容类型: ' + contentType.split(';')[0], 404);
  }
  const finalUrl = res.url || url;
  const rawText = String(res.text || '');
  if (!rawText.trim()) {
    const fallback = await tryBrowserFallback('empty-body');
    if (fallback) return fallback;
    throw toolError('FETCH_EMPTY_CONTENT', '目标网页没有可提取的文本内容。', 404);
  }

  let title = '';
  let content = '';
  let isHtml = false;
  if (contentType.includes('application/json')) {
    try { content = '```json\n' + JSON.stringify(JSON.parse(rawText), null, 2) + '\n```'; }
    catch { content = rawText.trim(); }
    try { title = new URL(finalUrl).hostname; } catch { title = ''; }
  } else if (contentType.includes('text/plain') || contentType.includes('text/markdown') ||
    (!contentType.includes('html') && !/<html\b|<body\b|<div\b|<p\b/i.test(rawText.slice(0, 1000)))) {
    content = rawText.trim();
    const firstHeading = /^#\s+(.+)$/m.exec(content);
    title = firstHeading ? firstHeading[1].trim() : (() => { try { return new URL(finalUrl).hostname; } catch { return ''; } })();
  } else {
    isHtml = true;
    const converted = htmlToMarkdown(rawText, finalUrl);
    title = converted.title;
    content = converted.content;
  }

  if (isHtml && looksLikeJsShell(rawText, content)) {
    const fallback = await tryBrowserFallback('js-shell');
    if (fallback && fallback.content.length > content.length) return fallback;
  }

  if (!content.trim()) {
    throw toolError('FETCH_EMPTY_CONTENT', '网页中未提取到有效正文内容。', 404);
  }
  if (content.length > maxChars) content = content.slice(0, maxChars).trimEnd() + '\n\n…（内容已截断）';
  return { title: title || '', content };
}

/* ---------- 搜索查询构建与重排 ---------- */
function parseSearchParams(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw toolError('INVALID_REQUEST', '请求体必须为 JSON 对象。', 400);
  }
  if (typeof payload.query !== 'string') {
    throw toolError('INVALID_QUERY', 'query 必须为字符串。', 400);
  }
  const query = payload.query.trim();
  if (!query) throw toolError('INVALID_QUERY', 'query 不能为空或纯空白。', 400);
  if (query.length > MAX_QUERY_LEN) {
    throw toolError('INVALID_QUERY', 'query 长度不能超过 ' + MAX_QUERY_LEN + ' 字符。', 400);
  }
  let count = 10;
  if (payload.count !== undefined && payload.count !== null) {
    const n = Number(payload.count);
    if (!Number.isInteger(n) || n < 1 || n > 50) {
      throw toolError('INVALID_COUNT', 'count 必须为 1 到 50 之间的整数。', 400);
    }
    count = n;
  }
  const oriQuestion = typeof payload.ori_question === 'string' ? payload.ori_question.trim().slice(0, MAX_QUERY_LEN) : '';
  const localization = typeof payload.localization === 'string' ? payload.localization.trim().slice(0, 128) : '';
  const needContent = payload.need_content === true;
  return { query, count, oriQuestion, localization, needContent };
}

function adaptQueryForBing(query) {
  let q = String(query || '').trim();
  let lang = '';
  q = q.replace(/\blang:([a-zA-Z-]+)\b/gi, (_, code) => {
    lang = code.toLowerCase();
    return 'language:' + lang.split('-')[0];
  });
  q = q.replace(/\b(?:after|before):(\d{4}(?:-\d{2}(?:-\d{2})?)?)\b/gi, '').replace(/\s+/g, ' ').trim();
  return { query: q || String(query).trim(), lang };
}

function preferChineseLocale(query, oriQuestion, localization, lang) {
  if (lang) return /^zh/i.test(lang);
  if (localization && /^(?:zh|cn|hk|tw)/i.test(localization)) return true;
  if (localization && /^(?:en|us|gb|uk|eu|jp|de|fr)/i.test(localization)) return false;
  return /[\u4e00-\u9fff]/.test(query + ' ' + oriQuestion);
}

function tokenize(text) {
  const s = String(text || '').toLowerCase();
  const tokens = new Set();
  for (const m of s.matchAll(/[a-z0-9]{2,}/g)) tokens.add(m[0]);
  const cjk = s.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const seg of cjk) {
    tokens.add(seg);
    for (let i = 0; i < seg.length - 1 && i < 12; i++) tokens.add(seg.slice(i, i + 2));
  }
  return [...tokens];
}

function scoreResults(items, query, oriQuestion, { fromDsweb = false } = {}) {
  const qTokens = tokenize(query);
  const oTokens = oriQuestion ? tokenize(oriQuestion) : [];
  const total = Math.max(1, items.length);
  return items.map((item, idx) => {
    const titleLower = String(item.title || '').toLowerCase();
    const snipLower = String(item.snippet || item.summary || '').toLowerCase();
    let score;
    if (Number.isFinite(item.nativeScore) && item.nativeScore > 0 && item.nativeScore <= 3) {
      score = item.nativeScore;
    } else {
      const rankIdx = Number.isFinite(item.cite_index) ? Math.max(0, item.cite_index - 1) : idx;
      const base = (fromDsweb ? 2.45 : 2.25) - (rankIdx / Math.max(total, 10)) * 0.95;
      let matchBonus = 0;
      if (qTokens.length) {
        let titleHits = 0, snipHits = 0;
        for (const tok of qTokens) {
          if (titleLower.includes(tok)) titleHits++;
          else if (snipLower.includes(tok)) snipHits++;
        }
        matchBonus += (titleHits / qTokens.length) * 0.42 + (snipHits / qTokens.length) * 0.16;
      }
      if (oTokens.length) {
        let hits = 0;
        for (const tok of oTokens) {
          if (titleLower.includes(tok) || snipLower.includes(tok)) hits++;
        }
        matchBonus += (hits / oTokens.length) * 0.12;
      }
      score = Math.max(0.1, Math.min(2.98, base + matchBonus));
    }
    return { ...item, rerank_score: Number(score.toFixed(4)) };
  }).sort((a, b) => b.rerank_score - a.rerank_score);
}

function makeSummaryFromContent(content, fallbackSnippet) {
  const plain = String(content || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^[ \t]*(?:#{1,6}|>|[-*+]\s+|\d+\.\s+)/gm, ' ')
    .replace(/[*`~|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length > String(fallbackSnippet || '').length) {
    return truncateText(plain, 780);
  }
  return truncateText(fallbackSnippet || plain, 780);
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

/* ---------- 直连免费搜索引擎级联 ---------- */
async function searchBingHtml(query, count, opts) {
  const httpFetch = opts.request || requestUrl;
  const host = opts.host || (opts.zh ? 'cn.bing.com' : 'www.bing.com');
  const acceptLanguage = opts.zh ? 'zh-CN,zh;q=0.9,en;q=0.7' : 'en-US,en;q=0.9';
  const pages = Math.min(3, Math.ceil(count / 10));
  const collected = [];
  for (let page = 0; page < pages; page++) {
    const first = page * 10 + 1;
    const url = 'https://' + host + '/search?q=' + encodeURIComponent(query) +
      '&count=' + Math.min(20, count) +
      (first > 1 ? '&first=' + first : '') +
      (opts.zh ? '&setlang=zh-Hans&mkt=zh-CN' : '&setlang=en&mkt=en-US');
    const res = await httpFetch(url, { timeoutMs: opts.timeoutMs || DEFAULT_SEARCH_TIMEOUT_MS, acceptLanguage });
    if (res.status >= 400) break;
    const parsed = parseBingHtml(res.text);
    if (!parsed.length) break;
    collected.push(...parsed);
    if (collected.length >= count) break;
  }
  return collected;
}

async function searchBingRss(query, count, opts) {
  const httpFetch = opts.request || requestUrl;
  const host = opts.host || (opts.zh ? 'cn.bing.com' : 'www.bing.com');
  const acceptLanguage = opts.zh ? 'zh-CN,zh;q=0.9,en;q=0.7' : 'en-US,en;q=0.9';
  const url = 'https://' + host + '/search?q=' + encodeURIComponent(query) +
    '&format=rss&count=' + Math.min(50, count) +
    (opts.zh ? '&setlang=zh-Hans&mkt=zh-CN' : '&setlang=en&mkt=en-US');
  const res = await httpFetch(url, { timeoutMs: opts.timeoutMs || DEFAULT_SEARCH_TIMEOUT_MS, acceptLanguage });
  if (res.status >= 400) return [];
  return parseBingRss(res.text);
}

async function searchDuckDuckGo(query, _count, opts) {
  const httpFetch = opts.request || requestUrl;
  const acceptLanguage = opts.zh ? 'zh-CN,zh;q=0.9,en;q=0.8' : 'en-US,en;q=0.9';
  const url = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);
  const res = await httpFetch(url, { timeoutMs: opts.timeoutMs || DEFAULT_SEARCH_TIMEOUT_MS, acceptLanguage });
  if (res.status >= 400) return [];
  return parseDuckDuckGoHtml(res.text);
}

async function searchSo(query, _count, opts) {
  const httpFetch = opts.request || requestUrl;
  const url = 'https://www.so.com/s?q=' + encodeURIComponent(query);
  const res = await httpFetch(url, { timeoutMs: opts.timeoutMs || DEFAULT_SEARCH_TIMEOUT_MS, acceptLanguage: 'zh-CN,zh;q=0.9' });
  if (res.status >= 400) return [];
  return parseSoHtml(res.text);
}

async function searchSearxng(query, count, opts) {
  const base = String(opts.searxngUrl || process.env.DSWEB_SEARXNG_URL || '').trim().replace(/\/+$/, '');
  if (!base) return [];
  const httpFetch = opts.request || requestUrl;
  const url = base + '/search?q=' + encodeURIComponent(query) + '&format=json';
  const res = await httpFetch(url, {
    timeoutMs: opts.timeoutMs || DEFAULT_SEARCH_TIMEOUT_MS,
    headers: { Accept: 'application/json' },
  });
  if (res.status >= 400) return [];
  return parseSearxngJson(res.text).slice(0, count);
}

async function searchDirectEngines(params, options = {}) {
  const log = options.log || (() => {});
  const adapted = adaptQueryForBing(params.query);
  const zh = preferChineseLocale(params.query, params.oriQuestion, params.localization, adapted.lang);
  const primaryBingHost = zh ? 'cn.bing.com' : 'www.bing.com';
  const secondaryBingHost = zh ? 'www.bing.com' : 'cn.bing.com';
  const baseTimeout = options.timeoutMs || DEFAULT_SEARCH_TIMEOUT_MS;

  const engines = [];
  const searxngUrl = String(options.searxngUrl || process.env.DSWEB_SEARXNG_URL || '').trim();
  if (searxngUrl) engines.push({ name: 'searxng', run: () => searchSearxng(params.query, params.count, { ...options, searxngUrl }) });
  engines.push(
    { name: 'bing-html:' + primaryBingHost, run: () => searchBingHtml(adapted.query, params.count, { ...options, zh, host: primaryBingHost }) },
    { name: 'bing-rss:' + primaryBingHost, run: () => searchBingRss(adapted.query, params.count, { ...options, zh, host: primaryBingHost }) },
    { name: 'bing-rss:' + secondaryBingHost, run: () => searchBingRss(adapted.query, params.count, { ...options, zh, host: secondaryBingHost, timeoutMs: Math.min(baseTimeout, 6000) }) },
    { name: 'duckduckgo', run: () => searchDuckDuckGo(params.query, params.count, { ...options, zh, timeoutMs: Math.min(baseTimeout, 6000) }) },
  );
  if (zh) {
    engines.push({ name: 'so.com', run: () => searchSo(adapted.query, params.count, { ...options, timeoutMs: Math.min(baseTimeout, 6000) }) });
  }

  const seen = new Set();
  const merged = [];
  const errors = [];
  const enoughThreshold = Math.min(params.count, 5);
  for (const engine of engines) {
    if (merged.length >= params.count) break;
    try {
      const batch = await engine.run();
      let added = 0;
      for (const item of batch) {
        const key = dedupeUrlKey(item.url);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
        added++;
        if (merged.length >= params.count * 2) break;
      }
      if (added > 0) log('web-search(direct): ' + engine.name + ' 返回 ' + added + ' 条（累计 ' + merged.length + '）');
      if (merged.length >= enoughThreshold) break;
    } catch (err) {
      errors.push(engine.name + ': ' + err.message);
      log('web-search(direct): ' + engine.name + ' 失败 — ' + err.message);
    }
  }

  if (!merged.length && errors.length === engines.length) {
    throw toolError('SEARCH_UPSTREAM_FAILED', '所有免费搜索引擎均不可用: ' + errors.slice(0, 3).join(' | '), 502);
  }
  return merged;
}

/* ---------- 缓存与 300ms 并发查询合批器 ---------- */
function normalizeSearchQuery(query) {
  return String(query || '').trim().toLowerCase().replace(/\s+/g, ' ');
}
function createSearchCache({ ttlMs = DEFAULT_CACHE_TTL_MS, maxEntries = 128, now = Date.now } = {}) {
  const store = new Map();
  const keyOf = (query, localization) => normalizeSearchQuery(query) + '|' + String(localization || '').trim().toLowerCase();
  return {
    get(query, localization) {
      if (ttlMs <= 0) return null;
      const key = keyOf(query, localization);
      const entry = store.get(key);
      if (!entry) return null;
      if (now() >= entry.expiresAt) { store.delete(key); return null; }
      store.delete(key);
      store.set(key, entry);
      return entry.items.map((item) => ({ ...item }));
    },
    set(query, localization, items) {
      if (ttlMs <= 0 || !Array.isArray(items) || !items.length) return;
      const key = keyOf(query, localization);
      store.delete(key);
      store.set(key, { expiresAt: now() + ttlMs, items: items.map((item) => ({ ...item })) });
      while (store.size > maxEntries) store.delete(store.keys().next().value);
    },
    clear() { store.clear(); },
    size() { return store.size; },
  };
}

function createSearchCoalescer({ runBatch, windowMs = DEFAULT_COALESCE_MS, maxBatchSize = 4, log = () => {} }) {
  const inFlight = new Map();
  let pending = [];
  let timer = null;

  async function flush() {
    timer = null;
    const batch = pending;
    pending = [];
    if (!batch.length) return;
    try {
      if (batch.length > 1) log('web-search(dsweb): 合并 ' + batch.length + ' 个关键词进行一次网页搜索');
      const items = await runBatch(batch.map(entry => entry.query));
      for (const entry of batch) entry.resolve(Array.isArray(items) ? items : []);
    } catch (err) {
      for (const entry of batch) entry.reject(err);
    } finally {
      for (const entry of batch) inFlight.delete(entry.key);
    }
  }

  return async function enqueue(query) {
    // Share the raw search until it settles, even after the batching timer has fired.
    const key = normalizeSearchQuery(query);
    let result = inFlight.get(key);
    if (!result) {
      result = new Promise((resolve, reject) => pending.push({ key, query, resolve, reject }));
      inFlight.set(key, result);
      if (pending.length >= maxBatchSize) {
        clearTimeout(timer);
        void flush();
      } else if (!timer) {
        timer = setTimeout(flush, windowMs);
      }
    }
    const items = await result;
    return items.map(item => ({ ...item }));
  };
}

async function finalizeResults(rawItems, params, options = {}) {
  const deduped = [];
  const seen = new Set();
  for (const item of rawItems || []) {
    if (!item || !isUsableResultUrl(item.url)) continue;
    const key = dedupeUrlKey(item.url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push({ ...item });
  }

  const ranked = scoreResults(deduped, params.query, params.oriQuestion, { fromDsweb: options.fromDsweb }).slice(0, params.count);

  if (params.needContent && ranked.length) {
    const limit = Math.min(ranked.length, 10);
    await mapWithConcurrency(ranked.slice(0, limit), 5, async (item) => {
      try {
        const fetched = await fetchWebPage(item.url, {
          request: options.request,
          browserFetch: options.browserFetch,
          timeoutMs: options.contentTimeoutMs || 8000,
          maxChars: options.maxContentChars || 20000,
        });
        item.content = fetched.content;
        item.summary = makeSummaryFromContent(fetched.content, item.snippet);
      } catch {
        item.content = '';
      }
    });
  } else if (options.enrichSummaries && ranked.length) {
    // 直连兜底模式下给 Top 3 补齐高质量长摘要，缩小与 DeepSeek 网页版的质量差
    const limit = Math.min(ranked.length, 3);
    await mapWithConcurrency(ranked.slice(0, limit), 3, async (item) => {
      if (String(item.summary || item.snippet || '').length >= 300) return;
      try {
        const fetched = await fetchWebPage(item.url, {
          request: options.request,
          timeoutMs: options.enrichTimeoutMs || 3500,
          maxChars: 8000,
        });
        item.summary = makeSummaryFromContent(fetched.content, item.snippet);
      } catch { /* 保持原 snippet */ }
    });
  }

  return {
    results: ranked.map((item) => ({
      rerank_score: item.rerank_score,
      title: String(item.title || '').trim(),
      url: String(item.url || '').trim(),
      snippet: truncateText(item.snippet || item.summary || '', 240),
      summary: truncateText(item.summary || item.snippet || '', 800),
      content: params.needContent ? String(item.content || '') : '',
    })),
  };
}

async function searchWeb(payload, options = {}) {
  const params = parseSearchParams(payload);
  const log = options.log || (() => {});
  const backendRaw = typeof options.getBackend === 'function' ? options.getBackend() : options.backend;
  const backend = SEARCH_BACKENDS.has(backendRaw) ? backendRaw : (options.dswebSearch ? 'hybrid' : 'direct');
  const cache = options.cache;

  // 1) TTL 缓存命中（0ms 直接返回，零网页请求）
  if (cache) {
    const cached = cache.get(params.query, params.localization);
    if (cached && cached.length) {
      log('web-search: 命中缓存 (' + cached.length + ' 条) q="' + params.query.slice(0, 40) + '"');
      return finalizeResults(cached, params, { ...options, fromDsweb: true });
    }
  }

  // 2) DeepSeek 网页版智能搜索（hybrid / dsweb）
  if ((backend === 'hybrid' || backend === 'dsweb') && typeof options.dswebSearch === 'function') {
    try {
      const dswebItems = await options.dswebSearch(params.query, params);
      if (Array.isArray(dswebItems) && dswebItems.length > 0) {
        if (cache) cache.set(params.query, params.localization, dswebItems);
        return finalizeResults(dswebItems, params, { ...options, fromDsweb: true });
      }
      if (backend === 'dsweb') {
        throw toolError('DSWEB_SEARCH_EMPTY', 'DeepSeek 网页版未返回联网搜索结果。', 502);
      }
      log('web-search: DeepSeek 网页版未触发搜索结果，自动回退直连引擎');
    } catch (err) {
      if (backend === 'dsweb') throw err;
      log('web-search: DeepSeek 网页版不可用（' + err.message + '），自动回退直连引擎');
    }
  }

  // 3) 直连免费引擎（direct 模式，或 hybrid 模式异常兜底）
  const directItems = await searchDirectEngines(params, options);
  if (cache && directItems.length) cache.set(params.query, params.localization, directItems);
  return finalizeResults(directItems, params, {
    ...options,
    fromDsweb: false,
    enrichSummaries: options.enrichSummaries !== false && !params.needContent,
  });
}

/* ---------- HTTP 路由处理器工厂 ---------- */
function createWebToolsHandlers({
  cors,
  log = () => {},
  request,
  searxngUrl,
  getBackend = () => 'direct',
  dswebSearchBatch,
  browserFetch,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  coalesceMs = DEFAULT_COALESCE_MS,
  enrichSummaries = true,
} = {}) {
  const cache = createSearchCache({ ttlMs: cacheTtlMs });
  const enqueueDsweb = typeof dswebSearchBatch === 'function'
    ? createSearchCoalescer({ runBatch: dswebSearchBatch, windowMs: coalesceMs, log })
    : null;

  const send = (res, status, obj) => {
    if (cors) cors(res);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };

  async function handleSearch(req, res, payload) {
    const started = Date.now();
    try {
      const out = await searchWeb(payload, {
        log,
        request,
        searxngUrl,
        getBackend,
        dswebSearch: enqueueDsweb ? (query) => enqueueDsweb(query) : undefined,
        browserFetch,
        cache,
        enrichSummaries,
      });
      log('tools/search 完成: backend=' + getBackend() + ' q="' + String(payload?.query || '').slice(0, 50) +
        '" results=' + out.results.length + ' (' + (Date.now() - started) + 'ms)');
      return send(res, 200, out);
    } catch (err) {
      const status = err.statusCode || 500;
      const code = err.code || 'SEARCH_ERROR';
      log('tools/search 失败 ' + code + ': ' + err.message);
      for (const [key, value] of Object.entries(retryHeaders(err))) res.setHeader(key, value);
      return send(res, status, { error: { message: err.message, type: status >= 500 ? 'server_error' : 'invalid_request_error', code } });
    }
  }

  async function handleFetch(req, res, payload) {
    const started = Date.now();
    try {
      const out = await fetchWebPage(payload?.url, { request, browserFetch, log });
      log('tools/fetch 完成: url=' + String(payload?.url || '').slice(0, 80) + ' chars=' + out.content.length + ' (' + (Date.now() - started) + 'ms)');
      return send(res, 200, out);
    } catch (err) {
      const status = err.statusCode || 500;
      const code = err.code || 'FETCH_ERROR';
      log('tools/fetch 失败 ' + code + ': ' + err.message);
      return send(res, status, { error: { message: err.message, type: status >= 500 ? 'server_error' : 'invalid_request_error', code } });
    }
  }

  return { handleSearch, handleFetch, cache };
}

module.exports = {
  SEARCH_BACKENDS,
  createWebToolsHandlers,
  createSearchCache,
  createSearchCoalescer,
  createDeepSeekSearchCollector,
  searchWeb,
  fetchWebPage,
  htmlToMarkdown,
  looksLikeJsShell,
  decodeBingUrl,
  decodeDuckDuckGoUrl,
  parseBingHtml,
  parseBingRss,
  parseDuckDuckGoHtml,
  parseSoHtml,
  parseSearxngJson,
  parseSearchParams,
  validateFetchUrl,
  decodeHtmlEntities,
  decodeBuffer,
  adaptQueryForBing,
};
