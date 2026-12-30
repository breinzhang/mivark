import { expect, test, type Page } from '@playwright/test';
import { installMockIpc, readAttempts } from './helpers/mock-ipc';
import { asciiPdf, textPdf } from './helpers/pdf-fixtures';

function twoPagePdf(withOutline: boolean): string {
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${withOutline ? '/Outlines 7 0 R' : ''} >>`,
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 600] /Resources << >> /Contents 5 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 600] /Resources << >> /Contents 6 0 R >>',
    ...['1 0 0', '0 0 1'].map((color) => {
      const content = `${color} rg 0 0 300 600 re f\n`;
      return `<< /Length ${content.length} >>\nstream\n${content}endstream`;
    }),
    ...(withOutline
      ? [
          '<< /Type /Outlines /First 8 0 R /Last 8 0 R /Count 1 >>',
          '<< /Title (Second section) /Parent 7 0 R /Dest [4 0 R /Fit] >>',
        ]
      : []),
  ];
  return asciiPdf(objects);
}

async function openPdf(page: Page, withOutline = false): Promise<void> {
  await installMockIpc(page, {
    files: { '/proj/example.pdf': { kind: 'pdf', text: twoPagePdf(withOutline) } },
  });
  await page.goto('/');
  await page.getByRole('button', { name: /打开文件(?!夹)/ }).click();
}

test('scrolls continuously through read-only PDF pages and supports thumbnails and zoom', async ({
  page,
}) => {
  await openPdf(page);
  const viewer = page.getByTestId('pdf-viewer');
  const toolbar = page.getByRole('toolbar', { name: 'PDF 控制' });
  const scroll = viewer.getByLabel('PDF 页面');
  const first = scroll.getByLabel('第 1 页', { exact: true });
  const second = scroll.getByLabel('第 2 页', { exact: true });
  const pixel = (canvas: typeof first) =>
    canvas.evaluate((element: HTMLCanvasElement) =>
      Array.from(element.getContext('2d')!.getImageData(20, 20, 1, 1).data),
    );
  await expect(first).toHaveAttribute('data-ready', 'true');
  expect(await pixel(first)).toEqual([255, 0, 0, 255]);
  await scroll.hover();
  await page.mouse.wheel(0, 2000);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(1000);
  await expect(second).toHaveAttribute('data-ready', 'true');
  expect(await pixel(second)).toEqual([0, 0, 255, 255]);

  const thumbs = viewer.getByRole('complementary', { name: 'PDF 缩略图' });
  await expect(
    thumbs.getByRole('button', { name: '跳到第 2 页' }).locator('canvas'),
  ).toHaveAttribute('data-ready', 'true');
  await thumbs.getByRole('button', { name: '跳到第 1 页' }).click();
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeLessThan(20);
  await toolbar.getByRole('button', { name: '显示或隐藏 PDF 导航' }).click();
  await expect(thumbs).toHaveCount(0);

  const status = page.getByTestId('status-bar');
  await toolbar.getByRole('button', { name: '放大' }).click();
  await expect(status).toContainText('125%');
  await scroll.hover();
  await page.keyboard.down('Control');
  try {
    await page.mouse.wheel(0, 140);
    await expect(status).toContainText('94%');
  } finally {
    await page.keyboard.up('Control');
  }
  await expect(viewer.getByRole('button', { name: '下一页' })).toHaveCount(0);
});

test('uses an embedded PDF outline to jump to the destination page', async ({ page }) => {
  await openPdf(page, true);
  const viewer = page.getByTestId('pdf-viewer');
  const outline = viewer.getByRole('complementary', { name: 'PDF 目录' });
  await outline.getByRole('button', { name: 'Second section' }).click();
  await expect
    .poll(() => viewer.getByLabel('PDF 页面').evaluate((element) => element.scrollTop))
    .toBeGreaterThan(1000);
  await expect(viewer.getByRole('complementary', { name: 'PDF 缩略图' })).toHaveCount(0);
});

test('restores the PDF reading position after switching tabs', async ({ page }) => {
  await openPdf(page);
  const pdf = page.getByTestId('pdf-viewer');
  const pages = pdf.getByLabel('PDF 页面');
  await expect(pages.getByLabel('第 1 页', { exact: true })).toHaveAttribute('data-ready', 'true');
  await pdf.getByRole('button', { name: '跳到第 2 页' }).click();
  await expect.poll(() => pages.evaluate((element) => element.scrollTop)).toBeGreaterThan(1000);
  await pages.evaluate((element) => (element.scrollTop += 60));
  const position = await pages.evaluate((element) => element.scrollTop);
  expect(position).toBeGreaterThan(1000);

  await page.getByRole('tab', { name: '起始页' }).click();
  await expect(pages).toHaveCount(0);
  await page.getByRole('tab', { name: 'example.pdf', exact: true }).click();
  await expect.poll(() => pages.evaluate((element) => element.scrollTop)).toBe(position);
});

test('renders a PDF when the viewer runtime lacks Promise.withResolvers', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(Promise, 'withResolvers');
  });
  await openPdf(page);
  await expect(
    page.getByTestId('pdf-viewer').getByLabel('第 1 页', { exact: true }),
  ).toHaveAttribute('data-ready', 'true');
});

async function openTextPdf(page: Page, text: string): Promise<void> {
  await installMockIpc(page, {
    files: { '/proj/text.pdf': { kind: 'pdf', text } },
    allowPdfAssets: true,
  });
  await page.goto('/');
  await page.getByRole('button', { name: /打开文件(?!夹)/ }).click();
  await expect(page.getByTestId('pdf-viewer')).toBeVisible();
}

test('selects and copies PDF text, then keeps CJK and cross-page highlights aligned through zoom', async ({
  page,
  browserName,
  context,
  baseURL,
}) => {
  const localAssets: string[] = [];
  const remoteRequests: string[] = [];
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== new URL(baseURL!).origin) {
      remoteRequests.push(url.href);
      return route.abort();
    }
    if (url.pathname.includes('/cmaps/')) localAssets.push(url.pathname);
    return route.continue();
  });
  await openTextPdf(page, textPdf());
  const pdf = page.getByTestId('pdf-viewer');
  const first = pdf.locator('[data-pdf-page="1"]');
  const text = first.locator('.pdf-text-layer').getByText('Common page 1');
  await expect(text).toBeVisible();
  const box = (await text.boundingBox())!;
  await page.mouse.move(box.x + 1, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 12 });
  await page.mouse.up();
  expect(await page.evaluate(() => getSelection()?.toString())).toBe('Common page 1');

  if (browserName === 'chromium') {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.keyboard.press('ControlOrMeta+c');
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('Common page 1');
  }
  await page.keyboard.press('ControlOrMeta+f');
  const find = page.getByRole('textbox', { name: '查找', exact: true });
  await expect(find).toBeFocused();
  await find.fill('中文查找');
  const count = pdf.locator('.search-count');
  await expect(count).toHaveText('0/2');
  await find.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(count).toHaveText('0/2');
  await find.press('Enter');
  await expect(count).toHaveText('1/2');
  const measure = () =>
    pdf.evaluate((viewer) => {
      const range = Array.from(CSS.highlights.get('mivark-pdf-current') ?? [])[0];
      if (!(range instanceof Range)) return null;
      const rect = range.getBoundingClientRect();
      const canvas = range.startContainer.parentElement
        ?.closest('.pdf-page')
        ?.querySelector('canvas');
      if (!canvas || !viewer.contains(canvas)) return null;
      const pageBox = canvas.getBoundingClientRect();
      return {
        left: (rect.left - pageBox.left) / pageBox.width,
        top: (rect.top - pageBox.top) / pageBox.height,
        width: rect.width / pageBox.width,
      };
    });
  await expect.poll(measure).not.toBeNull();
  const before = (await measure())!;
  expect(before.left).toBeCloseTo(32 / 300, 2);
  expect(before.top).toBeCloseTo((600 - 470 - 15) / 600, 2);
  expect(before.width).toBeGreaterThan(0.15);

  const cjk = first.locator('.pdf-text-layer').getByText('中文查找');
  await cjk.evaluate((element) => getSelection()?.selectAllChildren(element));
  await page
    .getByRole('button', { name: '放大', exact: true })
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(page.getByTestId('status-bar')).toContainText('125%');
  await expect.poll(async () => (await measure())?.width).toBeCloseTo(before.width, 2);
  expect(await measure()).toMatchObject({
    left: expect.closeTo(before.left, 2),
    top: expect.closeTo(before.top, 2),
  });
  expect(await page.evaluate(() => getSelection()?.toString())).toBe('中文查找');

  const thumbnails = pdf.getByRole('complementary', { name: 'PDF 缩略图' });
  await find.press('Enter');
  await expect(count).toHaveText('2/2');
  await expect(thumbnails.getByRole('button', { name: '跳到第 2 页' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await find.press('Shift+Enter');
  await expect(count).toHaveText('1/2');
  await expect(thumbnails.getByRole('button', { name: '跳到第 1 页' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await find.fill('Bottom marker');
  await expect(count).toHaveText('0/2');
  await find.press('Enter');
  await expect(count).toHaveText('1/2');
  await expect(first.getByText('Bottom marker')).toBeInViewport();
  await expect(thumbnails.getByRole('button', { name: '跳到第 1 页' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await find.fill('Separate runs');
  await expect(count).toHaveText('0/2');
  await find.press('Escape');
  await expect(find).toBeHidden();
  await expect
    .poll(() => pdf.evaluate(() => CSS.highlights.get('mivark-pdf-current')?.size ?? 0))
    .toBe(0);
  expect(localAssets).toContainEqual(expect.stringContaining('/UniGB-UCS2-H.bcmap'));
  expect(remoteRequests).toEqual([]);
  expect(await readAttempts(page)).toEqual([]);
});

test('restores the PDF search and manual text selection after switching tabs', async ({ page }) => {
  await openTextPdf(page, textPdf());
  const pdf = page.getByTestId('pdf-viewer');
  const pdfTab = page.getByRole('tab', { name: 'text.pdf', exact: true });
  await page.getByRole('button', { name: '搜索文档' }).click();
  const find = pdf.getByRole('textbox', { name: '查找', exact: true });
  const count = pdf.locator('.search-count');
  await find.fill('Common page');
  await expect(count).toHaveText('0/2');
  await find.press('Enter');
  await expect(count).toHaveText('1/2');
  const text = pdf.locator('.pdf-text-layer').getByText('Common page 1', { exact: true });
  await text.evaluate((element) => getSelection()?.selectAllChildren(element));

  await page.evaluate(() => {
    (
      window as unknown as { __mivark: { openText(name: string, text: string): string } }
    ).__mivark.openText('other.md', 'Another document.');
  });
  const other = page.getByRole('tab', { name: 'other.md', exact: true });
  await expect(other).toHaveAttribute('aria-selected', 'true');
  await pdfTab.click();
  await expect(find).toHaveValue('Common page');
  await expect(count).toHaveText('1/2');
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe('Common page 1');
  await expect
    .poll(() => page.evaluate(() => CSS.highlights.get('mivark-pdf-current')?.size))
    .toBe(1);
  await page.keyboard.press('Escape');
  await expect(find).toBeHidden();
});

for (const outline of [false, true]) {
  test(`follows search matches in the PDF ${outline ? 'outline' : 'thumbnails'}`, async ({
    page,
  }) => {
    const lastPage = 24;
    await openTextPdf(page, textPdf({ pageCount: lastPage, outline }));
    const pdf = page.getByTestId('pdf-viewer');
    await expect(pdf.getByRole('textbox', { name: '页码' })).toHaveCount(0);
    const nav = pdf.getByRole('complementary', { name: outline ? 'PDF 目录' : 'PDF 缩略图' });
    const entry = (index: number) =>
      nav.getByRole('button', {
        name: outline ? `Section ${index}` : `跳到第 ${index} 页`,
        exact: true,
      });
    await expect(entry(1)).toBeInViewport();
    await page.getByRole('button', { name: '搜索文档' }).click();
    const find = pdf.getByRole('textbox', { name: '查找', exact: true });
    await find.fill('Common page');
    const count = pdf.locator('.search-count');
    await expect(count).toHaveText(`0/${lastPage}`);
    await find.press('Shift+Enter');
    await expect(entry(lastPage)).toHaveAttribute('aria-current', outline ? 'location' : 'page');
    await expect(entry(lastPage)).toBeInViewport({ ratio: 0.9 });
    await expect(
      pdf.locator(`[data-pdf-page="${lastPage}"]`).getByText(`Common page ${lastPage}`),
    ).toBeInViewport();
    expect(await pdf.locator('.pdf-text-layer').count()).toBeLessThan(10);

    await find.press('Enter');
    await expect(entry(1)).toHaveAttribute('aria-current', outline ? 'location' : 'page');
    await expect(entry(1)).toBeInViewport({ ratio: 0.9 });
    await expect(find).toBeFocused();
  });
}

test('keeps image-only PDF scans readable and reports that they contain no searchable text', async ({
  page,
}) => {
  await openTextPdf(page, textPdf({ pageCount: 1, scan: true }));
  const pdf = page.getByTestId('pdf-viewer');
  await expect(pdf.getByLabel('第 1 页', { exact: true })).toHaveAttribute('data-ready', 'true');
  await expect(pdf.locator('.pdf-text-layer span')).toHaveCount(0);
  await page.getByRole('button', { name: '搜索文档' }).click();
  await pdf.getByRole('textbox', { name: '查找', exact: true }).fill('文字');
  await expect(pdf.getByText('无可搜索文字')).toBeVisible();
  await expect(pdf.getByRole('button', { name: '下一个匹配' })).toBeDisabled();
  await expect(pdf.getByRole('button', { name: '上一个匹配' })).toBeDisabled();
});

test('keeps the open PDF search and navigation localized when switching languages', async ({
  page,
}) => {
  await openTextPdf(page, textPdf({ pageCount: 1, scan: true }));
  const pdf = page.getByTestId('pdf-viewer');
  await page.getByRole('button', { name: '搜索文档' }).click();
  const search = pdf.getByRole('search');
  await search.getByRole('textbox', { name: '查找' }).fill('draft');
  await expect(search.getByText('无可搜索文字')).toBeVisible();

  await page.keyboard.press('Control+,');
  const settings = page.getByTestId('settings-page');
  await settings.getByRole('button', { name: /^界面语言 / }).click();
  await settings.getByRole('radio', { name: 'English' }).click();
  await page.getByTestId('tab-settings').getByRole('button', { name: 'Close Settings' }).click();

  await expect(pdf).toHaveAccessibleName('PDF viewer');
  await expect(search.getByRole('textbox', { name: 'Find' })).toHaveValue('draft');
  await expect(search.getByText('No searchable text')).toBeVisible();
  await expect(pdf.getByRole('complementary', { name: 'PDF thumbnails' })).toBeVisible();

  await page.keyboard.press('Control+,');
  await settings.getByRole('button', { name: /^Language / }).click();
  await settings.getByRole('radio', { name: '日本語' }).click();
  await page.getByTestId('tab-settings').getByRole('button', { name: '設定 を閉じる' }).click();

  await expect(search.getByRole('textbox', { name: '検索' })).toHaveValue('draft');
  await expect(search.getByText('検索できるテキストがありません')).toBeVisible();
  await expect(pdf.getByRole('complementary', { name: 'PDF のサムネイル' })).toBeVisible();
});

test('aligns fallback highlights on a rotated PDF when CSS Highlights is unavailable', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(CSS, 'highlights', { configurable: true, value: undefined });
  });
  await openTextPdf(page, textPdf({ rotate: true }));
  const pdf = page.getByTestId('pdf-viewer');
  await page.getByRole('button', { name: '搜索文档' }).click();
  const search = pdf.getByRole('textbox', { name: '查找', exact: true });
  await search.fill('Common');
  await expect(pdf.locator('.search-count')).toHaveText('0/2');
  await search.press('Enter');
  const mark = pdf.locator('[data-pdf-page="1"] .pdf-match.current');
  await expect(mark).toBeVisible();
  const rectangle = (await mark.boundingBox())!;
  const canvas = (await pdf.getByLabel('第 1 页', { exact: true }).boundingBox())!;
  expect(rectangle.height).toBeGreaterThan(rectangle.width);
  expect((rectangle.x - canvas.x) / canvas.width).toBeCloseTo(550 / 600, 1);
  expect((rectangle.y - canvas.y) / canvas.height).toBeCloseTo(32 / 300, 2);
  await search.press('Escape');
  await expect(mark).toHaveCount(0);
});

test('cancels an in-flight text stream when search closes and the worker when switching or closing tabs', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const calls = { started: 0, cancelled: 0, terminated: 0 };
    Object.assign(window, { pdfCancellation: calls });
    const PdfWorker = Worker;
    window.Worker = class extends PdfWorker {
      private heldStreams = new Set<number>();
      private pdf = false;

      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (options?.name !== 'mivark-pdf') return;
        this.pdf = true;
        this.addEventListener('message', (event) => {
          const { stream, streamId } = event.data ?? {};
          // Leave request and cancellation acknowledgements intact. Hold the
          // text response for a page outside the visible/overscan range.
          if (this.heldStreams.has(streamId) && (stream === 3 || stream === 4)) {
            event.stopImmediatePropagation();
          }
        });
      }

      postMessage(
        message: {
          action?: string;
          stream?: number;
          streamId: number;
          data?: { pageIndex?: number };
        },
        options?: StructuredSerializeOptions | Transferable[],
      ): void {
        if (this.pdf && message.action === 'GetTextContent' && message.data?.pageIndex === 8) {
          this.heldStreams.add(message.streamId);
          calls.started++;
        }
        if (this.heldStreams.has(message.streamId) && message.stream === 1) calls.cancelled++;
        if (Array.isArray(options)) super.postMessage(message, options);
        else super.postMessage(message, options);
      }

      terminate(): void {
        if (this.pdf) calls.terminated++;
        super.terminate();
      }
    };
  });
  await installMockIpc(page, {
    files: {
      '/proj/long.pdf': { kind: 'pdf', text: textPdf({ pageCount: 20 }) },
      '/proj/scan.pdf': { kind: 'pdf', text: textPdf({ pageCount: 1, scan: true }) },
    },
  });
  await page.goto('/');
  await page.getByRole('button', { name: /打开文件(?!夹)/ }).click();

  const numbers = () =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            pdfCancellation: { started: number; cancelled: number; terminated: number };
          }
        ).pdfCancellation,
    );
  const find = page.getByRole('textbox', { name: '查找', exact: true });
  const openSearch = async (term: string) => {
    await page.getByRole('button', { name: '搜索文档' }).click();
    await find.fill(term);
  };
  await page.getByRole('tab', { name: 'long.pdf' }).click();
  await expect(page.getByTestId('pdf-viewer')).toBeVisible();
  const initial = await numbers();

  await openSearch('Common');
  await expect.poll(async () => (await numbers()).started).toBe(1);
  await find.press('Escape');
  await expect.poll(async () => (await numbers()).cancelled).toBe(1);
  await expect(find).toBeHidden();

  await openSearch('Separate');
  await expect.poll(async () => (await numbers()).started).toBe(2);
  await page.getByRole('tab', { name: 'scan.pdf' }).click();
  await expect.poll(async () => (await numbers()).terminated).toBeGreaterThan(initial.terminated);
  await openSearch('Separate');
  await expect(page.getByText('无可搜索文字')).toBeVisible();

  const beforeClosing = await numbers();
  await page.getByRole('tab', { name: 'long.pdf' }).click();
  await expect(find).toHaveValue('Separate');
  await expect.poll(async () => (await numbers()).started).toBe(3);
  await page.getByRole('button', { name: '关闭 long.pdf' }).click();
  await expect(page.getByRole('tab', { name: 'long.pdf' })).toHaveCount(0);
  await expect
    .poll(async () => (await numbers()).terminated)
    .toBeGreaterThan(beforeClosing.terminated + 1);
});
