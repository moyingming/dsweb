'use strict';

const { retryHeaders } = require('./send-protection.js');
const { EventEmitter } = require('events');
const { randomUUID } = require('crypto');
const { resolveConversationId } = require('./conversation-store.js');

function responseError(code, message, statusCode = 400) {
  return Object.assign(new Error(code + ': ' + message), { code, statusCode });
}

function textContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') return String(part.text || '');
      /* 图片就地转成一个文字标记，绝不让它变成空串被静默丢掉。
       *
       * ⚠️ 这里原先直接 return '' —— Codex 的 `input_image` 部件就是这样消失的：
       * 网页版只收到「有个图叫 [Image #1]、路径是 C:\...」这点文字，模型以为图没给它，
       * 于是转头反复去调 view_image / read_image。图片字节由网关的 prepareImages()
       * 从**原始 payload** 取（本适配器不做也不该做图片 I/O）。 */
      if (part.type === 'input_image' || part.type === 'image_url' || part.type === 'image') {
        const raw = part.image_url !== undefined ? part.image_url : part.url;
        const url = typeof raw === 'string' ? raw : (raw && raw.url) || '';
        return url && !/^data:/i.test(url) ? '[图片] ' + url : '[图片]';
      }
      return '';
    }).filter(Boolean).join('\n');
  }
  return content == null ? '' : String(content);
}

/* Responses 允许把 `input_image` 摆在项**顶层**（没有 content 数组、也没有 role），
 * Codex 贴图就是这种形态。原先这种项因为取不到 role 被整条跳过，图连标记都不剩。 */
function isImagePart(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.type === 'input_image' || item.type === 'image') return true;
  if (item.type !== 'image_url') return false;
  const raw = item.image_url;
  const url = typeof raw === 'string' ? raw : (raw && raw.url) || '';
  return typeof url === 'string' && url.trim().length > 0;
}

function normalizeTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.filter(Boolean).map((tool) => {
    if (tool.type === 'function' && tool.function) return tool;
    if (tool.type === 'function') {
      return { type: 'function', function: {
        name: tool.name,
        description: tool.description || '',
        parameters: tool.parameters || { type: 'object', properties: {} },
      } };
    }
    return tool;
  });
}

function inputToMessages(input, instructions) {
  const messages = [];
  if (instructions) messages.push({ role: 'system', content: textContent(instructions) });
  const items = typeof input === 'string' ? [{ type: 'message', role: 'user', content: input }] : Array.isArray(input) ? input : [];
  for (const item of items) {
    if (typeof item === 'string') { messages.push({ role: 'user', content: item }); continue; }
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'function_call_output') {
      messages.push({ role: 'tool', tool_call_id: String(item.call_id || item.id || ''), content: textContent(item.output) });
      continue;
    }
    if (item.type === 'function_call') {
      messages.push({ role: 'assistant', content: '', tool_calls: [{
        id: String(item.call_id || item.id || 'call_' + randomUUID()),
        type: 'function',
        function: { name: String(item.name || ''), arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}) },
      }] });
      continue;
    }
    const role = item.role || (item.type === 'message' ? 'user' : null);
    if (!role) {
      /* 顶层的 input_image：当成一条 user 消息，让标记进到模型上下文里（图片字节走网关） */
      if (isImagePart(item)) messages.push({ role: 'user', content: textContent([item]) });
      continue;
    }
    messages.push({ role, content: textContent(item.content) });
  }
  if (!messages.length) throw responseError('INVALID_INPUT', 'input or instructions is required');
  return messages;
}

/* ---------- token 用量（Responses 协议） ----------
 *
 * 网页版不回 token 数，Codex 却又**必须**知道上下文占了多少才会触发它自己的
 * 自动压缩（`model_auto_compact_token_limit`）。原先这里恒发 `usage: null`，
 * 直接后果实测得到：会话记录里 395 条 `token_count` 事件**全部** `"info":null`
 * ——Codex 认为上下文占用永远是 0，压缩条件永不成立，历史就无限涨：
 * 单个 `/v1/responses` 请求体一路涨到 9.25MB（其中 7.44MB 是工具输出）。
 * 所以这里按**请求体大小估算**并如实回报：宁可估个大概，也比装作 0 好。
 *
 * 估算口径：可读文本字符数 ÷ 3.2（中英混排 + JSON 结构的经验值），
 * **base64 图片按 4 字符/token 单独算** —— 一张 200KB 的图在 JSON 里是
 * 27 万个字符，按 3.2 算会虚报成 8 万多 token，直接把阈值顶爆、触发无意义的压缩。
 * 文本是**递归遍历 input 收集**的，不是 `JSON.stringify` 整体长度：
 * 键名、转义符、base64 都不该算成正文。 */
const TOKEN_CHARS_PER_TOKEN = 3.2;
const BASE64_CHARS_PER_TOKEN = 4;

function estimateTokens(text) {
  const n = String(text == null ? '' : text).length;
  return Math.max(1, Math.round(n / TOKEN_CHARS_PER_TOKEN));
}

/* 递归收集 input 里的可读文本，data URL 折算成等价 token 数后混进字符预算。 */
function inputTextWeight(value, depth = 0) {
  if (depth > 12 || value == null) return 0;
  if (typeof value === 'string') {
    const m = /^data:([^;,]*);base64,([\s\S]*)$/.exec(value);
    if (m) return (m[2].length / BASE64_CHARS_PER_TOKEN) * TOKEN_CHARS_PER_TOKEN; /* 等价字符数 */
    return value.length;
  }
  if (typeof value !== 'object') return 0;
  if (Array.isArray(value)) {
    let sum = 0;
    for (const v of value) sum += inputTextWeight(v, depth + 1);
    return sum;
  }
  let sum = 0;
  for (const key of Object.keys(value)) {
    if (key === 'image_url' || key === 'url' || key === 'data' || key === 'text' || key === 'content' || key === 'output' || key === 'arguments' || key === 'input') {
      sum += inputTextWeight(value[key], depth + 1);
    } else if (key === 'type' || key === 'role' || key === 'name' || key === 'call_id' || key === 'id') {
      sum += String(value[key] || '').length; /* 结构性字段，很短，照算 */
    }
  }
  return sum;
}

function usageFromPayload(payload, outputText) {
  const inputTokens = estimateInputTokens(payload?.input ?? payload?.messages ?? '');
  const outputTokens = outputText ? estimateTokens(outputText) : 0;
  return { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens };
}

function estimateInputTokens(source) {
  let chars = 0;
  try { chars = inputTextWeight(source); } catch (e) { chars = 0; }
  return chars > 0 ? Math.max(1, Math.round(chars / TOKEN_CHARS_PER_TOKEN)) : 1;
}

/* Chat Completions 形态的用量 → Responses 的字段名。
 * 上游（网关内部那一跳）给了真数就用真数，只在它没给的时候估算。
 * 两条协议的字段名不同：Response 对象用 input_tokens/output_tokens，
 * 照抄 prompt_tokens 会让客户端解析出 `input_tokens: undefined` —— 那等于没报。 */
function chatUsageOf(chat, fallbackInputText, outputText) {
  const u = chat && chat.usage;
  let input;
  let output;
  if (u && typeof u === 'object') {
    const p = Number(u.prompt_tokens !== undefined ? u.prompt_tokens : u.input_tokens);
    const c = Number(u.completion_tokens !== undefined ? u.completion_tokens : u.output_tokens);
    if (Number.isFinite(p)) input = p;
    if (Number.isFinite(c)) output = c;
  }
  if (!Number.isFinite(input)) input = estimateTokens(fallbackInputText);
  if (!Number.isFinite(output)) output = outputText ? estimateTokens(outputText) : 0;
  return { input_tokens: input, output_tokens: output, total_tokens: input + output };
}

/* ------------------------------------------------------------------ */
/* 「会话标题」这类辅助请求：本地直接答，不要占用一个网页版对话            */
/* ------------------------------------------------------------------ */
/* 识别与清洗在 title-request.js（chat 入口也要用同一份），这里只做 Responses 形态的封装。 */
const { detectTitleRequest, cleanSessionTitle } = require('./title-request.js');

function makeResponse(id, model, output, outputText, created, status = 'completed', error = null, usage = null) {
  return {
    id, object: 'response', created_at: created, model,
    status, output, output_text: outputText || '', error,
    incomplete_details: status === 'completed' || status === 'in_progress' ? null : { reason: 'error' },
    usage,
  };
}

function outputFromChat(chat) {
  const choice = chat?.choices?.[0] || {};
  const message = choice.message || {};
  const output = [];
  const outputText = textContent(message.content);
  if (outputText) {
    output.push({ id: 'msg_' + randomUUID(), type: 'message', status: 'completed', role: 'assistant', content: [{
      type: 'output_text', text: outputText, annotations: [],
    }] });
  }
  for (const call of message.tool_calls || []) {
    const fn = call.function || {};
    output.push({ id: 'fc_' + randomUUID(), type: 'function_call', status: 'completed',
      call_id: call.id || 'call_' + randomUUID(), name: fn.name || '', arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {}) });
  }
  return { output, outputText };
}

function makeSyntheticRequest(outer, payload) {
  const req = new EventEmitter();
  req.headers = outer.headers || {};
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

function parseSseBlock(block) {
  const line = String(block).split(/\r?\n/).find((x) => /^data\s*:/.test(x));
  if (!line) return null;
  const raw = line.replace(/^data\s*:/, '').trim();
  if (raw === '[DONE]') return { done: true };
  try { return JSON.parse(raw); } catch { return null; }
}

/* 把一段文字当作一次完整的 Responses 输出回给客户端（流式/非流式都支持）。
 * 只用于本地合成的答案（目前是会话标题）—— 格式必须和真实链路一致，
 * 否则客户端拿不到 response.completed 就会重连/报错。 */
function respondWithTitle(res, { cors, responseId, model, created, streaming, text, payload }) {
  const itemId = 'msg_' + responseId;
  const output = [{ id: itemId, type: 'message', status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }] }];
  const emit = (event, data) => { res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'); };
  if (cors) cors(res);
  if (!streaming) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(makeResponse(responseId, model, output, text, created, 'completed', null,
      usageFromPayload(payload, text))));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  emit('response.created', { type: 'response.created', response: makeResponse(responseId, model, [], '', created, 'in_progress', null, usageFromPayload(payload, '')) });
  emit('response.output_item.added', { type: 'response.output_item.added', response_id: responseId, output_index: 0,
    item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
  emit('response.content_part.added', { type: 'response.content_part.added', response_id: responseId, item_id: itemId,
    output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
  emit('response.output_text.delta', { type: 'response.output_text.delta', response_id: responseId, item_id: itemId,
    output_index: 0, content_index: 0, delta: text, obfuscation: null });
  emit('response.output_text.done', { type: 'response.output_text.done', response_id: responseId, item_id: itemId,
    output_index: 0, content_index: 0, text });
  emit('response.content_part.done', { type: 'response.content_part.done', response_id: responseId, item_id: itemId,
    output_index: 0, content_index: 0, part: { type: 'output_text', text, annotations: [] } });
  emit('response.output_item.done', { type: 'response.output_item.done', response_id: responseId, output_index: 0,
    item: { id: itemId, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] } });
  emit('response.completed', { type: 'response.completed', response: makeResponse(responseId, model, output, text, created, 'completed', null, usageFromPayload(payload, text)) });
  res.write('data: [DONE]\n\n');
  res.end();
}

function createResponsesHandler({ chatHandler, responseState, cors, log = () => {} }) {
  return async function handleResponses(req, res, payload) {
    const streaming = payload?.stream === true;
    const model = payload?.model || 'deepseek-chat';
    const created = Math.floor(Date.now() / 1000);
    const responseId = responseState.createId();
    let conversation;
    try {
      const previous = payload?.previous_response_id;
      const prior = previous ? responseState.get(previous) : null;
      if (previous && !prior) throw responseError('RESPONSE_STATE_NOT_FOUND', 'previous_response_id is unknown or expired', 404);
      const messages = inputToMessages(payload?.input, payload?.instructions);
      /* 标题请求：本地答，不建网页版对话（否则每个新会话都会多出一个"孪生"对话）。见 detectTitleRequest 的注释。 */
      const titleRequest = detectTitleRequest(messages);
      if (titleRequest) {
        log('标题请求：本地应答，不建网页版对话 → "' + titleRequest.title + '"（prompt ' + titleRequest.promptChars + ' 字符）');
        return respondWithTitle(res, { cors, responseId, model, created, streaming,
          text: titleRequest.title, payload });
      }
      const explicit = resolveConversationId(req, { ...payload, messages });
      if (prior && explicit.explicit && !explicit.derived && explicit.id !== prior.conversationId) {
        throw responseError('CONVERSATION_ID_CONFLICT', 'conversation_id disagrees with previous_response_id');
      }
      conversation = prior ? { id: prior.conversationId, explicit: true } : explicit;
      log('responses model=' + model + ' messages=' + messages.length +
        ' tools=' + (payload.tools?.length || 0) + ' continued=' + !!previous);
      const chatPayload = {
        ...payload,
        messages,
        tools: normalizeTools(payload?.tools),
        stream: streaming,
        /* ⚠️ 图片：Responses 的 `input_image` 只存在于**原始 input** 里。
         * 转成 messages 时带图的内容会被压平成文字（图片部件 → `[图片]` 标记），
         * 下游网关再想取图就只能靠这一份原始结构 —— 所以必须交给它，
         * 否则 Codex 贴的图一张都挂不到网页版输入框上（模型只能说「你说有图但我看不到」）。
         * 名字叫 responses_input，避免下游有人把原始 Responses 项当 chat 消息处理。 */
        ...Array.isArray(payload?.input) ? { responses_input: payload.input } : {},
      };
      if (conversation.explicit) chatPayload.conversation_id = conversation.id;
      delete chatPayload.input;
      delete chatPayload.instructions;
      delete chatPayload.previous_response_id;

      const syntheticReq = makeSyntheticRequest(req, chatPayload);
      syntheticReq.dswebClient = 'responses';
      let sseBuffer = '';
      let rawJson = '';
      let upstreamError = null;
      let errorJson = '';
      let textIndex = null;
      let nextOutputIndex = 0;
      const textItemId = 'msg_' + responseId;
      const toolCalls = new Map();
      let text = '';
      let ended = false;
      const emit = (event, data) => {
        res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
      };
      const startStream = () => {
        if (res.headersSent || res.destroyed) return;
        cors(res);
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        /* created 那一刻还不知道输出多少 token，只报输入（Codex 判断「该不该压缩」
         * 看的就是输入占用，这里必须是真数）；completed 再带上完整用量。 */
        emit('response.created', { type: 'response.created', response: makeResponse(responseId, model, [], '', created, 'in_progress', null, usageFromPayload(payload, '')) });
      };
      const syntheticRes = makeSyntheticResponse((chunk) => {
        if (syntheticRes.statusCode >= 400) { errorJson += chunk; return; }
        if (!streaming) { rawJson += chunk; return; }
        sseBuffer += chunk;
        let split;
        while ((split = sseBuffer.search(/\r?\n\r?\n/)) >= 0) {
          const separator = sseBuffer.match(/\r?\n\r?\n/)[0];
          const block = sseBuffer.slice(0, split); sseBuffer = sseBuffer.slice(split + separator.length);
          if (block === ': dsweb-keepalive') {
            startStream();
            res.write(': dsweb-keepalive\n\n');
            continue;
          }
          const parsed = parseSseBlock(block);
          if (!parsed || parsed.done) continue;
          if (parsed.error) { upstreamError = parsed.error; continue; }
          startStream();
          const choice = parsed.choices?.[0];
          const delta = choice?.delta || {};
          if (delta.content) {
            if (textIndex === null) {
              textIndex = nextOutputIndex++;
              emit('response.output_item.added', { type: 'response.output_item.added', response_id: responseId, output_index: textIndex, item: { id: textItemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
              emit('response.content_part.added', { type: 'response.content_part.added', response_id: responseId, item_id: textItemId, output_index: textIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
            }
            text += delta.content;
            emit('response.output_text.delta', { type: 'response.output_text.delta', response_id: responseId, item_id: textItemId, output_index: textIndex, content_index: 0, delta: delta.content, obfuscation: null });
          }
          for (const call of delta.tool_calls || []) {
            const index = Number(call.index || 0);
            let current = toolCalls.get(index);
            if (!current) {
              current = { id: call.id || 'call_' + randomUUID(), name: call.function?.name || '', arguments: '',
                outputIndex: nextOutputIndex++, itemId: 'fc_' + responseId + '-' + index };
              toolCalls.set(index, current);
              emit('response.output_item.added', { type: 'response.output_item.added', response_id: responseId,
                output_index: current.outputIndex, item: { id: current.itemId, type: 'function_call', status: 'in_progress',
                  call_id: current.id, name: current.name, arguments: '' } });
            }
            if (call.id) current.id = call.id;
            if (call.function?.name) current.name = call.function.name;
            if (call.function?.arguments) {
              current.arguments += call.function.arguments;
              emit('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', response_id: responseId,
                item_id: current.itemId, output_index: current.outputIndex, delta: call.function.arguments, obfuscation: null });
            }
          }
        }
      });
      const abort = () => { if (!ended) syntheticReq.emit('aborted'); };
      req.once('aborted', abort);
      log('responses upstream start stream=' + streaming + ' messages=' + messages.length);
      res.once?.('close', abort);
      try { await chatHandler(syntheticReq, syntheticRes, chatPayload); }
      finally { req.off('aborted', abort); res.off?.('close', abort); }
      if (res.destroyed) return;
      if (syntheticRes.statusCode >= 400) {
        let failure;
        try { failure = JSON.parse(errorJson).error; } catch { /* invalid upstream body */ }
        const error = responseError(failure?.code || 'UPSTREAM_ERROR', failure?.message || 'upstream error', syntheticRes.statusCode);
        error.retryAfter = failure?.retry_after;
        throw error;
      }
      log('responses upstream done text=' + text.length + ' tools=' + toolCalls.size + ' buffer=' + sseBuffer.length);
      ended = true;
      req.off('aborted', abort);
      if (upstreamError) {
        const error = responseError(upstreamError.code || 'UPSTREAM_ERROR', upstreamError.message || 'upstream error', 502);
        error.retryAfter = upstreamError.retry_after;
        throw error;
      }
      if (streaming) startStream();

      if (!streaming) {
        let chat;
        try { chat = JSON.parse(rawJson); } catch { throw responseError('INVALID_UPSTREAM_RESPONSE', 'chat gateway returned invalid JSON', 502); }
        if (chat.error) throw responseError(chat.error.code || 'UPSTREAM_ERROR', chat.error.message || 'upstream error', 502);
        const converted = outputFromChat(chat);
        const result = makeResponse(responseId, model, converted.output, converted.outputText, created, 'completed', null,
          chatUsageOf(chat, payload?.input, converted.outputText));
        responseState.put(responseId, { conversationId: conversation.id, model, createdAt: created });
        cors(res);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
        return;
      }
      const output = [];
      for (const call of toolCalls.values()) {
        output[call.outputIndex] = { id: call.itemId, type: 'function_call', status: 'completed',
          call_id: call.id, name: call.name, arguments: call.arguments };
      }
      if (textIndex !== null) {
        output[textIndex] = { id: textItemId, type: 'message', status: 'completed', role: 'assistant',
          content: [{ type: 'output_text', text, annotations: [] }] };
      }
      for (const [index, item] of output.entries()) {
        const detail = { response_id: responseId, item_id: item.id, output_index: index };
        if (item.type === 'message') {
          emit('response.output_text.done', { type: 'response.output_text.done', ...detail, content_index: 0, text });
          emit('response.content_part.done', { type: 'response.content_part.done', ...detail, content_index: 0, part: item.content[0] });
        } else {
          emit('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', ...detail, arguments: item.arguments });
        }
        emit('response.output_item.done', { type: 'response.output_item.done', response_id: responseId, output_index: index, item });
      }
      responseState.put(responseId, { conversationId: conversation.id, model, createdAt: created });
      emit('response.completed', { type: 'response.completed', response: makeResponse(responseId, model, output, text, created, 'completed', null, usageFromPayload(payload, text)) });
      res.write('data: [DONE]\n\n');
      res.end();
    } catch (error) {
      if (streaming && res.headersSent) {
        const body = { type: 'error', error: { type: 'server_error', code: error.code || 'UPSTREAM_ERROR', message: error.message,
          ...(error.retryAfter ? { retry_after: error.retryAfter } : {}) } };
        res.write('event: error\ndata: ' + JSON.stringify(body) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      } else if (!res.headersSent) {
        cors(res);
        res.writeHead(error.statusCode || 502, { 'Content-Type': 'application/json; charset=utf-8',
          ...retryHeaders(error) });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: error.code || 'UPSTREAM_ERROR', message: error.message } }));
      }
      log('responses failed', error.message);
    }
  };
}

module.exports = { createResponsesHandler, inputToMessages, normalizeTools, outputFromChat, responseError,
  estimateTokens, estimateInputTokens, inputTextWeight, usageFromPayload, chatUsageOf,
  detectTitleRequest, cleanSessionTitle };
