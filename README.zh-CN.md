<p align="center">
  <img src="assets/brand/mivark-icon.png" alt="Mivark 图标" width="96" height="96" />
</p>

<h1 align="center">Mivark</h1>

<p align="center">
  面向 macOS 和 Windows 的本地优先桌面编辑器，支持 Markdown 富文本、JSON 表单、代码与配置文件语法高亮，以及 PDF 和图片查看。
</p>

<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-blue.svg" alt="License: Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows-lightgrey.svg" alt="Platform: macOS | Windows" />
  <img src="https://img.shields.io/badge/Built%20with-Tauri%202%20%2B%20React%20%2B%20Rust-orange.svg" alt="Built with Tauri 2, React, and Rust" />
</p>

---

## 核心特性

- **Markdown 编辑与发布**
  - Markdown 默认以 **阅读** 模式打开。可切换到 **富文本（所见即所得）**、**源码** 或 **分屏** 编辑同一份文档。
  - 内置 **保真往返守卫**：当文档包含富文本编辑器无法无损保留的语法时，守卫会禁用富文本编辑，保留原始文档内容。
  - 支持 GitHub Flavored Markdown（GFM）、Mermaid 图表和斜杠菜单（`/`）。
  - 已保存的 Markdown 可在富文本、源码或分屏使用 **插入相对路径图片**。选中的图片（最多 50 MiB）会复制到文档旁的 `assets/`，重名时自动加后缀。撤销会移除链接，图片副本仍可继续使用。移动文档时请同时移动 `assets/`。
  - 在工具栏打开 **Markdown 大纲**，可定位到阅读、源码或分屏两侧的标题。相对链接（如 `./guide.md#setup`）可打开另一份 Markdown 并定位到对应标题。超过 5 MiB 的分页预览不提供大纲。
  - 在 Markdown 工具栏选择 **打印 / 导出 PDF**，可预览当前文本（含未保存修改）。点击右下角的打印图标打开系统打印面板。macOS 下，点击 **保存为 PDF** 可用当前打印设置直接选择保存位置。本地图片沿用阅读模式的目录授权。超过 5 MiB 时的分页预览不提供打印。
- **JSON 编辑器**
  - 默认在 **原文** 模式打开，支持语法高亮和查找替换。切到 **表单** 可直接修改字段名、类型和值，也可增删字段或数组项。在 **原文** 模式格式化后，可用 **还原格式化** 恢复之前的排版。
  - 可从文件菜单、起始页或文件浏览器的文件夹右键菜单选择 **新建 JSON**。
  - 内容不超过 8 MiB 时，**原文**会标出首个语法错误，**表单**也可跳到原文中的同一位置。未完成的 JSON 仍可编辑和手动保存。
  - 表单在 Web Worker 中解析最多 8 MiB 的 JSON，并对大型分支分页。超过 32 MiB 的文件以分页预览打开。
- **代码、配置与日志**
  - 编辑 UTF-8 文本、日志、CSV/TSV，以及 YAML、TOML、INI、properties、XML、带注释的 JSON 等常见配置格式。支持 `.env.local`、`.gitignore`、`.editorconfig`、`.zshrc` 等隐藏文件，也可打开 `Dockerfile`、`README` 等无扩展名文件。
  - 支持 JavaScript、TypeScript、Python、Go、Rust、Java、C、C++、C#、Swift、Kotlin、Ruby、PHP、SQL 和 Shell 等语言的语法高亮，提供行号、撤销和查找替换。超过 8 MiB 的文件以分页只读方式预览。
- **图片查看器**
  - 支持 **PNG、JPEG、WebP、GIF、BMP、SVG**，提供缩放与适应窗口控制。
- **PDF 查看器（只读）**
  - 支持连续滚动、目录或缩略图导航和缩放，内置预览上限为 128 MiB。
  - 用工具栏或 **⌘/Ctrl+F** 跨页查找内嵌文字。目录或缩略图会跟随选中的匹配位置。选中文字后按 **⌘/Ctrl+C** 即可复制。纯扫描件需先通过 OCR 工具添加文字层。
- 可选的项目同步
  - 在设置中添加 AWS S3、Cloudflare R2、自定义 S3 兼容服务或 WebDAV。在设置中勾选根文件夹后立即开始双向同步。手动传输也需要先开启该根文件夹。可在父目录中设置排除规则以跳过子文件夹，在项目列表中预览文件。在状态栏查看覆盖记录和本地备份。
- **本地文件与工作区**
  - 在设置中实时切换 Mivark 浅色和深色、Catppuccin Latte、Frappé、Macchiato、Mocha，以及 Solarized Light、Nord 和 Dracula。
  - **默认手动保存。**可在设置中开启延时自动保存，适用于有文件路径、可编辑且无磁盘冲突的文件。写入前检查磁盘版本，并使用原子替换。
  - **另存为**的新文件创建操作会保留任何同名文件。覆盖已有目标需确认其当前版本。版本变化后会再次确认。如果同一窗口的另一个标签页已打开目标，请先关闭该标签页。
  - 覆盖前会在原子替换之前再次检查目标版本。外部进程仍可能在检查和替换之间写入。
  - 检测到**外部修改**后，无未保存修改的标签会自动重载。可编辑文件有未保存修改时会保留编辑内容和撤销历史。查看差异时，两侧同步滚动并高亮不同之处。**使用未保存内容**会先校验已查看的磁盘版本再覆盖保存。**使用外部修改**会重载磁盘版本。
  - 文件监听随标签页在重命名和另存为时迁移。不同窗口的标签页共享父目录监听，最后一个相关标签页关闭后释放该目录的监听。
  - 在 **设置 → 界面语言** 中切换简体中文、英语和日语。选择会保存并同步到已打开的窗口。
  - 按 **⌘/Ctrl+P** 可按文件名或相对路径搜索当前项目。用方向键和回车打开文件，按 Esc 取消。未打开项目时可搜索已打开的标签页和最近文件。点号开头的文件遵循隐藏文件设置。快速打开跳过隐藏目录和符号链接，达到扫描上限时会显示提示。
  - 支持多标签页、左侧文件夹浏览器、拖放打开文件、系统文件关联以及单实例窗口聚焦。
  - 切回 Mivark 窗口时，文件树会重新读取已展开的文件夹。选中项消失时，文件树会选中最近仍可见的上级文件夹，已打开文档仍留在标签页中。无法读取的文件夹会显示错误和**重试**按钮。
  - 可同时拖入文件和文件夹，也可通过命令行传入多个路径。Mivark 先处理文件夹选择，再按传入顺序在接收窗口打开文件。选择新窗口时，文件夹会在新窗口打开。取消某个文件夹或遇到无效项后，其余项目继续处理。
  - 正常关闭窗口或退出后，**Hot Exit** 会在下次启动时恢复未保存的文本修改，并检查当前磁盘版本。

## 安全与隐私

- 文件编辑默认可完全离线使用，无需 Mivark 账号，无遥测上报。同步默认关闭。启用后，同步功能只连接你配置的存储服务，并将同步范围内的文件直接上传到该服务。软件更新检查单独设置。
- **不信任内容隔离**：将 Markdown、JSON 和 SVG 均视为不可信输入，绝不执行内嵌脚本，也不会自动加载 Markdown 中引用的远程资源。
- **显式文件授权**：所有本地文件访问均经由 Tauri Rust 后端白名单与用户显式操作授权。

## 安装方式

### 1. GitHub Releases 直接下载（推荐）

前往 [GitHub Releases](../../releases) 下载对应系统的预编译安装包：

| 平台 | 安装包 |
| --- | --- |
| macOS（Apple 芯片 M1/M2/M3/M4） | `Mivark-<version>-darwin-arm64.dmg` |
| Windows（64 位 x64） | `Mivark-<version>-win32-x64-setup.exe`（安装版）或 `Mivark-<version>-win32-x64.exe`（便携版） |

每次发布均附带 `SHA256SUMS.txt`，可用于校验安装包完整性。
Intel Mac 可从 [Mivark v0.1.10](https://github.com/breinzhang/mivark/releases/tag/v0.1.10) 下载最后一个兼容版。

### 2. 通过 npm 安装

在 macOS Apple Silicon 或 Windows x64 上使用 **Node.js 20+**。Apple Silicon 请选择原生 arm64 Node.js。

```sh
npm install -g @breinzhang/mivark
mivark install-app
mivark /path/to/README.md
mivark /path/to/project
```

旧版 npm 用户先安装一次 `@breinzhang/mivark@latest`，再执行 `mivark install-app`。命令会复用已有桌面安装。首次安装时，macOS 会将应用放入 `~/Applications`，Windows 会启动 Setup 安装向导。CLI 与系统入口启动同一份应用。若系统缺少 WebView2，Windows Setup 可能联网下载它。

公开的 v0.1.10 CLI 仍启动自己的缓存副本或便携 EXE。从首个支持 `install-app` 的 CLI 版本起，重装 CLI 后仍会启动已安装的桌面应用，包括已通过应用内更新升级的版本。

桌面安装版默认从 npmmirror 检查更新，并可回退至 GitHub Releases。在「设置 → 软件更新」可手动检查、切换更新源或指定 HTTPS npm 镜像。应用会先验证更新签名，再允许安装。

### 3. 通过 Homebrew Cask 安装（macOS）

通过共享 Homebrew Tap（[`breinzhang/homebrew-apps`](https://github.com/breinzhang/homebrew-apps)）安装：

```sh
brew tap breinzhang/apps
brew install --cask breinzhang/apps/mivark
```

### 首次打开提示（无商业签名证书版本）

如果当前发布版本采用免费 ad-hoc 签名（未购买 Apple Developer ID 或 Windows 商业签名证书）：

- **macOS**：将 `Mivark.app` 拖入「应用程序」后首次打开若被系统拦截，请前往 **系统设置 → 隐私与安全性**，滑到底部点击 **仍要打开**。若新版 macOS 提示“已损坏，无法打开”，请在终端执行一次以下命令清除下载隔离属性即可正常打开：
  ```sh
  xattr -cr /Applications/Mivark.app
  ```
- **Windows**：若弹出 Windows SmartScreen 提示，点击 **更多信息 → 仍要运行** 即可。

## 从源码构建

### 环境要求

- **Node.js** `22.13+`（含 `npm`）
- **Rust** 稳定版工具链（`rustup`、`cargo`）
- 对应平台的 [Tauri 2 构建依赖](https://v2.tauri.app/start/prerequisites/)

### 本地开发运行

```sh
npm ci
npm run tauri dev
```

### 构建本机安装包

```sh
npm run tauri build
```

生成的安装包与应用程序位于 `src-tauri/target/release/bundle/`。

## 测试与质量验证

在本地运行完整检查：

```sh
npm run typecheck
npm run lint
npm run format:check
npm run test:unit
npm run test:integration
npm run test:launcher
cargo test --manifest-path src-tauri/Cargo.toml
```

### Web 端到端测试（Playwright）

在新检出的工作区使用 Node 22 安装依赖、生成测试样例，并运行 Chromium 功能回归。

```sh
npm ci
npm run fixtures:generate
npx playwright install chromium
npm run test:e2e:web
```

CI 在 macOS 和 Windows 上运行 Chromium。macOS 还运行 WebKit 重点套件，覆盖编辑器、主题、文件树、文档操作和 PDF。

```sh
npx playwright install webkit
npm run test:e2e:webkit
```

每次运行都在 `artifacts/playwright/` 下创建独立目录。用 `npx playwright show-report artifacts/playwright/<run>/html` 打开 HTML 报告，可查看失败用例、trace、截图和探针附件。`results.json` 记录项目、操作系统和 Node 版本。排查 CI 时，下载对应的 `web-e2e-*` 产物。设置 `MIVARK_CPU_PROFILE=1` 可以让 Chromium 大文档用例附上 CPU profile。

开发环境性能基准可在本地执行 `npm run test:e2e:benchmark`，或在 GitHub Actions 手动启动 **Web Benchmark**。基准与功能门禁独立运行，将 JSON 和 Markdown 测量结果附在自己的报告中。

## 技术栈

- **桌面容器与后端**：[Tauri 2](https://v2.tauri.app/)（Rust）
- **前端界面**：React 19、TypeScript、Vite、Zustand
- **编辑与查看组件**：Milkdown Crepe（所见即所得）、CodeMirror 6（源码与 JSON 原文）、`react-markdown` + `remark-gfm`（阅读渲染）、Mermaid、`@tanstack/react-virtual`（JSON 与 PDF）、DOMPurify

## 参与贡献

欢迎提交 Issue 反馈问题或发起 Pull Request！报告问题时请尽量附上：

- Mivark 版本号、操作系统及 CPU 架构
- 清晰的复现步骤
- 可公开的最小复现样例文件（如有）

提交 Pull Request 前请先运行[测试与质量验证](#测试与质量验证)中的命令。

## 许可证

Mivark 基于 [Apache License 2.0](LICENSE) 开源。

随项目分发的第三方组件保留各自的许可证与版权声明，详见 [第三方声明](public/THIRD_PARTY_NOTICES.txt) 与 `vendor/`。
