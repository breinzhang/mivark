<p align="center">
  <img src="assets/brand/mivark-icon.png" alt="Mivark icon" width="96" height="96" />
</p>

<h1 align="center">Mivark</h1>

<p align="center">
  A local-first desktop Markdown and JSON editor with PDF and image viewing for macOS and Windows.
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

- **Markdown Editing (Three Modes)**
  - Markdown opens in **Reader**. Switch to **Rich (WYSIWYG)**, **Source**, or **Split** to edit the same document.
  - Built-in **round-trip fidelity guard**: when a document contains syntax that rich editing cannot safely preserve, the round-trip guard blocks rich editing so your original bytes are preserved.
  - Supports GitHub Flavored Markdown (GFM), Mermaid diagrams, and slash commands.
  - In Rich, Source, or Split, use **Insert relative image** to copy a selected image up to 50 MiB into the saved Markdown file’s `assets/` folder. The editor adds a relative reference and gives duplicate filenames a suffix. Undo removes the link and leaves the copy available. Keep Markdown and `assets/` together when moving them.
  - Use **Markdown Outline** in the toolbar to jump to headings in Reader, Rich, Source, or both panes of Split. Relative links such as `./guide.md#setup` can open another Markdown file at a heading. Paged previews above 5 MiB have no outline.
  - Use **Print / Export PDF** in the Markdown toolbar to preview the current text, including unsaved edits. In the print dialog, pick a printer or **Save as PDF**. Local images use the same folder access rules as Reader. Print is unavailable in the paged preview for files above 5 MiB.
  - Switch themes live in Settings. Choose Mivark Light or Dark, one of the four Catppuccin variants, Solarized Light, Nord, or Dracula.
  - **Manual saving is the default.** In Settings, you can enable delayed auto-save for named, editable Markdown files without a disk conflict. Writes check the disk version and replace files atomically. JSON uses manual save.
  - **Save As** creates a file without replacing an existing name. To replace a destination, confirm its current version. If that version changes, Mivark asks again. Close any other tab in the same window that has the destination open before saving to it.
  - Replacement checks the destination again just before the atomic rename. An independent process can still write between the check and rename.
  - Clean tabs reload automatically after **external changes**. Markdown and JSON tabs keep unsaved edits and undo history while you compare the two versions, save a copy, or discard your edits. Overwriting requires the disk version shown in the comparison to still be current. After a normal window close, Hot Exit reopens unsaved tabs and checks their disk versions.
  - File watches follow open tabs across renames and Save As. Open tabs share their parent directory watches across windows. The last tab using a directory releases its watch.
- **JSON Editor**
  - JSON opens in **Raw** with syntax highlighting, find, and replace. Switch to **Form** to edit field names, types, and values inline or add and remove fields and array items. In **Raw**, **Restore Formatting** recovers the original layout after formatting.
  - Choose **New JSON** from the File menu, start page, or a folder’s context menu in the explorer.
  - For JSON up to 8 MiB, **Raw** marks the first syntax error and **Form** can jump to the same location in **Raw**. You can still edit and explicitly save incomplete JSON.
  - Form mode parses up to 8 MiB in a Web Worker and pages large branches. Files larger than 32 MiB open in a paged preview.
- **Image Viewer**
  - View **PNG, JPEG, WebP, GIF, BMP, and SVG** files with zoom and fit-to-window controls.
- **PDF Viewer (Read-Only)**
  - Read local PDFs up to 128 MiB with continuous scrolling, outline or thumbnail navigation, and zoom. Enter a page number to jump directly to it.
  - Use the toolbar or **⌘/Ctrl+F** to find embedded text across pages. Select text on a page and use **⌘/Ctrl+C** to copy it. Image-only scans require a text layer from an OCR tool for these features.
- **Desktop Workflow**
  - Choose Simplified Chinese, English, or Japanese under **Settings → Language**. Your choice is saved and applied across open windows.
  - Press **⌘/Ctrl+P** to find a file by name or relative path in the current project. Use the arrow keys and Enter to open it. With no project open, the same shortcut searches open tabs and recent files. Esc closes the panel. Project scanning skips dotfiles and symbolic links and indicates when its limits are reached.
  - Multi-tab workspace, folder explorer, and **Projects** on the start page for frequently used folders. The app bundles Geist and Geist Mono for offline use.
  - Click **Refresh** in the explorer or return to the Mivark window to reload expanded folders. If the selected item disappears, the tree selects its nearest visible parent and keeps open documents in their tabs. Unreadable folders show an error with **Retry**.
  - Drop files and folders together, or pass several paths to the CLI. Mivark handles folder choices first, then opens the files in input order in the receiving window. Choosing a new window opens the folder there. Cancelling a folder or encountering an invalid item lets the rest of the batch continue.
  - **Crash recovery** keeps local checkpoints of edited Markdown and JSON tabs, including untitled tabs. The status bar shows the latest checkpoint and opens the recovery list. Recover or discard individual drafts after restart. If the source changed or disappeared, use the disk comparison to decide how to proceed. Recovery leaves source files untouched until you explicitly save.
  - Drafts are stored as plain UTF-8 in the app data directory. The limit is 32 MiB per draft, 32 drafts, and 128 MiB total. If a checkpoint fails, the last successful copy remains available. Turn off automatic checkpoints in Settings. Existing drafts stay available for recovery or removal.

## Security & Privacy

- **100% local-first**: works completely offline with no account or telemetry.
- **Untrusted content isolation**: Markdown, JSON, and SVG files are treated as untrusted — embedded scripts are never executed and remote resources referenced in Markdown are never loaded automatically.
- **Explicit file access**: filesystem operations are scoped through Tauri's Rust backend allowlist and explicit user actions.

## Installation

### 1. GitHub Releases (Recommended)

Download the prebuilt installer for your platform from [GitHub Releases](../../releases):

| Platform | Package |
| --- | --- |
| macOS (Apple Silicon — M1/M2/M3/M4) | `Mivark-<version>-darwin-arm64.dmg` |
| macOS (Intel) | `Mivark-<version>-darwin-x64.dmg` |
| Windows (x64) | `Mivark-<version>-win32-x64-setup.exe` (installer) or `Mivark-<version>-win32-x64.exe` (portable) |

Every release includes `SHA256SUMS.txt` for verifying download integrity.

### 2. npm CLI Launcher (macOS & Windows, Offline-Ready)

If published to npm under a maintainer scope, you can install the precompiled desktop launcher globally (requires **Node.js 20+**; no Rust compilation and no runtime downloads from GitHub):

```sh
npm install -g @breinzhang/mivark
mivark --version
mivark /path/to/README.md
mivark /path/to/project
```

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

### Native Crash-Recovery Smoke Test (macOS)

From a logged-in desktop session, run `node tests/native/draft-recovery.mjs` after `npm ci`. It builds a debug app with a unique identifier, uses temporary files and an isolated home directory, and sends `SIGKILL` only to the app processes it starts.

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

## Release Automation

When automated publishing is enabled on `main`, pushing a version-bump commit triggers [.github/workflows/release.yml](.github/workflows/release.yml) to build macOS Apple Silicon, macOS Intel, and Windows x64 from the same commit and distribute them to GitHub Releases, npm, and Homebrew Tap.

- Sync versions across npm, Cargo, and Tauri configs with:
  ```sh
  npm run release:version -- X.Y.Z
  ```
- Maintainers can run the **Release** workflow manually via `workflow_dispatch` with `publish` unchecked to test cross-platform builds and download the `distribution` artifact without publishing.
- Apple Developer ID signing/notarization and Windows Authenticode signing are both optional: leave their secrets unset for ad-hoc / unsigned builds, or configure them to enable signed releases.

## Contributing

Issues and Pull Requests are welcome! When reporting a bug, please include:

- Mivark version and operating system (including CPU architecture)
- Clear reproduction steps
- A minimal, non-sensitive sample file if applicable

Please run the [Testing & Validation](#testing--validation) checks before submitting a Pull Request.

## License

Mivark is licensed under the [Apache License 2.0](LICENSE).

Bundled third-party components retain their respective licenses and copyright notices; see [THIRD_PARTY_NOTICES.txt](public/THIRD_PARTY_NOTICES.txt) and `vendor/`.
