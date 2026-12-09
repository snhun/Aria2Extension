## Aria2 下载 v{{VERSION}}

轻量、无广告、零依赖的浏览器扩展，用于连接并管理本地或远程 Aria2 RPC 下载服务，支持 Chrome / Edge 与 Firefox。

**核心特性**

- 智能下载拦截，RPC 不可达时自动降级回浏览器下载
- 新建 HTTP / HTTPS / FTP / 磁力链接任务；可一次粘贴多个链接，或一次拖入多个 `.torrent` / 多条链接
- 右键快捷发送链接、图片、视频、音频至 Aria2
- 全局代理与单任务实时代理切换；失败任务可指定代理重试
- 任务暂停 / 继续 / 删除，一键暂停或恢复全部任务
- 一键清理已完成与已移除记录；出错任务显示 aria2 的失败原因，可按原链接、原文件名、原目录与原请求头重试
- 所有入队路径自选 gid，回包丢失时先核实再决定，不会重复入队
- 可选 Cookie 转发，按需授权，默认关闭

**English summary**: lightweight, ad-free, zero-dependency extension for Chrome / Edge and Firefox that manages a local or remote aria2 RPC service. Intercepts downloads with a safe fallback to the browser, queues single or multiple links and `.torrent` files (drag-and-drop or the picker button), offers a right-click menu for links, images, video and audio, supports a global and per-task proxy, pause/resume/delete, bulk pause/resume, one-click cleanup, and retries that keep the original link, filename, directory and request headers. Every add reconciles a lost reply before reporting failure, so nothing is queued twice.

**使用前提**

本机或远程需已运行开启 RPC 的 aria2c，默认接口为 `http://127.0.0.1:6800/jsonrpc`。详细说明见 [README]({{README_URL}})。
