import { expect, test } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

test.beforeEach(async ({ page }) => {
  await installMockIpc(page, {
    files: {
      '/proj/readme.md': { kind: 'markdown', text: '# Local document\n\nOriginal content.\n' },
      '/proj/notes/todo.md': { kind: 'markdown', text: '# Todo\n' },
    },
  });
});

test('welcome creates a real document and preserves unsaved changes on cancel', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: /新建文档/ }).click();
  await expect(page.getByTestId('tab')).toHaveCount(1);
  await page.getByTestId('mode-source').click();
  await page.locator('.cm-content').fill('My new draft');
  await page.getByTestId('tab-close').click();
  await page.getByTestId('modal-cancel').click();
  await expect(page.locator('.cm-content')).toContainText('My new draft');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
});

test('welcome opens files, reopens recent files, and clears only history', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.welcome-action-copy > span')).toHaveCount(0);
  await page.getByRole('button', { name: /打开文件(?!夹)/ }).click();
  await expect(page.getByTestId('tab')).toHaveCount(2);
  await page.getByTestId('tab-close').first().click();
  await page.getByTestId('tab-close').click();
  const recent = page.locator('.welcome-recent-file').filter({ hasText: 'readme.md' });
  await expect(recent).toBeVisible();
  await recent.click();
  await expect(page.getByRole('tab', { name: 'readme.md' })).toBeVisible();
  await page.getByTestId('tab-close').click();
  await page.getByRole('button', { name: '清空记录' }).click();
  await expect(page.locator('.welcome-recent-empty')).toContainText('还没有最近打开的记录');
  expect(await page.evaluate(() => localStorage.getItem('mivark.recentFiles'))).toBeNull();
  expect(
    await page.evaluate(() =>
      Object.keys((window as unknown as { __MIVARK_MOCK_FILES__: object }).__MIVARK_MOCK_FILES__),
    ),
  ).toHaveLength(2);
});

test('opening failure returns to an actionable welcome with visible feedback', async ({ page }) => {
  await page.addInitScript(() => {
    const backend = (window as unknown as { __MIVARK_MOCK_IPC__: Record<string, unknown> })
      .__MIVARK_MOCK_IPC__;
    backend.pick_open_files = () =>
      new Promise((_, reject) =>
        setTimeout(
          () => reject({ code: 'PERMISSION_DENIED', message: '', recoverable: true }),
          200,
        ),
      );
  });
  await page.goto('/');
  const open = page.getByRole('button', { name: /打开文件(?!夹)/ });
  await open.click();
  await expect(page.locator('.welcome-action[aria-busy="true"]')).toBeDisabled();
  await expect(page.getByTestId('toasts')).toContainText('没有权限');
  await expect(open).toBeEnabled();
  await expect(page.getByTestId('tab')).toHaveCount(0);
  await page.getByRole('button', { name: '关闭通知' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.toast')).toHaveCount(0);
});

test('folder listing failure stops loading and can be retried', async ({ page }) => {
  await page.addInitScript(() => {
    const backend = (
      window as unknown as {
        __MIVARK_MOCK_IPC__: { list_directory: (args: { path: string }) => Promise<unknown> };
      }
    ).__MIVARK_MOCK_IPC__;
    const original = backend.list_directory;
    const state = window as unknown as { __listingRecovered: boolean };
    backend.list_directory = (args) => {
      if (!state.__listingRecovered) {
        return Promise.reject({ code: 'PERMISSION_DENIED', message: '', recoverable: true });
      }
      return original(args);
    };
  });
  await page.goto('/');
  await page.getByRole('button', { name: /打开文件夹/ }).click();
  const explorer = page.getByTestId('explorer');
  await expect(explorer.getByRole('alert')).toContainText('无法读取文件夹');
  await expect(explorer).not.toContainText('加载中');
  await page.evaluate(() => {
    (window as unknown as { __listingRecovered: boolean }).__listingRecovered = true;
  });
  await explorer.getByRole('button', { name: '重试' }).click();
  await expect(explorer.getByRole('treeitem', { name: 'readme.md' })).toBeVisible();
});

test('nested folder failures are isolated and keyboard expansion does not scroll', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const backend = (
      window as unknown as {
        __MIVARK_MOCK_IPC__: { list_directory: (args: { path: string }) => Promise<unknown> };
      }
    ).__MIVARK_MOCK_IPC__;
    const original = backend.list_directory;
    const state = window as unknown as { __listingRecovered: boolean };
    backend.list_directory = (args) => {
      if (args.path === '/proj/notes' && !state.__listingRecovered) {
        return Promise.reject(new Error('Read failed'));
      }
      return original(args);
    };
  });
  await page.goto('/');
  await page.getByRole('button', { name: /打开文件夹/ }).click();
  const folder = page.getByRole('treeitem', { name: 'notes', exact: true });
  await folder.focus();
  await page.keyboard.press('Space');
  await expect(folder).toHaveAttribute('aria-expanded', 'true');
  const group = page.getByRole('group', { name: 'notes' });
  await expect(group.getByRole('alert')).toBeVisible();
  await expect(page.getByRole('treeitem', { name: 'readme.md' })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __listingRecovered: boolean }).__listingRecovered = true;
  });
  await group.getByRole('button', { name: '重试' }).click();
  await expect(group.getByRole('treeitem', { name: 'todo.md' })).toBeVisible();
  await folder.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(group).toBeHidden();
  await page.keyboard.press('ArrowRight');
  await expect(group.getByRole('treeitem', { name: 'todo.md' })).toBeVisible();
});

test('empty workspaces show only the root folder and a blank editor', async ({ page }) => {
  await page.addInitScript(() => {
    (
      window as unknown as { __MIVARK_MOCK_IPC__: Record<string, unknown> }
    ).__MIVARK_MOCK_IPC__.list_directory = () =>
      Promise.resolve({ path: '/proj', entries: [], truncated: false });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /打开文件夹/ }).click();
  const explorer = page.getByTestId('explorer');
  await expect(explorer.getByRole('treeitem')).toHaveCount(1);
  await expect(explorer.getByRole('treeitem', { name: 'proj' })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await expect(explorer.getByRole('status')).toHaveCount(0);
  await expect(page.getByTestId('empty-state')).toHaveCount(0);
});

test('welcome renders in dark and narrow layouts without overflow or console errors', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.setViewportSize({ width: 620, height: 600 });
  await page.goto('/');
  await page.evaluate(() =>
    (window as unknown as { __mivark: { setPref: (prefs: object) => void } }).__mivark.setPref({
      theme: 'dark',
    }),
  );
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('button', { name: /新建文档/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.getByRole('button', { name: /打开文件夹/ }).click();
  await expect(page.getByRole('treeitem', { name: 'readme.md' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  expect(errors).toEqual([]);
});

test('switching folders ignores the previous directory response', async ({ page }) => {
  await page.addInitScript(() => {
    const state = window as unknown as {
      __MIVARK_MOCK_IPC__: Record<string, unknown>;
      __resolveOldListings: Array<(listing: unknown) => void>;
    };
    state.__resolveOldListings = [];
    let first = true;
    state.__MIVARK_MOCK_IPC__.pick_folder = () => {
      const path = first ? '/proj' : '/other';
      first = false;
      return Promise.resolve(path);
    };
    state.__MIVARK_MOCK_IPC__.list_directory = ({ path }: { path: string }) =>
      path === '/proj'
        ? new Promise((resolve) => state.__resolveOldListings.push(resolve))
        : Promise.resolve({
            path,
            entries: [
              {
                name: 'new.md',
                path: '/other/new.md',
                isDir: false,
                fileKind: 'markdown',
                sizeBytes: 0,
              },
            ],
            truncated: false,
          });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /打开文件夹/ }).click();
  await expect(page.getByTestId('explorer')).toContainText('加载中');
  await page.evaluate(() =>
    (
      window as unknown as { __mivark: { runMenuAction(action: string): Promise<void> } }
    ).__mivark.runMenuAction('open-folder'),
  );
  await expect(page.getByRole('treeitem', { name: 'new.md' })).toBeVisible();
  await page.evaluate(() => {
    const state = window as unknown as { __resolveOldListings: Array<(listing: unknown) => void> };
    for (const resolve of state.__resolveOldListings)
      resolve({
        path: '/proj',
        entries: [
          {
            name: 'stale.md',
            path: '/proj/stale.md',
            isDir: false,
            fileKind: 'markdown',
            sizeBytes: 0,
          },
        ],
        truncated: false,
      });
  });
  await expect(page.getByRole('treeitem', { name: 'new.md' })).toBeVisible();
  await expect(page.getByRole('treeitem', { name: 'stale.md' })).toHaveCount(0);
});

test('JSON raw and visual views render without console errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.goto('/');
  await page.evaluate(() => {
    const state = window as unknown as {
      __MIVARK_MOCK_FILES__: Record<string, { kind: string; text: string }>;
      __mivark: { openPaths: (paths: string[]) => void };
    };
    state.__MIVARK_MOCK_FILES__['/proj/data.json'] = {
      kind: 'json',
      text: '{"name":"Mivark","ready":true}',
    };
    state.__mivark.openPaths(['/proj/data.json']);
  });
  await expect(page.getByTestId('json-raw')).toBeVisible();
  await page.getByTestId('json-mode-visual').click();
  await expect(page.getByRole('textbox', { name: '字段名 name' })).toHaveValue('name');
  await page.getByTestId('json-mode-raw').click();
  await expect(page.locator('.cm-content')).toContainText('"ready":true');
  expect(errors).toEqual([]);
});

test('keeps folder history visible after opening many files', async ({ page }) => {
  const paths = Array.from({ length: 8 }, (_, index) => `/proj/note-${index}.md`);
  await installMockIpc(page, {
    files: Object.fromEntries(paths.map((path) => [path, { kind: 'markdown', text: '# Note' }])),
  });
  await page.goto('/');
  await page.getByRole('button', { name: /打开文件夹/ }).click();
  await expect(page.getByTestId('explorer')).toBeVisible();
  await page.evaluate((files) => {
    const { __mivark } = window as unknown as {
      __mivark: { openPaths(paths: string[]): void };
    };
    __mivark.openPaths(files);
  }, paths);
  await expect(page.getByTestId('tab')).toHaveCount(paths.length);
  await page.evaluate(() => {
    const { __mivark } = window as unknown as {
      __mivark: { runMenuAction(action: string): Promise<void> };
    };
    return __mivark.runMenuAction('open-welcome');
  });
  const folder = page
    .locator('.welcome-recent-group')
    .filter({ has: page.getByRole('heading', { name: '文件夹', exact: true }) });
  await expect(folder.getByRole('button', { name: /proj/ })).toBeVisible();
});
