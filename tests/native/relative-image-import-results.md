# 第 17 项原生与自动化验证

2026-12-03，本地环境为 macOS arm64 27.2.1（26B131）、WKWebView 22625.2.8.11.9、Node 22.23.5、Rust 1.99.1。

- 任务 07 的 `tests/native/release-smoke-results.md` 记录了 WKWebView 的失败基线。ASCII 通过，同目录 Unicode PNG/SVG 独立打开成功，Markdown 内字面及百分号编码引用失败。
- 运行 `npm run typecheck`、`npm run lint`、`npm run format:check`、`npm run test:unit`、`npm run test:integration`、`npm run test:launcher`。单元测试 187 项、集成测试 26 项、启动器测试 9 项通过。
- 运行 `cargo test --locked --manifest-path src-tauri/Cargo.toml`，65 项通过。真实文件测试覆盖字面 Unicode 和百分号路径、一次解码、编码越界、未授权路径、位置变更、伪装图片、大小限制、`assets/` 符号链接及同名并发。并发用例核对三个文件的内容和原 Markdown 字节。
- 在专用端口 17417 运行 Chromium 和 WebKit 的 Playwright 套件，237 项通过。新增用例覆盖源码和富文本插入、撤销重做、分屏及阅读显示、选择取消与复制失败后的文本状态。浏览器测试通过模拟的 IPC 传输图片，真实授权和文件写入由 Rust 测试覆盖。
- 构建并验证了专用标识的 macOS arm64 `Mivark.app`。Tauri 用户状态在任务临时目录，WKWebView 使用内存数据存储。应用进程在出站 IP 被禁的沙箱内启动，日志确认打开专用 Unicode 文件。桌面工具未能捕获候选窗口有效画面，也未能驱动系统文件选择器。本次原生记录不确认现有图片像素、新导入或显式保存后重开。

## macOS 原生复验步骤

1. 使用独立应用标识、`app.appDirectoriesOverride` 和启用了 `incognito` 的主窗口构建。运行 `APPLE_SIGNING_IDENTITY=- npm run tauri build -- --ci --bundles app --config ISOLATED_CONFIG`，把 `CARGO_TARGET_DIR` 指向专用目录。
2. 在该应用进程的离线环境打开 CRLF Markdown。文档引用同目录 ASCII PNG、字面 Unicode PNG、百分号编码 Unicode PNG 和字面 Unicode SVG。核对阅读、分屏预览和富文本中的实际图像，以及源码中的原链接。
3. 在源码、分屏和富文本中通过工具栏选择位于其他临时目录的图片，使用包含 Unicode、空格、括号、`%` 和 `#` 的文件名。验证取消、重复选择、撤销及重做。核对 Markdown 显式保存前磁盘字节、资产副本和重名后缀。
4. 显式保存并退出。核对所有换行均为 CRLF，以离线进程重开，确认显示新旧图片。将 Markdown 与资产一并移动到新目录，确认相对链接仍能使用。单独移动 Markdown 时，新目录需有相应资产。

Windows WebView2、Intel WKWebView 和系统选择器的原生验证待补。
