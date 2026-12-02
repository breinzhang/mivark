# 任务 05 桌面界面验收

2026-12-02，Mivark 0.1.5，分支 `handoff/05-verify-ui-batch`，基点 `1b8ed63c882944f397e54c973a43d82dd7d61c69`。九项按下表验证。补齐文末空段落重开和链接浮层 Space 激活时序，并让相关 E2E 用例等待应用的测试入口就绪。

## 逐项结果

| 项 | 验收结果 |
| --- | --- |
| 1 固定标签与滚动范围 | WKWebView 用两个固定标签和 13 个普通标签测量位置与 `scrollLeft`。仅普通区滚动，箭头会切换并露出活动标签，Markdown 源码与 JSON 原文的行号槽右边缘均与箭头区分隔线对齐。Playwright 验证两端边界、组内拖拽、跨组拖拽限制及起始页、预览标签行为。 |
| 2 阅读列表标记 | 在 WKWebView 的 16 px、32 px 实际窗口截图中核对圆点、数字、基线、换行后的悬挂缩进、嵌套和任务框。数字可见地从 12 到 13、从 999 到 1000，计算样式和默认字号放大行为通过。 |
| 3 设置主题下拉 | WKWebView 核对九项均由色卡、名称组成，选项无边框，面板与触发器等宽。名称、色卡及行空白选中，方向键更新当前项，Esc 关闭下拉、焦点回到触发器，设置继续打开。Playwright WebKit 复测点击与键盘事件。 |
| 4 状态栏主题下拉 | WKWebView 和实际 640 × 450 原生窗口截图确认面板在状态栏上方且未越界。两处入口共享主题，刷新保留，两个独立 WKWebView 窗口即时同步。Playwright WebKit 另覆盖 320 CSS px 视口。 |
| 5 下划线与引用 | WKWebView 检查按钮顺序与分隔线，实际修改富文本、切换至源码及阅读，并保存带 UTF-8 BOM、CRLF 的文件后关闭重开。下划线序列化为 `<u>…</u>`。带属性的原始 HTML 和脚本保持惰性。Chromium、WebKit 回归覆盖两种格式的撤销和引用解除。额外 WebKit 探针将既有行内公式从 `a^2 + b^2` 编辑为 `z^3`，源码验证结果。 |
| 6 链接浮层 | WKWebView 检查面板圆角、阴影、图标和可聚焦按钮，验证编辑、移除和打开操作调用的 IPC URL。Playwright 核对鼠标编辑、Enter 编辑和确认，以及 Space 松开时移除。 |
| 7 四、五级标题 | WKWebView 输入 `/h4`、`/h5` 后验证生成 `h4`、`h5` 和四、五个井号。额外 WebKit 探针通过段落按钮执行同两项命令。 |
| 8 富文本空段落 | Chromium、WebKit 回归用 Enter 产生正文中间和文末空段落，随后重开、编辑和切换视图。阅读显示空白，源码保留占位符，`Shift+Enter` 产生行内硬换行，内联 HTML 和围栏代码内的 `<br />` 保持原义。WKWebView 用带 BOM、CRLF 的真实文件验证往返、无 dirty 和磁盘字节原样。 |
| 9 删除线 | WKWebView 逐一切换九个主题，普通、粗体及链接组合的文字色和贯穿线色均等于当前主题的 `--fg-muted`。Chromium、WebKit 回归复核。 |

## 验证环境与命令

macOS arm64 27.2.1（26B131），系统 WebKit 22625.2.8.11.9，Tauri 2.12.5，Wry 0.57.1，Node 22.23.5，Playwright 1.64.1。

| 命令 | 结果 |
| --- | --- |
| `npm ci`、`npm run fixtures:generate`、`npx playwright install chromium webkit` | 通过 |
| `npm run typecheck`、`npm run format:check`、`npm run build` | 通过 |
| `npm run lint` | 0 错误，3 条既有 TanStack Virtual 警告 |
| `npm run test:unit`、`npm run test:integration`、`npm run test:launcher` | 分别通过 177、24、9 项 |
| `cargo test --locked --manifest-path src-tauri/Cargo.toml` | 51 项通过 |
| `npm run test:e2e:web -- --config=outputs/task05-playwright.config.ts --workers=3` | Chromium 全量，126 项通过 |
| `npx playwright test --config=outputs/task05-playwright.config.ts --browser=webkit --workers=3 tests/e2e/{explorer,theme,typora-wysiwyg,milkdown-roundtrip,smoke}.spec.ts` | WebKit 定向，61 项通过 |
| `cargo build --locked --manifest-path src-tauri/Cargo.toml`、`node outputs/task05-native/run.mjs` 及其 `--physical` 模式 | 独立 Tauri 调试进程，九项 DOM、真实文件、两个原生窗口及实际窗口截图验证通过 |

浏览器临时配置沿用仓库配置，将开发服务和 `baseURL` 改到 `localhost:16405`，并设 `reuseExistingServer: false`。原生命令通过 `TAURI_CONFIG` 设独立标识、工作树内的数据目录及 `127.0.0.1:17505` 开发服务。临时探针向本机 WKWebView 发送 DOM 操作和读取状态，文件读写走真实 Tauri IPC。前台窗口用 macOS 原生接口调整尺寸和截图。

## 复验范围

桌面壳中的系统级鼠标和键盘输入未验证到位，同一交互由 Playwright 的浏览器输入覆盖。链接打开检查到受控 IPC 调用，系统默认浏览器实际启动未复验。Windows WebView2、Intel macOS 和安装包验收留待目标平台。
