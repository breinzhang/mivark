# Markdown 打印与 PDF 原生复验

在 macOS 的 WKWebView 和 Windows 的 WebView2 各运行一次。使用独立应用标识、数据目录和测试项目。如果通过 Vite 启动，给该实例配置独立端口。

1. 在测试项目中创建带 UTF-8 BOM 和 CRLF 的 `打印样本.md`。内容可参照 [浏览器打印用例](../e2e/markdown-print.spec.ts) 中的 `report`。使用可跨页的表格、带超长行的长代码块、Mermaid 图、几段 CJK 文本和一张放在 `assets/` 下的 PNG。再加一个远程图片引用。
2. 记录 Markdown 的 SHA‑256。macOS 使用 `shasum -a 256 打印样本.md`，Windows PowerShell 使用 `Get-FileHash -Algorithm SHA256 打印样本.md`。断网后启动应用并打开测试项目。
3. 进入源码模式，输入一段能辨认的文字并保留未保存状态。点工具栏的 **打印 / 导出 PDF**。确认预览包含新文字、本地 PNG 和 Mermaid，远程图片显示阻止提示。
4. 打开 **打印 / 保存为 PDF…**，取消系统面板，再关闭应用预览。确认源码模式、未保存标记和刚输入的文字正常，SHA‑256 和打印前记录的值一致。按 **⌘/Ctrl+P** 应打开快速打开。
5. 再打开系统面板。macOS 从 **PDF** 菜单选 **存储为 PDF**，Windows 从打印目的地选择 **另存为 PDF** 或系统可用的 PDF 打印机。将 PDF 写入测试项目，打开 PDF 检查页数、跨页的表格行、末行代码、CJK、图和图片。再次核对输入文字、未保存标记与源文件 SHA‑256。


Chromium 会在后续页重复长表格的表头。本次 macOS 的 WKWebView 输出中，表头出现在表格首页，数据行继续跨页。复验时应逐页检查数据有无截断。[WebKit issue 17205](https://bugs.webkit.org/show_bug.cgi?id=17205)
