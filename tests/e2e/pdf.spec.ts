import { expect, test, type Page } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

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
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const size = objects.length + 1;
  return `${pdf}xref\n0 ${size}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

async function openPdf(page: Page, withOutline = false): Promise<void> {
  await installMockIpc(page, {
    files: { '/proj/example.pdf': { kind: 'pdf', text: twoPagePdf(withOutline) } },
  });
  await page.goto('/');
  await page.getByRole('button', { name: /打开文件 Markdown/ }).click();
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
  const pages = page.getByTestId('pdf-viewer').getByLabel('PDF 页面');
  await expect(pages.getByLabel('第 1 页', { exact: true })).toHaveAttribute('data-ready', 'true');
  await pages.evaluate((element) => (element.scrollTop = 1400));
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
