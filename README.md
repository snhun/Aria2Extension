# Aria2 Download

一款零第三方依赖、跨 **Chrome / Edge（Chromium MV3）** 与 **Firefox（MV3）** 的轻量级 Aria2 RPC 下载管理扩展。

> **设计哲学（第一性原理）**：浏览器扩展与本地/远程 `aria2c` 守护进程之间隔着不可靠的进程通信（IPC）与网络边界。本扩展不靠堆叠功能，而是围绕 **5 条第一性公理** 构建：
> 1. **零丢失、零重复**：下载拦截与添加任务通过客户端预设 16 位 `gid` 对账 + 5 秒看门狗兜底，绝不让文件静默消失或双份下载。
> 2. **配置未知则闭环拒绝（Fail-Closed）**：`storage.local` 读取失败时，绝不拿 `127.0.0.1:6800` 默认值冒充用户配置去拦截或写入。
> 3. **忠实映射 Aria2 语义**：区分多文件镜像与独立批量任务、正确识别做种（Seeding）与热切代理重启、保留 `dir + out` 与请求头供续传重试。
> 4. **按需传输与增量渲染**：主轮询不拉 `files` 大数组，按需批量补齐并裁剪缓存；弹窗卡片级记忆化比对，无变化时零 DOM 写入。
> 5. **最小权限与零依赖**：仅在用户开启 Cookie 转发时动态申请可选 `cookies` 权限，请求头仅存内存级 `storage.session`（24h TTL）；纯原生 ES Modules + Node.js >= 18 构建与测试。

想深入了解每一条公理的工程实现与状态机推演，请阅读 [ARCHITECTURE.md](./ARCHITECTURE.md)。

---

## 核心功能

- **自动接管浏览器下载**：按文件体积阈值与排除域名自动将 HTTP / HTTPS / FTP / Magnet 下载移交 Aria2；若 Aria2 离线或超 5 秒无响应，自动交还浏览器原路下载。
- **单任务热切代理与重试**：点击进行中任务名称可实时修改 `all-proxy`（后台自动观察重启并在必要时 `unpause`）；点击失败任务可按指定代理或直连重试，自动携带原 `out`、`dir` 与内存级 `Referer` / `Cookie`。
- **多入口极速添加与效率交互**：支持弹窗任意位置直接 `Ctrl+V` / `Cmd+V` 粘贴链接自动填入输入框、批量多行粘贴（自动忽略 `#` 注释、保护含空格 URL，并支持省略 `magnet:?xt=urn:btih:` 前缀的 40 位 Hex / 32 位 Base32 磁力哈希）、拖拽或文件选择器批量上传 `.torrent` 种子（带并发锁）、网页右键直接投递链接/图片/音视频；鼠标悬停活跃任务速度即可查看 **ETA 预计剩余时间**；设置页支持 `Ctrl+S` / `Cmd+S` 及单行 `Enter` 快捷保存。
- **双端统一构建与静态防线**：内置零依赖构建器，一套源码同时产出 Chromium 与 Firefox 包，并在打包时自动校验 i18n 键/占位符一致性、ES Module 导入导出绑定、PNG 完整性与 MV3 CSP 合规性。

---

## 快速开始

### 1. 启动 Aria2 RPC 服务

```bash
aria2c --enable-rpc --rpc-listen-all=false --rpc-secret=YOUR_SECRET
```

### 2. 构建扩展

需要 Node.js >= 18（无需 `npm install`）：

```bash
npm test      # 运行全部 9 套单元测试与集成测试
npm run build # 生成 Chromium 与 Firefox 产物
```

构建产物位于 `dist/`：
- `dist/Aria2-Download-Chromium`
- `dist/Aria2-Download-Firefox`

### 3. 加载到浏览器

- **Chrome / Edge**：打开 `chrome://extensions`（或 `edge://extensions`）→ 开启“开发者模式”→ 点击“加载已解压的扩展程序”→ 选择 `dist/Aria2-Download-Chromium`。
- **Firefox**：打开 `about:debugging#/runtime/this-firefox` → 点击“临时载入附加组件”→ 选择 `dist/Aria2-Download-Firefox/manifest.json`。

### 4. 配置选项说明

在扩展设置页（Options）中可配置（支持 `Ctrl+S` / `Cmd+S` 或单行 `Enter` 保存）：
- **RPC 地址与密钥**：支持 `http://`、`https://` 以及内嵌 Basic Auth（`http://user:pass@host/jsonrpc`，自动转为 `Authorization` 请求头），密钥输入框提供无障碍显隐切换按钮。
- **全局代理**：支持 `http://` / `https://` 代理（Aria2 的 `--all-proxy` 不支持 SOCKS，填写时会被明确拦截提示）。
- **全局下载/上传限速预设与弹窗一键切换**：支持填写符合 Aria2 规范的非负整数与可选 `K` / `M` 后缀（如 `2M`、`500K`，`0` 或留空为不限速）；在弹窗输入框左侧点击限速图标按钮即可基于守护进程实时状态一键开启/取消全局限速（悬停图标可查看当前状态与速率上限）。
- **自动接管与最小体积（MB）**：填 `0` 表示接管全部文件；留空表示使用默认值（10 MB）。
- **排除域名**：支持裸域名、`*.example.com`、IPv6、完整 URL、逗号/分号分隔与 `#` / `//` 注释；无法匹配的无效行会在保存时明确提示。
- **转发 Cookie（可选权限）**：默认关闭；开启时按需申请 `cookies` 权限，关闭时立即清空内存中的请求头记忆并尽力回收权限。

---

## 目录结构

```text
src/
├── manifest.base.json      # MV3 基础清单（由构建脚本派生 Chromium / Firefox 版本）
├── background.js           # 后台 Service Worker：下载拦截、右键菜单、单任务热切代理
├── popup.html / popup.js   # 弹窗仪表盘：受控轮询、增量 DOM 渲染、ETA 提示、全局粘贴与种子投递
├── options.html / options.js # 设置页：Fail-Closed 加载、增量差分保存、快捷键、权限管理
├── theme.css               # 浅色/深色自适应主题样式（WCAG AA 对比度）
├── _locales/{en,zh_CN}/    # 双语国际化文案
└── lib/
    ├── async.js            # 统一异步超时、32 位延时钳制与可中止等待原语（resolveWithTimeout / rejectAfterTimeout / sleepAbortable / withAbortBudget）
    ├── ext.js              # 浏览器 API 适配、配置规范化、域名解析与代理校验
    ├── headers.js          # storage.session 请求头短期记忆（供重试回放）
    ├── i18n.js             # 本地化文案读取与声明式 DOM 翻译
    ├── names.js            # 安全文件名提取（磁盘路径优先 + 防路径穿越）
    ├── rpc.js              # Aria2 JSON-RPC 2.0 客户端（预设 GID 对账 + 自适应双窗 + 预构建只读载荷）
    ├── task-model.js       # 纯函数任务领域模型（命名、做种判定、ETA、错误码翻译、链接切分）
    ├── task-card.js        # 增量任务卡片 DOM 视图组件（属性记忆化 + ARIA + 防重重试守卫）
    └── detail-cache.js     # 按需文件详情缓存与调度器（Stale-While-Revalidate + 退避保序轮转）
scripts/build.mjs           # 零依赖打包器与静态校验器
tests/                      # 9 套自动化测试（涵盖协议、状态机、构建校验与弹窗运行时）
```

---

## English Summary

**Aria2 Download** is a zero-dependency Manifest V3 browser extension for **Chrome / Edge** and **Firefox** that connects your browser to an Aria2 JSON-RPC daemon.

- **Reliable Interception**: Intercepts eligible downloads with a 5-second watchdog and client-chosen 16-hex `gid` reconciliation so downloads are neither silently lost nor duplicated.
- **Fail-Closed Safety**: Never falls back to `127.0.0.1:6800` defaults when `storage.local` is unreadable; optional `cookies` permission is strictly opt-in and retry headers live only in memory-backed `storage.session`.
- **Lean Polling & Ergonomic UI**: Separates lightweight dashboard polling from on-demand `files` metadata (`TaskDetailCache`), patches task cards incrementally with accessible ARIA state, shows ETA tooltips on hover, uses compact icon buttons with descriptive tooltips (including a one-click global speed-limit toggle), supports global clipboard paste and `.torrent` uploads, and supports `Ctrl+S`/Enter save in Options.
- **Build & Test**: Requires Node.js >= 18. Run `npm test` (9 suites) and `npm run build` to produce `dist/Aria2-Download-Chromium` and `dist/Aria2-Download-Firefox`. See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full design rationale.
