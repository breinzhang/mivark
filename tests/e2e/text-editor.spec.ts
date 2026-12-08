import { expect, test, type Page } from '@playwright/test';
import type { IpcBackend } from '../../src/shared/ipc';
import { installMockIpc, readMockFile } from './helpers/mock-ipc';

type Harness = {
  __MIVARK_MOCK_IPC__: IpcBackend;
  __mivark: {
    openPaths(paths: string[]): Promise<void>;
    runMenuAction(action: string): Promise<void>;
    requestWindowClose(): Promise<void>;
    restoreLastSession(): Promise<void>;
    setPref(prefs: { showHiddenFiles: boolean }): void;
  };
};

const menu = (page: Page, action: string) =>
  page.evaluate((action) => (window as unknown as Harness).__mivark.runMenuAction(action), action);

test('highlights code and changes the language after Save As without losing the buffer', async ({
  page,
}) => {
  const original = 'export const port: number = 8080;';
  await installMockIpc(page, {
    files: {
      '/proj/app.TS': { kind: 'text', text: original },
      '/proj/settings.jsonc': { kind: 'text', text: '{\n  // test port\n  "port": 8080,\n}\n' },
    },
  });
  await page.goto('/');
  await page.evaluate(() => {
    const app = window as unknown as Harness;
    app.__MIVARK_MOCK_IPC__.pick_save_destination = async () => '/proj/app.txt';
    return app.__mivark.openPaths(['/proj/settings.jsonc', '/proj/app.TS']);
  });

  const editor = page.getByRole('textbox', { name: '文本编辑器' });
  const keyword = editor.locator('.cm-line span').filter({ hasText: /^export$/ });
  await expect(keyword).toBeVisible();
  await expect(page.getByTestId('status-bar')).toContainText('TypeScript');
  await page.getByRole('tab', { name: 'settings.jsonc' }).click();
  await expect(editor.locator('.cm-line span').filter({ hasText: '// test port' })).toBeVisible();
  await expect(page.getByTestId('json-raw-diagnostic')).toHaveCount(0);
  await page.getByRole('tab', { name: 'app.TS' }).click();

  await editor.fill('export const port: number = 3000;');
  await menu(page, 'save-as');
  await expect(page.getByRole('tab', { name: 'app.txt' })).toBeVisible();
  await expect(keyword).toHaveCount(0);
  await expect(page.getByTestId('status-bar')).toContainText('纯文本');
  expect((await readMockFile(page, '/proj/app.txt'))?.text).toBe(
    'export const port: number = 3000;',
  );
  expect((await readMockFile(page, '/proj/app.TS'))?.text).toBe(original);

  await editor.press('ControlOrMeta+z');
  await expect(editor).toHaveText(original);
});

test('finds dotfiles, saves edited CRLF text, and restores unsaved log edits', async ({ page }) => {
  await installMockIpc(page, {
    files: {
      '/proj/.env.local': { kind: 'text', text: 'HOST=localhost\r\nPORT=8080' },
      '/proj/server.log': { kind: 'text', text: 'server ready' },
    },
  });
  await page.goto('/');
  await menu(page, 'open-folder');
  await menu(page, 'quick-open');
  const search = page.getByRole('combobox');
  await search.fill('.env');
  await page.getByRole('option', { name: /\.env\.local/ }).click();

  const editor = page.getByRole('textbox', { name: '文本编辑器' });
  await expect(page.getByTestId('status-bar')).toContainText('CRLF');
  await editor.press('ControlOrMeta+h');
  await page.getByRole('textbox', { name: '查找', exact: true }).fill('8080');
  await page.getByRole('textbox', { name: '替换', exact: true }).fill('3000');
  await page.getByRole('button', { name: '全部替换' }).click();
  await menu(page, 'save');
  expect((await readMockFile(page, '/proj/.env.local'))?.text).toBe('HOST=localhost\r\nPORT=3000');

  await page.evaluate(() =>
    (window as unknown as Harness).__mivark.setPref({ showHiddenFiles: false }),
  );
  await menu(page, 'quick-open');
  await expect(page.getByRole('option', { name: /server\.log/ })).toBeVisible();
  await expect(page.getByRole('option', { name: /\.env\.local/ })).toHaveCount(0);
  await page.getByRole('option', { name: /server\.log/ }).click();
  await editor.fill('server restarted');
  await page.evaluate(() => (window as unknown as Harness).__mivark.requestWindowClose());
  expect((await readMockFile(page, '/proj/server.log'))?.text).toBe('server ready');

  await page.reload();
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => (window as unknown as Harness).__mivark.restoreLastSession());
  await expect(editor).toHaveText('server restarted');
  await expect(page.getByTestId('status-bar')).toContainText('修改未保存');
});
