# Updater protocol test fixtures

The Minisign public key and signatures were generated with the lockfile's Tauri CLI 2.12.4 for version `9.8.7`. The signed test payloads are `Mivark darwin-arm64 fixture\n` and `Mivark win32-x64 fixture\n`, using the canonical release filenames.

The localhost TLS certificate and its intentionally public test key are used only by the loopback tests. Those tests add the test CA to their own HTTP client.
