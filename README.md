# Aria2 Download

把浏览器下载交给 Aria2 的轻量 MV3 扩展：零第三方运行时依赖，同时支持 **Chrome / Edge** 与 **Firefox**，也能连远程 `aria2c`。

## 它解决什么问题？

`aria2c` 下载快，但浏览器不会自动把任务交给它；简单对接又会遇到三个坑：交了之后没下文、配置没读到就乱连默认地址、任务一多弹窗就卡。这个扩展只把三件事做好：

- **接得稳，不丢也不重**：拦截下载时先由扩展生成 16 位 `gid` 再发给 Aria2，用 `gid` 对账确认任务已入库；5 秒无响应或 Aria2 离线时，自动把任务交还给浏览器原路下载。
- **读不到配置就不乱动（Fail-Closed）**：`storage.local` 读取失败时直接停止接管，绝不拿 `127.0.0.1:6800` 默认值冒充你的配置去写任务。
- **平时轻、权限省**：主轮询只拉概要，文件列表等详情按需加载；界面没变化就不改 DOM；`cookies` 权限默认不申请，只有开启「转发 Cookie」才申请，重试用的请求头只放在内存级 `storage.session`（24h TTL）。

## 30 秒跑起来

### 1. 启动 Aria2 RPC 服务

本机或远程机器上运行：

```bash
aria2c --enable-rpc --rpc-listen-all=false --rpc-secret=YOUR_SECRET
```

### 2. 构建扩展

需要 Node.js >= 18，**不需要 `npm install`**：

```bash
npm test      # 运行全部 9 套单元测试与集成测试
npm run build # 打包并做静态校验
```

构建产物在 `dist/`：`Aria2-Download-Chromium` 和 `Aria2-Download-Firefox`。

### 3. 加载并配置

- **Chrome / Edge**：打开 `chrome://extensions`（或 `edge://extensions`）→ 开启「开发者模式」→「加载已解压的扩展程序」→ 选择 `dist/Aria2-Download-Chromium`。
- **Firefox**：打开 `about:debugging#/runtime/this-firefox` →「临时载入附加组件」→ 选择 `dist/Aria2-Download-Firefox/manifest.json`。
- 在扩展「选项 / 设置」页填 RPC 地址和密钥（默认接口通常是 `http://127.0.0.1:6800/jsonrpc`），保存即可。

## 日常怎么用

- **自动接管**：按体积阈值和排除域名接管 HTTP / HTTPS / FTP / Magnet。最小体积填 `0` 接管全部，留空用默认值（10 MB）；排除域名支持裸域名、`*.example.com`、完整 URL 和 `#` 注释。
- **快速添加**：弹窗任意位置 `Ctrl+V` / `Cmd+V` 粘贴（支持多行批量、忽略 `#` 注释，也支持省略 `magnet:?xt=urn:btih:` 的 40 位 Hex / 32 位 Base32 哈希）、拖入 `.torrent` 种子，或在网页右键投递链接/图片/音视频。
- **代理与重试**：设置页保存全局代理会立刻同步到 Aria2 并批量更新全部未结束任务（自动跳过已一致的任务避免无谓断流，并自动恢复被 Aria2 临时暂停的活跃任务）；也可在弹窗点击单任务名称临时热切 `all-proxy`（仅支持 `http://` / `https://`，Aria2 不支持 SOCKS）；失败任务可指定代理或直连重试，自动带上原 `dir`、`out` 和内存里记住的 `Referer` / `Cookie`。
- **限速与状态**：设置页保存全局下载/上传限速后立刻对所有任务生效（格式如 `2M`、`500K`，`0` 或留空不限速），也可点击弹窗限速图标一键开关；鼠标悬停速度可查看 ETA；设置页支持 `Ctrl+S` / `Cmd+S` 和单行 `Enter` 保存。

## 代码地图

```text
src/
├── background.js      # 下载拦截（gid 对账 + 看门狗）、右键菜单、单任务/全局代理与限速热生效
├── popup.js / *.html  # 弹窗：受控轮询、增量渲染、粘贴/种子添加、限速切换
├── options.js         # 设置页：Fail-Closed 读取、配置校验、cookies 按需申请
├── lib/rpc.js         # JSON-RPC 客户端：预设 gid、请求超时与轮询调度
├── lib/task-model.js  # 纯函数模型：任务命名、做种判定、ETA、磁力/批量链接切分
├── lib/detail-cache.js # 文件详情按需缓存（Stale-While-Revalidate + 退避轮转）
└── lib/task-card.js   # 任务卡片视图：属性记忆化，无变化零 DOM 写入
scripts/build.mjs      # 零依赖双端打包 + i18n / ESM / CSP 静态校验
```

更完整的五条设计公理与状态机推演见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

## English Summary

**Aria2 Download** is a zero-dependency Manifest V3 extension for **Chrome / Edge** and **Firefox** that hands browser downloads to an Aria2 daemon over JSON-RPC.

- **Reliable handoff**: client-chosen 16-hex `gid` reconciliation plus a 5-second watchdog ensures downloads are never silently lost or duplicated; unreachable Aria2 falls back to the browser.
- **Fail-closed & minimal permissions**: unreadable `storage.local` never falls back to default RPC settings; optional `cookies` permission is requested only when enabled, and retry headers stay in `storage.session`.
- **Lean UI**: summary-only polling with on-demand file details, memoized task cards, instant global proxy & speed-limit apply across all live tasks, one-click speed-limit toggle, clipboard/torrent/right-click task entry, and per-task proxy hot-switching.
- **Build**: Node.js >= 18 (no `npm install` needed). Run `npm test` and `npm run build`; load `dist/Aria2-Download-Chromium` or `dist/Aria2-Download-Firefox/manifest.json`. See [ARCHITECTURE.md](./ARCHITECTURE.md) for design details.
