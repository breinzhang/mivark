# npm 安装版应用内更新实施记录

工作区基线为 `b36f5206a043bc5cc42cd48f45f038c99d1ba07d`，本次验证使用该提交上的工作区改动。版本校验输出 `0.1.10`。解析公开 `v0.1.10` macOS 包的 Info.plist 确认正式标识为 `io.github.breinzhang.mivark`，解包同版 Windows Setup 的内嵌 NSIS 记录确认原 manufacturer 为 `github`，原卸载键为 `Software\Microsoft\Windows\CurrentVersion\Uninstall\Mivark`。

| 阶段 | 实施和验收状态 |
| --- | --- |
| 1 发布目标和身份 | 发布映射驱动矩阵、npm、更新清单和制品校验。新制品覆盖 macOS arm64 和 Windows x64。保留现网标识和 manufacturer，锁定 NSIS 当前用户安装，预览使用独立 App、publisher、scope、更新源和公钥。为 Intel 用户保留 v0.1.10 历史下载。Apple Silicon 原生构建和制品契约已验证。 |
| 2 安装与交接 | npm CLI 增加 install-app 和迁移、冲突、签名、安装识别。macOS 在隔离目录用实际 tarball 实测安装、复用、运行中冲突和参数透传。CLI 与 LaunchServices 指向同一 App 和 PID。Windows 的 Setup、注册表和便携判断已实现，真实执行待 Windows x64。 |
| 3 签名与补发 | 最终制品名绑定 Tauri 签名，离线门禁检查文件名和版本。将五个 tarball、GitHub 资产、Cask、说明和版本来源冻结到 GitHub Actions 临时制品，再按 GitHub、npm、Cask 顺序发布。补发校验源 run、SHA、清单和资产，原制品缺失或过期时用更高版本发布。通过签名、改包、错源 run、制品过期、草稿缺文件、npm 半途失败、缺 tag 和更高 tag 的本地测试。GitHub 与 OIDC 的实际补发待发布环境。 |
| 4 Rust 更新引擎 | 默认 npmmirror，支持 npm 官方源、自定义 HTTPS 镜像和固定 GitHub。统一限流、SRI、归档和签名验证，包含自动确认缓存、手动回退、取消代次及安装前保存确认。通过真实签名夹具、localhost HTTPS、配置迁移、缓存失效及取消测试。 |
| 5 设置和多窗口状态 | Rust 配置持久化、窗口广播和过时快照丢弃已经接入设置页。Chromium 和 WebKit 验证自动开关、镜像校验、手动回退、非安装渠道、下载状态和安装确认。集成测试验证准备阶段窗口锁定、保存失败和重试。 |
| 6 真机与上线 | 完成 Apple Silicon 单版的安装、文件参数及系统入口演练。两个连续预览版本实际应用内升级、真实多窗口重启恢复、旧版和正式渠道验收仍待。 |

## 已执行的验证

- `mise exec node@22 -- npm run typecheck`、`lint`、`format:check` 和 `build` 通过。ESLint 在现有 TanStack Virtual 使用处报告三个警告。
- `mise exec node@22 -- npm run test:unit` 233 项，`test:integration` 64 项，`test:launcher` 19 项通过。
- `cargo test --offline --locked --manifest-path src-tauri/Cargo.toml` 81 项通过。`cargo clippy --offline --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`、`cargo fmt --check` 和 `git diff --check` 通过。
- `mise exec node@22 -- npx playwright test tests/e2e/updater.spec.ts tests/e2e/theme.spec.ts tests/e2e/manual-feedback.spec.ts --project=chromium --project=webkit --grep 'update|mirror|settings|preferences'` 20 项通过。
- `go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.10 .github/workflows/release.yml` 和两个发布 Shell 脚本的 `bash -n` 检查通过。
- Apple Silicon 上用隔离预览配置生成 App、DMG 和更新 tarball。DMG 的本地重试用 `CI=true npm run tauri -- bundle --target aarch64-apple-darwin --bundles app,dmg --config PREVIEW_CONFIG` 跳过 Finder 布局步骤。使用锁定的 Tauri CLI 为最终命名制品签名，再执行 `node scripts/release-distribution.mjs assemble`、`verify`、`ruby -c` 和 `node tests/native/release-smoke.mjs verify`。组装使用真实 macOS App 和用于离线契约验证的已签名 Windows 夹具。冻结清单 SHA-256 为 `9a94e49e1150dae9e774bdb96d236b1fa5694a0821d0562de4e75e55ded95292`。
- 在隔离 HOME 从 CLI 和 macOS 平台 tarball 运行 `npm install --offline --ignore-scripts`。两次 `mivark install-app` 都返回同一份 v0.1.10 App，通过 `codesign --verify --deep --strict`。`mivark -- install-app` 将绝对文件路径传给已安装进程，`open -a` 使用同一 PID。在另一空 HOME 迁移时，CLI 检出运行中的同身份 App 并保留目标安装位置。
- `cargo check --locked --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc` 在本机的 `ring` C 编译阶段缺少 MSVC SDK 的 `assert.h`。Windows 原生编译与运行待 Windows runner。

## 待原生和发布环境验证

1. 使用 Windows x64 runner 构建真实 Setup 和便携 EXE，核对最终 EXE 的签名证书和便携标记。演练改名旧 EXE、向导自启、并发 CLI、离线启动、取消、自定义 NSIS 路径和 HKCU/HKLM。核对两平台预览 App 和正式 App 的系统入口隔离，并复查 Windows 生产 ProgID。
2. 使用两个连续预览版本、受信任的 HTTPS registry、自定义镜像和独立预览 GitHub Release，完成两平台的真实安装与应用内升级。覆盖 macOS DMG 和 App Translocation、两个窗口的实际重启恢复，以及从公开 v0.1.10 CLI 的缓存或便携模式迁移。升级后重装首个能识别桌面安装的 CLI，核对仍启动新版 App。
3. 用 `4651553` 的旧 updater 逻辑构建隔离旧 DMG 和 Setup，实际升至新签名版本。正式公开后，用真实生产 `v0.1.10` 二进制复验。Intel 实机验证旧下载和 Cask 架构约束。
4. 准备 npm Trusted Publisher 及两包首次 2FA 上架。正式升版、推送触发发版、生产凭据和外部发布待后续指令。在线验证 GitHub 草稿、Actions 临时制品补发、npmjs/npmmirror 的实际响应及 Homebrew Tap。

## 评审修复复验

| 项目 | 验证结果 |
| --- | --- |
| 1 Windows 最终签名 | 工作流在复制后用同一证书的 thumbprint 显式签便携 EXE，验收 Setup 和便携 EXE 的 Authenticode 状态和签名证书，再核对便携 marker。工作流静态检查通过，真实签名待 Windows runner。 |
| 2 Windows 预览关联 | 预览生成的 Windows Tauri 配置使用空文件关联列表，正式版继承关联。Launcher 测试验证配置差异，真实注册表 ProgID 待 Windows runner。 |
| 3 Hot Exit | 集成测试阻塞旧 revision 的写盘，并在更新准备前产生 debounce 输入。准备时拒绝手动保存、自动保存和另存为，结算旧写入后才持久化最新内容并发送 ACK。旧 Hot Exit 记录在文档仍 dirty 时保留。Rust 测试覆盖副窗口 ACK、过期 ACK、重复 ACK 和非参与窗口。真实重启恢复待双平台演练。 |
| 4 生产密钥 | 从公开安装 ZIP 提取的 Minisign 公钥通过同版公开更新包离线验签。构建、组装及发布和重放均匹配固定指纹，预览拒绝同一 Ed25519 密钥及变更 key ID 后的变体。 |
| 5 GitHub latest | 模拟 API 认证故障、连接失败、异常响应、404 后无法枚举、可确认为首发、更高 latest 和公开后读回旧 latest。覆盖草稿资产及正式已公开制品读回。 |
| 6 Cask 冻结字节 | 在没有当前模板的目录模拟补发。校验冻结 Cask 的版本、URL、SHA-256 和对应公开资产，验证上传与读回的原始字节，拒绝回拨更高 Cask。 |
| 7 Windows 迁移 | 公开 v0.1.10 便携 EXE 的 PE 版本资源显示 `ProductName=Mivark`、`CompanyName=github`、`ProductVersion=0.1.10`。Launcher 模拟改名进程、Setup 自启、完成后冲突复查及两个方向的启动锁。真实 CIM、向导、注册表交接和断网启动待 Windows runner。 |
| 8 检查结果 | 识别 npm 已宣告新版本但元数据、下载或验签失败，GitHub 无可用新版时保留失败原因。镜像没有更新且 GitHub 不可达时为未确认。Rust 覆盖结果判定，集成覆盖保持 Ready 时显示检查失败。 |
| 9 冷启动偏好 | 主窗口完成旧偏好迁移前禁用写入和检查。次窗口等到真实配置广播才开放。集成覆盖初始化失败可重试、保留旧 `autoUpdate=false`。 |
| 10 安装请求身份 | UI 发送展示版本与候选 ID，Rust 在准备前检查，并保留安装锁与准备后复核。Rust 和浏览器回归覆盖同版本但不同 ID 的旧请求。 |

### 公开制品与密钥复现

从 [v0.1.10 Release](https://github.com/breinzhang/mivark/releases/tag/v0.1.10) 下载 [Apple Silicon 安装 ZIP](https://github.com/breinzhang/mivark/releases/download/v0.1.10/Mivark-0.1.10-darwin-arm64.zip)、[更新包](https://github.com/breinzhang/mivark/releases/download/v0.1.10/Mivark-0.1.10-darwin-arm64.app.tar.gz)及[签名](https://github.com/breinzhang/mivark/releases/download/v0.1.10/Mivark-0.1.10-darwin-arm64.app.tar.gz.sig)。与 GitHub API 返回的资产 SHA-256 比较，三项分别匹配 `bb3d3f7c95618e9a3f37af66b0746d27bd708782779f24714b48b60564d304eb`、`cf0d8bf2b21143c55dae29177ba7ccda5d52c68b85835575beca8acbe047aee6`、`b84a9a7e2179fcf0d22cdf756721c308168e8923d7b14a1626a0500224468d64`。在 [Windows 便携 EXE](https://github.com/breinzhang/mivark/releases/download/v0.1.10/Mivark-0.1.10-win32-x64.exe) 中交叉核对到相同的公钥，EXE 的 SHA-256 为 `c21ead4ba791ef1c6c297ecf29b5085a1f3eb10ba086efe884ad2fd9d6f89eee`。

解压 ZIP 后，在含 `Mivark.app` 的目录运行以下代码，分别输出 42 字节 Minisign packet 和其中 32 字节 Ed25519 公钥的 SHA-256。用提取的 `embeddedKey` 调用 `verifyReleaseSignature` 验证同版公开更新包，版本使用 `0.1.10`，签名内的文件名使用 `Mivark.app.tar.gz`。

```js
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const binary = readFileSync('Mivark.app/Contents/MacOS/mivark').toString('latin1');
const [embeddedKey] = binary.match(/dW50cnVzdGVkIGNvbW1lbnQ6[A-Za-z0-9+/=]{40,250}/g);
const [, packet] = Buffer.from(embeddedKey, 'base64').toString('utf8').split('\n');
const key = Buffer.from(packet, 'base64');
for (const bytes of [key, key.subarray(10)]) {
  console.log(createHash('sha256').update(bytes).digest('hex'));
}
```

本次提取的指纹分别是 `ff3de4c540c622bec9e9c1aa7e589d892af45e117f87bde6b14dabece58c1205` 和 `9dd56f2b44bf1206c58fc32ac0a5a653ad4724c9c6dc7cba51de3188de0f67e3`。

### 本次实际执行

- `mise exec node@22 -- npm run test:launcher` 22 项，`test:integration` 67 项，`test:unit` 233 项通过。
- `cargo test --offline --locked --manifest-path src-tauri/Cargo.toml` 84 项通过。相同 manifest 的 `cargo clippy --offline --locked --all-targets -- -D warnings` 与 `cargo fmt --check` 通过。
- `mise exec node@22 -- npx playwright test tests/e2e/updater.spec.ts tests/e2e/theme.spec.ts tests/e2e/manual-feedback.spec.ts --project=chromium --project=webkit --grep 'update|mirror|settings|preferences'` 22 项通过。
- `mise exec node@22 -- npm run typecheck`、`lint`、`format:check`，工作区和暂存区的 `git diff --check`，`go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.10 .github/workflows/release.yml` 及两个发布脚本的 `bash -n` 通过。ESLint 仍有三条现有的 TanStack Virtual 警告。
- `mise exec node@22 -- npm run build` 通过，Vite 报告大 chunk 和重复静态导入的拆包提示。
- `cargo check --offline --locked --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc` 在本机再次停于 `ring` C 编译阶段，MSVC SDK 的 `assert.h` 缺失。
