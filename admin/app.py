#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""DSWeb 独立管理面板。

刻意与 volunteer-bot 的 server_manager 分开：
  - 独立进程 / 独立端口 / 独立单元，DSWeb 挂了不影响主面板，反之亦然
  - 只依赖 Flask + 标准库，不 import 项目代码

鉴权：HTTP Basic，账号密码放 admin.env（同目录）。
"""

import base64
from datetime import datetime, timedelta, timezone
import json
import os
import re
import subprocess
import time
import urllib.error
import urllib.request

from flask import Flask, Response, request

BASE = os.path.dirname(os.path.abspath(__file__))
ENV_FILE = os.path.join(BASE, 'admin.env')
GATEWAY = 'http://127.0.0.1:5688'
DROPIN_DIR = '/etc/systemd/system/dsweb-gateway.service.d'
DROPIN = os.path.join(DROPIN_DIR, 'delay.conf')

app = Flask(__name__)


# ─────────────────────────── 配置 ───────────────────────────

def load_env():
    cfg = {}
    try:
        with open(ENV_FILE, encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#') or '=' not in line:
                    continue
                k, v = line.split('=', 1)
                cfg[k.strip()] = v.strip()
    except OSError:
        pass
    return cfg


def admin_cred():
    cfg = load_env()
    return cfg.get('DSWEB_ADMIN_USER', 'moyingming'), cfg.get('DSWEB_ADMIN_PASS', '')


def check_auth():
    user, pwd = admin_cred()
    if not pwd:
        return False
    want = 'Basic ' + base64.b64encode(('%s:%s' % (user, pwd)).encode()).decode()
    return request.headers.get('Authorization', '') == want


def need_auth(f):
    from functools import wraps

    @wraps(f)
    def deco(*a, **kw):
        if not check_auth():
            return Response(
                json.dumps({'error': '未授权'}, ensure_ascii=False), 401,
                {'Content-Type': 'application/json; charset=utf-8',
                 'WWW-Authenticate': 'Basic realm="DSWeb Admin"'})
        return f(*a, **kw)
    return deco


def j(data, code=200):
    return Response(json.dumps(data, ensure_ascii=False), code,
                    {'Content-Type': 'application/json; charset=utf-8'})


# ─────────────────────────── 工具 ───────────────────────────

def run(cmd, timeout=15):
    """跑一条命令，返回 (退出码, 标准输出)。失败不抛异常。"""
    try:
        p = subprocess.run(cmd, shell=isinstance(cmd, str), capture_output=True,
                           text=True, timeout=timeout)
        return p.returncode, (p.stdout or '') + (p.stderr or '')
    except Exception as exc:
        return 1, str(exc)


def unit_state(name):
    _, act = run(['systemctl', 'is-active', name])
    _, en = run(['systemctl', 'is-enabled', name])
    _, mem = run(['systemctl', 'show', name, '-p', 'MemoryCurrent', '--value'])
    _, pid = run(['systemctl', 'show', name, '-p', 'MainPID', '--value'])
    _, rest = run(['systemctl', 'show', name, '-p', 'NRestarts', '--value'])
    try:
        mem_mb = round(int(mem.strip()) / 1048576)
    except (ValueError, AttributeError):
        mem_mb = -1
    return {
        'name': name,
        'active': act.strip(),
        'enabled': en.strip(),
        'memory_mb': mem_mb,
        'pid': pid.strip(),
        'restarts': rest.strip(),
    }


def gateway_get(path, timeout=8):
    """向网关发 GET。网关只绑 Tailscale 网卡，所以不能用 127.0.0.1。

    网关开了 API Key 鉴权后，这里必须带 key，否则一律 401。
    """
    try:
        req = urllib.request.Request(GATEWAY + path, method='GET')
        key = load_env().get('DSWEB_API_KEY', '').strip()
        if key:
            req.add_header('Authorization', 'Bearer ' + key)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode('utf-8', 'replace'))
    except urllib.error.HTTPError as exc:
        return {'ok': False, 'error': 'HTTP %s' % exc.code}
    except Exception as exc:
        return {'ok': False, 'error': str(exc)[:200]}


def gateway_chat(prompt, model='deepseek-chat', timeout=150):
    """发一条真实对话，返回耗时与回复。这是唯一可信的可用性判据
    —— /login-status 会误报 needsLogin。"""
    body = json.dumps({
        'model': model,
        'messages': [{'role': 'user', 'content': prompt}],
        'stream': False,
    }).encode()
    headers = {'Content-Type': 'application/json'}
    key = load_env().get('DSWEB_API_KEY', '').strip()
    if key:
        headers['Authorization'] = 'Bearer ' + key
    req = urllib.request.Request(GATEWAY + '/v1/chat/completions', data=body,
                                 headers=headers,
                                 method='POST')
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.loads(r.read().decode('utf-8', 'replace'))
        dt = time.time() - t0
        content = ''
        try:
            content = data['choices'][0]['message']['content']
        except (KeyError, IndexError, TypeError):
            pass
        return {'ok': True, 'elapsed': round(dt, 2), 'content': content}
    except Exception as exc:
        return {'ok': False, 'elapsed': round(time.time() - t0, 2),
                'error': str(exc)[:300]}


def read_dropin():
    """读出 drop-in 里的两个延迟参数。"""
    vals = {'DS_WEB_COMPLETION_DELAY_MS': '', 'DS_WEB_PENDING_PLAN_DELAY_MS': ''}
    try:
        with open(DROPIN, encoding='utf-8') as f:
            for line in f:
                m = re.match(r'\s*Environment=(\w+)=(\S+)', line)
                if m and m.group(1) in vals:
                    vals[m.group(1)] = m.group(2)
    except OSError:
        pass
    return vals


def write_dropin(completion, pending):
    """重写 drop-in。值都过整数区间校验，脏值会让网关起不来。"""
    body = (
        '[Service]\n'
        '# 由 DSWeb 管理面板生成，手改会被覆盖\n'
        '# 稳定窗：内容停止变化多久算说完（下限 800）\n'
        'Environment=DS_WEB_COMPLETION_DELAY_MS=%d\n'
        '# 结尾像"待续"时的额外等待（0 表示不额外等）\n'
        'Environment=DS_WEB_PENDING_PLAN_DELAY_MS=%d\n'
    ) % (completion, pending)
    p = subprocess.run(['sudo', '-n', 'tee', DROPIN], input=body, text=True,
                       capture_output=True, timeout=20)
    if p.returncode != 0:
        return False, (p.stderr or 'tee 失败')[:200]
    run(['sudo', '-n', 'systemctl', 'daemon-reload'])
    return True, ''


# ─────────────────────────── 路由 ───────────────────────────

PAGE = None


def page():
    global PAGE
    if PAGE is None:
        with open(os.path.join(BASE, 'admin.html'), encoding='utf-8') as f:
            PAGE = f.read()
    return PAGE


@app.route('/')
@app.route('/dsweb/')
@app.route('/dsweb')
@need_auth
def index():
    # 页面本身也走鉴权：浏览器收到 401 + WWW-Authenticate 会直接弹登录框，
    # 用户看不到空白页；之后同源的 fetch 会自动带上这份凭据。
    return Response(page(), mimetype='text/html; charset=utf-8')


BROWSER_HTML = None


def browser_doc():
    global BROWSER_HTML
    if BROWSER_HTML is None:
        with open(os.path.join(BASE, 'browser.html'), encoding='utf-8') as f:
            BROWSER_HTML = f.read()
    return BROWSER_HTML


@app.route('/browser')
@app.route('/dsweb/browser')
@need_auth
def browser():
    """把 Xvfb 上的 Chromium 画面（经 noVNC）嵌进来。

    DSWeb 是驱动真实网页的，出问题时看画面比看日志快得多：
    能直接看到 DeepSeek 是卡在登录、卡在生成，还是根本没收到消息。
    """
    return Response(browser_doc(), mimetype='text/html; charset=utf-8')


# @@BROWSER_CDP_BRIDGE@@
# 浏览器画面：直接向 Chromium 要它自己渲染的那一帧（原生像素），不走 noVNC。
# VNC 把整个 Xvfb 桌面按 RFB 重编码，画质被压、延迟几百毫秒，而且只能绑 tailnet。
# 这里点击/输入走 CDP 的 Input.*，等价于真人操作；桥只监听 127.0.0.1。
BRIDGE = os.environ.get('DSWEB_CDP_BRIDGE', 'http://127.0.0.1:5692')


@app.route('/browser/api/<path:sub>', methods=['GET', 'POST'])
@need_auth
def browser_api(sub):
    """把取图 / 点击 / 输入请求转给本机 cdp-bridge。

    桥只监听回环，鉴权统一在 Flask 这一层，不额外暴露端口。
    """
    data = None
    if request.method == 'POST':
        data = request.get_data() or b'{}'
    req = urllib.request.Request(BRIDGE + '/' + sub, data=data, method=request.method)
    if data is not None:
        req.add_header('Content-Type', request.headers.get('Content-Type', 'application/json'))
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            body = r.read()
            ctype = r.headers.get('Content-Type', 'application/json; charset=utf-8')
            return Response(body, status=r.status, headers={'Content-Type': ctype, 'Cache-Control': 'no-store'})
    except urllib.error.HTTPError as exc:
        body = exc.read()
        ctype = exc.headers.get('Content-Type', 'application/json; charset=utf-8')
        return Response(body, status=exc.code, headers={'Content-Type': ctype})
    except Exception as exc:
        return j({'ok': False, 'error': '桥未就绪：' + str(exc)[:180]}, 502)


@app.route('/api/status')
@need_auth
def api_status():
    units = [unit_state(u) for u in
             ('dsweb-gateway', 'dsweb-xvfb', 'dsweb-vnc')]
    _, port = run("ss -tlnp 2>/dev/null | grep -c ':5688'")
    _, chrome = run("pgrep -c -f '/usr/lib/chromium/chromium'")
    login = gateway_get('/login-status')
    models = gateway_get('/models')
    return j({
        'ok': True,
        'units': units,
        'port_up': port.strip() not in ('', '0'),
        'chromium_procs': chrome.strip(),
        'login': login,
        'models': [m.get('id') for m in (models.get('data') or [])],
        'config': read_dropin(),
        'ts': time.strftime('%H:%M:%S'),
    })


@app.route('/api/test', methods=['POST'])
@need_auth
def api_test():
    payload = request.get_json(silent=True) or {}
    prompt = (payload.get('prompt') or '回复：好').strip()[:500]
    model = payload.get('model') or 'deepseek-chat'
    if model not in ('deepseek-chat', 'deepseek-reasoner'):
        return j({'ok': False, 'error': '模型名不合法'}, 400)
    return j(gateway_chat(prompt, model))


def dsweb_log_tail(filename):
    try:
        with open(filename, 'rb') as handle:
            end = handle.seek(0, os.SEEK_END)
            handle.seek(max(0, end - 262144))
            rows = handle.read().decode('utf-8', errors='replace').splitlines()
            cursor = datetime.fromtimestamp(os.fstat(handle.fileno()).st_mtime, timezone.utc)
        # Gateway logs use UTC clock-only prefixes. Walk backwards from
        # file mtime so midnight rollovers sort correctly alongside router logs.
        for i in range(len(rows) - 1, -1, -1):
            match = re.match(r'^\[(\d{2}):(\d{2}):(\d{2})\]\[gw\]', rows[i])
            if not match:
                continue
            hour, minute, second = map(int, match.groups())
            if hour > 23 or minute > 59 or second > 59:
                continue
            stamp = cursor.replace(hour=hour, minute=minute, second=second, microsecond=0)
            if stamp - cursor > timedelta(hours=12):
                stamp -= timedelta(days=1)
            cursor = stamp
            rows[i] = '[' + stamp.astimezone().strftime('%Y-%m-%d %H:%M:%S') + ']' + rows[i][10:]
        return rows
    except OSError:
        return []


def format_dsweb_route(row, source):
    stamp = re.search(r'\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}', row)
    if not stamp:
        return None
    timestamp = stamp[0].replace('T', ' ')
    if source == 'router':
        markers = ('[bot route] ',)
    elif source == 'bot':
        markers = ('[bot provider] ',)
    else:
        markers = ('conversation restored ', 'chat migrate ', 'stream failed ')
    marker = next((prefix for prefix in markers if prefix in row), None)
    if not marker:
        return None
    try:
        data, _ = json.JSONDecoder().raw_decode(row.split(marker, 1)[1].lstrip())
        if not isinstance(data, dict):
            return None
    except ValueError:
        return None

    def safe(value, pattern=r'[a-zA-Z0-9_:-]{1,32}'):
        return value if isinstance(value, str) and re.fullmatch(pattern, value) else ''

    reasons = {
        'gateway_busy': '原账号正忙', 'local_send_gap': '本机发送间隔',
        'gateway_down': '网关离线', 'sign_in_required': '账号待登录',
        'gateway_cooldown': '网关故障冷却', 'health_unconfirmed': '健康检查暂未确认',
        'available_accounts_busy': '可用账号正忙', 'accounts_unavailable': '没有可用账号',
        'conversation_inflight': '同一会话已有请求', 'gateway_refused': '网关拒绝连接',
        'CHAT_QUOTA_EXHAUSTED': 'DeepSeek 账号额度耗尽', 'CHAT_RATE_LIMITED': 'DeepSeek 限流',
        'LOCAL_RATE_LIMIT': '本机发送间隔', 'GATEWAY_BUSY': '网关正忙',
        'SEND_UNCONFIRMED': '网页提交结果未确认', 'messageLimit': '网页明确提示消息数已达上限',
        'conversationMissing': '网页明确提示原对话不存在',
    }
    if source == 'bot':
        provider = safe(data.get('provider'))
        model = safe(data.get('model'), r'[a-zA-Z0-9._:-]{1,40}')
        session = safe(data.get('session')) or '-'
        if not provider or not model:
            return None
        return timestamp, f'{timestamp} [机器人] 实际供应商 {provider} · 模型 {model} · 会话 {session}'
    if source == 'router':
        labels = {'new': '分配新会话', 'resume': '续接原会话', 'skip': '跳过账号',
                  'migrate': '切换账号并交接上下文', 'retry': '改选账号', 'hold': '暂缓并保留会话',
                  'fallback': 'DSWeb 无可用账号，允许机器人兜底', 'rejected': '网关拒绝发送',
                  'completed': '本轮完成', 'terminal': '本轮终止', 'binding_write_failed': '绑定保存失败'}
        action = labels.get(safe(data.get('event')))
        if not action:
            return None
        account = safe(data.get('account'), r'acct[1-9][0-9]*')
        previous = safe(data.get('from'), r'acct[1-9][0-9]*')
        session = safe(data.get('session')) or '-'
        detail = safe(data.get('reason'))
        route = f'{previous} → {account}' if previous and account else account or '-'
        suffix = f' · {reasons.get(detail, detail)}' if detail else ''
        conversation = safe(data.get('conversation'))
        mapping = f' · 网页映射 {conversation}' if conversation else ''
        return timestamp, f'{timestamp} [{route}] {action} · 会话 {session}{mapping}{suffix}'
    if marker == 'conversation restored ':
        ident = data.get('conversationId')
        if not isinstance(ident, str) or not ident.startswith('qq-'):
            return None
        session = safe(ident[:22])
        mapping = ident[-12:] if ':m:' in ident else session
        action = '新网页会话，带入上下文' if data.get('fullContext') else '已打开原网页会话，仅发送增量'
        return timestamp, f'{timestamp} [{source}] {action} · 会话 {session} · 网页映射 {safe(mapping)}'
    detail = safe(data.get('reason') if marker == 'chat migrate ' else data.get('code'))
    if not detail:
        return None
    action = '网页会话迁移' if marker == 'chat migrate ' else '网页请求失败'
    return timestamp, f'{timestamp} [{source}] {action} · {reasons.get(detail, detail)}'


@app.route('/api/logs')
@need_auth
def api_logs():
    n = request.args.get('n', '80')
    try:
        n = max(10, min(400, int(n)))
    except ValueError:
        n = 80
    logs = []
    root = os.path.dirname(BASE)
    bot_runtime = os.path.join(os.path.dirname(root), 'volunteer-bot', 'runtime')
    sources = [('router', os.path.join(root, 'router.log')), ('bot', os.path.join(bot_runtime, 'bot.log'))] + [
        (f'acct{i}', os.path.join(root, folder, 'gateway.log'))
        for i, folder in enumerate(('runtime', 'runtime2', 'runtime3'), 1)
    ]
    for account, filename in sources:
        for row in dsweb_log_tail(filename):
            event = format_dsweb_route(row, account)
            if event:
                logs.append(event)
    logs.sort(key=lambda item: item[0])
    return j({'ok': True, 'log': '\n'.join(entry[1] for entry in logs[-n:])})


@app.route('/api/restart', methods=['POST'])
@need_auth
def api_restart():
    payload = request.get_json(silent=True) or {}
    target = payload.get('target', 'gateway')
    if target == 'gateway':
        units = ['dsweb-gateway']
    elif target == 'all':
        units = ['dsweb-gateway', 'dsweb-xvfb', 'dsweb-vnc', 'cdp-bridge']
    else:
        return j({'ok': False, 'error': 'target 只能是 gateway 或 all'}, 400)
    code, out = run(['sudo', '-n', 'systemctl', 'restart'] + units, timeout=90)
    return j({'ok': code == 0, 'detail': out[:400]})


@app.route('/api/config', methods=['POST'])
@need_auth
def api_config():
    payload = request.get_json(silent=True) or {}
    try:
        completion = int(payload.get('completion_ms', 1800))
        pending = int(payload.get('pending_ms', 6000))
    except (TypeError, ValueError):
        return j({'ok': False, 'error': '必须是整数'}, 400)
    if not 800 <= completion <= 15000:
        return j({'ok': False, 'error': '稳定窗超出范围 [800, 15000] ms'}, 400)
    if not 0 <= pending <= 60000:
        return j({'ok': False, 'error': '待续等待超出范围 [0, 60000] ms'}, 400)
    ok, err = write_dropin(completion, pending)
    if not ok:
        return j({'ok': False, 'error': err}, 500)
    if payload.get('restart', True):
        run(['sudo', '-n', 'systemctl', 'restart', 'dsweb-gateway'], timeout=90)
    return j({'ok': True, 'config': read_dropin()})


# 被 funnel 以 /dsweb 前缀挂载时，请求路径会带着前缀进来。
# 这里统一剥掉，保证同一套路由既能走 / 也能走 /dsweb/。
class _StripPrefix:
    def __init__(self, wsgi, prefix='/dsweb'):
        self.wsgi = wsgi
        self.prefix = prefix

    def __call__(self, environ, start_response):
        p = environ.get('PATH_INFO', '') or ''
        if p == self.prefix or p.startswith(self.prefix + '/'):
            environ['PATH_INFO'] = p[len(self.prefix):] or '/'
        return self.wsgi(environ, start_response)


app.wsgi_app = _StripPrefix(app.wsgi_app)


if __name__ == '__main__':
    app.run(host=os.environ.get('DSWEB_ADMIN_HOST', '0.0.0.0'),
            port=int(os.environ.get('DSWEB_ADMIN_PORT', '5689')),
            threaded=True)
