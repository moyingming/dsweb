'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const SCHEMA_VERSION = 1;

function emptyState() {
  return { version: SCHEMA_VERSION, responses: Object.create(null) };
}

class ResponseState {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.now = options.now || Date.now;
    this.log = options.log || (() => {});
    this.state = emptyState();
    this.load();
  }

  load() {
    try {
      const value = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (value?.version !== SCHEMA_VERSION || !value.responses || Array.isArray(value.responses) || typeof value.responses !== 'object') {
        throw new Error('invalid response state schema');
      }
      const responses = Object.create(null);
      for (const [id, entry] of Object.entries(value.responses)) {
        if (!/^resp_[A-Za-z0-9_-]{8,128}$/.test(id) || !entry || typeof entry !== 'object' ||
            typeof entry.conversationId !== 'string' || !entry.conversationId ||
            typeof entry.createdAt !== 'number' || typeof entry.lastUsedAt !== 'number') {
          throw new Error('invalid response state entry');
        }
        responses[id] = {
          responseId: id,
          conversationId: entry.conversationId,
          model: typeof entry.model === 'string' ? entry.model : '',
          createdAt: entry.createdAt,
          lastUsedAt: entry.lastUsedAt,
        };
      }
      this.state.responses = responses;
      this.log('response state loaded', Object.keys(responses).length);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      const backup = this.filePath + '.corrupt-' + this.now();
      try { fs.renameSync(this.filePath, backup); } catch { /* preserve the original error path */ }
      this.log('response state invalid; starting empty', backup);
      this.state = emptyState();
    }
  }

  get(responseId) {
    const entry = this.state.responses[String(responseId || '')];
    if (!entry) return null;
    entry.lastUsedAt = this.now();
    return { ...entry };
  }

  put(responseId, patch) {
    const id = String(responseId || '');
    if (!/^resp_[A-Za-z0-9_-]{8,128}$/.test(id)) throw new Error('invalid response_id');
    if (!patch || typeof patch.conversationId !== 'string' || !patch.conversationId) throw new Error('conversationId required');
    const old = this.state.responses[id];
    this.state.responses[id] = {
      responseId: id,
      conversationId: patch.conversationId,
      model: String(patch.model || old?.model || ''),
      createdAt: old?.createdAt || patch.createdAt || this.now(),
      lastUsedAt: this.now(),
    };
    try { this.save(); }
    catch (error) {
      if (old) this.state.responses[id] = old;
      else delete this.state.responses[id];
      throw error;
    }
  }

  createId() { return 'resp_' + randomUUID(); }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + '.tmp-' + randomUUID();
    try {
      const fd = fs.openSync(tmp, 'wx');
      try { fs.writeFileSync(fd, JSON.stringify(this.state, null, 2), 'utf8'); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      fs.renameSync(tmp, this.filePath);
    } finally {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
    }
  }
}

module.exports = { ResponseState, SCHEMA_VERSION };
