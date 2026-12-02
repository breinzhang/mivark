# 第 08 项补验收 · Reader Worker 与重复开关内存

2026-12-03 在 Apple M5 Pro、48 GiB RAM、macOS arm64 27.2.1（26B131）、WKWebView 22625.2.8.11.9、Node 22.23.5 上完成。内存使用任务 07 的 Mivark 0.1.5 候选 `e5b258e33e09f4373fff3ad19497eaa1273dc372`，ZIP SHA-256 为 `51e4ba6c3f04681c4dfaf68ad1c53fa7d5a06a92401073914a9422d1cc60d22f`。Markdown 复测使用同机独立 release，源码提交 `9156ec86d9260657fafe34e499d7d2aa15c8c6ca`。

## Reader Worker

加强后的 Chromium 和 WebKit 定向用例均复现原始故障。Worker 的错误事件指向 Vite 预打包的 `remark-parse` chunk，其中 `decode-named-character-reference/index.dom.js` 在模块加载时调用 `document.createElement('i')`。旧生产 Reader Worker bundle 也包含该调用，故先前优化构建走同步回退时也能显示正文。已保存该构建的实测数据。

Vite 现为共享依赖启用 `worker` 导出条件，默认浏览器条件继续参与解析。对应包使用其字符表入口。用例监听实际 Worker 消息和错误，要求收到包含尾部标题的语法树，校验命名实体、GFM 表格、下划线、远程图片拦截和源码切换。修正后 Chromium 和 WebKit 的开发 smoke 各 14 项通过，日志未再出现 Worker 的 `document` 错误。两个浏览器也分别对生产 bundle 启动 Worker、投递含命名实体的 Markdown，并验证返回的完整语法树。

## arm64 release 的 Markdown 对照

下表使用原候选与修正后 Mivark 0.1.5 release 的同一批夹具和端点。原候选每项 30 次，修正构建为阶段性样本。修正构建使用 `dev.example.mivark.performance08`，Mach-O SHA-256 为 `5a0a979e7e6bbcd0a80d064837210c3870caaf2a05b5e0dffa4ba2583cfe0789`。 [修正构建读数](9156ec86d9260657fafe34e499d7d2aa15c8c6ca-darwin-arm64.ndjson) · [超时记录](9156ec86d9260657fafe34e499d7d2aa15c8c6ca-darwin-arm64-attempts.ndjson)

| 场景 | 候选 median ms | 候选 p95 ms | 修正 median ms | 修正观测 p95 ms | 预算 ms | 修正 n |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 100 KiB 源码 | 193.0 | 206.0 | 174.4 | 309.8 | ≤ 800 | 24 |
| 100 KiB 富文本 | 364.6 | 390.0 | 342.6 | 489.6 | ≤ 800 | 24 |
| 1 MiB 可进富文本样本打开源码 | 1,427.8 | 1,457.7 | 84.3 | 121.3 | ≤ 1,500 | 24 |
| 1 MiB 密集样本打开源码 | 1,502.9 | 1,520.1 | 83.3 | 104.6 | ≤ 1,500 | 23 |
| 1 MiB 点击富文本模式到可编辑 | 1,877.5 | 1,962.5 | 1,794.3 | 1,889.1 | ≤ 2,500 | 24 |
| 1 MiB 从打开文件到富文本可编辑 | 3,262.0 | 3,367.6 | 1,877.2 | 1,961.4 | — | 24 |
| 1 MiB 密集样本请求富文本后手动切换源码 | 1,899.1 | 1,948.1 | 89.3 | 109.4 | — | 23 |

沿用原预算。第 24 轮等待关闭 `near.md` 标签时超时。重试时 macOS 屏幕已锁定，前台为 `loginwindow`。本轮保存 142 条已完成计时和两条超时记录。表中的修正 p95 为阶段性结果，每项 30 次和 Reader 首个标题场景待解锁补测。已测的 23 次密集样本均触发富文本结构保护。

## 候选重复开关内存

每组启动独立候选进程，保留 30 个空闲样本和 20 次开关样本。各组均通过候选 CLI 转发，同一文件每轮关闭后等待 350 ms。每组最后一次关闭后约 2、7、17 秒再次采样。JSON 表单组等待 Worker 首行，JSON 原文组停在 CodeMirror，图片组等待 BMP 的无障碍图像节点。表中单位为 MiB，原始数据逐点保留 RSS 和 footprint。

| 单项循环 | App 空闲 footprint median | 关闭后首五轮 median | 关闭后末五轮 median | 末次关闭约 17 秒后 |
| --- | ---: | ---: | ---: | ---: |
| 8 MiB JSON，打开表单并展开 | 32.9 | 83.9 | 217.2 | 234.8 |
| 8 MiB JSON，仅原文 | 32.5 | 83.9 | 217.1 | 234.7 |
| 1600 × 1200 BMP | 32.7 | 67.0 | 232.6 | 254.5 |

JSON 原文和表单的主进程增长幅度接近，原文模式足以复现。图片独立开关也复现。检查了 JSON 表单的 Worker 终止路径和关闭标签时的资产注册释放路径。本轮证据能定位到操作和进程，分配归因仍待分析。20 次循环的趋稳要求未通过。原生 Long Tasks、JSON 滚动 DOM 行数、JS live heap、跨版本空闲内存回归和 Windows WebView2 实机仍待验证。

[JSON 表单原始读数](e5b258e33e09f4373fff3ad19497eaa1273dc372-darwin-arm64-memory-json.ndjson) · [JSON 原文原始读数](e5b258e33e09f4373fff3ad19497eaa1273dc372-darwin-arm64-memory-json-raw.ndjson) · [BMP 原始读数](e5b258e33e09f4373fff3ad19497eaa1273dc372-darwin-arm64-memory-image.ndjson)

## 复现命令与检查

使用[原报告](e5b258e33e09f4373fff3ad19497eaa1273dc372-darwin-arm64.md)中的候选解包、夹具生成、探针编译和独立 arm64 release 构建命令。探针第三个参数指定独立应用数据目录。内存三个子场景每组开关 20 次，参数 `30` 控制空闲基线取样次数。

```sh
for suite in memory-json memory-image memory-json-raw; do
  "$scratch/probe" "$scratch/Mivark.app" "$scratch/fixtures" "$scratch/followup-home" 30 "$suite" \
    > "$scratch/$suite.ndjson" || break
  node tests/native/performance/summarize.mjs "$scratch/$suite.ndjson"
done
for suite in markdown reader; do
  "$scratch/probe" "$optimized" "$scratch/fixtures" "$scratch/fixed-home" 30 "$suite" \
    > "$scratch/fixed-$suite.ndjson" || break
done
```

隔离端口上的开发 smoke 使用 `playwright test smoke.spec.ts --project=chromium --project=webkit --workers=2`。生产检查从 `vite preview` 获取 `dist/assets/reader.worker-*.js`，启动真实 Worker，投递 `# Release &copy; &CounterClockwiseContourIntegral;` 并校验 heading 的文本节点为 `Release © ∳`。类型和格式检查、177 项单元测试、本地 arm64 release 构建和签名校验通过。ESLint 为 0 错误、3 条既有 TanStack Virtual 警告。
