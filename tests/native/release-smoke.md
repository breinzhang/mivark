# Mivark 原生发布验收

在 Apple Silicon、Intel Mac 和 Windows x64 的桌面会话各跑一次。安装测试使用一次性用户或可还原的虚拟机快照。关闭该测试用户下的 Mivark，选用空的测试目录、独立 npm 缓存和专用样例。使用 Node 22，从同一完整候选 SHA 构建三种架构，记录实际使用的应用标识。升级基线与候选必须使用同一个标识。

## 构建与包体

1. 在每台构建机确认 `git rev-parse HEAD`、`git status --short`、`node --version`、`rustc --version`、`node scripts/release-version.mjs`，保留输出。用 `npm ci` 安装锁定依赖。
2. 从候选 SHA 用本地构建或 Release 工作流生成预发布包。工作流的触发条件以仓库配置为准。记录候选 SHA、实际应用标识、每个包的完整文件名与 SHA-256、构建机和目标架构。下列 Tauri 命令对应三种目标。使用任务专用标识时，另加 `--config release-config.json`。
   - macOS arm64：`APPLE_SIGNING_IDENTITY=- npm run tauri build -- --ci --target aarch64-apple-darwin --bundles app,dmg`。
   - macOS x64：`APPLE_SIGNING_IDENTITY=- npm run tauri build -- --ci --target x86_64-apple-darwin --bundles app,dmg`。
   - Windows x64：`npm run tauri build -- --ci --target x86_64-pc-windows-msvc --bundles nsis`。
3. 按 [Release 工作流](../../.github/workflows/release.yml) 的文件名收集两个 DMG、对应的 App ZIP、Setup 和便携 EXE。DMG 与 ZIP 分别解包后，用 `diff -r` 比较 App，分别跑 `codesign --verify --deep --strict`，记录 `codesign -dv --verbose=4`、`file Mivark.app/Contents/MacOS/mivark`、`spctl -a -t execute -vv Mivark.app`。实际要求公证时，另外记录 `xcrun stapler validate Mivark.app`。Windows 用 `Get-AuthenticodeSignature` 记录 Setup 和便携 EXE 的签名，另记录两个包的文件版本。使用 Setup 安装后用 `Get-FileHash -Algorithm SHA256` 记录安装目录的 `mivark.exe` 和便携 EXE。在未签名的预发布包上运行 `node tests/native/release-smoke.mjs windows-payload INSTALLED_EXE PORTABLE_EXE`，验证两者逐字节一致或仅有 Tauri 的安装器标记差异。交叉构建时可用 `7zz x -so Mivark-<version>-win32-x64-setup.exe mivark.exe` 提取包内 EXE 进行同一比较。
4. 从同一候选 checkout 运行以下命令。GitHub 路径遵循工作流中 `distribution/github` 的布局。命令使用预览 npm scope，将 `GITHUB_REPOSITORY` 换成实际仓库名。

   ```sh
   NPM_SCOPE=@mivark-preview node scripts/package-npm.mjs distribution/github distribution/npm
   GITHUB_REPOSITORY=breinzhang/mivark node scripts/release-cask.mjs distribution/github distribution/mivark.rb
   ruby -c distribution/mivark.rb
   node tests/native/release-smoke.mjs verify distribution "$(node scripts/release-version.mjs)" @mivark-preview
   ```

   `distribution/github/SHA256SUMS.txt` 由工作流生成，本地可在该目录用 `shasum -a 256 -- Mivark-*` 生成。校验命令核对三平台 Release 校验和、四个 npm tarball 的 integrity 及版本、npm payload 字节、两种 Cask 架构的 URL 和 SHA-256。Homebrew 运行验收可在一次性测试机把 Cask 的两个 URL 改成各自本地候选 ZIP 的 `file://` URI，保留版本和 SHA-256。将 Cask 放入测试专用 tap 的 `Casks/mivark.rb`，执行 `brew install --cask TEST_OWNER/TEST_TAP/mivark` 和 `brew uninstall --cask TEST_OWNER/TEST_TAP/mivark`。记录用到的架构和安装后 App 的 Mach-O 类型。

## 干净安装、升级和卸载

1. macOS 记录 `sw_vers`、`uname -m` 和 `/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' /System/Library/Frameworks/WebKit.framework/Resources/Info.plist`。Windows 记录 `Get-ComputerInfo -Property WindowsProductName,WindowsVersion,OsBuildNumber,OsArchitecture`。窗口启动后用 `Get-Process msedgewebview2` 取得该测试 App 的 WebView2 子进程，其 `.Path` 的 `(Get-Item PATH).VersionInfo.ProductVersion` 为实际运行时版本。
2. 在干净测试用户中，从对应 DMG 拖到 Applications，或用 Setup 的默认模式安装。正常启动并记录 Gatekeeper 或 SmartScreen 的实际结果。记录安装位置和应用可见的版本。先保留网络可用，另在测试虚拟机禁用网络后冷启动，并运行离线场景。Windows 安装场景分别记录 WebView2 已安装和缺失时的结果。
3. 卸载候选并还原干净快照。安装较旧版本，用它打开样例并改一个应用设置，退出后检查磁盘样例哈希。macOS 用候选 DMG 的 App 替换安装目录中的旧 App。Windows 在同一安装范围和目录运行候选 Setup。启动候选，确认显示候选版本、原设置和最近打开文件保留、样例哈希未变，并再跑一次打开与保存。
4. 从 Applications 移除本次安装的 App，或从 Windows 设置的「已安装的应用」卸载。检查原路径、快捷方式和打开方式条目，记录安装器所保留的设置与样例。完成测试后删除此轮的专用样例资料与测试用户或快照。
5. 在每个目标架构上用同一版本的 CLI 和对应平台 tarball 本地离线安装。使用新建的 `--prefix` 和 `--cache` 目录，显式传入两个 tarball 路径。例如 macOS arm64：

   ```sh
   npm install --offline --ignore-scripts --no-audit --no-fund \
     --prefix "$run/npm" --cache "$run/npm-cache" \
     distribution/npm/mivark-preview-mivark-0.1.5.tgz \
     distribution/npm/mivark-preview-mivark-darwin-arm64-0.1.5.tgz
   "$run/npm/node_modules/.bin/mivark" --version
   "$run/npm/node_modules/.bin/mivark" "$run/fixtures/文書 日本語/入口.md"
   ```

   Windows 使用 `mivark.cmd`，Intel 与 Windows 安装各自的 `darwin-x64` 或 `win32-x64` tarball。记录冷启动、缓存重开、第二次传入 Unicode 文件和传入文件夹时的窗口行为。退出后用同一个 `--prefix` 卸载两个包。macOS 的 launcher 解包位置在测试用户的 `~/Library/Application Support/Mivark/npm`。

## 桌面场景

在专用 checkout 中用 `mkdir -p artifacts/native-release` 和 `run="$(mktemp -d "$PWD/artifacts/native-release/run.XXXXXX")"` 选一个新的测试目录，再用 `node tests/native/release-smoke.mjs fixture "$run/fixtures"` 建立一份新样例。Windows 可用 `$run = Join-Path $PWD ("artifacts/native-release/run-" + [guid]::NewGuid())` 和 `node tests/native/release-smoke.mjs fixture "$run/fixtures"`。每项操作用包体里的实际应用，保留目标窗口截图以及相关文件哈希。

| 场景 | 操作与通过条件 |
| --- | --- |
| CLI、关联、文件选择 | 从 CLI 传入 `入口.md` 并看到正文。窗口已打开时，再传入文件夹。用 Finder 或 Explorer 的「打开方式」打开 `関連.markdown` 到 Mivark。用应用的「打开文件」从系统对话框选中 `選択.json`，确认 Raw 中有 `"selected":true`。核对 Markdown、JSON、PDF 和图片的注册声明。 |
| 原生拖放 | 先从 Finder 或 Explorer 拖入单个 `拖放.md`，确认该文件和正文出现。再拖入一个文件夹和文件，记录确认、取消及后续文件的去向。 |
| 保存冲突与退出 | 打开 `冲突.md`，切到源码输入 `local-smoke`，从另一终端用同目录临时文件原子替换它，写入 UTF-8 BOM、`external-smoke` 与 CRLF。显式保存应显示本地缓冲和磁盘版，取消或返回后两份内容均可取回。再另存为，核对副本与外部版哈希。编辑一个文档后退出，先取消、确认编辑还在，再保存并退出，最后重开核对字节。另测显式放弃后磁盘哈希保留。 |
| IME | 在源码和富文本内分别用系统拼音候选提交「中文」，用日文输入法候选提交「日本語」。组合期间移动焦点和取消一次，再完成提交。保存、重开各检查一遍，确认字符数、保存提示及 BOM、CRLF。记录真实输入法名与系统版本。 |
| 离线本地资源 | 断网后冷启候选，打开 `離線.md`、`controls.md`、`図.png`、`図.svg`、`資料.pdf` 和 `図形.pdf`。确认 Markdown 内的 ASCII、Unicode 和百分号编码相对图片、单独图片视图、PDF 正文和矢量图均可见。SVG 仍显示图形和文字。Markdown 远程图应保持阻止状态。 |

记录每项为通过、失败或受阻，保留命令、进程和系统版本、哈希、截图及未完成项。见[任务 07 的实际结果](release-smoke-results.md)。按候选 SHA 划分包体与证据，例如 `artifacts/native-release/<sha>/distribution/` 和 `artifacts/native-release/<sha>/evidence/`。
