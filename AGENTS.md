# Mivark engineering guidelines

- Maintain one canonical Markdown text state per document. Switching views without edits must preserve the original bytes.
- Disable rich editing when Milkdown cannot safely round-trip a document.
- Save only on explicit user action. Check the disk version token and use atomic replacement.
- Use the canonical text buffer for JSON editing. Parse JSON off the main thread and bound visual rendering.
- Treat Markdown, JSON, and SVG content as untrusted. Do not run embedded scripts or load remote resources automatically.
- Require explicit user authorization for file access and use the Rust command allowlist.
- Package native binaries for npm distribution so users can run the app without compiling Rust.
- Follow the validation commands in [README.md](README.md).
