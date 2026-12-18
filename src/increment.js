'use strict';
const { createHash } = require('node:crypto');

// Only discard a standalone DSH trailer. Never interpret tool data as metadata.
function runtimeText(m) {
  if (m?.role !== 'user') return '';
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content) && m.content.every(b => b?.type === 'text')) return m.content.map(b => b.text).join('\n');
  return '';
}
function isRuntimeContextMessage(m) {
  const text = runtimeText(m);
  return /^Current runtime context\. This snapshot supersedes earlier runtime-context snapshots\./i.test(text)
    && /^Time sampled while preparing turn \d+/im.test(text) && /^Browser time zone for this request:/im.test(text);
}

function pickIncrement(messages) {
  const list = (Array.isArray(messages) ? messages : []).filter(Boolean);
  const rules = [], conversation = [];
  for (const m of list) {
    if (m.role === 'system' || m.role === 'developer') rules.push(m);
    else conversation.push(m);
  }
  let end = conversation.length;
  while (end && isRuntimeContextMessage(conversation[end - 1])) {
    const extra = runtimeText(conversation[--end]).split(/\r?\n/).filter(line =>
      line.trim() && !/^(Current runtime context\. This snapshot supersedes earlier runtime-context snapshots\.$|Time sampled while preparing turn \d+|Browser time zone for this request:|Elapsed since the preceding )/i.test(line));
    if (end === conversation.length - 1 && extra.length) rules.push({role:'user', content:extra.join('\n')});
  }
  const visible = conversation.slice(0, end);
  const boundary = visible.findLastIndex(m => m.role === 'assistant') + 1;
  const current = visible.slice(boundary);
  return { rules, history: visible.slice(0, boundary), current, message: current.at(-1) || null,
    skipped: conversation.length - end };
}

function canonical(value) {
  return JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}
function digest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}
function normalized(m) {
  const c = m.content;
  const content = Array.isArray(c) && c.every(b => b?.type === 'text') ? c.map(b => b.text).join('\n') : c;
  const calls = m.tool_calls?.map(t => {
    let args = t.function?.arguments;
    try { args = JSON.parse(args); } catch {}
    return [t.id, t.function?.name, args];
  });
  return [m.role, content || '', m.tool_call_id || '', !!m.is_error, calls || []];
}
function historyHash(messages) {
  return digest(messages.filter(m => !isRuntimeContextMessage(m)).map(normalized));
}
function pendingMatch(turn) {
  const ids = turn.history.at(-1)?.tool_calls?.map(c => c.id) || [];
  const results = turn.current.filter(m => m.role === 'tool').map(m => m.tool_call_id);
  return ids.length === results.length && ids.every(id => id && results.includes(id)) && new Set(ids).size === ids.length;
}
module.exports = { pickIncrement, isRuntimeContextMessage, canonical, digest, historyHash, pendingMatch };
