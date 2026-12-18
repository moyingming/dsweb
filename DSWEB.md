# dsweb（DeepSeek 网关）状态速查

> 三个 DeepSeek 账号跑在浏览器里，通过网关转成 API 给 bot 用。
> 结构：bot → 5700（路由）→ 5688/5692/5693（三个账号网关）→ 浏览器 → chat.deepseek.com

---

## 一、快捷命令（推荐）

所有常用操作封装在 `dsweb-quick`：

```bash
alias dsweb=/home/moyingming/dsweb/dsweb-quick
```

| 命令 | 说明 |
|---|---|
| `dsweb status` | 三账号状态一览（可用/登录/服务次数/失败次数） |
| `dsweb check` | 快速判断"还能用吗"（结论：正常 / 全挂了） |
| `dsweb restart [1\|2\|3\|all]` | 重启指定账号或全部（默认 all） |
| `dsweb log [1\|2\|3\|all] [行数]` | 查看网关日志（默认 all, 30行） |
| `dsweb pages [1\|2\|3\|all]` | 查看浏览器当前页面（排查用） |
| `dsweb login [1\|2\|3\|all]` | 扫码登录（自动生成二维码图片） |
| `dsweb health` | router 健康日志最后 5 条 |
| `dsweb raw` | 原始 /status JSON |
| `dsweb help` | 显示帮助 |

---

## 二、账号端口映射

| 账号 | 网关端口 | CDP 端口 | 网关服务 | 日志 |
|---|---|---|---|---|
| 账号1 | 5688 | 19123 | dsweb-gateway | runtime/gateway.log |
| 账号2 | 5692 | 19124 | dsweb-gateway2 | runtime2/gateway.log |
| 账号3 | 5693 | 19125 | dsweb-gateway3 | runtime3/gateway.log |
| 路由 | 5700 | — | dsweb-router | router.log |

---

## 三、原始命令（不依赖快捷脚本时）

### 状态

```bash
# 路由 /status（含三个账号）
curl -s http://127.0.0.1:5700/status | python3 -m json.tool

# 单账号登录状态
curl -s http://127.0.0.1:5688/login-status   # 账号1
curl -s http://127.0.0.1:5692/login-status   # 账号2
curl -s http://127.0.0.1:5693/login-status   # 账号3
```

### 重启

```bash
export XDG_RUNTIME_DIR=/run/user/$(id -u)
systemctl --user restart dsweb-gateway dsweb-gateway2 dsweb-gateway3
```

只重启一个：

```bash
export XDG_RUNTIME_DIR=/run/user/$(id -u)
systemctl --user restart dsweb-gateway      # 账号1
systemctl --user restart dsweb-gateway2     # 账号2
systemctl --user restart dsweb-gateway3     # 账号3
```

### 日志

```bash
tail -f /home/moyingming/dsweb/runtime/gateway.log      # 账号1
tail -f /home/moyingming/dsweb/runtime2/gateway.log     # 账号2
tail -f /home/moyingming/dsweb/runtime3/gateway.log     # 账号3
tail -f /home/moyingming/dsweb/router.log               # 路由
```

### 浏览器页面

```bash
curl -s http://127.0.0.1:19123/json   # 账号1 的标签页
curl -s http://127.0.0.1:19124/json   # 账号2
curl -s http://127.0.0.1:19125/json   # 账号3
```

### 扫码登录

```bash
# 生成二维码图片（浏览器没启动或掉登录时）
python3 /home/moyingming/dsweb/cdp_qr.py 19123 /tmp/qr_acct1.png reload
python3 /home/moyingming/dsweb/cdp_qr.py 19124 /tmp/qr_acct2.png reload
python3 /home/moyingming/dsweb/cdp_qr.py 19125 /tmp/qr_acct3.png reload
```

把 `/tmp/qr_acctN.png` 用 x11vnc 或 scp 取出，微信扫码。

---

## 四、常见状态对照表

| 状态 | 意思 | 怎么办 |
|---|---|---|
| `gateway=up, login=in, usable=true` | 一切正常 | 不用管 |
| `gateway=up, login=out` | 浏览器掉登录 | `dsweb login N` 扫码 |
| `gateway=down` | 网关进程挂了 | `dsweb restart N` |
| `usable=false, cooldownSec>0` | 刚失败过，正在冷却 | 等冷却结束，看 `lastErr` |
| `lastErr` 含 `timeout` | DeepSeek 响应慢 | 正常，路由会切其他号 |
| 三个都 `usable=false` | 全挂 | 检查浏览器、扫码、重启 |

---

## 五、排错速查

| 问题 | 排查 |
|---|---|
| 账号显示 NO-LOGIN | `dsweb login N` 扫码；或 `dsweb restart N` |
| gateway down | `dsweb restart N` |
| 浏览器进程没了 | `ps -eo pid,cmd \| grep chromium` 看；`dsweb restart N` 自动拉起 |
| 路由健康日志报 NO-LOGIN | `tail -5 ~/dsweb/router.log`，看哪个号；`dsweb pages` 看页面 |
| CDP 端口不通 | `curl http://127.0.0.1:1912N/json/version`，不通就 `dsweb restart N` |
