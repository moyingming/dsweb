'use strict';
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { digest, historyHash, pendingMatch } = require('./increment.js');
const SCHEMA_VERSION = 1;
const MAX_ID_LENGTH = 256;
const LEGACY = 'legacy:default';

function conversationError(code, message, statusCode = 400) {
  return Object.assign(new Error(code + ': ' + message), { code, statusCode });
}
function cleanId(value, source) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_ID_LENGTH || /[\u0000-\u001f\u007f-\u009f]/.test(value)) {
    throw conversationError('INVALID_CONVERSATION_ID', source + ' must be 1-256 printable characters');
  }
  if (value.trim() === LEGACY) throw conversationError('INVALID_CONVERSATION_ID', LEGACY + ' is reserved');
  return value.trim();
}
function resolveConversationId(req, payload) {
  const h = req?.headers || {};
  const ids = [cleanId(payload?.conversation_id, 'conversation_id'),
    cleanId(h['x-dsweb-conversation-id'], 'X-DSWeb-Conversation-Id'),
    cleanId(h['x-conversation-id'], 'X-Conversation-Id')].filter(v => v !== null);
  if (new Set(ids).size > 1) throw conversationError('CONVERSATION_ID_CONFLICT', 'conversation IDs disagree');
  if (ids.length) return { id: ids[0], explicit: true };
  return { id: 'auto:' + randomUUID(), explicit: true, derived: true };
}

// No plaintext, tool arguments, images or user instructions enter the mapping.
function readProgress(p) {
  if (p?.version !== 1 || ![p.scope, p.history, p.tools, p.rules].every(v => /^[a-f0-9]{64}$/.test(v))) return null;
  return { version: 1, scope: p.scope, history: p.history, tools: p.tools, rules: p.rules };
}
function validConversationUrl(url) {
  return typeof url === 'string' && /^https:\/\/chat\.deepseek\.com\/a\/chat\/s\/[a-zA-Z0-9_-]+\/?$/.test(url) ? url.replace(/\/$/, '') : '';
}
function emptyState() { return { version: SCHEMA_VERSION, conversations: Object.create(null) }; }

class ConversationStore {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.now = options.now || Date.now;
    this.log = options.log || (() => {});
    this.state = emptyState();
    this.locks = new Map();
    this.load();
  }
  load() {
    try {
      const value = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (value?.version !== SCHEMA_VERSION || !value.conversations || Array.isArray(value.conversations) || typeof value.conversations !== 'object') throw new Error('invalid schema');
      const entries = Object.create(null);
      for (const [id, e] of Object.entries(value.conversations)) {
        cleanId(id, 'stored ID');
        if (!e || typeof e !== 'object' || typeof e.initialized !== 'boolean' || (e.url && !validConversationUrl(e.url))) throw new Error('invalid entry');
        entries[id] = { conversationId: id, url: validConversationUrl(e.url), profile: e.profile || 'default',
          model: e.model || '', createdAt: e.createdAt || this.now(), lastUsedAt: e.lastUsedAt || this.now(), initialized: e.initialized, progress: readProgress(e.progress) };
      }
      this.state.conversations = entries;
      this.log('conversation map loaded', Object.keys(entries).length);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      // Permission/I/O failures must not silently discard a valid mapping.
      if (error.code && !error.code.startsWith('INVALID_')) throw error;
      const backup = this.filePath + '.corrupt-' + this.now();
      fs.renameSync(this.filePath, backup);
      this.log('conversation map invalid; preserved at', backup);
      this.state = emptyState();
    }
  }
  get(id) { const e = this.state.conversations[id]; return e ? { ...e } : null; }
  resolve(request, client, profile, turn) {
    const scope = digest([client, profile, request.derived ? null : request.id]);
    const base = 'task-' + scope;
    // An explicit ID also supports clients that only pass a single new message.
    if (!request.derived && !turn.history.length) return { id: base, scope };
    if (turn.history.length && pendingMatch(turn)) {
      const history = historyHash(turn.history);
      const matches = Object.values(this.state.conversations).filter(e =>
        e.initialized && e.profile === profile && e.progress?.scope === scope && e.progress.history === history);
      if (matches.length === 1) return { id: matches[0].conversationId, scope };
    }
    if (!request.derived && !this.get(base)) return { id: base, scope };
    return { id: 'task-' + randomUUID(), scope };
  }
  prepare(id) {
    const e = this.get(id);
    return { id, explicit: id !== LEGACY, url: e?.url || '', initialized: !!(e?.initialized && e.url),
      profile: e?.profile || 'default', profileBound: !!e, model: e?.model };
  }
  acquire(id, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let lock = this.locks.get(id);
    if (!lock) { lock = { active: false, queue: [] }; this.locks.set(id, lock); }
    return new Promise((resolve, reject) => {
      const cancel = () => {
        const i = lock.queue.indexOf(run);
        if (i >= 0) lock.queue.splice(i, 1);
        reject(signal.reason);
      };
      const run = () => {
        signal?.removeEventListener('abort', cancel);
        lock.active = true;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          if (lock.queue.length) lock.queue.shift()();
          else { lock.active = false; this.locks.delete(id); }
        });
      };
      if (!lock.active) run();
      else { lock.queue.push(run); signal?.addEventListener('abort', cancel, { once: true }); }
    });
  }
  commit(id, patch) {
    if (id === LEGACY) return;
    cleanId(id, 'conversation_id');
    const old = this.get(id);
    const url = validConversationUrl(patch.url);
    if (patch.url && !url) throw conversationError('INVALID_CONVERSATION_URL', 'invalid DeepSeek URL', 502);
    const entry = { conversationId: id, url, profile: patch.profile || old?.profile || 'default', model: patch.model || old?.model || '',
      createdAt: old?.createdAt || this.now(), lastUsedAt: this.now(), initialized: !!patch.initialized && !!url, progress: readProgress(patch.progress) };
    this.state.conversations[id] = entry;
    try { this.save(); }
    catch (error) { if (old) this.state.conversations[id] = old; else delete this.state.conversations[id]; throw conversationError('CONVERSATION_STORE_FAILED', error.message, 500); }
  }
  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + '.tmp-' + randomUUID();
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(this.state, null, 2), 'utf8'); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      // rename replaces the target atomically. Never unlink the last good map.
      fs.renameSync(tmp, this.filePath);
    } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  }
}
module.exports = { ConversationStore, resolveConversationId, validConversationUrl, conversationError, SCHEMA_VERSION, MAX_ID_LENGTH };
