import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { installMockIpc, readAttempts, readMockFile } from './helpers/mock-ipc';

const path = '/docs/打印样本.md';
const report = [
  '# 离线打印样本',
  '',
  '| ColumnHeader | 明细 |',
  '| --- | --- |',
  ...Array.from({ length: 90 }, (_, index) => `| Row${index + 1} | 数据 |`),
  '',
  '```text',
  ...Array.from({ length: 60 }, (_, index) => `CodeLine${index + 1} ${'x'.repeat(120)} Tail`),
  '```',
  '',
  '```mermaid',
  'flowchart LR',
  '  A[DiagramStart] --> B[DiagramEnd]',
  '```',
  '',
  '![本地图片](assets/图片.png)',
  '![远程图片](https://print.invalid/remote.png)',
  '![越界图片](../denied.png)',
  '',
  'EndOfReport',
  '',
].join('\r\n');

async function state(page: Page) {
  return page.evaluate(() => {
    const { __mivark } = window as unknown as {
      __mivark: { docState(): { canonicalText: string; dirty: boolean; mode: string } };
    };
    return __mivark.docState();
  });
}

async function open(page: Page, text: string, chrome?: 'windows' | 'macos') {
  await installMockIpc(page, { files: { [path]: { kind: 'markdown', text } } });
  await page.goto(chrome ? `/?chrome=${chrome}` : '/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(async (path) => {
    const { __mivark } = window as unknown as {
      __mivark: { openPaths(paths: string[]): Promise<void> };
    };
    await __mivark.openPaths([path]);
  }, path);
}

test('paginates the offline Markdown snapshot and returns to the editor', async ({
  page,
  context,
  baseURL,
  browserName,
}, testInfo) => {
  const requests: string[] = [];
  const icon = await readFile('src-tauri/icons/32x32.png');
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === baseURL) return route.continue();
    if (url.host === 'mdasset.test' || url.host === 'mdasset.localhost') {
      return route.fulfill({ contentType: 'image/png', body: icon });
    }
    requests.push(url.href);
    return route.abort();
  });
  await page.addInitScript(() => {
    const target = window as unknown as { printCalls: number };
    target.printCalls = 0;
    window.print = () => {
      target.printCalls += 1;
      if (target.printCalls === 1) throw new Error('Print dialog unavailable');
    };
  });
  await open(page, report, 'windows');
  await page.getByTestId('mode-source').click();
  await expect(page.locator('.cm-content')).toBeVisible();
  await page.locator('.cm-content').press('ControlOrMeta+End');
  await page.keyboard.insertText('\n\nUnsavedPrintMarker\n');
  await page.getByTestId('markdown-print').click();

  const preview = page.getByRole('dialog', { name: '打印预览' });
  const print = preview.getByRole('button', { name: '打印 / 保存为 PDF…' });
  const close = preview.getByRole('button', { name: '关闭预览' });
  await expect(print).toBeEnabled({ timeout: 15_000 });
  await expect(preview.locator('header')).toHaveCount(0);
  await expect(preview.getByText('打印样本.md', { exact: true })).toHaveCount(0);
  await expect(preview.getByRole('status')).toBeEmpty();
  await expect(close).toBeFocused();
  await expect(close).toHaveText('');
  await expect(print).toHaveText('');
  const { width, height } = page.viewportSize()!;
  const printBox = (await print.boundingBox())!;
  const closeBox = (await close.boundingBox())!;
  expect(width - printBox.x - printBox.width).toBeLessThan(32);
  expect(height - printBox.y - printBox.height).toBeLessThan(32);
  expect(closeBox.y).toBeLessThan(32);
  expect(width - closeBox.x - closeBox.width).toBeLessThan(32);
  await preview.getByLabel('预览内容').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  expect(await print.boundingBox()).toEqual(printBox);
  expect(await close.boundingBox()).toEqual(closeBox);
  await close.click({ trial: true });
  await expect(preview.getByText(/UnsavedPrintMarker/)).toBeAttached();
  await expect(preview.getByTestId('mermaid-diagram').locator('svg')).toBeAttached();
  await expect(preview.getByRole('img', { name: '本地图片' })).toHaveJSProperty('naturalWidth', 32);
  await expect(preview.getByRole('img', { name: '远程图片' })).toContainText('阻止');
  await expect(preview.getByRole('img', { name: '越界图片' })).toContainText('路径越界');
  await print.click();
  const error = preview.getByRole('alert').filter({ hasText: '无法打开系统打印面板' });
  await expect(error).toBeInViewport();
  await print.click();
  await expect(error).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'printCalls'))).toBe(2);

  if (browserName === 'chromium') {
    const pdf = await page.pdf({ format: 'A4' });
    await testInfo.attach('offline-markdown.pdf', { body: pdf, contentType: 'application/pdf' });
    const { getDocument, OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loading = getDocument({ data: new Uint8Array(pdf), useSystemFonts: true });
    try {
      const document = await loading.promise;
      expect(document.numPages).toBeGreaterThan(3);
      const pages = await Promise.all(
        Array.from({ length: document.numPages }, async (_, index) => {
          const page = await document.getPage(index + 1);
          const text = (await page.getTextContent()).items
            .flatMap((item) => ('str' in item ? [item.str] : []))
            .join(' ');
          return { text, operators: (await page.getOperatorList()).fnArray };
        }),
      );
      expect(pages.filter(({ text }) => text.includes('ColumnHeader')).length).toBeGreaterThan(1);
      const text = pages.map((page) => page.text).join('\n');
      expect(text).toMatch(/Row90\b/);
      expect(text).toMatch(/CodeLine60\b[\s\S]*Tail/);
      expect(text).toContain('DiagramEnd');
      expect(text.replaceAll(/\s/g, '')).toContain('离线打印样本');
      expect(text).toContain('UnsavedPrintMarker');
      expect(text).not.toContain('打印预览');
      expect(pages.some(({ operators }) => operators.includes(OPS.paintImageXObject))).toBe(true);
    } finally {
      await loading.destroy();
    }
  } else {
    await page.emulateMedia({ media: 'print' });
    await expect(close).toBeHidden();
    await expect(print).toBeHidden();
    await expect(page.locator('.app-shell')).toBeHidden();
    await expect(preview.locator('thead')).toHaveCSS('display', 'table-header-group');
    await page.emulateMedia({ media: 'screen' });
  }

  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  await expect(page.getByTestId('markdown-print')).toBeFocused();
  expect(await state(page)).toMatchObject({ dirty: true, mode: 'source' });
  expect((await state(page)).canonicalText).toContain('UnsavedPrintMarker');
  expect((await readMockFile(page, path))?.text).toBe(report);
  expect(await readAttempts(page)).toEqual([]);
  expect(requests).toEqual([]);
  await page.keyboard.press('ControlOrMeta+p');
  await expect(page.getByRole('dialog', { name: '快速打开' })).toBeVisible();
});

test('closing preview preserves clean text and still lets a rich edit synchronize', async ({
  page,
}) => {
  const original = '# Rich title\r\n\r\nExisting text\r\n';
  await open(page, original);
  await page.getByTestId('markdown-print').click();
  await page.getByRole('button', { name: '关闭预览' }).click();
  expect(await state(page)).toMatchObject({
    canonicalText: original.replaceAll('\r', ''),
    dirty: false,
  });

  await page.getByTestId('mode-wysiwyg').click();
  const rich = page.locator('.ProseMirror');
  await expect(rich).toBeVisible();
  await rich.locator('p').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' RichDraft');
  await page.getByTestId('markdown-print').click();
  const preview = page.getByRole('dialog', { name: '打印预览' });
  await expect(preview.getByText(/RichDraft/)).toBeAttached();
  await page.getByRole('button', { name: '关闭预览' }).click();
  await expect.poll(() => state(page)).toMatchObject({ dirty: true, mode: 'wysiwyg' });
  expect((await state(page)).canonicalText).toContain('RichDraft');
  expect((await readMockFile(page, path))?.text).toBe(original);
});

test('keeps the localized Reader and its scroll position after print preview', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mivark.locale', 'en'));
  const text = [
    '# Scroll sample',
    '',
    '| Heading | Detail |',
    '| --- | --- |',
    '| Value | Explanation |',
    '',
    ...Array.from({ length: 70 }, () => 'A paragraph to make the document scroll.\n'),
  ].join('\n');
  await open(page, text, 'macos');
  const reader = page.getByLabel('Markdown reading area');
  await expect(reader.getByLabel('Table, scrollable horizontally')).toBeVisible();
  const position = await reader.evaluate((element) => {
    element.scrollTop = 600;
    return element.scrollTop;
  });
  expect(position).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Print / Export PDF' }).click();
  const preview = page.getByRole('dialog', { name: 'Print preview' });
  await expect(preview.getByRole('table')).toBeVisible();
  await expect(preview.getByRole('button', { name: 'Print / Save as PDF…' })).toBeEnabled();
  const close = preview.getByRole('button', { name: 'Close preview' });
  const closeBox = (await close.boundingBox())!;
  expect(closeBox.y).toBeGreaterThan(36);
  expect(closeBox.y).toBeLessThan(56);
  await close.click();
  await expect.poll(() => reader.evaluate((element) => element.scrollTop)).toBe(position);
  await page.keyboard.press('ControlOrMeta+p');
  await expect(page.getByRole('dialog', { name: 'Quick Open' })).toBeVisible();
});
