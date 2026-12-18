'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const DEFAULT_GAP_MS = 5_000;
const DEFAULT_HOURLY_LIMIT = 0;
const RECOVERY_MS = 10 * 60_000;
const RECOVERY_GAP_SECONDS = 15;
const MAX_HOURLY_LIMIT = 3600;
const MAX_GAP_SECONDS = 60;
const WINDOW_MS = 3_600_000;
const COOLDOWN_MS = 300_000;
const MAX_LOCAL_BACKOFF_MS = 15 * 60_000;
const reasons = {
  LOCAL_HOURLY_LIMIT: [429, '已达到本机滚动一小时发送上限，请在指定时间后重试。'],
  LOCAL_RATE_LIMIT: [429, '本机发送间隔未到，请在指定时间后重试。'],
  QUEUE_UNSENT: [409, '候补位置已满、等待已结束或超时，本次请求未发送。'],
  GATEWAY_BUSY: [503, '本机正在处理另一条请求。'],
  ACCOUNT_SETUP_ACTIVE: [503, '另一个账号正在登录，切换会中断它。请先完成或结束该账号登录。'],
  ACCOUNT_NO_READY: [401, '当前会话已过期，请在账号管理中登录并确认一个备用账号。'],
  CHAT_RATE_LIMITED: [429, 'DeepSeek 提示操作过于频繁，网关已暂停。'],
  CHAT_QUOTA_EXHAUSTED: [429, '网页提示账号额度已用完，请等额度恢复后再试。'],
  CHAT_LOGIN_REQUIRED: [401, 'DeepSeek 网页要求重新登录，登录后请重试。'],
  CONVERSATION_LOGIN_REQUIRED: [401, '请登录有权访问当前会话的 DeepSeek 账号后重试。'],
  CHAT_CAPTCHA_REQUIRED: [403, '检测到网页验证提示，本次请求已停止。请查看原对话，如有验证请先完成。'],
  SEND_UNCONFIRMED: [409, '无法确认网页是否收到本次请求，请先查看原会话。'],
  CHAT_MESSAGE_LIMIT: [409, '当前网页会话已达消息上限。'],
  CHAT_PROMPT_TOO_LONG: [400, '网页提示输入过长，请缩短上下文。'],
  PROTECTION_STATE_ERROR: [503, '无法读取或保存发送保护状态。'],
};
const legacyPauses = new Set(['CHAT_LOGIN_REQUIRED', 'CHAT_CAPTCHA_REQUIRED', 'CHAT_QUOTA_EXHAUSTED']);

function protectionError(code, retryAt, now = Date.now()) {
  const [statusCode, message] = reasons[code];
  const error = Object.assign(new Error(code + ': ' + message), { code, statusCode });
  if (Number.isFinite(retryAt)) {
    error.retryAfterMs = Math.max(1, retryAt - now);
    error.retryAfter = Math.ceil(error.retryAfterMs / 1000);
  }
  return error;
}

function retryDelay(header, now) {
  const value = String(header ?? '').trim();
  if (/^\d+$/.test(value)) {
    const ms = Number(value) * 1000;
    if (Number.isSafeInteger(now + ms) && now + ms <= 8.64e15) return ms;
  }
  if (value && /GMT$/i.test(value)) {
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  return COOLDOWN_MS;
}

function createSendProtection(baseDir, now = Date.now) {
  const file = path.join(baseDir, 'send-protection.json');
  const gapFile = path.join(baseDir, 'send-gap.json');
  function limits(gapSeconds, hourlyLimit) {
    if (!Number.isFinite(gapSeconds) || gapSeconds < 0 || gapSeconds > MAX_GAP_SECONDS) {
      throw new Error('最小发送间隔须在 0 到 ' + MAX_GAP_SECONDS + ' 秒之间。');
    }
    if (!Number.isInteger(hourlyLimit) || hourlyLimit < 0 || hourlyLimit > MAX_HOURLY_LIMIT) {
      throw new Error('每小时发送上限须为 0 到 ' + MAX_HOURLY_LIMIT + ' 之间的整数。');
    }
    return { gapSeconds: Math.round(gapSeconds * 1000) / 1000, hourlyLimit };
  }
  function readLimits() {
    try {
      const { gapSeconds, hourlyLimit = DEFAULT_HOURLY_LIMIT } = JSON.parse(fs.readFileSync(gapFile, 'utf8'));
      return limits(gapSeconds, hourlyLimit);
    } catch (error) {
      if (error.code !== 'ENOENT') throw protectionError('PROTECTION_STATE_ERROR');
    }
    const envMs = Number(process.env.DSWEB_SEND_GAP_MS);
    const gapMs = Number.isFinite(envMs) && envMs >= 0 && envMs <= MAX_GAP_SECONDS * 1000 ? envMs : DEFAULT_GAP_MS;
    return limits(gapMs / 1000, DEFAULT_HOURLY_LIMIT);
  }
  function setLimits({ gapSeconds, hourlyLimit }) {
    const current = readLimits();
    const clean = limits(gapSeconds === undefined ? current.gapSeconds : gapSeconds,
      hourlyLimit === undefined ? current.hourlyLimit : hourlyLimit);
    const tmp = gapFile + '.' + randomUUID() + '.tmp';
    try {
      fs.mkdirSync(baseDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(clean), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, gapFile);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
    return clean;
  }
  function setGapSeconds(seconds) {
    return setLimits({ gapSeconds: seconds }).gapSeconds;
  }
  function load() {
    try {
      const { v, sends, pause, pendingCooldown, backoff } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (v !== 1 || !Array.isArray(sends) ||
          (backoff != null && (!Number.isSafeInteger(backoff.until) ||
            !Number.isInteger(backoff.level) || backoff.level < 1 || backoff.level > 5)) ||
          sends.some((time, i) => !Number.isSafeInteger(time) || time < 0 || time < (sends[i - 1] ?? 0)) ||
          (pause !== null && (!pause || !Number.isSafeInteger(pause.detectedAt) ||
            !(legacyPauses.has(pause.code) && pause.until === null ||
              pause.code === 'CHAT_RATE_LIMITED' && Number.isSafeInteger(pause.until)))) ||
          (pendingCooldown != null && (pause?.until !== null || !Number.isSafeInteger(pendingCooldown.until) ||
            !Number.isSafeInteger(pendingCooldown.detectedAt)))) {
        throw new Error('invalid state');
      }
      // Page state is checked live. Only a timed rate limit survives a restart.
      if (legacyPauses.has(pause?.code)) {
        const cooldown = pendingCooldown ? { code: 'CHAT_RATE_LIMITED', detectedAt: pendingCooldown.detectedAt, until: pendingCooldown.until } : null;
        return { v, sends, pause: cooldown, backoff };
      }
      return { v, sends, pause, backoff };
    } catch (error) {
      if (error.code === 'ENOENT') return { v: 1, sends: [], pause: null };
      throw protectionError('PROTECTION_STATE_ERROR');
    }
  }

  function save(state) {
    const tmp = file + '.' + randomUUID() + '.tmp';
    let fd;
    try {
      fs.mkdirSync(baseDir, { recursive: true });
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(state));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmp, file);
    } catch {
      if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed */ }
      try { fs.unlinkSync(tmp); } catch { /* absent */ }
      throw protectionError('PROTECTION_STATE_ERROR');
    }
  }

  function evaluate(state, time) {
    const { gapSeconds, hourlyLimit } = readLimits();
    state.sends = state.sends.filter((sentAt) => sentAt > time - WINDOW_MS);
    if (state.pause?.until != null && state.pause.until <= time) state.pause = null;
    if (state.backoff && state.backoff.until + WINDOW_MS <= time) delete state.backoff;
    const recoveryUntil = state.backoff && time < state.backoff.until + RECOVERY_MS
      ? state.backoff.until + RECOVERY_MS : null;
    const effectiveGapSeconds = recoveryUntil ? Math.max(gapSeconds, RECOVERY_GAP_SECONDS) : gapSeconds;
    const last = state.sends.at(-1);
    const normalReady = last === undefined ? 0 : last + Math.round(gapSeconds * 1000);
    const gapReady = recoveryUntil && last !== undefined
      ? Math.max(normalReady, Math.min(recoveryUntil, last + RECOVERY_GAP_SECONDS * 1000)) : normalReady;
    // Lowering the cap may require several old attempts to leave the rolling window.
    const hourlyReady = hourlyLimit && state.sends.length >= hourlyLimit
      ? state.sends.at(-hourlyLimit) + WINDOW_MS : 0;
    const ready = Math.max(gapReady, hourlyReady, state.pause?.until ?? 0);
    const nextSendAt = ready <= time ? null : ready;
    return { pause: state.pause, nextSendAt, sendsInHour: state.sends.length, gapSeconds, hourlyLimit,
      hourlyLimited: hourlyReady > time, recoveryUntil, effectiveGapSeconds,
      backoffLevel: state.backoff?.level ?? 0 };
  }

  function check(reserve = false) {
    const state = load();
    const time = now();
    const status = evaluate(state, time);
    if (status.pause) throw protectionError(status.pause.code, status.nextSendAt, time);
    if (status.hourlyLimited) throw protectionError('LOCAL_HOURLY_LIMIT', status.nextSendAt, time);
    if (status.nextSendAt) {
      const error = protectionError('LOCAL_RATE_LIMIT', status.nextSendAt, time);
      // Let the gateway absorb a short recovery delay instead of forcing client retries.
      if (status.effectiveGapSeconds > status.gapSeconds) error.recoveryWait = true;
      throw error;
    }
    if (reserve) {
      state.sends.push(time);
      save(state);
    }
  }

  function pause(code, retryAfter) {
    if (code !== 'CHAT_RATE_LIMITED') return;
    const time = now();
    const state = load();
    evaluate(state, time);
    const delay = retryDelay(retryAfter, time) || COOLDOWN_MS;
    let level = state.backoff?.level ?? 0;
    let until = time + delay;
    if (state.pause) {
      // The toast and network event can describe the same rejection.
      if (retryAfter == null || until <= state.pause.until) return;
      level = Math.max(1, level);
    } else {
      level = Math.min(5, level + 1);
      if (level > 1) until = time + Math.max(delay,
        Math.min(MAX_LOCAL_BACKOFF_MS, Math.max(delay, 15_000) * 2 ** (level - 1)));
    }
    state.backoff = { level, until };
    state.pause = { code, detectedAt: time, until };
    save(state);
  }

  return { status: () => evaluate(load(), now()), check, reserve: () => check(true), pause, setGapSeconds, setLimits, readLimits };
}

function asUpstreamError(raw, retryAfter) {
  const message = String(raw || 'Upstream failed');
  const code = /^([A-Z_]+):/.exec(message)?.[1];
  const error = reasons[code] ? protectionError(code) : new Error(message);
  if (Number.isSafeInteger(retryAfter) && retryAfter > 0) error.retryAfter = retryAfter;
  return error;
}
// Both OpenAI and Anthropic clients may automatically replay 409/429/5xx responses.
const noReplay = new Set(['QUEUE_UNSENT', 'CHAT_CAPTCHA_REQUIRED', 'CHAT_QUOTA_EXHAUSTED', 'SEND_UNCONFIRMED', 'CHAT_MESSAGE_LIMIT',
  'STREAM_REPLY_UNAVAILABLE', 'PROTECTION_STATE_ERROR', 'ACCOUNT_SETUP_ACTIVE']);
function retryHeaders(error) {
  const headers = {};
  if (error?.retryAfter > 0) headers['Retry-After'] = String(error.retryAfter);
  const code = error?.code || /^([A-Z_]+):/.exec(error?.message || '')?.[1];
  if (noReplay.has(code) || error?.retryAfter > 60) headers['X-Should-Retry'] = 'false';
  if (Object.keys(headers).length) headers['Access-Control-Expose-Headers'] = 'Retry-After, X-Should-Retry';
  return headers;
}

module.exports = { DEFAULT_GAP_MS, createSendProtection, protectionError, asUpstreamError, retryHeaders, retryDelay };
