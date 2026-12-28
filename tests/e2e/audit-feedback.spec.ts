import { test, expect, type Page } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';
import type { AppStore } from '../../src/documents/store';
import type { IpcBackend } from '../../src/shared/ipc';

type Harness = {
  __mivark: { openPaths(paths: string[]): void; runMenuAction(action: string): void };
};
const ready = async (page: Page) => {
  await page.goto('/');
  await page.waitForFunction(() => !!(window as unknown as Harness).__mivark);
};
const open = (page: Page, path: string) =>
  page.evaluate((p) => (window as unknown as Harness).__mivark.openPaths([p]), path);

test('settings open as a tab via StatusBar gear and menu; About remains a modal', async ({
  page,
}) => {
  await installMockIpc(page, { files: {} });
  await ready(page);
  const gear = page.getByTestId('status-settings-button');
  await expect(gear).toBeVisible();
  const statusLeftFirst = page.getByTestId('status-bar').locator('.status-left > button').first();
  await expect(statusLeftFirst).toHaveAttribute('data-testid', 'status-settings-button');
  await gear.click();
  await expect(page.getByTestId('settings-page')).toBeVisible();
  await expect(page.getByLabel('字体大小', { exact: true })).toBeVisible();
  await page.getByTestId('tab-settings').getByRole('button', { name: '关闭 设置' }).click();
  await expect(page.getByTestId('settings-page')).toHaveCount(0);

  await page.evaluate(() => (window as unknown as Harness).__mivark.runMenuAction('settings'));
  await expect(page.getByTestId('settings-page')).toBeVisible();
  await page.getByTestId('tab-settings').getByRole('button', { name: '关闭 设置' }).click();
  await page.evaluate(() => (window as unknown as Harness).__mivark.runMenuAction('about'));
  await expect(page.getByTestId('modal-about')).toContainText(/Mivark \d+\.\d+\.\d+/);
  await page.getByRole('button', { name: '好', exact: true }).click();
  await expect(page.getByTestId('modal-about')).toHaveCount(0);
});

test('long folder drop path wraps; current-window action switches safely', async ({ page }) => {
  await installMockIpc(page, { files: { '/a.md': { kind: 'markdown', text: '# A' } } });
  await ready(page);
  await open(page, '/a.md');
  const path = '/very-long-' + 'folder'.repeat(120);
  await page.evaluate(async (path) => {
    const modulePath = '/src/documents/store.ts';
    const { useAppStore } = (await import(modulePath)) as { useAppStore: { getState(): AppStore } };
    const backend = (window as unknown as { __MIVARK_MOCK_IPC__: IpcBackend }).__MIVARK_MOCK_IPC__;
    backend.path_is_directory = async () => true;
    void useAppStore
      .getState()
      .openNativeBatches([{ source: 'drop', items: [{ kind: 'folder', path }] }]);
  }, path);
  const modal = page.locator('.modal');
  await expect(modal).toContainText(path);
  expect(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole('button', { name: '在当前窗口打开' }).click();
  await expect(page.getByTestId('tab')).toHaveCount(0);
  await expect(page.getByTestId('explorer')).toBeVisible();
});

test('accessible tab activation and keyboard switching never close tabs', async ({ page }) => {
  await installMockIpc(page, {
    files: {
      '/a.md': { kind: 'markdown', text: '# A' },
      '/b.md': { kind: 'markdown', text: '# B' },
    },
  });
  await ready(page);
  await open(page, '/a.md');
  await open(page, '/b.md');
  const a = page.getByRole('tab', { name: 'a.md', exact: true });
  await a.focus();
  await a.press('Enter');
  await expect(a).toHaveAttribute('aria-selected', 'true');
  await a.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'b.md', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByTestId('tab')).toHaveCount(2);
});

test('search accepts input events and directly replaces without next', async ({ page }) => {
  await installMockIpc(page, { files: { '/a.md': { kind: 'markdown', text: 'apple apple\n' } } });
  await ready(page);
  await open(page, '/a.md');
  await page.getByTestId('mode-source').click();
  await page.keyboard.press('Control+h');
  // fill emits input without keyup; this also covers paste / accessibility input.
  await page.getByRole('textbox', { name: '查找', exact: true }).fill('apple');
  await expect(page.locator('.cm-searchMatch')).toHaveCount(2);
  await page.getByRole('textbox', { name: '替换', exact: true }).fill('orange');
  await page.getByRole('button', { name: '替换', exact: true }).click();
  await expect(page.locator('.cm-content')).toContainText('orange apple');
  await page.getByRole('textbox', { name: '查找', exact: true }).fill('apple');
  await page.getByRole('button', { name: '全部替换', exact: true }).click();
  await expect(page.locator('.cm-content')).toContainText('orange orange');
});

test('task checkbox exposes state and supports keyboard toggle without no-op rewrite', async ({
  page,
}) => {
  await installMockIpc(page, { files: { '/a.md': { kind: 'markdown', text: '- [ ] task\n' } } });
  await ready(page);
  await open(page, '/a.md');
  await page.getByTestId('mode-wysiwyg').click();
  const task = page.getByRole('checkbox', { name: 'task', exact: true });
  await expect(task).not.toBeChecked();
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
  await task.focus();
  await task.press('Space');
  await expect(task).toBeChecked();
  await page.getByTestId('mode-source').click();
  await expect(page.locator('.cm-content')).toContainText('[x] task');
});

test('paged preview loads the first page automatically and continues at the byte offset', async ({
  page,
}) => {
  await installMockIpc(page, { files: { '/big.json': { kind: 'json', text: '' } } });
  await ready(page);
  await page.evaluate(() => {
    const backend = (window as unknown as { __MIVARK_MOCK_IPC__: IpcBackend }).__MIVARK_MOCK_IPC__;
    const original = backend.open_document;
    backend.open_document = async (args) => ({
      ...(await original(args)),
      text: null,
      paged: true,
    });
    backend.read_file_page = async ({ byteOffset }) => {
      if (byteOffset === 0) return { text: '第一页\n', nextByteOffset: 10, eof: false };
      if (byteOffset === 10) return { text: 'second page', nextByteOffset: 21, eof: true };
      throw new Error('unexpected page offset');
    };
  });
  await open(page, '/big.json');
  await expect(page.locator('.cm-content')).toContainText('第一页');
  await page.getByRole('button', { name: '加载更多', exact: true }).click();
  await expect(page.locator('.cm-content')).toContainText('second page');
  await expect(page.getByRole('button', { name: '已到文件末尾' })).toBeDisabled();
});

test('corrupt image decoding reports a visible error; valid SVG has no stale error', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {
      '/bad.png': { kind: 'image', text: '' },
      '/good.svg': { kind: 'image', text: '' },
    },
  });
  await ready(page);
  const mdassetUrl = /^http:\/\/mdasset\.(?:test|localhost)\//;
  await page.route(mdassetUrl, (route) =>
    route.fulfill({ contentType: 'image/png', body: 'broken' }),
  );
  await open(page, '/bad.png');
  await expect(page.getByTestId('image-decode-error')).toBeVisible();
  await page.unroute(mdassetUrl);
  await page.route(mdassetUrl, (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" fill="red"/></svg>',
    }),
  );
  await open(page, '/good.svg');
  await expect
    .poll(() =>
      page.locator('.image-canvas img').evaluate((el) => (el as HTMLImageElement).naturalWidth),
    )
    .toBe(48);
  await expect(page.getByTestId('image-decode-error')).toHaveCount(0);
});

test('dense 900 KB Markdown defaults to Reader and preserves source edits', async ({
  page,
}, testInfo) => {
  test.setTimeout(120000);
  const unit =
    '# Section\n\nParagraph **bold**.\n\n- item\n- another\n\n```js\nconsole.log(1);\n```\n\n';
  const text = unit.repeat(Math.floor(900000 / unit.length));
  await installMockIpc(page, { files: { '/large.md': { kind: 'markdown', text } } });
  await ready(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const heap = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    const { metrics } = await cdp.send('Performance.getMetrics');
    return Math.round((metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0) / 1024 / 1024);
  };
  const cpuProfile = process.env.MIVARK_CPU_PROFILE === '1';
  if (cpuProfile) {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.start');
  }
  const baselineMiB = await heap();
  const start = Date.now();
  await open(page, '/large.md');
  await expect(page.getByTestId('mode-read')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.getByTestId('guard-banner')).toContainText('结构复杂度');
  await expect(page.locator('.ProseMirror')).toHaveCount(0);
  await page.getByTestId('mode-source').click();
  await expect(page.locator('.cm-content')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('mode-source')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.milkdown-code-block')).toHaveCount(0);
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
  const openMs = Date.now() - start;
  if (cpuProfile) {
    const { profile } = await cdp.send('Profiler.stop');
    await testInfo.attach('large-markdown.cpuprofile', {
      body: JSON.stringify(profile),
      contentType: 'application/json',
    });
  }
  const mountedMiB = await heap();
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+Home');
  await page.keyboard.type('EDIT');
  await expect(page.locator('.cm-content')).toContainText('EDIT', { timeout: 15000 });
  await page.evaluate(() => (window as unknown as Harness).__mivark.runMenuAction('close-tab'));
  await page.getByTestId('modal-discard').click();
  await expect(page.getByTestId('tab')).toHaveCount(0);
  const closedMiB = await heap();
  const measurements = {
    environment: 'Chromium dev; forced GC; JS heap only, not WKWebView RSS',
    mode: 'source (structure budget)',
    baselineMiB,
    mountedMiB,
    closedMiB,
    openMs,
  };
  await testInfo.attach('large-markdown-memory.json', {
    body: JSON.stringify(measurements, null, 2),
    contentType: 'application/json',
  });
  expect(closedMiB).toBeLessThan(mountedMiB);
});

test('exactly 1 MiB Markdown remains eligible and mode switches preserve bytes', async ({
  page,
}) => {
  test.setTimeout(120000);
  const text = ('x'.repeat(1022) + '\n\n').repeat(1024);
  await installMockIpc(page, { files: { '/boundary.md': { kind: 'markdown', text } } });
  await ready(page);
  await open(page, '/boundary.md');
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 90000 });
  await expect(page.locator('.editor-loading')).toHaveCount(0);
  await expect(page.getByTestId('mode-wysiwyg')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('mode-source').click();
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
  expect(
    await page.evaluate(async () => {
      const modulePath = '/src/documents/store.ts';
      const { useAppStore } = (await import(modulePath)) as {
        useAppStore: { getState(): AppStore };
      };
      return useAppStore.getState().docs[0]?.canonicalText;
    }),
  ).toBe(text);
});

test('heading IDs update without document edits and retain unique duplicate anchors', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: { '/headings.md': { kind: 'markdown', text: '# Same\n\n# Same\n\ntext\n' } },
  });
  await ready(page);
  await open(page, '/headings.md');
  await page.getByTestId('mode-wysiwyg').click();
  const headings = page.locator('.ProseMirror h1');
  await expect(headings.nth(0)).toHaveAttribute('id', 'same');
  await expect(headings.nth(1)).toHaveAttribute('id', 'same-#2');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
  await headings.nth(0).click();
  await page.keyboard.press('End');
  await page.keyboard.type('X');
  await expect(headings.nth(0)).toHaveAttribute('id', 'samex');
  await expect(headings.nth(1)).toHaveAttribute('id', 'same');
  const mod = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? 'Meta' : 'Control'));
  await page.keyboard.press(`${mod}+z`);
  await expect(headings.nth(0)).toHaveText('Same');
  await expect(headings.nth(1)).toHaveAttribute('id', 'same-#2');
  await page.getByTestId('mode-source').click();
  expect(
    await page.evaluate(async () => {
      const modulePath = '/src/documents/store.ts';
      const { useAppStore } = (await import(modulePath)) as {
        useAppStore: { getState(): AppStore };
      };
      return useAppStore.getState().docs[0]?.canonicalText;
    }),
  ).toBe('# Same\n\n# Same\n\ntext\n');
});

test('sparse large code blocks still use the lightweight rich view', async ({ page }) => {
  await installMockIpc(page, {
    files: {
      '/sparse.md': { kind: 'markdown', text: '```text\n' + 'x'.repeat(300000) + '\n```\n' },
    },
  });
  await ready(page);
  await open(page, '/sparse.md');
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('.light-code-block')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('mode-wysiwyg')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
});

test('pasting across the structure budget preserves all paragraphs before source fallback', async ({
  page,
  context,
}) => {
  await installMockIpc(page, {
    files: { '/paste.md': { kind: 'markdown', text: '# Small\n\nStart\n' } },
  });
  await ready(page);
  await open(page, '/paste.md');
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('.editor-loading')).toHaveCount(0);
  await page.locator('.ProseMirror p').click();
  await page.keyboard.press('End');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const pasted = Array.from({ length: 4001 }, (_, i) => `Paragraph${i}`).join('\n\n');
  await page.evaluate((text) => navigator.clipboard.writeText(text), pasted);
  const mod = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? 'Meta' : 'Control'));
  await page.keyboard.press(`${mod}+v`);
  await expect(page.getByTestId('mode-source')).toHaveAttribute('aria-pressed', 'true', {
    timeout: 15000,
  });
  await expect(page.getByTestId('guard-banner')).toContainText('结构复杂度');
  const text = await page.evaluate(async () => {
    const modulePath = '/src/documents/store.ts';
    const { useAppStore } = (await import(modulePath)) as { useAppStore: { getState(): AppStore } };
    return useAppStore.getState().docs[0]?.canonicalText ?? '';
  });
  expect(text.match(/Paragraph\d+/g)).toHaveLength(4001);
  expect(text).toContain('Paragraph4000');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'true');
});
