'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compose } = require('./context-plan.js');

// Serialized for execution in the page. Never use document.body text as an
// upload receipt: previous messages may contain attachments with the same name.
function inspectComposer(names) {
  const editor = document.querySelector('#chat-input,textarea,[contenteditable="true"][role="textbox"],[contenteditable="true"]');
  if (!editor) return null;
  let root = editor.parentElement, candidate = root;
  for (let depth = 0; root && root !== document.body && depth < 7; depth++, root = root.parentElement) {
    if (root.querySelector('[data-role="assistant"],[data-role="user"],.ds-virtual-list-visible-items')) break;
    candidate = root;
    if (root.matches('form') || root.querySelector('input[type=file]')) break;
  }
  if (!candidate || candidate === document.body) return null;
  const copy = candidate.cloneNode(true);
  copy.querySelectorAll('textarea,[contenteditable=true],input,script,style').forEach(el => el.remove());
  const text = copy.textContent || '';
  const images = [...candidate.querySelectorAll('img[src^="blob:"],img[src^="data:image/"]')]
    .filter(el => el.complete && el.naturalWidth > 0).length;
  return {
    names: names.filter(n => text.includes(n)),
    images,
    busy: /上传中|解析中|uploading|processing/i.test(text) ||
      !!copy.querySelector('[aria-busy=true],[role=progressbar],progress'),
    failed: /上传失败|解析失败|upload failed|unsupported file/i.test(text),
    stale: /(?:history|tools|result)-[\w-]+\.txt/.test(names.reduce((s,n) => s.replaceAll(n,''),text))
  };
}

async function prepareSubmission(params, fresh, suffix, io) {
  const initial = compose(params, fresh, null, suffix);
  const images = params.images || [];
  if (!initial.files.length && !images.length) {
    const old = await io.inspect([]);
    if (old?.images || old?.stale || old?.busy || old?.failed) {
      throw new Error('ATTACHMENT_CONFLICT: 输入区有未清理的附件，未提交');
    }
    return initial;
  }
  let dir;
  try {
    const docs = [];
    if (initial.files.length) {
      try {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsweb-turn-'));
        for (const file of initial.files) {
          const dest = path.join(dir, path.basename(file.name));
          fs.writeFileSync(dest, file.content, { flag: 'wx', mode: 0o600 });
          docs.push(dest);
        }
      } catch (e) { io.log('文档暂存失败', e.code); }
    }
    const names = docs.map(f => path.basename(f));
    const before = await io.inspect(names).catch(() => null);
    if (before?.images || before?.names.length || before?.stale || before?.busy || before?.failed) {
      throw new Error('ATTACHMENT_CONFLICT: 输入区仍有上次附件，请清空后继续');
    }
    if (!before && images.length) throw new Error('IMAGE_UPLOAD_FAILED: 无法核对输入区');
    if (!before || (!images.length && !docs.length)) return compose(params, fresh, new Set(), suffix);
    let state;
    try {
      await io.upload([...images, ...docs]);
      let ready = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        await io.wait(400);
        state = await io.inspect(names);
        if (state?.failed || state?.stale) break;
        const complete = state && !state.busy && state.images === images.length && state.names.length === names.length;
        if (complete && ready) break;
        ready = complete;
      }
    } catch (error) {
      io.log('无法确认附件', error.code || 'UPLOAD_ERROR');
      state = null;
    }
    io.check();
    if (state?.stale) throw new Error('ATTACHMENT_CONFLICT: 输入区包含其他任务的附件');
    if (images.length && (!state || state.images !== images.length || state.busy || state.failed)) {
      throw new Error('IMAGE_UPLOAD_FAILED: 未确认本轮所有图片上传成功');
    }
    const confirmed = state && !state.busy && !state.failed ? new Set(state.names) : new Set();
    const result = compose(params, fresh, confirmed, suffix);
    result.verify = async () => {
      const now = await io.inspect(names);
      if (now?.stale || (images.length && (!now || now.images !== images.length || now.failed || now.busy)) ||
          result.files.some(f => !now?.names.includes(f.name) || now.failed || now.busy)) {
        throw new Error('ATTACHMENT_CHANGED: 发送前附件状态发生变化，未提交');
      }
    };
    return result;
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}
module.exports = { prepareSubmission, inspectComposer };
