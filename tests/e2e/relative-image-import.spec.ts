import { expect, test, type Page } from '@playwright/test';
import type { IpcBackend } from '../../src/shared/ipc';
import { installMockIpc } from './helpers/mock-ipc';

const path = '/docs/日本語.md';
const source = '/picked/画像 (50%)#.png';
const copied = 'assets/画像 (50%)#.png';
const encoded = 'assets/%E7%94%BB%E5%83%8F%20%2850%25%29%23.png';
const originalDoc = '# 画像\r\n\r\n本文\r\n';

const state = (page: Page) =>
  page.evaluate(() => {
    const app = (
      window as unknown as {
        __mivark: { docState(): { canonicalText: string; dirty: boolean } };
      }
    ).__mivark;
    return app.docState();
  });

test.beforeEach(async ({ page }) => {
  await installMockIpc(page, { files: { [path]: { kind: 'markdown', text: originalDoc } } });
  await page.route(/^http:\/\/mdasset\.(?:test|localhost)\//, (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGBkAAAAASUVORK5CYII=',
        'base64',
      ),
    }),
  );
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(
    ({ path, source, copied }) => {
      const { __mivark, __MIVARK_MOCK_IPC__: ipc } = window as unknown as {
        __mivark: { openPaths(paths: string[]): void };
        __MIVARK_MOCK_IPC__: IpcBackend;
      };
      ipc.pick_markdown_image = async () => source;
      ipc.import_markdown_image = async (args) => {
        if (args.documentPath !== path || args.sourcePath !== source || !args.documentId) {
          throw new Error('Unexpected import arguments');
        }
        return copied;
      };
      __mivark.openPaths([path]);
    },
    { path, source, copied },
  );
});

test('inserts a portable Markdown link into the source editor, with undo and split preview', async ({
  page,
}) => {
  const insert = page.getByRole('button', { name: '插入相对路径图片' });
  await expect(page.getByRole('heading', { name: '画像' })).toBeVisible();
  await expect(insert).toHaveCount(0);
  await page.getByTestId('mode-source').click();
  await expect(page.locator('.cm-content')).toBeVisible();
  await insert.click();
  await expect.poll(async () => (await state(page)).canonicalText).toContain(encoded);
  await expect.poll(async () => (await state(page)).canonicalText).toContain('# 画像');

  await page.keyboard.press('ControlOrMeta+z');
  await expect
    .poll(async () => (await state(page)).canonicalText)
    .toBe(originalDoc.replace(/\r/g, ''));
  await page.keyboard.press(process.platform === 'win32' ? 'Control+y' : 'ControlOrMeta+Shift+z');
  await expect.poll(async () => (await state(page)).canonicalText).toContain(encoded);
  await page.getByTestId('mode-split').click();
  const image = page.locator('.split-reader img');
  await expect(image).toHaveAttribute('alt', '画像 (50%)#');
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(1);
});

test('inserts into rich text and preserves the reference and alternate text on remount', async ({
  page,
}) => {
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.getByRole('button', { name: '插入相对路径图片' }).click();
  await expect
    .poll(async () => (await state(page)).canonicalText)
    .toContain(`![画像 (50%)#](${encoded})`);
  const firstImage = page.locator('.ProseMirror img');
  await expect
    .poll(() => firstImage.evaluate((node: HTMLImageElement) => node.naturalWidth))
    .toBe(1);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(firstImage).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(firstImage).toHaveCount(1);
  await page.getByTestId('mode-read').click();
  await expect(page.locator('.reader img')).toHaveAttribute('alt', '画像 (50%)#');
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('.ProseMirror img')).toHaveCount(1);
});

test('picker cancellation and copying failure leave the Markdown untouched', async ({ page }) => {
  await page.getByTestId('mode-source').click();
  await expect(page.locator('.cm-content')).toBeVisible();
  const insert = page.getByRole('button', { name: '插入相对路径图片' });
  await page.evaluate(() => {
    const ipc = (window as unknown as { __MIVARK_MOCK_IPC__: IpcBackend }).__MIVARK_MOCK_IPC__;
    const pick = ipc.pick_markdown_image!;
    ipc.pick_markdown_image = async () => {
      ipc.pick_markdown_image = pick;
      return null;
    };
    ipc.import_markdown_image = async () => {
      throw { code: 'PERMISSION_DENIED', message: 'assets', recoverable: true };
    };
  });
  await insert.click();
  await expect(insert).toBeEnabled();
  await expect
    .poll(async () => (await state(page)).canonicalText)
    .toBe(originalDoc.replace(/\r/g, ''));
  await insert.click();
  await expect(page.getByText(/无法插入图片.*没有权限/)).toBeVisible();
  await expect
    .poll(async () => (await state(page)).canonicalText)
    .toBe(originalDoc.replace(/\r/g, ''));
});

test('the insert action and failure feedback follow the selected language', async ({ page }) => {
  await page.getByTestId('mode-source').click();
  await expect(page.locator('.cm-content')).toBeVisible();
  await page.evaluate(() => {
    localStorage.setItem('mivark.locale', 'en');
    window.dispatchEvent(new StorageEvent('storage', { key: 'mivark.locale' }));
    const ipc = (window as unknown as { __MIVARK_MOCK_IPC__: IpcBackend }).__MIVARK_MOCK_IPC__;
    ipc.import_markdown_image = async () => {
      throw { code: 'PERMISSION_DENIED', message: 'assets', recoverable: true };
    };
  });
  const insert = page.getByRole('button', { name: 'Insert relative image', exact: true });
  await insert.click();
  await expect(page.getByText(/Could not insert the image.*permission/i)).toBeVisible();

  await page.evaluate(() => {
    localStorage.setItem('mivark.locale', 'ja');
    window.dispatchEvent(new StorageEvent('storage', { key: 'mivark.locale' }));
  });
  await expect(
    page.getByRole('button', { name: '相対パスの画像を挿入', exact: true }),
  ).toBeVisible();
});
