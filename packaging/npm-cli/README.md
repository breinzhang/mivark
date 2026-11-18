# mivark(npm CLI)

启动预编译 Mivark 桌面应用的命令行工具。**不包含 Rust 编译,不做任何网络下载**;应用二进制由同版本的 npm 平台包(`@YOUR_SCOPE/mivark-<platform>-<arch>`)提供。

> **命名提示**:`@YOUR_SCOPE` 是待确认占位符。若 unscoped `mivark` 包名经人工核验可用且获批准,本包与三个平台包将统一改为 `mivark` / `mivark-darwin-arm64` 等,CLI 命令名保持 `mivark` 不变。

## 用法

```bash
npm install -g @YOUR_SCOPE/mivark
mivark --version
mivark /path/to/README.md
```

- `--version` / `--help` 不启动 GUI。
- 文件参数会启动(或聚焦已运行的)Mivark 并打开对应文件。
- macOS 首次运行校验 ZIP SHA-256，解包到 `~/Library/Application Support/Mivark/npm/<version>-<arch>-<payload-sha>/Mivark.app`；每次启动复验缓存内容和 `codesign --verify --deep --strict`，损坏时从本地包重建。无需联网。
- 并发首次启动通过目录锁串行处理；暂存目录与缓存同盘，验证完成才切换目录，失败尝试恢复旧缓存。
- 锁等待超时会报告具体路径。只有确认其他启动器均已退出后，才删除该锁目录重试；旧版缓存不会自动删除。
- 不再支持 `MIVARK_SKIP_CODESIGN_CHECK`。本地开发可使用 adhoc 签名的构建；正式发布仍需 Developer ID/公证。
- macOS 等待 `open` 返回，失败以非零退出码报告。Windows 等待进程创建成功后分离；这不代表 GUI/WebView2 已就绪。
- 支持 `--ignore-scripts` 安装；`--omit=optional` 可能导致平台包缺失，CLI 会给出修复指引。
- 相对路径按调用目录解析；以 `-` 开头的文件名放在 `--` 后；未知选项报错，不静默忽略。
