# @YOUR_SCOPE/mivark-darwin-x64

Mivark 预编译桌面载荷(macOS x64)。由 `@YOUR_SCOPE/mivark` CLI 在安装后直接使用:

* payload/ 内容在发布流水线中注入(构建产物 + manifest.json 含 SHA-256);
* 本包不包含任何 install 脚本,不需要网络下载;
* 版本必须与根 CLI 包完全一致。
