import { expect, test, type Page } from '@playwright/test';
import type { IpcBackend, QuickOpenIndex } from '../../src/shared/ipc';
import { installMockIpc, readMockFile } from './helpers/mock-ipc';

type QuickOpenHarness = {
  __mivark: {
    runMenuAction(action: string): Promise<void>;
    openPaths(paths: string[]): Promise<void>;
    requestWindowClose(): Promise<void>;
    restoreLastSession(): Promise<void>;
    setPref(prefs: { recentFilesEnabled: boolean }): void;
  };
  __MIVARK_MOCK_IPC__: Required<IpcBackend>;
  scans: {
    pending: Record<string, () => void>;
    cancelled: string[];
    exactOpens: string[];
    finishProjectPicker?: () => void;
  };
};

const dialog = (page: Page) => page.getByRole('dialog', { name: '快速打开' });
const search = (page: Page) => dialog(page).getByRole('combobox');
const option = (page: Page, text: string) =>
  dialog(page).getByRole('option').filter({ hasText: text });
const menu = (page: Page, action: string) =>
  page.evaluate(
    (action) => (window as unknown as QuickOpenHarness).__mivark.runMenuAction(action),
    action,
  );

async function shortcuts(page: Page, key = 'ControlOrMeta+p') {
  await page.keyboard.press(key);
  await expect(search(page)).toBeFocused();
}

async function instrument(page: Page) {
  await page.evaluate(() => {
    const harness = window as unknown as QuickOpenHarness;
    const ipc = harness.__MIVARK_MOCK_IPC__;
    const scans: QuickOpenHarness['scans'] = (harness.scans = {
      pending: {},
      cancelled: [],
      exactOpens: [],
    });
    const scan = ipc.scan_quick_open;
    const cancel = ipc.cancel_quick_open;
    const open = ipc.open_document;
    ipc.scan_quick_open = async (args) => {
      const result = await scan(args);
      return new Promise<QuickOpenIndex | null>((resolve) => {
        scans.pending[args.id] = () => {
          delete scans.pending[args.id];
          resolve(result);
        };
      });
    };
    ipc.cancel_quick_open = async (args) => {
      scans.cancelled.push(args.id);
      await cancel(args);
    };
    ipc.open_document = (args) => {
      if (args.exactPath) scans.exactOpens.push(args.path);
      return open(args);
    };
  });
}

const waitForScan = (page: Page, id: string) =>
  expect
    .poll(() =>
      page.evaluate((id) => id in (window as unknown as QuickOpenHarness).scans.pending, id),
    )
    .toBe(true);
const finishScan = (page: Page, id: string) =>
  page.evaluate((id) => (window as unknown as QuickOpenHarness).scans.pending[id]?.(), id);

test.beforeEach(async ({ page }) => {
  await installMockIpc(page, {
    files: {
      '/proj/a/同名.md': { kind: 'markdown', text: '# First copy\n' },
      '/proj/笔记/同名.md': { kind: 'markdown', text: '# Second copy\n' },
      '/proj/笔记/Café.md': { kind: 'markdown', text: '# Café\n' },
      '/proj/saved.md': { kind: 'markdown', text: '# Recent file\n' },
      '/proj/.hidden/private.md': { kind: 'markdown', text: '# Hidden\n' },
      '/other/新项目.md': { kind: 'markdown', text: '# Another root\n' },
    },
  });
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
});

test('finds same-name files by relative path and reuses an existing tab', async ({ page }) => {
  await menu(page, 'open-folder');
  await instrument(page);
  await shortcuts(page, 'Control+p');
  await waitForScan(page, '1');
  const input = search(page);
  await input.pressSequentially('wrong query');
  await input.fill('同名');
  await finishScan(page, '1');
  await expect(dialog(page).getByRole('option')).toHaveCount(2);
  await expect(option(page, 'a/同名.md')).toBeVisible();
  await expect(option(page, '笔记/同名.md')).toBeVisible();
  await input.fill('笔记\\同名');
  await expect(dialog(page).getByRole('option')).toHaveCount(1);
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(input).toBeVisible();
  await input.press('Enter');
  await expect(page.getByRole('heading', { name: 'Second copy' })).toBeVisible();

  await shortcuts(page, 'Meta+p');
  await waitForScan(page, '2');
  await finishScan(page, '2');
  await search(page).fill('CAFE\u0301.MD');
  await expect(option(page, '笔记/Café.md')).toBeVisible();
  await search(page).fill('同名');
  await search(page).press('ArrowDown');
  await expect(option(page, '笔记/同名.md')).toHaveAttribute('aria-selected', 'true');
  await search(page).press('Enter');
  await expect(page.getByRole('tab', { name: '同名.md' })).toHaveCount(1);
  await expect(page.getByRole('heading', { name: 'Second copy' })).toBeVisible();
  expect(
    await page.evaluate(() => (window as unknown as QuickOpenHarness).scans.exactOpens),
  ).toEqual(['/proj/笔记/同名.md']);
});

test('cancels a pending scan on Escape and after switching projects', async ({ page }) => {
  await menu(page, 'open-folder');
  await instrument(page);
  const root = page.getByRole('treeitem', { name: 'proj', exact: true });
  await root.focus();
  await shortcuts(page);
  await waitForScan(page, '1');
  await search(page).pressSequentially('first query');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('still typing');
  await page.keyboard.press('ControlOrMeta+n');
  await expect(dialog(page)).toBeVisible();
  const cancel = dialog(page).getByRole('button', { name: '取消' });
  await page.keyboard.press('Shift+Tab');
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(search(page)).toBeFocused();
  await expect(search(page)).toHaveValue('still typing');
  await search(page).press('Escape');
  await expect(dialog(page)).toBeHidden();
  await expect(root).toBeFocused();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as QuickOpenHarness).scans.cancelled))
    .toEqual(['1']);

  // A folder picker that was already open can finish after quick open starts.
  await page.evaluate(() => {
    const { __mivark, __MIVARK_MOCK_IPC__, scans } = window as unknown as QuickOpenHarness;
    __MIVARK_MOCK_IPC__.pick_folder = () =>
      new Promise((resolve) => {
        scans.finishProjectPicker = () => resolve('/other');
      });
    void __mivark.runMenuAction('open-folder');
  });
  await menu(page, 'quick-open');
  await waitForScan(page, '2');
  await menu(page, 'open-folder');
  await expect(search(page)).toBeFocused();
  await page.evaluate(() => (window as unknown as QuickOpenHarness).scans.finishProjectPicker?.());
  await expect(dialog(page)).toBeHidden();
  await expect(page.getByRole('treeitem', { name: 'other', exact: true })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as QuickOpenHarness).scans.cancelled))
    .toEqual(['1', '2']);
  await menu(page, 'quick-open');
  await waitForScan(page, '3');
  await finishScan(page, '1');
  await finishScan(page, '2');
  await finishScan(page, '3');
  await expect(dialog(page).getByRole('option')).toHaveCount(1);
  await expect(option(page, '新项目.md')).toBeVisible();
});

test('falls back to open tabs and enabled recent files without a project', async ({ page }) => {
  await page.evaluate(async () => {
    const app = (window as unknown as QuickOpenHarness).__mivark;
    await app.openPaths(['/proj/saved.md']);
    await app.runMenuAction('close-tab');
    await app.runMenuAction('new');
  });

  await menu(page, 'quick-open');
  await expect(search(page)).toBeFocused();
  await expect(option(page, '未命名')).toBeVisible();
  await search(page).fill('saved');
  await option(page, 'saved.md').click();
  await expect(page.getByRole('heading', { name: 'Recent file' })).toBeVisible();

  await page.evaluate(() => {
    (window as unknown as QuickOpenHarness).__mivark.setPref({ recentFilesEnabled: false });
  });
  await menu(page, 'close-tab');
  await shortcuts(page);
  await expect(option(page, '未命名')).toBeVisible();
  await expect(option(page, 'saved.md')).toHaveCount(0);
});

test('distinguishes scan truncation, skipped entries and a failed scan', async ({ page }) => {
  await menu(page, 'open-folder');
  await page.evaluate(() => {
    const { __MIVARK_MOCK_IPC__: ipc } = window as unknown as QuickOpenHarness;
    ipc.scan_quick_open = async () => ({
      files: Array.from({ length: 120 }, (_, i) => ({
        path: '/proj/large-' + i + '.md',
        relativePath: 'large-' + i + '.md',
      })),
      truncated: true,
      skipped: 1,
    });
  });
  await shortcuts(page);
  const status = dialog(page).getByRole('status');
  await expect(status).toContainText('项目扫描已达上限');
  await expect(status).toContainText('部分项目条目无法读取');
  await expect(status).toContainText('仅显示前 100 项');
  await expect(dialog(page).getByRole('option')).toHaveCount(100);
  await search(page).fill('large-119');
  await expect(option(page, 'large-119.md')).toBeVisible();
  await expect(status).not.toContainText('仅显示前 100 项');
  await dialog(page).getByRole('button', { name: '取消' }).click();
  await expect(dialog(page)).toBeHidden();

  await page.evaluate(() => {
    const { __MIVARK_MOCK_IPC__: ipc } = window as unknown as QuickOpenHarness;
    ipc.scan_quick_open = async () => {
      throw { code: 'NOT_FOUND', message: 'folder removed', recoverable: true };
    };
  });
  await shortcuts(page);
  await expect(status).toContainText('无法搜索项目文件');
  await expect(status).not.toContainText('项目扫描已达上限');
  await search(page).press('Escape');
  await expect(dialog(page)).toBeHidden();
});

test('uses the Settings language and retains the query when the language changes', async ({
  page,
}) => {
  await menu(page, 'settings');
  const settings = page.getByTestId('settings-page');
  await expect(settings).toHaveAccessibleName('设置');
  await settings.getByRole('button', { name: /^界面语言 / }).click();
  await settings.getByRole('radio', { name: 'English' }).click();
  await expect(settings).toHaveAccessibleName('Settings');
  await page.keyboard.press('Control+p');
  await expect(page.getByRole('dialog', { name: 'Quick Open' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByTestId('tab-settings').getByRole('button', { name: 'Close Settings' }).click();

  await menu(page, 'open-folder');
  await instrument(page);
  await menu(page, 'quick-open');
  const quickOpen = page.getByRole('dialog', { name: 'Quick Open' });
  const input = quickOpen.getByRole('combobox', { name: 'File name or path' });
  await expect(quickOpen.getByRole('status')).toHaveText('Scanning project files…');
  await waitForScan(page, '1');
  await input.fill('笔记/同名');

  await page.evaluate(() => {
    localStorage.setItem('mivark.locale', 'ja');
    window.dispatchEvent(new StorageEvent('storage', { key: 'mivark.locale' }));
  });
  const japanese = page.getByRole('dialog', { name: 'クイックオープン' });
  await expect(japanese.getByRole('combobox', { name: 'ファイル名またはパス' })).toHaveValue(
    '笔记/同名',
  );
  await expect(japanese.getByRole('status')).toHaveText('プロジェクトのファイルを検索中…');
  await finishScan(page, '1');
  await expect(japanese.getByRole('option')).toHaveCount(1);
  await expect(japanese.getByRole('option')).toContainText('笔记/同名.md');
});

test('cancels the scan on window close and restores a dirty tab through Hot Exit', async ({
  page,
}) => {
  await menu(page, 'open-folder');
  await page.evaluate(() =>
    (window as unknown as QuickOpenHarness).__mivark.openPaths(['/proj/saved.md']),
  );
  const tab = page.getByTestId('tab').filter({ has: page.getByRole('tab', { name: 'saved.md' }) });
  await page.getByTestId('mode-source').click();
  await page.locator('.cm-content').fill('# Pending Hot Exit\n');
  await expect(tab).toHaveAttribute('data-dirty', 'true');

  await instrument(page);
  await shortcuts(page);
  await waitForScan(page, '1');
  await page.evaluate(() => (window as unknown as QuickOpenHarness).__mivark.requestWindowClose());
  await expect(dialog(page)).toBeHidden();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as QuickOpenHarness).scans.cancelled))
    .toEqual(['1']);
  expect((await readMockFile(page, '/proj/saved.md'))?.text).toBe('# Recent file\n');

  await page.reload();
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => (window as unknown as QuickOpenHarness).__mivark.restoreLastSession());
  await expect(tab).toHaveAttribute('data-dirty', 'true');
  await expect(page.locator('.cm-content')).toContainText('Pending Hot Exit');
});
