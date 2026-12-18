# DSWeb Archive (Research Reference)

> **Status: Archived (2026-12-18)** — 归档为技术研究与架构参考资料，不再作为生产主链路维护。

## 概述

本项目归档了 DSWeb（v1.32.2）本地 OpenAI / Anthropic 协议适配网关、上下文压缩与工具调用校验模块、多账号故障转移路由器及管理面板的完整源码，用于研究浏览器驱动适配层、流式输出状态机与多实例路由设计。

## 目录结构

- `src/dsweb-gateway.js` / `src/driver.js`：网关服务与浏览器驱动核心
- `src/context-plan.js` / `src/composer.js` / `src/agent-policy.js`：上下文压缩、工具清单复用与策略模块
- `src/stream-output.js` / `src/gateway-stream.js`：流式增量解析与 `@cfworker/json-schema` 工具参数校验
- `src/anthropic-adapter.js` / `src/responses-adapter.js`：Anthropic Messages 与 OpenAI Responses 协议适配层
- `src/send-protection.js` / `src/verification.js`：发送间隔保护与状态隔离
- `src/router.js`：多账号粘性会话与故障转移路由器
- `src/web-tools.js`：网页搜索与正文提取模块
- `admin/`、`panel/`：管理与监控界面源码
- `tests/`、`mock-api/`：离线测试与模拟接口
- `DSWEB.md`：原运维速查文档（已脱敏）

## 安全与脱敏说明

归档前已移除所有浏览器 `profiles/`、Cookie、账号配置、`*.env`、日志及个人网络地址，仅保留纯源码与静态文档。
