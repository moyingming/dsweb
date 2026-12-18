#!/usr/bin/env python3
"""DSWeb 面板 —— DeepSeek 网页版转 API 的监控面板

只依赖标准库。数据来源：
  - systemctl is-active / show          → 服务与 DISPLAY
  - 网关 /config /login-status /v1/models → 登录态、并发、模型
  - journalctl                          → 近 1 小时请求数、最近错误
"""
import base64
import json
import os
import re
import subprocess
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = "127.0.0.1"   # 只绑 Tailscale 网卡，公网/Funnel 访问不到
PORT = 8095
GW_HOST = "127.0.0.1"
# 默认不设密码（仅 tailnet 可达）。需要时 export DSP_PASS=xxx 即启用 Basic 认证。
BASIC_USER = "moyingming"
BASIC_PASS = os.environ.get("DSP_PASS", "")

ACCOUNTS = [
    {"key": "a1", "name": "账号 1", "port": 5688, "svc": "dsweb-gateway",
     "dropin": "/etc/systemd/system/dsweb-gateway.service.d"},
    {"key": "a2", "name": "账号 2", "port": 5692, "svc": "dsweb-gateway2",
     "dropin": "/etc/systemd/system/dsweb-gateway2.service.d"},
]

_cache = {"key": "", "ts": 0}
_status_cache = {"body": "", "ts": 0.0}
STATUS_TTL = 4.0  # 秒；5 秒刷新一次，4 秒缓存足够，避免重复扫日志


def sh(cmd, timeout=8):
    try:
        r = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)
        return (r.stdout or "").strip()
    except Exception:
        return ""


def api_key():
    if _cache["key"] and time.time() - _cache["ts"] < 300:
        return _cache["key"]
    out = sh("grep -hE '^Environment=DSWEB_API_KEY=' "
             "/etc/systemd/system/dsweb-gateway.service.d/*.conf | head -1 | sed 's/.*=//'")
    _cache["key"] = out
    _cache["ts"] = time.time()
    return out


def api_get(port, path, timeout=6):
    key = api_key()
    req = urllib.request.Request(
        f"http://{GW_HOST}:{port}{path}",
        headers={"Authorization": "Bearer " + key},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except Exception as e:
        return {"__error__": str(e)[:120]}


def display_of(svc):
    env = sh(f"systemctl show {svc} -p Environment --value")
    for kv in env.split():
        if kv.startswith("DISPLAY="):
            return kv.split("=", 1)[1]
    return ""


def account_status(acc):
    svc = acc["svc"]
    active = sh(f"systemctl is-active {svc}") or "unknown"
    since = sh(f"systemctl show {svc} -p ActiveEnterTimestamp --value")

    cfg = api_get(acc["port"], "/config")
    login = api_get(acc["port"], "/login-status")
    models = api_get(acc["port"], "/v1/models")

    req_1h = sh(f"journalctl -u {svc} --since '1 hour ago' --no-pager 2>/dev/null | grep -c '请求: model'") or "0"
    errs = sh(f"journalctl -u {svc} --since '2 hours ago' --no-pager 2>/dev/null "
              f"| grep -iE 'error|failed|timeout|TIMEOUT' | tail -3")
    err_list = [l.split("] ", 1)[-1][:110] for l in errs.splitlines() if l.strip()]

    return {
        "key": acc["key"],
        "name": acc["name"],
        "port": acc["port"],
        "svc": svc,
        "active": active,
        "display": display_of(svc),
        "since": since,
        "config": cfg.get("config") if isinstance(cfg, dict) else None,
        "cfg_error": cfg.get("__error__") if isinstance(cfg, dict) else None,
        "needsLogin": (login.get("login") or {}).get("needsLogin") if isinstance(login, dict) else None,
        "login_error": login.get("__error__") if isinstance(login, dict) else None,
        "models": [m.get("id") for m in (models.get("data") or [])] if isinstance(models, dict) else [],
        "req_1h": int(req_1h) if req_1h.isdigit() else 0,
        "errors": err_list,
    }


def full_status():
    return {
        "ts": int(time.time()),
        "accounts": [account_status(a) for a in ACCOUNTS],
        "host": sh("hostname"),
        "uptime": sh("uptime -p"),
    }


PAGE = r"""<!DOCTYPE html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DSWeb 面板</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#0b1622;color:#dbe7f3;font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;padding:22px}
h1{font-size:19px;font-weight:600;margin-bottom:2px}
.sub{color:#6b8299;font-size:12px;margin-bottom:18px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(390px,1fr));gap:16px}
.card{background:#111f2e;border:1px solid #1d3347;border-radius:12px;padding:16px 18px}
.head{display:flex;align-items:center;gap:9px;margin-bottom:12px}
.dot{width:9px;height:9px;border-radius:50%;flex:0 0 auto}
.on{background:#2ecc71;box-shadow:0 0 8px #2ecc7188}
.off{background:#e74c3c;box-shadow:0 0 8px #e74c3c88}
.warn{background:#f39c12;box-shadow:0 0 8px #f39c1288}
.name{font-weight:600;font-size:15px}
.port{margin-left:auto;color:#5d778f;font-size:12px;font-variant-numeric:tabular-nums}
.row{display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px dashed #16283a;font-size:13px}
.row:last-child{border:0}
.k{color:#7c93a8}
.v{font-variant-numeric:tabular-nums}
.ok{color:#2ecc71}.bad{color:#e74c3c}.mid{color:#f39c12}
.err{margin-top:10px;background:#1a1015;border-left:3px solid #e74c3c;border-radius:4px;padding:8px 10px;font-size:11.5px;color:#c88;white-space:pre-wrap;word-break:break-all}
.btns{margin-top:13px;display:flex;gap:8px;flex-wrap:wrap}
button{background:#16283a;color:#a9c4dc;border:1px solid #24405a;border-radius:7px;padding:6px 13px;font-size:12.5px;cursor:pointer;transition:.15s}
button:hover{background:#1d3549;color:#e6f0f9;border-color:#2f5677}
button:disabled{opacity:.45;cursor:not-allowed}
.tag{display:inline-block;background:#16283a;color:#7f9bb3;border-radius:5px;padding:1px 7px;font-size:11px;margin-right:5px}
</style></head><body>
<h1>DSWeb 面板</h1>
<div class="sub" id="sub">加载中…</div>
<div class="grid" id="grid"></div>
<script>
function esc(s){return String(s==null?'':s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]))}
async function refresh(){
  let d;
  try{ d = await (await fetch('/api/status')).json(); }
  catch(e){ document.getElementById('sub').textContent='面板请求失败: '+e; return; }
  document.getElementById('sub').textContent =
    `${d.host} · ${d.uptime} · 更新于 ${new Date(d.ts*1000).toLocaleTimeString('zh-CN')}（每 5 秒）`;
  const g=document.getElementById('grid');
  g.innerHTML = d.accounts.map(a=>{
    const up = a.active==='active';
    const dotCls = !up ? 'off' : (a.needsLogin===false ? 'on' : 'warn');
    const loginTxt = a.needsLogin===null ? '未知' :
      (a.needsLogin ? '<span class="bad">需要重新登录</span>' : '<span class="ok">已登录</span>');
    const cfg = a.config||{};
    return `<div class="card">
      <div class="head">
        <span class="dot ${dotCls}"></span>
        <span class="name">${esc(a.name)}</span>
        <span class="port">:${a.port}</span>
      </div>
      <div class="row"><span class="k">服务</span><span class="v ${up?'ok':'bad'}">${esc(a.active)}</span></div>
      <div class="row"><span class="k">登录态</span><span class="v">${loginTxt}</span></div>
      <div class="row"><span class="k">显示（DISPLAY）</span><span class="v">${esc(a.display||'未设置')}</span></div>
      <div class="row"><span class="k">并发 / 轮换阈值</span><span class="v">${cfg.maxConcurrent??'-'} 路 · ${cfg.compactThresholdChars??'-'} 字符</span></div>
      <div class="row"><span class="k">模型</span><span class="v">${a.models.length? a.models.map(m=>`<span class="tag">${esc(m)}</span>`).join(''):'-'}</span></div>
      <div class="row"><span class="k">近 1 小时请求</span><span class="v">${a.req_1h}</span></div>
      ${a.errors&&a.errors.length?`<div class="err">${a.errors.map(esc).join('\n')}</div>`:''}
      <div class="btns">
        <button onclick="act('restart','${a.svc}',this)">重启服务</button>
        <button onclick="act('login','${a.port}',this)">发起登录</button>
      </div>
    </div>`;
  }).join('');
}
async function act(kind, target, btn){
  btn.disabled=true; const old=btn.textContent; btn.textContent='处理中…';
  try{
    const r = await fetch('/api/'+kind, {method:'POST',headers:{'Content-Type':'application/json'},
      body: JSON.stringify(kind==='restart'?{svc:target}:{port:Number(target)})});
    const j = await r.json();
    btn.textContent = j.ok ? '已触发' : ('失败: '+(j.error||'').slice(0,20));
  }catch(e){ btn.textContent='请求失败'; }
  setTimeout(()=>{btn.textContent=old; btn.disabled=false; refresh();}, 2200);
}
refresh(); setInterval(refresh, 5000);
</script></body></html>"""


class Handler(BaseHTTPRequestHandler):
    server_version = "DSWebPanel/1.0"

    def log_message(self, fmt, *args):
        pass

    def _auth_ok(self):
        # 没设 DSP_PASS 就不校验（服务只绑 Tailscale 网卡）
        if not BASIC_PASS:
            return True
        if "dsp_auth=1" in (self.headers.get("Cookie") or ""):
            return True
        hdr = self.headers.get("Authorization", "")
        want = "Basic " + base64.b64encode(f"{BASIC_USER}:{BASIC_PASS}".encode()).decode()
        return hdr == want

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        if isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Set-Cookie", "dsp_auth=1; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400")
        self.end_headers()
        self.wfile.write(body)

    def _deny(self):
        self.send_response(401)
        self.send_header("WWW-Authenticate", 'Basic realm="DSWeb Panel"')
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if not self._auth_ok():
            return self._deny()
        if self.path in ("/", "/index.html"):
            return self._send(200, PAGE, "text/html; charset=utf-8")
        if self.path.startswith("/api/status"):
            try:
                now = time.time()
                if _status_cache["body"] and now - _status_cache["ts"] < STATUS_TTL:
                    return self._send(200, _status_cache["body"])
                body = json.dumps(full_status(), ensure_ascii=False)
                _status_cache["body"] = body
                _status_cache["ts"] = now
                return self._send(200, body)
            except Exception as e:
                return self._send(500, json.dumps({"error": str(e)[:200]}))
        return self._send(404, json.dumps({"error": "not found"}))

    def do_POST(self):
        if not self._auth_ok():
            return self._deny()
        length = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except Exception:
            body = {}

        if self.path == "/api/restart":
            svc = body.get("svc", "")
            if svc not in [a["svc"] for a in ACCOUNTS]:
                return self._send(400, json.dumps({"ok": False, "error": "bad service"}))
            out = sh(f"sudo -n systemctl restart {svc} 2>&1", timeout=40)
            ok = sh(f"systemctl is-active {svc}") == "active"
            _status_cache["ts"] = 0.0
            return self._send(200, json.dumps({"ok": ok, "out": out[:200]}, ensure_ascii=False))

        if self.path == "/api/login":
            port = int(body.get("port", 0))
            acc = next((a for a in ACCOUNTS if a["port"] == port), None)
            if not acc:
                return self._send(400, json.dumps({"ok": False, "error": "bad port"}))
            # 网关的 /login 会在它自己的 DISPLAY 上拉起浏览器登录页
            threading.Thread(target=lambda: api_get(port, "/login", timeout=15), daemon=True).start()
            _status_cache["ts"] = 0.0
            return self._send(200, json.dumps({
                "ok": True,
                "hint": f"登录页已在 DISPLAY={display_of(acc['svc'])} 上打开",
            }, ensure_ascii=False))

        return self._send(404, json.dumps({"error": "not found"}))


if __name__ == "__main__":
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"DSWeb panel on http://{HOST}:{PORT}/", flush=True)
    srv.serve_forever()
