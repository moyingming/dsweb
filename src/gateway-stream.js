'use strict';
const { randomUUID } = require('crypto');
const { asUpstreamError, retryHeaders, protectionError } = require('./send-protection.js');
const { resolveConversationId } = require('./conversation-store.js');
const { detectTitleRequest } = require('./title-request.js');

const { pickIncrement, historyHash } = require('./increment.js');
const { batchPolicy, directive, checkBatch } = require('./agent-policy.js');
const { preparePlan } = require('./context-plan.js');

// The driver parses model output. The gateway owns the current wire schema
// and must check it before emitting even the first executable tool delta.
function checkCalls(calls, tools, choice, batch = []) {
  const forced = choice?.function?.name || choice?.name;
  const fail = reason => { throw new Error('INVALID_TOOL_CALL: ' + reason); };
  if (!calls.length && (forced || choice === 'required' || ['any','required'].includes(choice?.type))) {
    fail('本轮要求调用工具');
  }
  for (const call of calls) {
    const fn = tools.map(t => t.function || t).find(f => f.name === call.name);
    if (!fn || (forced && forced !== call.name)) fail('本轮未允许该工具');
    if (!fn.parameters) continue;
    try {
      const { Validator } = require('@cfworker/json-schema');
      const args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments;
      const draft = fn.parameters.$schema?.includes('2020-12') ? '2020-12' : '2019-09';
      const result = new Validator(fn.parameters, draft).validate(args);
      if (!result.valid) fail(fn.name + ' 参数不符合当前定义 ' + result.errors[0].instanceLocation);
    } catch (e) {
      if (e.message.startsWith('INVALID_TOOL_CALL:')) throw e;
      fail(fn.name + ' 参数或定义无法验证');
    }
  }
  checkBatch(calls, batch, tools);
}

function requiresClientTools(payload, turn) {
  const choice = payload.tool_choice;
  if (choice === 'required' || ['any', 'required', 'function', 'tool'].includes(choice?.type)) return true;
  if (payload.toolContinuation === true) return true;
  return turn.current.some(m => m.role === 'tool') || !!turn.history.at(-1)?.tool_calls?.length;
}

function createChatHandler({ acquireSem, ensureDriver, rpc, makeConsumer, blockText = String, buildContext, buildHandoff, buildToolsText, prepareImages, sseHeaders, conversationStore, profileForNewRequest, keepaliveMs = 8000, log = () => {} }) {
  return async function handleChatCompletion(req, res, payload) {
    const controller = new AbortController();
    const signal = controller.signal;
    let release, releaseConversation, d, consumer, streamId, timer, keepalive;
    let full = '', completed = false, activeMapping;
    const id = 'chatcmpl-' + randomUUID();
    const created = Math.floor(Date.now() / 1000);
    const model = payload.model || 'deepseek-chat';
    const streaming = payload.stream === true;
    const turn = pickIncrement(payload.messages);
    const toolTurn = requiresClientTools(payload, turn);
    const client = req.dswebClient || 'chat';
    let lastWriteAt = Date.now();
    const abort = () => {
      if (!completed) {
        controller.abort(new Error('Client disconnected'));
        consumer?.end({ ok: false, error: 'STREAM_CANCELLED' });
      }
    };
    req.once('aborted', abort);
    res.once('close', abort);
    const check = () => signal.throwIfAborted();
    const chunk = (delta, finish_reason = null) => {
      check();
      res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created, model,
        choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
      lastWriteAt = Date.now();
    };
    const startStream = () => {
      if (!streaming || res.headersSent) return;
      sseHeaders(res);
      res.flushHeaders?.();
      chunk({ role: 'assistant', content: '' });
    };
    const sendText = (addition) => {
      if (!addition) return;
      full += addition;
      if (streaming) {
        startStream();
        chunk({ content: addition });
      }
    };
    const keepStreamAlive = () => {
      if (!streaming || keepalive) return;
      keepalive = setInterval(() => {
        if (completed || signal.aborted || res.destroyed || res.writableEnded || Date.now() - lastWriteAt < keepaliveMs) return;
        startStream();
        res.write(': dsweb-keepalive\n\n');
        lastWriteAt = Date.now();
      }, keepaliveMs);
      keepalive.unref?.();
    };
    /* 标题请求：**本地应答**，不建网页版对话（2026-10-19「每次都新建俩个对话」的根因修复）。
     * ⚠️ 两个入口都要拦：客户端 wire_api=chat 时走这里，=responses 时走 responses-adapter；
     * 只拦一处，另一条路上照样会给每个新会话多开一个网页版对话（实测踩过）。 */
    const titleRequest = detectTitleRequest(payload.messages || []);
    if (titleRequest) {
      log('标题请求已在本地应答');
      if (streaming) {
        sseHeaders(res);
        res.flushHeaders?.();
        chunk({ role: 'assistant', content: '' });
        chunk({ content: titleRequest.title });
        chunk({}, 'stop');
        res.write('data: [DONE]\n\n');
        res.end(); /* ⚠️ 少了这句客户端会一直等到超时（漏过一次，实测挂死 120s+） */
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ id, object: 'chat.completion', created, model, choices: [{ index: 0,
          message: { role: 'assistant', content: titleRequest.title }, finish_reason: 'stop' }] }));
      }
      completed = true;
      return;
    }
    try {
      const request = resolveConversationId(req, payload);
      release = await acquireSem(signal, { toolTurn, onWait: keepStreamAlive });
      keepStreamAlive();
      check();
      d = await ensureDriver();
      const profileName = await profileForNewRequest?.() || 'default';
      const identity = req.headers?.['x-dsweb-client'];
      const scope = ['dsh', 'claude-code'].includes(identity) ? client + '/' + identity : client;
      const conversation = conversationStore ? conversationStore.resolve(request, scope, profileName, turn) : request;
      releaseConversation = await conversationStore?.acquire(conversation.id, signal);
      const prior = conversationStore?.get(conversation.id);
      activeMapping = prior;
      const stored = conversationStore?.prepare(conversation.id) || { id: conversation.id, url: '', initialized: false };
      check();
      const images = prepareImages ? await prepareImages({ ...payload, conversation_id: stored.id }, turn) : [];
      const handoff = buildHandoff ? buildHandoff(payload, { excludeCurrent: true, turn }) : '';
      const none = payload.tool_choice === 'none' || payload.tool_choice?.type === 'none';
      const tools = none ? [] : (payload.tools || []);
      if (!Array.isArray(tools) || tools.some(t => typeof (t?.function || t)?.name !== 'string')) {
        throw Object.assign(new Error('INVALID_TOOL_DEFINITION: 缺少工具名称'), {statusCode:400});
      }
      const batch = batchPolicy(req, payload, tools);
      const rule = directive(batch);
      const toolsText = buildToolsText(tools, images.length, { rule, messages: payload.messages });
      const input = buildContext(payload, turn);
      const items = Array.isArray(input) ? input : [{ label: '', text: input }];
      const plan = preparePlan({ rule, turn, tools, choice: payload.tool_choice, items, textOf: blockText, prior, model,
        compact: buildToolsText(tools, images.length, { rule, messages: payload.messages, compact: true }),
        imageNote: buildToolsText([], images.length) });
      const question = items.map(i => [i.label, i.tool ? i.text.slice(0, 512) : i.text].filter(Boolean).join('\n')).join('\n\n');
      if (!question && !images.length) throw Object.assign(new Error('EMPTY_TURN: 没有新的用户消息或工具结果'), {statusCode:400});
      check();
      streamId = 'gw-' + randomUUID();
      log('agent turn', JSON.stringify({ streamId, client: scope, task: require('./increment.js').digest(stored.id).slice(0,12),
        tools: tools.length, batch, reuse: !!plan.reuseTools }));
      consumer = makeConsumer(d, streamId);
      timer = setTimeout(() => consumer.end({ ok: false, error: 'STREAM_TIMEOUT: 网页请求超时' }),
        Math.max(60000, parseInt(process.env.DSWEB_STREAM_WATCHDOG_MS, 10) || 1890000));
      check();
      if (release.until && Date.now() >= release.until) throw protectionError('QUEUE_UNSENT');
      await rpc('streamAsk', { streamId, sendBefore: release.until, question: question || '[图片]', toolsText, plan,
        tools, reset: 'auto', calibKey: model === 'deepseek-flash' ? 'deepseek-chat' : model, images,
        context: handoff, contextMode: 'inc', profile: profileName,
        conversationId: stored.id, conversationUrl: stored.url, conversationInitialized: stored.initialized,
        toolTurn, allowToolContinuation: !none,
      }, 90000);
      check();
      let event;
      for (;;) {
        event = await consumer.next();
        check();
        if (event.delta) sendText(event.delta);
        if (event.ok !== undefined) break;
      }
      if (!event.ok) throw asUpstreamError(event.error, event.retryAfter);
      const result = event.result ?? full;
      if (!result.startsWith(full)) throw new Error('STREAM_REWRITE: 最终正文与已发送内容不一致');
      sendText(result.slice(full.length));
      checkCalls(event.toolCalls || [], tools, payload.tool_choice, batch);
      const calls = (event.toolCalls || []).map((call, index) => ({ index, id: (client === 'anthropic' ? 'toolu_' : 'call_') + randomUUID(), type: 'function',
        function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments || {}) } }));
      if (conversationStore && event.conversationUrl) {
        const assistant = { role: 'assistant', content: full, tool_calls: calls };
        const confirmed = event.receipt === plan.tag;
        conversationStore.commit(stored.id, { url: event.conversationUrl, profile: profileName, model,
          initialized: true, progress: confirmed ? { version: 1, scope: conversation.scope,
            history: historyHash([...turn.history, ...turn.current, assistant]), ...plan.version } : null });
      }
      const finish = calls.length ? 'tool_calls' : 'stop';
      if (streaming) {
        startStream();
        for (const call of calls) chunk({ tool_calls: [call] });
        chunk({}, finish);
        res.write('data: [DONE]\n\n');
        completed = true;
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        completed = true;
        res.end(JSON.stringify({ id, object: 'chat.completion', created, model, choices: [{ index: 0,
          message: { role: 'assistant', content: full || null,
            ...(calls.length ? { tool_calls: calls.map(({ index, ...call }) => call) } : {}) }, finish_reason: finish }] }));
      }
    } catch (failure) {
      // A rejected compact call invalidates reuse but never triggers a send.
      if (activeMapping?.progress && /^INVALID_TOOL_CALL:/.test(failure.message)) {
        try {
          conversationStore.commit(activeMapping.conversationId, { ...activeMapping,
            progress: { ...activeMapping.progress, tools: '0'.repeat(64) } });
        } catch (e) { log('工具版本失效记录写入失败', e.code); }
      }
      const error = failure.statusCode ? failure : asUpstreamError(failure.message, failure.retryAfter);
      if (!signal.aborted && !res.destroyed) {
        const type = error.statusCode === 429 ? 'rate_limit_error' : 'server_error';
        const body = { error: { message: error.message, type,
          code: error.code || (error.message.match(/^[A-Z_]+(?=:)/) || ['UPSTREAM_ERROR'])[0],
          ...(error.retryAfter ? { retry_after: error.retryAfter } : {}) } };
        if (streaming && res.headersSent) {
          res.write('data: ' + JSON.stringify(body) + '\n\n');
          res.write('data: [DONE]\n\n');
        } else {
          res.writeHead(error.statusCode || 502, { 'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*', ...retryHeaders(error) });
          res.write(JSON.stringify(body));
        }
        completed = true;
        res.end();
      }
    } finally {
      clearTimeout(timer);
      clearInterval(keepalive);
      req.off('aborted', abort);
      res.off('close', abort);
      if (d && streamId) {
        // Wait for page cleanup before admitting a new request to the same page.
        try { await rpc('streamStop', { streamId }, 35000); } catch { /* driver exit also clears its leases */ }
        d.consumers.delete(streamId);
      }
      release?.();
      releaseConversation?.();
    }
  };
}

function createSemaphore(limit) {
  let active = 0;
  const queue = [];
  return (signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const entry = { run, cancel };
    function cancel() {
      const index = queue.indexOf(entry);
      if (index >= 0) queue.splice(index, 1);
      reject(signal.reason);
    }
    function run() {
      signal?.removeEventListener('abort', cancel);
      active++;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true; active--;
        while (queue.length && active < limit()) queue.shift().run();
      });
    }
    if (active < limit()) run();
    else { queue.push(entry); signal?.addEventListener('abort', cancel, { once: true }); }
  });
}

module.exports = { createChatHandler, createSemaphore, checkCalls };
