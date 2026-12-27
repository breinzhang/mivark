<p align="center">
  <img src="assets/brand/mivark-icon.png" alt="Mivark icon" width="96" height="96" />
</p>

<h1 align="center">Mivark</h1>

<p align="center">
  A local-first desktop editor for macOS and Windows with rich Markdown, JSON forms, syntax-highlighted code and configuration, and PDF and image viewing.
</p>

<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-blue.svg" alt="License: Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows-lightgrey.svg" alt="Platform: macOS | Windows" />
  <img src="https://img.shields.io/badge/Built%20with-Tauri%202%20%2B%20React%20%2B%20Rust-orange.svg" alt="Built with Tauri 2, React, and Rust" />
</p>

---

## Features

- **Markdown Editing and Publishing**
  - Markdown opens in **Reader**. Switch to **Rich (WYSIWYG)**, **Source**, or **Split** to edit the same document.
  - Built-in **round-trip fidelity guard**: when a document contains syntax that rich editing cannot safely preserve, the round-trip guard blocks rich editing so your original bytes are preserved.
  - Supports GitHub Flavored Markdown (GFM), Mermaid diagrams, and slash commands.
  - In Rich, Source, or Split, use **Insert relative image** to copy a selected image up to 50 MiB into the saved Markdown file’s `assets/` folder. The editor adds a relative reference and gives duplicate filenames a suffix. Undo removes the link and leaves the copy available. Keep Markdown and `assets/` together when moving them.
  - Use **Markdown Outline** in the toolbar to jump to headings in Reader, Source, or both panes of Split. Relative links such as `./guide.md#setup` can open another Markdown file at a heading. Paged previews above 5 MiB have no outline.
  - Use **Print / Export PDF** in the Markdown toolbar to preview the current text, including unsaved edits. The print icon in the lower right opens the system print dialog. On macOS, **Save as PDF** opens a save dialog using the selected print settings. Local images use the same folder access rules as Reader. Print is unavailable in the paged preview for files above 5 MiB.
- **JSON Editor**
  - JSON opens in **Raw** with syntax highlighting, find, and replace. Switch to **Form** to edit field names, types, and values inline or add and remove fields and array items. In **Raw**, **Restore Formatting** recovers the original layout after formatting.
  - Choose **New JSON** from the File menu, start page, or a folder’s context menu in the explorer.
  - For JSON up to 8 MiB, **Raw** marks the first syntax error and **Form** can jump to the same location in **Raw**. You can still edit and explicitly save incomplete JSON.
  - Form mode parses up to 8 MiB in a Web Worker and pages large branches. Files larger than 32 MiB open in a paged preview.
- **Code, Configuration, and Logs**
  - Edit UTF-8 text, logs, CSV/TSV, and common configuration formats including YAML, TOML, INI, properties, XML, and JSON with comments. Open dotfiles such as `.env.local`, `.gitignore`, `.editorconfig`, and `.zshrc`, or extensionless files such as `Dockerfile` and `README`.
  - Syntax highlighting covers JavaScript, TypeScript, Python, Go, Rust, Java, C, C++, C#, Swift, Kotlin, Ruby, PHP, SQL, shell scripts, and more. The editor includes line numbers, undo, and find and replace. Files larger than 8 MiB open in a paged, read-only preview.
- **Image Viewer**
  - View **PNG, JPEG, WebP, GIF, BMP, and SVG** files with zoom and fit-to-window controls.
- **PDF Viewer (Read-Only)**
  - Read local PDFs up to 128 MiB with continuous scrolling, outline or thumbnail navigation, and zoom.
  - Use the toolbar or **⌘/Ctrl+F** to find embedded text across pages. The outline or thumbnails follow the selected match. Select text on a page and use **⌘/Ctrl+C** to copy it. Image-only scans require a text layer from an OCR tool for these features.
- **Optional project sync**
  - Add AWS S3, Cloudflare R2, a custom S3-compatible service, or WebDAV in Settings. Select root folders in Settings to start two-way sync. Manual transfers also require an enabled root. Use its exclusion rules to skip subfolders. Preview files in Projects. Review overwrites and local backups in the status bar.
- **Local Files and Workspaces**
  - Switch themes live in Settings. Choose Mivark Light or Dark, one of the four Catppuccin variants, Solarized Light, Nord, or Dracula.
  - **Manual saving is the default.** In Settings, you can enable delayed auto-save for named, editable files without a disk conflict. Writes check the disk version and replace files atomically.
  - **Save As** creates a file without replacing an existing name. To replace a destination, confirm its current version. If that version changes, Mivark asks again. Close any other tab in the same window that has the destination open before saving to it.
  - Replacement checks the destination again just before the atomic rename. An independent process can still write between the check and rename.
  - Clean tabs reload automatically after **external changes**. Editable tabs keep unsaved edits and undo history while you review the versions. The two panes scroll together and highlight differences. **Use Unsaved Content** saves over the reviewed disk version if it is still current. **Use External Changes** reloads the disk version.
  - File watches follow open tabs across renames and Save As. Open tabs share their parent directory watches across windows. The last tab using a directory releases its watch.
  - Choose Simplified Chinese, English, or Japanese under **Settings → Language**. Your choice is saved and applied across open windows.
  - Press **⌘/Ctrl+P** to find a file by name or relative path in the current project. Use the arrow keys and Enter to open it. With no project open, the same shortcut searches open tabs and recent files. Esc closes the panel. Quick Open follows the hidden-file setting for dotfiles and skips hidden directories and symbolic links. It shows a notice if the scan reaches its limits.
  - Multi-tab workspace, folder explorer, and **Projects** on the start page for frequently used folders. The app bundles Geist and Geist Mono for offline use.
  - Expanded folders reload when you return to the Mivark window. If the selected item disappears, the tree selects its nearest visible parent and keeps open documents in their tabs. Unreadable folders show an error with **Retry**.
  - Drop files and folders together, or pass several paths to the CLI. Mivark handles folder choices first, then opens the files in input order in the receiving window. Choosing a new window opens the folder there. Cancelling a folder or encountering an invalid item lets the rest of the batch continue.
  - **Hot Exit** restores unsaved text edits and checks the disk versions the next time the app opens after a normal window close or quit.

## Security & Privacy

- File editing works fully offline by default. No Mivark account or telemetry is required. Sync is off by default and connects directly to the storage service you configure. Files selected for sync are uploaded there. Software update checks are configured separately.
- **Untrusted content isolation**: Markdown, JSON, and SVG files are treated as untrusted — embedded scripts are never executed and remote resources referenced in Markdown are never loaded automatically.
- **Explicit file access**: filesystem operations are scoped through Tauri's Rust backend allowlist and explicit user actions.

## Installation

### 1. GitHub Releases (Recommended)

Download the prebuilt installer for your platform from [GitHub Releases](../../releases):

| Platform | Package |
| --- | --- |
| macOS (Apple Silicon — M1/M2/M3/M4) | `Mivark-<version>-darwin-arm64.dmg` |
| Windows (x64) | `Mivark-<version>-win32-x64-setup.exe` (installer) or `Mivark-<version>-win32-x64.exe` (portable) |

Every release includes `SHA256SUMS.txt` for verifying download integrity.
For Intel Macs, download the final compatible build from [Mivark v0.1.10](https://github.com/breinzhang/mivark/releases/tag/v0.1.10).

### 2. Install with npm

Use **Node.js 20+** on macOS Apple Silicon or Windows x64. On Apple Silicon, use a native arm64 Node.js installation.

```sh
npm install -g @breinzhang/mivark
mivark install-app
mivark /path/to/README.md
mivark /path/to/project
```

Existing npm users can install `@breinzhang/mivark@latest` once and run `mivark install-app`. The command reuses an existing installation. For a new installation it places the app in `~/Applications` on macOS or opens Windows Setup. The CLI and the system app entry open the same installed copy. Windows Setup may download WebView2 if it is missing.

The public v0.1.10 CLI still launches its own cache or portable executable. Reinstalling a CLI release that supports `install-app` continues to launch the installed desktop app, even after that app has updated.

Installed copies check npmmirror by default and fall back to GitHub Releases. Under **Settings → Software updates**, you can check manually, change the source, or enter an HTTPS npm mirror URL. Updates are verified before installation.

### 3. Homebrew Cask (macOS)

Install via the shared Homebrew Tap ([`breinzhang/homebrew-apps`](https://github.com/breinzhang/homebrew-apps)):

```sh
brew tap breinzhang/apps
brew install --cask breinzhang/apps/mivark
```

### First-Launch Notice (Unsigned / Ad-hoc Builds)

If a release is distributed without a paid Apple Developer ID or Windows Authenticode certificate:

- **macOS**: After dragging `Mivark.app` into `/Applications`, if macOS blocks the first launch, open **System Settings → Privacy & Security**, scroll down to Security, and click **Open Anyway**. If newer macOS versions report that the app "is damaged and can't be opened", clear the quarantine attribute once in Terminal:
  ```sh
  xattr -cr /Applications/Mivark.app
  ```
- **Windows**: If Windows SmartScreen appears, click **More info → Run anyway**.

## Build from Source

### Prerequisites

- **Node.js** `22.13+` (with `npm`)
- **Rust** stable toolchain (`rustup`, `cargo`)
- Platform-specific [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/)

### Development

```sh
npm ci
npm run tauri dev
```

### Production Bundle

```sh
npm run tauri build
```

Generated installers and application bundles are written to `src-tauri/target/release/bundle/`.

## Testing & Validation

Run the full verification suite locally:

```sh
npm run typecheck
npm run lint
npm run format:check
npm run test:unit
npm run test:integration
npm run test:launcher
cargo test --manifest-path src-tauri/Cargo.toml
```

### Web End-to-End Tests (Playwright)

In a fresh checkout, use Node 22 to install dependencies, generate fixtures, and run the Chromium regression suite.

```sh
npm ci
npm run fixtures:generate
npx playwright install chromium
npm run test:e2e:web
```

CI runs Chromium on macOS and Windows. The macOS job also runs the focused WebKit suite for the editor, theme, file tree, document workflows, and PDF.

```sh
npx playwright install webkit
npm run test:e2e:webkit
```

Each invocation writes to its own directory under `artifacts/playwright/`. Open the HTML report with `npx playwright show-report artifacts/playwright/<run>/html` to find failed tests, traces, screenshots, and probe attachments. `results.json` includes the project, OS, and Node version. Download the matching `web-e2e-*` artifact to inspect a CI run. Set `MIVARK_CPU_PROFILE=1` to include a CPU profile in the Chromium large-Markdown test.

Run the development-shell benchmark with `npm run test:e2e:benchmark` or manually dispatch **Web Benchmark** in GitHub Actions. The benchmark attaches JSON and Markdown measurements to its own report and runs separately from the functional checks.

## Tech Stack

- **Desktop Shell & Backend**: [Tauri 2](https://v2.tauri.app/) (Rust)
- **Frontend**: React 19, TypeScript, Vite, Zustand
- **Editors & Viewers**: Milkdown Crepe (WYSIWYG), CodeMirror 6 (Source & JSON Raw), `react-markdown` + `remark-gfm` (Reader), Mermaid, `@tanstack/react-virtual` (JSON & PDF), DOMPurify

## Contributing

Issues and Pull Requests are welcome! When reporting a bug, please include:

- Mivark version and operating system (including CPU architecture)
- Clear reproduction steps
- A minimal, non-sensitive sample file if applicable

Please run the [Testing & Validation](#testing--validation) checks before submitting a Pull Request.

## License

Mivark is licensed under the [Apache License 2.0](LICENSE).

Bundled third-party components retain their respective licenses and copyright notices; see [THIRD_PARTY_NOTICES.txt](public/THIRD_PARTY_NOTICES.txt) and `vendor/`.
