import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

/**
 * TODO 09-01: reproducible benchmark harness.
 * IMPORTANT: numbers are measured in headless Chromium against the Vite DEV
 * server. They are NOT WKWebView/WebView2 release-build numbers and do not
 * constitute a PASS/FAIL verdict on the 05-QUALITY budget (that verdict is
 * NOT_RUN until measured on release desktop builds).
 */

const percentiles = (arr: number[]) => {
  const sorted = [...arr].sort((a, b) => a - b);
  const p = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  return { median: p(0.5), p95: p(0.95), n: sorted.length };
};

test.setTimeout(240000);

test('benchmark: dev-shell open/parse/expand timings', async ({ page }) => {
  const md100k = (
    '# Bench\n\n' + 'Paragraph **bold** text [link](https://example.com) `code`.\n\n'
  ).repeat(1800);
  // ~950 KiB (source-mode scenario) and ~300 KiB (WYSIWYG scenario: the full
  // guard round-trip on ~900 KiB takes tens of seconds in dev — recorded as a
  // known large-document cost, see artifacts/benchmarks report).
  const md1m =
    '# Bench\n\n' +
    'Paragraph **bold** text [link](https://example.com) `code`.\n\n- list item\n- another\n\n'.repeat(
      10400,
    );
  const md300k =
    '# Bench\n\n' +
    `${'Paragraph **bold** text and a short inline code sample. '.repeat(18)}\n\n`.repeat(300);
  // ~7.5 MiB: under the 8 MiB visual-mode threshold (over-threshold is tested
  // in smoke.spec with the disable path).
  const json8m = JSON.stringify({
    rows: Array.from({ length: 160000 }, (_, i) => ({ i, pad: 'x'.repeat(20) })),
  });

  await installMockIpc(page, {
    files: {
      '/b/small.md': { kind: 'markdown', text: md100k },
      '/b/big.md': { kind: 'markdown', text: md1m },
      '/b/medium.md': { kind: 'markdown', text: md300k },
      '/b/data.json': { kind: 'json', text: json8m },
    },
  });

  const openAndTime = async (path: string, mode: 'source' | 'wysiwyg') => {
    const t0 = Date.now();
    await page.goto('/');
    await page.waitForFunction(() => !!(window as unknown as Record<string, unknown>).__mivark);
    await page.evaluate((p) => {
      const hook = (
        window as unknown as { __mivark: { openPaths: (p: string[]) => Promise<void> } }
      ).__mivark;
      void hook.openPaths([p]);
    }, path);
    if (mode === 'source') {
      await page.getByTestId('mode-source').click();
      await page.waitForSelector('.cm-content');
    } else {
      await page.getByTestId('mode-wysiwyg').click();
      await page.waitForSelector('.ProseMirror');
    }
    return Date.now() - t0;
  };

  const cold: number[] = [];
  for (let i = 0; i < 10; i++) {
    const t0 = Date.now();
    await page.goto('/');
    await page.waitForFunction(() => !!(window as unknown as Record<string, unknown>).__mivark);
    cold.push(Date.now() - t0);
  }

  const open100: number[] = [];
  for (let i = 0; i < 10; i++) open100.push(await openAndTime('/b/small.md', 'source'));
  const open1m: number[] = [];
  for (let i = 0; i < 10; i++) open1m.push(await openAndTime('/b/big.md', 'source'));
  const wys1m: number[] = [];
  for (let i = 0; i < 5; i++) wys1m.push(await openAndTime('/b/medium.md', 'wysiwyg'));

  const jsonRaw: number[] = [];
  const jsonVisual: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    await page.goto('/');
    await page.waitForFunction(() => !!(window as unknown as Record<string, unknown>).__mivark);
    await page.evaluate(() => {
      const hook = (
        window as unknown as { __mivark: { openPaths: (p: string[]) => Promise<void> } }
      ).__mivark;
      void hook.openPaths(['/b/data.json']);
    });
    await page.waitForSelector('.cm-content');
    jsonRaw.push(Date.now() - t0);

    const t1 = Date.now();
    await page.getByTestId('json-mode-visual').click();
    await page.waitForSelector('[data-testid="json-visual"]');
    await page.getByRole('button', { name: '展开 rows', exact: true }).click();
    await page.getByRole('button', { name: '展开 [0]', exact: true }).waitFor();
    jsonVisual.push(Date.now() - t1);
  }

  const results = {
    shellColdDev: percentiles(cold),
    open100KiBSource: percentiles(open100),
    open1MiBSource: percentiles(open1m),
    open300KiBWysiwygDev: percentiles(wys1m),
    json8MiBRaw: percentiles(jsonRaw),
    json8MiBVisualFirstPage: percentiles(jsonVisual),
  };

  // sanity bounds: nothing pathological in the dev shell
  expect(results.open100KiBSource.p95).toBeLessThan(10000);
  expect(results.json8MiBVisualFirstPage.p95).toBeLessThan(20000);

  const outDir = join(process.cwd(), 'artifacts', 'benchmarks');
  mkdirSync(outDir, { recursive: true });
  const payload = {
    measuredAt: new Date().toISOString(),
    note: 'headless Chromium + vite dev server; NOT release WKWebView/WebView2; official budget verdict = NOT_RUN',
    results,
  };
  writeFileSync(join(outDir, '0.1.0.json'), JSON.stringify(payload, null, 2));

  const md = [
    '# Mivark 性能基准 — 0.1.0(dev-shell 测量)',
    '',
    `- 时间:${payload.measuredAt}`,
    `- **方法与边界(必读)**:${payload.note}`,
    '- 05-QUALITY 官方预算(冷启动 p95 ≤1.5s 等)以 release 构建 + 真实 WebView 为准,判定 = **NOT_RUN**。',
    '',
    '| 场景 | n | median | p95 |',
    '| --- | --- | --- | --- |',
  ];
  for (const [k, v] of Object.entries(results)) {
    md.push(`| ${k} | ${v.n} | ${v.median}ms | ${v.p95}ms |`);
  }
  md.push(
    '',
    '## 场景说明',
    '',
    '- shellColdDev:页面加载到应用 shell 可交互(含 Vite dev 转换开销)。',
    '- open100KiBSource / open1MiBSource:openPaths → 源码模式 CodeMirror 可编辑。',
    '- open300KiBWysiwygDev:openPaths → Milkdown Crepe 挂载完成(含守卫往返校验)。实测 ~900KiB 文档的守卫+挂载在 dev 下需 ~27s,已作为大文档已知成本记录;>1MiB 按规格拒绝 WYSIWYG。',
    '- json8MiBRaw / json8MiBTreeFirstPage:8MiB JSON 原文可滚动 / Worker 解析 + 根页 + 100k 数组首屏展开。',
    '',
  );
  writeFileSync(join(outDir, '0.1.0.md'), md.join('\n'));
});
