'use strict';
const { canonical } = require('./increment.js');

const clients = {
  dsh: { protocol: 'chat', names: ['read', 'glob', 'grep', 'list_directory'] },
  'claude-code': { protocol: 'anthropic', names: ['Read', 'Glob', 'Grep'] }
};
const fields = {
  read: ['file_path','offset','limit','pages'],
  glob: ['pattern','path'],
  grep: ['pattern','path','include','glob','type','output_mode','-A','-B','-C','-i','-n','context','head_limit','offset','multiline'],
  list_directory: ['path']
};
function batchPolicy(req, payload, tools, enabled = process.env.DSWEB_BATCH_CLIENTS ?? 'dsh') {
  const client = req.headers?.['x-dsweb-client'];
  const spec = Object.hasOwn(clients, client) && clients[client];
  const choice = payload.tool_choice;
  if (!spec || spec.protocol !== (req.dswebClient || 'chat') || !enabled.split(',').includes(client) ||
      payload.parallel_tool_calls === false || choice?.disable_parallel_tool_use || payload.disable_parallel_tool_use ||
      (choice && !['auto','required','any'].includes(choice.type || choice))) return [];
  return tools.map(t => t.function || t).filter(fn => {
    if (!spec.names.includes(fn.name)) return false;
    const key = fn.name.toLowerCase(), p = fn.parameters;
    const target = key === 'read' ? 'file_path' : key === 'list_directory' ? 'path' : 'pattern';
    return p?.type === 'object' && p.required?.includes(target) && p.properties?.[target]?.type === 'string' &&
      Object.keys(p.properties).every(k => fields[key].includes(k));
  }).map(fn => fn.name).sort();
}
function directive(names) {
  return (names.length ? '仅 ' + names.join('/') + ' 可合并，两个已知且独立的目标请同轮输出两个独立围栏。搜索后再读、终端、写入、电脑操作及其他工具逐次调用。'
    : '如需工具，每轮只调用一个。') + '按清单原名和参数输出以下 JSON 围栏，收到结果后继续。';
}
function checkBatch(calls, names, tools) {
  if (calls.length < 2) return;
  const fail = () => { throw new Error('INVALID_TOOL_CALL: 本轮仅允许两项独立的专用只读调用，整批未下发'); };
  if (calls.length !== 2) fail();
  const used = new Set();
  for (const c of calls) {
    if (!names.includes(c.name)) fail();
    const p = tools.map(t => t.function || t).find(fn => fn.name === c.name)?.parameters;
    const a = typeof c.arguments === 'string' ? JSON.parse(c.arguments) : c.arguments;
    const key = c.name.toLowerCase();
    if (!a || Object.keys(a).some(k => !Object.hasOwn(p.properties, k))) fail();
    const target = key === 'read' ? a.file_path : a.path;
    const search = ['glob','grep'].includes(key);
    if ((search && (typeof a.pattern !== 'string' || !a.pattern.trim())) ||
        ((!search || target !== undefined) && (typeof target !== 'string' || !target.trim())) ||
        /\$\{|\{\{|\$\d|<[^>]+>|\bcall_/.test(canonical(a))) fail();
    // A lookup and a read may depend on each other. Leave mixed kinds sequential.
    if (c.name !== calls[0].name) fail();
    const identity = canonical([target || '.', search ? a.pattern : '']);
    if (used.has(identity)) fail();
    used.add(identity);
  }
}
function labelResults(turn, items) {
  const calls = turn.history.at(-1)?.tool_calls || [];
  if (!calls.length) return;
  const results = turn.current.filter(m => m.role === 'tool');
  const known = new Map();
  const unknown = [];
  for (const [index,c] of calls.entries()) {
    const fn = c.function || c;
    let a = fn.arguments;
    if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = {}; } }
    const target = a?.file_path || a?.path || a?.pattern;
    const label = '#' + (index + 1) + ' ' + fn.name + (typeof target === 'string' ? ' ' + JSON.stringify(target.slice(0,300)) : '');
    if (!c.id || calls.filter(other => other.id === c.id).length !== 1 ||
        results.filter(m => m.tool_call_id === c.id).length !== 1) unknown.push(label);
    else known.set(c.id, label);
  }
  let uncertain = !!unknown.length;
  turn.current.forEach((m,i) => {
    if (m.role !== 'tool') return;
    const label = known.get(m.tool_call_id);
    const missing = !label || /^No result provided\.?$/i.test(items[i].text.trim());
    if (missing) uncertain = true;
    items[i].label += (label ? ' ' + label : '') + (missing ? '（未知，勿据此推断结果）' : '');
  });
  if (uncertain) items.push({ label: '[结果未知]', text: unknown.join('、') + '。仅继续不依赖未知结果的步骤，勿假设成功。' });
}
module.exports = { batchPolicy, directive, checkBatch, labelResults };
