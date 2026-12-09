# Aria2 下载 / Aria2 Download

> 轻量、无广告、零依赖的浏览器扩展，用于连接并管理本地或远程 Aria2 RPC 下载服务，支持 Chrome / Edge 与 Firefox。
>
> A lightweight, ad-free, zero-dependency browser extension for managing local or remote Aria2 RPC download services, on Chrome / Edge and Firefox.

## 中文简介

**Aria2 下载**是一款轻量、无广告、零第三方前端框架依赖的浏览器扩展，支持 **Chrome / Edge（Chromium MV3）** 与 **Firefox（MV3）**，用于连接并管理本地或远程 Aria2 RPC 下载服务。

纯事件驱动后台架构，不注入任何内容脚本，闲置期几乎不占资源；弹窗采用增量 DOM 更新、页面可见性感知与 `system.multicall` 合并轮询，界面自动跟随深浅色模式与中英文语言。轮询不再请求每个任务的完整文件列表（仅按需批量拉取，5000 文件的种子任务轮询响应从约 450 KB 降到约 2 KB）；做种中的种子任务单独显示「做种中」与上传速率，而不是误标成 0 B/s 的「下载中」。

### 核心特性
- **智能下载拦截与降级保护**：Chromium 内核下通过 `onDeterminingFilename` 精准保留服务器返回的文件名；若 Aria2 RPC 不可达则自动恢复浏览器原生下载，支持最小拦截体积与排除域名配置。降级与接管之间不会出现「两边都没了」：若浏览器副本已取消而 aria2 任务已入队，保留 aria2 那一份并正常提示，而不是把仅剩的副本也删掉。
- **右键快捷发送**：网页任意链接右键即可发送至 Aria2 下载队列。
- **灵活代理控制**：支持配置全局 HTTP/HTTPS 代理，或点击弹窗中“下载中 / 等待中 / 已暂停”的任务名称实时修改单任务代理。
- **轻量任务管理**：支持一次粘贴多个链接批量入队（每个链接单独入队，不会被当成同一文件的镜像；部分失败时未入队的链接会留在输入框并显示 aria2 给出的原因）；支持新建 HTTP / HTTPS / FTP / 磁力链接任务，也可把 `.torrent` 文件或下载链接（含纯文本链接）直接拖进弹窗；暂停/继续、删除、一键清理**全部**已完成/已移除记录（出错记录会保留以便重试），出错任务直接显示 aria2 的失败原因，以及 RPC 连接测试与鉴权错误提示。
- **批量操作与失败重试**：一键暂停 / 恢复全部任务；出错任务可一键重试（重试按钮在一次重试后隐藏，避免双击重复入队；经任务名指定代理重试同样受此保护），也可点击任务名指定代理后重试，均沿用原链接、文件名与下载目录重新入队；无法重试的失败任务会说明原因（多文件种子只知道各文件的 web seed，或 aria2 未能给出任何源链接），而不是只留一个没有按钮、没有解释的死角。所有入队路径（单链接、批量粘贴、`.torrent` 拖放、重试）都会在入队前自选 gid，因此「请求发出去了但回包丢了」不会显示成失败并诱发重复入队，而是先向 aria2 核实这条任务是否真的存在。
- **最小权限与隐私保护**：主机权限仅限 `http` / `https`（RPC 与 Cookie 是扩展唯一会主动发起的网络访问）；Cookie 转发默认关闭并采用 `optional_permissions` 按需动态申请，关闭时自动释放；无广告、无遥测。配置读不出来时弹窗与后台一样拒绝操作（含批量粘贴与拖放 `.torrent`），不会退回到 `127.0.0.1:6800` 去显示或改动别的 aria2 队列；弹窗会持续重试读取配置，一旦恢复即自动接上，无需重开。设置页保存时只写入本次真正改动过的项，因此另一个标签页里改过的地址或密钥不会被旧页面覆盖。

### 使用前提
本扩展仅作为浏览器端控制器，使用前需确保本机或远程服务器已运行开启 RPC 功能的 `aria2c` 服务（默认接口：`http://127.0.0.1:6800/jsonrpc`）。若 RPC 位于需要 HTTP Basic 认证的反向代理之后，可直接在地址中内嵌凭据（`http://用户名:密码@主机:6800/jsonrpc`），扩展会自动转换为 `Authorization` 头，远程地址建议配合 HTTPS 使用。浏览器要求：Chrome / Edge 109 及以上，Firefox 121 及以上。

### 构建与发布
- **GitHub Actions（纯手动触发）**：在仓库 `Actions -> Build Aria2Extension -> Run workflow` 手动运行，输出商店直传格式的 `Aria2-Download-Chromium.zip` 与 `Aria2-Download-Firefox.zip`（`manifest.json` 位于 ZIP 根目录）及 `SHA256SUMS.txt`。
- **本地构建**：需 Node.js >= 18（无需 `npm install`），执行 `node scripts/build.mjs`。
- **本地测试**：`npm test`（同样零依赖，8 个套件全部通过才退出 0）。构建脚本会在打包时校验：模块导出绑定是否与引用方一致（含嵌套解构声明出的名字）、图标是否为声明尺寸的**完整** PNG（含结尾 IEND 块；`"default_icon"` 写成单一路径的合法形式也支持）、CSP 是否为 MV3 允许的取值、清单引用是否越出包根、`web_accessible_resources` / `content_scripts` / `sandbox` / `declarative_net_request` 是否指向真实文件、页面/样式表中的每个相对引用（含未加引号与单引号属性、`srcset`、`url()`、`@import`、`image-set()`、`<meta http-equiv="refresh">` 的 `url=`）是否存在且不含远程子资源（协议相对的 `//主机/…` 也算远程，会被拒绝；属性值里出现 `>` 或媒体查询不会再让标签逃过检查；`<object data>`、`<video poster>` 等取子资源的属性也在覆盖范围内；`srcset` 按 HTML 规范切分候选，逗号后没有空格也算分隔、URL 内部的逗号不会被切开，因此内联 `data:` 图标与 `a,b.png` 这类文件名都不会被误判）、`<base href>` 是否被指向外部域、以及各语言占位符的**映射**是否一一对应（不只是键集合）。注释、字符串字面量、正则字面量与 `<style>`/`<script>` 等文本元素的内容都不算引用，因此注释掉一段标记、在 CSS 注释里写一段旧 HTML、写一句 `t('...')` 备忘或写一个 `/['"]/` 正则都不会误报构建失败；模板字符串的 `${…}` 内部仍按代码校验，嵌套模板与 `if (…) /正则/` 也不会让词法分析错位。

### 许可证
本项目基于 MIT 许可证开源，详见 [LICENSE](LICENSE)。

---

## English Introduction

**Aria2 Download** is a lightweight, ad-free, zero-dependency browser extension supporting **Chrome / Edge (Chromium MV3)** and **Firefox (MV3)** to connect and manage local or remote Aria2 RPC download services.

A pure event-driven Manifest V3 background, no content scripts and no third-party framework, so it costs almost nothing when idle. The popup uses incremental DOM updates, visibility-aware polling and batched `system.multicall` requests, and follows the system light/dark theme and UI language. Polls no longer request every task's full file list (it is fetched in batches only when needed), which takes a 5,000-file torrent's poll response from ~450 KB down to ~2 KB; a seeding torrent is labelled "Seeding" with its upload rate instead of appearing as a stalled download.

### Key Features
- **Smart Download Interception with Fallback**: Uses `onDeterminingFilename` on Chromium browsers to preserve accurate server-provided filenames; automatically resumes native browser downloads if Aria2 RPC is unreachable. Supports minimum file size thresholds and domain exclusions. The handover never loses the file on both sides at once: if the browser copy was cancelled but the aria2 task was queued, the aria2 copy is kept and reported rather than deleting the only one left.
- **Context Menu Integration**: Right-click any link on a webpage to send it directly to Aria2.
- **Flexible Proxy Control**: Supports global HTTP/HTTPS proxy settings and real-time per-task proxy editing by clicking any active, waiting, or paused task name in the popup.
- **Streamlined Task Management**: Paste several links at once to queue them together (each link is queued separately, never as a mirror of one file; when only some are accepted, the rest stay in the box with aria2's own reason); add HTTP, HTTPS, FTP, or Magnet links, or drop a `.torrent` file / download link (including a plain-text link) onto the popup; pause/resume, delete, one-click cleanup of **all** completed/removed records (failed ones are kept so they can be retried), aria2's failure reason shown inline for errored tasks, plus built-in RPC connection testing and authentication diagnostics.
- **Bulk Actions & Retry**: Pause or resume every task in one click; failed tasks can be re-queued from the popup (the retry button hides after one retry so a double-click cannot queue the file twice — the proxy retry reached through the task name honours the same guard) — optionally through a proxy chosen on the spot — keeping their original URI, filename and download directory; a failure that cannot be retried says why (a multi-file torrent only knows per-file web seeds, or aria2 reported no source link at all) instead of leaving a dead end with no button and no explanation. Every add path (single link, pasted list, dropped `.torrent`, retry) picks its own gid first, so a reply that is lost in transit is reconciled with aria2 instead of being reported as a failure and re-sent as a duplicate.
- **Privacy-First Minimal Permissions**: Host access is limited to `http` / `https`, the only protocols the extension ever fetches (the RPC endpoint and cookies). Domain cookie forwarding is disabled by default and dynamically requests the optional `cookies` permission only when enabled, revoking it when disabled. Zero ads and zero telemetry. When the configuration cannot be read, the popup refuses to act — like the background, and including the batch paste and `.torrent` drop paths — instead of falling back to `127.0.0.1:6800` and showing or mutating another aria2's queue; it also keeps retrying the read and reconnects on its own once storage recovers. The settings page saves only the fields it actually changed, so a stale tab cannot overwrite an endpoint or secret set elsewhere.

### Prerequisite
This extension functions strictly as a browser controller and requires a running local or remote `aria2c` instance with RPC enabled (default endpoint: `http://127.0.0.1:6800/jsonrpc`). If the RPC endpoint sits behind an HTTP Basic auth reverse proxy, credentials can be embedded in the URL (`http://user:password@host:6800/jsonrpc`); they are converted into an `Authorization` header automatically. Prefer HTTPS for remote hosts. Requires Chrome / Edge 109+ or Firefox 121+.

### Build & Release
- **GitHub Actions (Manual Trigger Only)**: Trigger via `Actions -> Build Aria2Extension -> Run workflow` to generate store-ready `Aria2-Download-Chromium.zip`, `Aria2-Download-Firefox.zip` (`manifest.json` at ZIP root), and `SHA256SUMS.txt`.
- **Local Build**: Requires Node.js >= 18 (zero `npm install` needed); run `node scripts/build.mjs`.
- **Local Test**: `npm test` (also dependency-free; it exits 0 only when all 8 suites pass). The build also validates, at packaging time: that every module export its importers bind actually exists (nested destructuring patterns included), that each icon is a **complete** PNG of its declared size (terminating IEND included, and the single-path `"default_icon"` form is accepted), that the CSP only uses values MV3 accepts, that no manifest reference escapes the package root, that every `web_accessible_resources` / `content_scripts` / `sandbox` / `declarative_net_request` entry points at a real file, that every relative reference in a page or stylesheet (unquoted and single-quoted attributes, `srcset`, `url()`, `@import`, `image-set()` and the `url=` of a `<meta http-equiv="refresh">` included) resolves and no remote subresource is pulled in (a protocol-relative `//host/...` counts as remote and is rejected; a `>` inside a quoted attribute or a media query no longer hides a tag; `<object data>` and `<video poster>` are covered; and `srcset` is split per the HTML candidate algorithm — a comma alone separates a descriptor but a comma inside a URL does not, so an inline `data:` icon or a name like `a,b.png` is not mistaken for a missing file), that `<base href>` does not point off-origin, and that each locale's placeholder **mapping** matches — not merely its key set. Comments, string literals, regex literals and the contents of raw-text elements (`<style>`, `<script>`, `<textarea>`, `<title>`) are not references, so commenting out markup, quoting old HTML inside a CSS comment, leaving a `t('...')` reminder or writing a `/['"]/` regex can no longer fail the build; a template literal's `${...}` holes are still validated as code, and nested templates or an `if (...) /regex/` no longer desync the tokenizer.

### License
Released under the [MIT License](LICENSE).
