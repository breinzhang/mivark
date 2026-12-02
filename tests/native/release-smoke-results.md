# 任务 07 原生发布验收记录

- 候选 SHA `e5b258e33e09f4373fff3ad19497eaa1273dc372`，版本 `0.1.5`，预览标识 `dev.example.mivark.release-smoke07`，npm scope `@mivark-preview`。
- 2026-12-02 在 Apple M5 Pro 上构建，macOS arm64 27.2.1（26B131），WKWebView 22625.2.8.11.9，Node 22.23.5，npm 10.9.9，Rust 1.99.1，Tauri 2.12.5，Wry 0.57.1。
- 包体和原始证据在本 worktree 的 `artifacts/native-release/e5b258e33e09f4373fff3ad19497eaa1273dc372/`。包名及六份 SHA-256 见 `distribution/github/SHA256SUMS.txt`，npm tarball 的 integrity 见 `distribution/npm/packages.json`。实际包体足供任务 08 复用。

## 构建和分发核对

| 目标 | 包体 | 实际验证 |
| --- | --- | --- |
| macOS arm64 | `Mivark-0.1.5-darwin-arm64.dmg`、`Mivark-0.1.5-darwin-arm64.zip` | 本机 release 构建。DMG 校验及挂载、与 ZIP 的 App 文件逐一比较、Mach-O 架构、严格签名验证均通过。App 为 ad-hoc 签名。Gatekeeper 评估拒绝，构建日志记录跳过公证。 |
| macOS x64 | `Mivark-0.1.5-darwin-x64.dmg`、`Mivark-0.1.5-darwin-x64.zip` | 同一 Mac 交叉构建，沿用同一次前端生产构建。执行与 arm64 相同的静态检查，结果相同，Mach-O 为 x86_64。本机无 Intel 运行支持，执行 `--version` 返回 `bad CPU type in executable`。 |
| Windows x64 | `Mivark-0.1.5-win32-x64-setup.exe`、`Mivark-0.1.5-win32-x64.exe` | 同一 Mac 交叉构建。NSIS 可解压，版本字段为 0.1.5，程序为 PE32+ x86-64，Setup 为 NSIS 的 PE32 启动器。两包无 Authenticode 证书表。Setup 内程序与便携版仅有 Tauri 的 3 字节标记差异，`windows-payload` 检查通过。 |
| npm 和 Homebrew | 四份 npm tarball、`mivark.rb` | 同版本 npm manifest、tarball integrity、平台约束和对应 Release payload SHA-256 全部通过。Cask 通过 Ruby 语法校验，实际加载 Homebrew Cask DSL 模拟 arm 和 Intel，分别读取对应本地 ZIP 并校验 SHA-256。Homebrew 安装及卸载待实机验证。 |

使用预览标识的配置 `{"identifier":"dev.example.mivark.release-smoke07"}`。arm64 执行 `npm run tauri build -- --ci --target aarch64-apple-darwin --bundles app,dmg --config outputs/release-config.json`。x64 换为 `x86_64-apple-darwin`，并额外传入 `--config '{"build":{"beforeBuildCommand":null}}'` 复用同一前端。两个目标均用 `APPLE_SIGNING_IDENTITY=-`，构建日志分别记录签名和公证结果。独立的 `stapler validate` 受本机构建工具的 Xcode 许可证状态阻碍。

Windows 执行 `npm run tauri build -- --ci --runner cargo-xwin --target x86_64-pc-windows-msvc --bundles nsis --config outputs/release-config.json --config '{"build":{"beforeBuildCommand":null},"bundle":{"useLocalToolsDir":true}}'`。工具为 cargo-xwin 0.24.2、LLVM 23.1.6、Rust LLD 23.1.1 和 NSIS 3.13，使用独立的工具目录。使用 LLVM 的资源编译器和 manifest 工具，`makensis` 通过包装脚本载入工作树内的 NSIS 数据目录。包体汇总用原 `scripts/package-npm.mjs`、`scripts/release-cask.mjs`，再运行 `node tests/native/release-smoke.mjs verify DISTRIBUTION 0.1.5 @mivark-preview`。

## Apple Silicon WKWebView 实测

| 场景 | 结果 |
| --- | --- |
| DMG 与 CLI | 从已校验的 DMG 将 App 复制到专用安装目录。直接执行 `--version`，再以 Unicode 文件路径启动，阅读区显示预期正文。npm 使用两个本地 tarball 和新缓存执行 `npm install --offline --ignore-scripts`，CLI 版本及帮助通过。GUI 由 npm ZIP 冷启，运行中用 CLI 传入另一份路径，并核对它进入原 PID。传入文件夹后出现同进程的第二个窗口。两个 npm 包卸载后 CLI 入口消失。 |
| 文件关联和原生选择 | 用 LaunchServices 的 `open -a APP` 模拟系统「打开方式」，Unicode Markdown 在运行中打开。通过应用菜单调起原生打开面板并选择 Unicode JSON，确认 Raw 中的样例正文。两个 DMG 的包内 Info.plist 均包含 Markdown、JSON、PDF 和图片的声明。 |
| 真实保存冲突 | 原生源码输入后用同一文件系统的原子替换制造外部改动。显式保存弹出磁盘比较，能看到两份内容。返回后本地缓冲仍在。使用原生保存面板另存，原文件保留外部版哈希，副本含本地编辑及原有 BOM、CRLF。 |
| 退出 | 有未保存内容时从原生菜单退出，取消后编辑仍在。再次退出并选择「保存全部并关闭」后，原进程退出且样例文件含预期编辑。 |
| 升级和卸载 | 在独立安装目录和独立 WKWebView 数据目录内，从本地构建的 0.1.4（`751d8802a67c1a3f93ec6caaedb5768b5c696376`，同预览标识）升级到候选。校验版本、深色设置、恢复打开文档和文件哈希。移除应用后原安装位置无 App，样例文件及应用数据仍在。 |
| 原生输入法 | Apple 简体拼音和日文罗马字输入法在源码和富文本中完成候选提交，落盘保存 BOM、CRLF。已在源码重开验证中文。完整的组合取消和失焦矩阵待复验。 |
| 原生拖放 | 真实的 AppKit 文件 URL 拖入通过，窗口打开 `拖放.md`。文件夹与文件混合拖入时，取消文件夹确认后队尾文件未打开，复现任务 10 的问题。 |
| 离线 | 应用进程在拒绝出站 IP 的沙箱中冷启，同一沙箱下用 `nc` 校验网络阻断。独立 PNG、SVG、PDF 和 Markdown ASCII 相对图片实际显示，PDF 正文等页面渲染完成后可见，SVG 脚本样例保持惰性。远程图片显示阻止提示。 |
| Unicode 相对图片 | **失败**。同目录 Unicode PNG、SVG 能独立打开，在 Markdown 中用字面 Unicode 相对路径引用时失败。显式百分号编码路径也失败，同目录的 ASCII 文件名对照组通过。见 `arm64-offline-離線.md.png` 和 `arm64-offline-controls.png`。 |

原生证据由目标进程的 macOS AX 树、指定窗口截图和样例字节构成。网络禁用只施加于专用应用启动环境。WKWebView 独立服务和整机彻底断网场景仍需在干净机复验。

## 自动检查与缺项

Node 22 下的 `npm ci`、类型检查、格式检查、生产构建通过，ESLint 为 0 错误、3 条既有警告。单元 177、集成 24、启动器 9、Rust 51 项通过。

状态为 `RELEASE_BLOCKED`。Windows WebView2、Intel WKWebView 及对应平台的干净机安装、升级、卸载、离线启动均待设备。Apple Silicon 已完成隔离目录的升级和卸载，干净机的隔离下载与系统正常安装待验证。发布签名、公证、SmartScreen 和公开渠道仍待发布验收。

## 任务 08 复用

直接从该候选的 `distribution/github/` 取包。macOS 用 `ditto -x -k ZIP DEST` 解包，以独立的 `HOME` 和 `CFFIXED_USER_HOME` 启动 `DEST/Mivark.app/Contents/MacOS/mivark`。Windows 使用同候选的便携 EXE 或 Setup，输出写入任务 08 的独立证据路径。
