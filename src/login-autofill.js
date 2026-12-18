'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ENCRYPT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$encoded = [Console]::In.ReadToEnd()",
  "$bytes = [Convert]::FromBase64String($encoded)",
  "$plain = [Text.Encoding]::UTF8.GetString($bytes)",
  "$secure = ConvertTo-SecureString -String $plain -AsPlainText -Force",
  "$cipher = ConvertFrom-SecureString -SecureString $secure",
  "[Console]::Out.Write($cipher)"
].join('; ');

const DECRYPT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$cipher = [Console]::In.ReadToEnd().Trim()",
  "$secure = ConvertTo-SecureString -String $cipher",
  "$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)",
  "try {",
  "  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)",
  "  $bytes = [Text.Encoding]::UTF8.GetBytes($plain)",
  "  [Console]::Out.Write([Convert]::ToBase64String($bytes))",
  "} finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }"
].join('; ');

function credentialFile(baseDir, profileName) {
  const safeName = String(profileName || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(baseDir, 'login-credentials', safeName + '.dpapi');
}

function runPowerShell(script, input) {
  if (process.platform !== 'win32') {
    throw new Error('自动登录凭据加密目前仅支持 Windows DPAPI。');
  }
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script];
  const options = { input, encoding: 'utf8', windowsHide: true, timeout: 12000, maxBuffer: 1024 * 1024 };
  let lastError;
  for (const executable of [process.env.DS_WEB_POWERSHELL, 'powershell.exe', 'pwsh.exe'].filter(Boolean)) {
    try { return execFileSync(executable, args, options).trim(); }
    catch (error) {
      if (error && error.code === 'ENOENT') { lastError = error; continue; }
      throw error;
    }
  }
  throw lastError || new Error('找不到可用的 PowerShell。');
}

function protect(value) {
  const encoded = Buffer.from(String(value), 'utf8').toString('base64');
  const cipher = runPowerShell(ENCRYPT_SCRIPT, encoded);
  if (!cipher || !/^[0-9a-f]+$/i.test(cipher) || cipher.length < 32) throw new Error('Windows DPAPI 未能生成有效凭据密文。');
  return cipher;
}

function unprotect(cipher) {
  const encoded = runPowerShell(DECRYPT_SCRIPT, cipher);
  return Buffer.from(encoded, 'base64').toString('utf8');
}

function saveCredentials(baseDir, profileName, credentials) {
  const account = String(credentials && credentials.account || '').trim();
  const password = String(credentials && credentials.password || '');
  if (!account || account.length > 256) throw new Error('账号不能为空，且不能超过 256 个字符。');
  if (!password || password.length > 1024) throw new Error('密码不能为空，且不能超过 1024 个字符。');

  const file = credentialFile(baseDir, profileName);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.tmp';
  fs.writeFileSync(temp, protect(JSON.stringify({ account, password })), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
  return { configured: true, profile: String(profileName || 'default'), encryption: 'Windows DPAPI' };
}

function loadCredentials(baseDir, profileName) {
  const file = credentialFile(baseDir, profileName);
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!raw) return null;
  const value = JSON.parse(unprotect(raw));
  if (!value || typeof value.account !== 'string' || typeof value.password !== 'string' ||
      !value.account.trim() || !value.password) {
    throw new Error('保存的 DeepSeek 登录凭据格式无效。');
  }
  return { account: value.account, password: value.password };
}

function clearCredentials(baseDir, profileName) {
  const file = credentialFile(baseDir, profileName);
  try { fs.rmSync(file, { force: true }); } catch (error) {
    if (error && error.code !== 'ENOENT') throw error;
  }
  return { configured: false, profile: String(profileName || 'default') };
}

function credentialsStatus(baseDir, profileName) {
  const file = credentialFile(baseDir, profileName);
  return { configured: fs.existsSync(file) && fs.statSync(file).size > 0, profile: String(profileName || 'default') };
}

function pageElementVisible(el) {
  if (!el) return false;
  const style = getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  return style.display !== 'none' && !['hidden', 'collapse'].includes(style.visibility) &&
    Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
}

function pageRequiresVerification(visible, checkText) {
  const verificationSelectors = [
    'iframe[src*="captcha" i]', '[class*="captcha" i]', '[id*="captcha" i]',
    '[class*="geetest" i]', '[id*="geetest" i]', 'input[autocomplete="one-time-code"]'
  ];
  if (verificationSelectors.some(selector => Array.from(document.querySelectorAll(selector)).some(visible))) {
    return true;
  }
  const bodyText = (document.body && document.body.innerText || '').slice(0, 10000);
  return checkText && /请完成.{0,8}验证|请输入验证码|安全验证|短信验证码|扫码验证|拖动.{0,8}滑块|滑动.{0,8}验证|verify you are human|security verification/i.test(bodyText);
}

function buildVerificationExpression(checkText) {
  return `(${pageRequiresVerification})(${pageElementVisible}, ${checkText})`;
}

function buildAutoLoginExpression(account, password) {
  const accountLiteral = JSON.stringify(String(account));
  const passwordLiteral = JSON.stringify(String(password));
  return `(() => {
    const accountValue = ${accountLiteral};
    const passwordValue = ${passwordLiteral};
    const visible = ${pageElementVisible};
    const requiresVerification = ${pageRequiresVerification};
    if (requiresVerification(visible, true)) {
      return { status: 'human_verification' };
    }

    const passwordInputs = Array.from(document.querySelectorAll('input[type="password"]')).filter(visible);
    const loginPattern = /^(登录|登陆|立即登录|log\\s*in|sign\\s*in)$/i;
    for (const passwordInput of passwordInputs) {
      const containers = [];
      const form = passwordInput.closest('form');
      if (form) containers.push(form);
      let parent = passwordInput.parentElement;
      for (let depth = 0; parent && parent !== document.body && depth < 10; depth++, parent = parent.parentElement) {
        if (!containers.includes(parent)) containers.push(parent);
      }
      for (const container of containers) {
        const fields = Array.from(container.querySelectorAll('input')).filter(visible);
        const accountInput = fields.find((input) =>
          input !== passwordInput &&
          (/^(text|email|tel)$/i.test(input.type || '') ||
            /email|phone|账号|邮箱|手机号/i.test(
              [input.placeholder, input.name, input.getAttribute('aria-label')].join(' ')
            ))
        );
        if (!accountInput) continue;

        const buttons = Array.from(container.querySelectorAll('button, input[type="submit"], [role="button"]')).filter(visible);
        const loginButton = buttons.find((button) => {
          const label = (button.innerText || button.textContent || button.value ||
            button.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ');
          return loginPattern.test(label);
        });
        if (!loginButton) continue;

        const setValue = (element, value) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(element, value); else element.value = value;
          element.dispatchEvent(new Event('input', { bubbles: true }));
          element.dispatchEvent(new Event('change', { bubbles: true }));
        };
        setValue(accountInput, accountValue);
        setValue(passwordInput, passwordValue);
        if (requiresVerification(visible, true)) return { status: 'human_verification' };
        if (loginButton.disabled) return { status: 'button_disabled' };
        loginButton.click();
        return { status: 'submitted' };
      }
    }
    return { status: 'login_form_not_recognized' };
  })()`;
}

module.exports = {
  credentialFile,
  saveCredentials,
  loadCredentials,
  clearCredentials,
  credentialsStatus,
  buildAutoLoginExpression,
  buildVerificationExpression
};
