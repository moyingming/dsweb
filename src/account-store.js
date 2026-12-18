'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const MAX_ACCOUNTS = 10;
const DEFAULT_PROFILE = 'default';
const NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const STATUSES = new Set(['unknown', 'signed_in', 'login_required', 'verification_required']);

function accountsFile(baseDir) {
  return path.join(baseDir, 'accounts.json');
}

function requireName(name) {
  const value = String(name || '').trim().toLowerCase();
  if (!NAME_PATTERN.test(value)) throw new Error('账号标识须为 1–64 位字母、数字、下划线或连字符。');
  return value;
}

function load(baseDir) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(accountsFile(baseDir), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (raw && (raw.version !== 1 || !Array.isArray(raw.accounts))) {
    throw new Error('账号清单格式无法识别。');
  }
  const accounts = [];
  const seen = new Set();
  for (const item of raw?.accounts || []) {
    const name = String(item?.name || '');
    if (!NAME_PATTERN.test(name) || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    accounts.push({
      name, label: String(item.label || name).slice(0, 80),
      status: STATUSES.has(item.status) ? item.status : 'unknown',
      lastCheckedAt: Number(item.lastCheckedAt) || 0,
      enabled: item.enabled !== false,
    });
  }
  if (!seen.has(DEFAULT_PROFILE)) accounts.unshift({
    name: DEFAULT_PROFILE, label: '默认账号', status: 'unknown', lastCheckedAt: 0, enabled: true,
  });
  const activeProfile = accounts.find(account => account.name === raw?.activeProfile && account.enabled)?.name
    || DEFAULT_PROFILE;
  return { version: 1, failover: raw?.failover === true, activeProfile, accounts };
}

function save(baseDir, state) {
  const file = accountsFile(baseDir);
  fs.mkdirSync(baseDir, { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return state;
}

function getAccount(state, name) {
  const key = requireName(name);
  const account = state.accounts.find(item => item.name.toLowerCase() === key);
  if (!account) throw new Error('找不到这个账号。');
  return account;
}

function upsert(baseDir, name, label) {
  const key = requireName(name);
  const state = load(baseDir);
  const existing = state.accounts.find(item => item.name.toLowerCase() === key);
  const text = typeof label === 'string' ? label.trim().slice(0, 80) : '';
  if (existing) {
    if (text) existing.label = text;
    if (state.activeProfile !== existing.name) existing.enabled = true;
  } else {
    if (state.accounts.length >= MAX_ACCOUNTS) throw new Error('最多配置 10 个账号。');
    state.accounts.push({ name: key, label: text || key, enabled: true, status: 'unknown', lastCheckedAt: 0 });
  }
  return save(baseDir, state);
}

function configure(baseDir, action, params) {
  const state = load(baseDir);
  if (action === 'failover') {
    state.failover = params.enabled === true;
    return save(baseDir, state);
  }
  const account = getAccount(state, params.name);
  if (action === 'remove') {
    if (account.name === DEFAULT_PROFILE || account.name === state.activeProfile) {
      throw new Error('默认账号和当前使用的账号须保留。');
    }
    state.accounts = state.accounts.filter(item => item !== account);
  } else if (action === 'defer') {
    state.accounts = state.accounts.filter(item => item !== account);
    state.accounts.push(account);
  } else if (action === 'activate') {
    if (!account.enabled || account.status !== 'signed_in') throw new Error('请先登录并确认账号可用。');
    state.activeProfile = account.name;
  } else {
    throw new Error('未知的账号操作。');
  }
  return save(baseDir, state);
}

function record(baseDir, name, status) {
  if (!STATUSES.has(status)) return;
  const state = load(baseDir);
  const account = state.accounts.find(item => item.name === name);
  if (!account) return;
  account.status = status;
  account.lastCheckedAt = Date.now();
  return save(baseDir, state);
}

function candidates(state) {
  return state.accounts.filter(account => account.name !== state.activeProfile && account.enabled && account.status === 'signed_in');
}

module.exports = { MAX_ACCOUNTS, load, upsert, configure, getAccount, record, candidates };
