'use strict';
/* Anthropic Messages API ↔ 本网关（OpenAI chat）之间的翻译层。
 *
 * 为什么要这个：Claude Code 只会说 **Anthropic 协议**（`POST /v1/messages`，
 * SSE 事件是 message_start / content_block_* / message_delta），
 * 而本网关内部只有 `/v1/chat/completions` 这一条链路。
 * 没有这层时 Claude Code 把 ANTHROPIC_BASE_URL 指过来就是一堆 404/解析错。
 *
 * 翻译要点（踩坑清单）：
 *   - `system` 可能是字符串，也可能是 [{type:'text',text}] 数组 → 拼成一条 system 消息；
 *   - 工具：Anthropic `{name, description, input_schema}` ↔ chat `{type:'function',function:{…,parameters}}`；
 *   - 助手侧 `tool_use` → chat `tool_calls`；用户侧 `tool_result` → chat `role:'tool'`；
 *   - 图片：`{type:'image',source:{type:'base64',media_type,data}}` → `image_url` 的 data URL
 *     （网关的 prepareImages 就是按 data URL 取图上传网页版的）；
 *   - 输出：工具调用在网关侧是**末尾一次性**给出的，所以整体塞进一个
 *     `input_json_delta`（合法且被 Claude Code 接受，不必逐字符流）；
 *   - `stop_reason`：有工具调用是 `tool_use`，否则 `end_turn`。
 */
const { retryHeaders } = require('./send-protection.js');
const { EventEmitter } = require('events');
const { randomUUID } = require('crypto');

/* Claude Code 发的是 claude-* 型号名；一律映射到网页版的两个模型。
 * 默认 reasoner（要处理工具 JSON，思考模型更稳）；显式传 deepseek-* 时按原样。 */
function mapModel(model) {
  const m = String(model || '');
  if (/^deepseek-(chat|reasoner|flash)$/i.test(m)) return m;
  return 'deepseek-reasoner';
}

function systemText(system) {
  if (!system) return '';
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system.map((b) => (typeof b === 'string' ? b : (b && typeof b.text === 'string' ? b.text : '')))
      .filter(Boolean).join('\n\n');
  }
  return '';
}

function imageUrlOf(block) {
  const src = block && block.source;
  if (!src) return '';
  if (src.type === 'base64' && src.data) {
    const mt = src.media_type || 'image/png';
    return 'data:' + mt + ';base64,' + String(src.data).replace(/\s+/g, '');
  }
  if (src.type === 'url' && src.url) return String(src.url);
  return '';
}

function toolResultText(block) {
  const c = block && block.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((x) => {
      if (typeof x === 'string') return x;
      if (!x || typeof x !== 'object') return '';
      if (x.type === 'text') return String(x.text || '');
      if (x.type === 'image') return '[图片]';
      return '';
    }).filter(Boolean).join('\n');
  }
  return '';
}

/* Anthropic 请求 → chat 请求。返回 { chat, toolNames } */
function anthropicToChat(payload) {
  const messages = [];
  const sys = systemText(payload && payload.system);
  if (sys) messages.push({ role: 'system', content: sys });
  for (const m of ((payload && payload.messages) || [])) {
    const role = m && m.role === 'assistant' ? 'assistant' : 'user';
    const blocks = Array.isArray(m && m.content) ? m.content : [{ type: 'text', text: String((m && m.content) || '') }];
    const texts = [], images = [], toolUses = [], toolResults = [];
    for (const b of blocks) {
      if (typeof b === 'string') { texts.push(b); continue; }
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') texts.push(String(b.text || ''));
      else if (b.type === 'image') {
        const u = imageUrlOf(b);
        if (!u) throw new Error('IMAGE_PREPARE_FAILED: 图片无效');
        images.push(u);
      }
      else if (b.type === 'tool_use') toolUses.push(b);
      else if (b.type === 'tool_result') toolResults.push(b);
      /* thinking / redacted_thinking 之类：网页版用不到，丢掉 */
    }
    if (role === 'assistant') {
      const out = { role: 'assistant', content: texts.join('\n') };
      if (toolUses.length) {
        out.tool_calls = toolUses.map((t) => ({
          id: t.id || ('call_' + randomUUID()),
          type: 'function',
          function: { name: t.name, arguments: typeof t.input === 'string' ? t.input : JSON.stringify(t.input || {}) },
        }));
      }
      if (out.content || out.tool_calls) messages.push(out);
      continue;
    }
    /* 用户回合：先把 tool_result 摊成 role:'tool'（顺序必须在正文之前） */
    for (const tr of toolResults) {
      const result = { role: 'tool', tool_call_id: tr.tool_use_id, content: toolResultText(tr) };
      if (tr.is_error) result.is_error = true;
      if (Array.isArray(tr.content) && tr.content.some(b => b?.type === 'image')) {
        result.content = tr.content.map(b => {
          if (b?.type !== 'image') return typeof b === 'string' ? { type:'text', text:b } : b;
          const url = imageUrlOf(b);
          if (!url) throw new Error('IMAGE_PREPARE_FAILED: 工具结果中的图片无效');
          return { type:'image_url', image_url:{ url } };
        });
      }
      messages.push(result);
    }
    if (texts.length || images.length) {
      if (!images.length) messages.push({ role: 'user', content: texts.join('\n') });
      else {
        const content = [];
        if (texts.length) content.push({ type: 'text', text: texts.join('\n') });
        for (const u of images) content.push({ type: 'image_url', image_url: { url: u } });
        messages.push({ role: 'user', content });
      }
    }
  }

  const tools = ((payload && payload.tools) || []).map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.input_schema || { type: 'object', properties: {} },
      ...(t.type?.startsWith('computer_') ? { computer: { type:t.type, display_width_px:t.display_width_px,
        display_height_px:t.display_height_px, display_number:t.display_number, enable_zoom:t.enable_zoom } } : {}) },
  })).filter((t) => t.function.name);

  const chat = { model: mapModel(payload && payload.model), messages, stream: payload && payload.stream === true };
  if (payload?.parallel_tool_calls === false || payload?.disable_parallel_tool_use) chat.parallel_tool_calls = false;
  if (payload?.tool_choice !== undefined) chat.tool_choice = payload.tool_choice;
  const last = payload?.messages?.at(-1);
  if (last?.role === 'user' && Array.isArray(last.content) && last.content.some(block => block?.type === 'tool_result')) {
    chat.toolContinuation = true;
  }
  if (tools.length) chat.tools = tools;
  if (payload?.conversation_id !== undefined) chat.conversation_id = payload.conversation_id;
  if (payload && payload.temperature !== undefined) chat.temperature = payload.temperature;
  if (payload && payload.max_tokens !== undefined) chat.max_tokens = payload.max_tokens;
  if (payload && payload.stop_sequences !== undefined) chat.stop = payload.stop_sequences;
  return { chat, toolNames: tools.map((t) => t.function.name) };
}

/* 粗略 token 估算：中文按 1 字 ≈ 1 token，英文按 4 字符 ≈ 1 token。
 * Claude Code 只拿它做上下文规划，不需要精确。 */
function estimateTokens(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
  const other = s.length - cjk;
  return Math.max(1, cjk + Math.ceil(other / 4));
}

function estimateAnthropicInput(payload) {
  let text = systemText(payload && payload.system);
  let images = 0;
  for (const m of ((payload && payload.messages) || [])) {
    const blocks = Array.isArray(m && m.content) ? m.content : [{ type: 'text', text: String((m && m.content) || '') }];
    for (const b of blocks) {
      if (typeof b === 'string') { text += '\n' + b; continue; }
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') text += '\n' + String(b.text || '');
      else if (b.type === 'tool_use') text += '\n' + JSON.stringify(b.input || {});
      else if (b.type === 'tool_result') text += '\n' + toolResultText(b);
      else if (b.type === 'image') images++;
    }
  }
  for (const t of ((payload && payload.tools) || [])) text += '\n' + JSON.stringify({ n: t.name, d: t.description, s: t.input_schema });
  /* 一张图按 ~1000 tokens 估（网页版更省，但宁可高估） */
  return estimateTokens(text) + images * 1000;
}

function parseChatSseBlock(block) {
  const line = String(block).split(/\r?\n/).find((x) => /^data\s*:/.test(x));
  if (!line) return null;
  const raw = line.replace(/^data\s*:/, '').trim();
  if (raw === '[DONE]') return { done: true };
  try { return JSON.parse(raw); } catch { return null; }
}

function makeSyntheticRequest(outer, payload) {
  const req = new EventEmitter();
  req.headers = outer.headers || {};
  req.dswebClient = 'anthropic';
  req.body = payload;
  req.aborted = false;
  return req;
}

function makeSyntheticResponse(onWrite) {
  const res = new EventEmitter();
  res.headersSent = false;
  res.destroyed = false;
  res._headers = Object.create(null);
  res.setHeader = (name, value) => { res._headers[String(name).toLowerCase()] = value; return res; };
  res.getHeader = (name) => res._headers[String(name).toLowerCase()];
  res.removeHeader = (name) => { delete res._headers[String(name).toLowerCase()]; };
  res.writeHead = (statusCode, headers) => { res.statusCode = statusCode; res.headers = headers || {}; res.headersSent = true; };
  res.flushHeaders = () => { res.headersSent = true; };
  res.write = (chunk) => { onWrite(String(chunk)); return true; };
  res.end = (chunk) => { if (chunk) onWrite(String(chunk)); res.ended = true; res.emit('ended'); };
  return res;
}

function sendError(res, status, type, message, code, retryAfter) {
  if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*', ...retryHeaders({ code, retryAfter }) });
  res.end(JSON.stringify({ type: 'error', error: { type, message, ...(code ? { code } : {}) } }));
}

function anthropicErrorType(status) {
  return ({ 400: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error',
    429: 'rate_limit_error', 503: 'overloaded_error' })[status] || 'api_error';
}

async function relayChat(chatHandler, req, res, syntheticRes, body) {
  const syntheticReq = makeSyntheticRequest(req, body);
  const abort = () => syntheticReq.emit('aborted');
  res.once?.('close', abort);
  try { await chatHandler(syntheticReq, syntheticRes, body); }
  finally { res.off?.('close', abort); }
}

function toolUsesFromChat(calls) {
  return (calls || []).map((c) => ({
    id: c.id?.startsWith('toolu_') ? c.id : 'toolu_' + randomUUID(),
    name: c.function ? c.function.name : c.name,
    input: safeJson(c.function ? c.function.arguments : c.arguments),
  }));
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return {}; }
}

function createAnthropicHandler({ chatHandler, cors, log = () => {} }) {
  return async function handleAnthropicMessages(req, res, payload) {
    const body = payload || {};
    const streaming = body.stream === true;
    let conv;
    try { conv = anthropicToChat(body); } catch (e) { return sendError(res, 400, 'invalid_request_error', e.message); }
    const chat = conv.chat;
    if (!chat.messages.length) return sendError(res, 400, 'invalid_request_error', 'messages 不能为空');
    const inputTokens = estimateAnthropicInput(body);
    const msgId = 'msg_' + randomUUID();
    /* 诊断：**最后一条消息长什么样**（= 本轮真正的增量来源）。
     * 2026-10-30 现场：模型说「工具都没有返回任何内容」，靠这行才能区分是
     * 客户端没给结果、还是我们把它丢了。 */
    {
      const lastIn = Array.isArray(body.messages) ? body.messages[body.messages.length - 1] : null;
      const blocks = lastIn && Array.isArray(lastIn.content) ? lastIn.content.map((b) => (b && b.type) || typeof b) : typeof (lastIn && lastIn.content);
      log('anthropic in: ' + JSON.stringify({ role: lastIn && lastIn.role, blocks,
        chars: JSON.stringify((lastIn && lastIn.content) || '').length }).slice(0, 240));
    }
    log('anthropic: model=' + (body.model || '?') + ' → ' + chat.model
      + ' msgs=' + chat.messages.length + ' tools=' + (chat.tools ? chat.tools.length : 0)
      + ' stream=' + streaming + ' est_in=' + inputTokens);

    if (!streaming) {
      let raw = '';
      const chatBody = { ...chat, stream: false };
      const syntheticRes = makeSyntheticResponse((t) => { raw += t; });
      try {
        /* ⚠️ chatHandler 的签名是 (req, res, payload) —— 第三个参数必须显式传，
         * 只把它塞进 syntheticReq.body 是不够的（handleChatCompletion 读的是入参 payload，
         * 不是 req.body）。漏传的表现就是 "Cannot read properties of undefined (reading 'model')"。 */
        await relayChat(chatHandler, req, res, syntheticRes, chatBody);
        if (res.destroyed) return;
      } catch (e) {
        log('anthropic non-stream failed:', e.stack || e.message);
        return sendError(res, e.statusCode || 502, 'api_error', e.message);
      }
      let j = {};
      try { j = JSON.parse(raw); } catch { /* 保持空对象 */ }
      if (j.error || syntheticRes.statusCode >= 400) {
        const status = syntheticRes.statusCode >= 400 ? syntheticRes.statusCode : 502;
        return sendError(res, status, anthropicErrorType(status), j.error?.message || 'upstream error', j.error?.code, j.error?.retry_after);
      }
      const msg = ((j.choices && j.choices[0] && j.choices[0].message) || {});
      const text = typeof msg.content === 'string' ? msg.content : '';
      const calls = toolUsesFromChat(msg.tool_calls);
      const content = [];
      if (text) content.push({ type: 'text', text });
      for (const c of calls) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input });
      if (cors) cors(res);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        id: msgId, type: 'message', role: 'assistant', model: body.model || 'claude',
        content, stop_reason: calls.length ? 'tool_use' : 'end_turn', stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: estimateTokens(text) },
      }));
      return;
    }

    /* ---- 流式：chat SSE → Anthropic 事件序列 ---- */
    const emit = (event, data) => { res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'); };
    const startStream = () => {
      if (res.headersSent || res.destroyed) return;
      if (cors) cors(res);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      });
      emit('message_start', { type: 'message_start', message: {
        id: msgId, type: 'message', role: 'assistant', model: body.model || 'claude',
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      } });
    };

    let textIndex = -1, nextIndex = 0, textBuf = '', sseBuf = '';
    const pendingCalls = [];
    const openText = () => {
      if (textIndex >= 0) return;
      textIndex = nextIndex++;
      emit('content_block_start', { type: 'content_block_start', index: textIndex, content_block: { type: 'text', text: '' } });
    };
    const closeText = () => {
      if (textIndex < 0) return;
      emit('content_block_stop', { type: 'content_block_stop', index: textIndex });
      textIndex = -1;
    };
    let upstreamError, errorJson = '';
    const onChunk = (chunkText) => {
      if (syntheticRes.statusCode >= 400) { errorJson += chunkText; return; }
      sseBuf += chunkText;
      let cut;
      while ((cut = sseBuf.search(/\r?\n\r?\n/)) >= 0) {
        const sep = sseBuf.match(/\r?\n\r?\n/)[0];
        const block = sseBuf.slice(0, cut);
        sseBuf = sseBuf.slice(cut + sep.length);
        if (block === ': dsweb-keepalive') {
          startStream();
          emit('ping', { type: 'ping' });
          continue;
        }
        const parsed = parseChatSseBlock(block);
        if (!parsed || parsed.done) continue;
        if (parsed.error) { upstreamError = parsed.error; continue; }
        startStream();
        const choice = parsed.choices && parsed.choices[0];
        const delta = (choice && choice.delta) || {};
        if (delta.content) {
          textBuf += delta.content;
          openText();
          emit('content_block_delta', { type: 'content_block_delta', index: textIndex, delta: { type: 'text_delta', text: delta.content } });
        }
        /* 网关把工具调用放在末尾一次性给，这里先收集 */
        if (Array.isArray(delta.tool_calls)) for (const c of delta.tool_calls) pendingCalls.push(c);
        /* 有的实现把整条 message 放在 finish 块里 */
        if (choice && choice.message && Array.isArray(choice.message.tool_calls)) {
          for (const c of choice.message.tool_calls) pendingCalls.push(c);
        }
      }
    };

    const chatStreamBody = { ...chat, stream: true };
    const syntheticRes = makeSyntheticResponse(onChunk);
    try {
      /* 同上：payload 必须显式作为第三个参数传进去 */
      await relayChat(chatHandler, req, res, syntheticRes, chatStreamBody);
      if (res.destroyed) return;
      if (syntheticRes.statusCode >= 400) {
        let failure;
        try { failure = JSON.parse(errorJson).error; } catch { /* invalid upstream body */ }
        const status = syntheticRes.statusCode;
        return sendError(res, status, anthropicErrorType(status), failure?.message || 'upstream error', failure?.code, failure?.retry_after);
      }
      if (upstreamError) throw Object.assign(new Error(upstreamError.message), { code: upstreamError.code, retryAfter: upstreamError.retry_after });
    } catch (e) {
      log('anthropic stream failed:', e.stack || e.message);
      if (!res.headersSent) return sendError(res, e.statusCode || 502, anthropicErrorType(e.statusCode), e.message, e.code, e.retryAfter);
      closeText();
      emit('error', { type: 'error', error: { type: 'api_error', message: e.message, code: e.code, retry_after: e.retryAfter } });
      try { res.end(); } catch { /* ignore */ }
      return;
    }
    startStream();
    closeText();
    const calls = toolUsesFromChat(pendingCalls);
    for (const c of calls) {
      const index = nextIndex++;
      emit('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: c.id, name: c.name, input: {} } });
      emit('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(c.input) } });
      emit('content_block_stop', { type: 'content_block_stop', index });
    }
    emit('message_delta', { type: 'message_delta',
      delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: estimateTokens(textBuf) } });
    emit('message_stop', { type: 'message_stop' });
    res.end();
  };
}

/* count_tokens：Claude Code 会调它做上下文规划，必须 200 且字段对 */
function handleCountTokens(req, res, payload, cors) {
  if (cors) cors(res);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ input_tokens: estimateAnthropicInput(payload || {}) }));
}

module.exports = { createAnthropicHandler, handleCountTokens, anthropicToChat, estimateAnthropicInput,
  estimateTokens, mapModel, systemText, imageUrlOf };
