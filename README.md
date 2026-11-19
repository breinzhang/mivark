# Mivark

Mivark 是面向 macOS 和 Windows 的本地 Markdown 桌面编辑器，也可以查看 JSON 和常见图片格式。

- **Markdown** 支持富文本编辑、阅读和源码模式。遇到无法保真编辑的语法时，可继续使用源码模式。默认手动保存，也可在设置中启用自动保存。应用写入前会检查磁盘上的文件是否已被修改。
- **JSON** 提供只读原文和可展开的解析树。
- **图片** 支持 PNG、JPEG、WebP、GIF、BMP 和 SVG，可缩放或适应窗口。
- **文件浏览** 支持拖放打开、多标签页以及文件夹浏览。应用处理本地文件时无需账号，也不会自动加载 Markdown 引用的远程资源。

## 安装

发布后，可从本仓库的 [GitHub Releases](../../releases) 下载对应架构的安装包。

| 平台 | 安装包 |
| --- | --- |
| macOS Apple Silicon 和 Intel | 对应架构的 `.dmg` |
| Windows x64 | `-setup.exe` |

发布仓库配置对应渠道后，也可通过 npm 安装预编译的 `mivark` 启动器，或通过 Homebrew Tap 安装 macOS 应用。也可按下文从源码构建。

## 从源码运行

准备 Node.js 22.12 或更高版本、稳定版 Rust，以及对应平台的 [Tauri 2 构建依赖](https://v2.tauri.app/start/prerequisites/)。

```sh
npm ci
npm run tauri dev
```

运行 `npm run tauri build` 生成本机安装包。构建结果位于 `src-tauri/target/release/bundle/`。

## 贡献与测试

欢迎通过 GitHub Issues 报告问题，或提交 Pull Request。报告问题时可附上 Mivark 版本、操作系统、复现步骤及可公开的最小样例。

```sh
npm run typecheck
npm run lint
npm run format:check
npm run test:unit
npm run test:integration
npm run test:launcher
cargo test --manifest-path src-tauri/Cargo.toml
```

Web 界面端到端测试使用 Playwright。首次运行前执行 `npm run fixtures:generate` 和 `npx playwright install chromium`，然后运行 `npm run test:e2e:web`。

## 发布

启用自动发布后，在 `main` 上推送版本升级提交，[Release 工作流](.github/workflows/release.yml) 会从同一提交构建 macOS Apple Silicon、macOS Intel 和 Windows x64，分发到 GitHub Releases、npm 和 Homebrew Tap。

运行 `npm run release:version -- X.Y.Z` 同步版本号。维护者可以在 GitHub Actions 手动运行 Release 并保持 `publish` 关闭，下载构建产物演练。

## 许可证

Mivark 采用 [Apache License 2.0](LICENSE)。随项目分发的第三方组件保留各自的许可证与版权声明，详见 [第三方声明](public/THIRD_PARTY_NOTICES.txt) 和 `vendor/`。
