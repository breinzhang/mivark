import { expect, test } from '@playwright/test';
import type { IpcBackend } from '../../src/shared/ipc';
import type { DirListing } from '../../src/shared/types';
import type { MockFile } from './helpers/mock-ipc';
import { installMockIpc, readMockFile } from './helpers/mock-ipc';

test('hidden entries are shown by default and the setting persists', async ({ page }) => {
  await installMockIpc(page, {
    files: {
      '/proj/.root.md': { kind: 'markdown', text: '# Hidden file' },
      '/proj/.hidden-folder/content.md': { kind: 'markdown', text: '# Hidden folder' },
      '/proj/notes/.nested.md': { kind: 'markdown', text: '# Hidden nested file' },
      '/proj/notes/visible.md': { kind: 'markdown', text: '# Visible file' },
    },
  });
  await page.goto('/');
  const openFolder = page.getByRole('button', { name: /打开文件夹/ });
  await openFolder.click();
  const explorer = page.getByTestId('explorer');
  const row = (name: string) => explorer.getByRole('treeitem', { name, exact: true });
  await row('notes').click();
  const hiddenEntries = [row('.root.md'), row('.hidden-folder'), row('.nested.md')];
  for (const entry of hiddenEntries) await expect(entry).toBeVisible();

  const settings = page.getByTestId('settings-page');
  const checkbox = settings.getByRole('checkbox', { name: '显示隐藏文件和文件夹' });
  const closeSettings = page.getByTestId('tab-settings').getByRole('button', { name: '关闭 设置' });
  await page.keyboard.press('ControlOrMeta+,');
  await expect(checkbox).toBeChecked();
  await checkbox.uncheck();
  await closeSettings.click();
  for (const entry of hiddenEntries) await expect(entry).toHaveCount(0);
  await expect(row('visible.md')).toBeVisible();

  await page.reload();
  await openFolder.click();
  await row('notes').click();
  await expect(row('visible.md')).toBeVisible();
  for (const entry of hiddenEntries) await expect(entry).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+,');
  await expect(checkbox).not.toBeChecked();
  await checkbox.check();
  await closeSettings.click();
  for (const entry of hiddenEntries) await expect(entry).toBeVisible();
});

/**
 * Workspace explorer E2E (user report 2026-11-03): VSCode-style directory
 * management — single click previews on the right, double click pins.
 */

test.describe('workspace explorer', () => {
  test.beforeEach(async ({ page }) => {
    await installMockIpc(page, {
      files: {
        '/proj/readme.md': { kind: 'markdown', text: '# Readme\n\nProject root.\n' },
        '/proj/data.json': { kind: 'json', text: '{"ok":true}\n' },
        '/proj/notes/todo.md': { kind: 'markdown', text: '# Todo\n\n- item\n' },
      },
    });
  });

  test('a newly created file defaults to extensionless untitle and stays open when renamed to md, json, or plain text', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /打开文件夹/ }).click();
    await page.getByRole('treeitem', { name: 'notes', exact: true }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '新建文件', exact: true }).click();
    await expect(page.getByRole('tab', { name: 'untitle' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const name = page.getByRole('textbox', { name: '项目名称' });
    await expect(name).toBeFocused();
    await expect(name).toHaveValue('untitle');
    await name.fill('draft.md');
    await name.press('Enter');
    await expect(page.getByRole('tab', { name: 'draft.md' })).toBeVisible();
    const editor = page.locator('.ProseMirror[contenteditable="true"]');
    await expect(editor).toBeVisible();
    await editor.locator('p').click();
    await page.keyboard.type('New Markdown');
    await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'true');
  });

  test('the folder context menu uses unified New File and keeps non-md blank tabs open after rename', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /打开文件夹/ }).click();
    await page.getByRole('treeitem', { name: 'notes', exact: true }).click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: '新建 JSON' })).toHaveCount(0);
    await page.getByRole('menuitem', { name: '新建文件', exact: true }).click();
    const name = page.getByRole('textbox', { name: '项目名称' });
    await expect(name).toBeFocused();
    await name.fill('配置.json');
    await name.press('Enter');
    await expect(page.getByRole('treeitem', { name: '配置.json', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: '配置.json' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect((await readMockFile(page, '/proj/notes/配置.json'))?.text).toBe('');

    await page.getByRole('treeitem', { name: 'notes', exact: true }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '新建文件', exact: true }).click();
    const txtName = page.getByRole('textbox', { name: '项目名称' });
    await expect(txtName).toBeFocused();
    await txtName.fill('notes.txt');
    await txtName.press('Enter');
    await expect(page.getByRole('tab', { name: 'notes.txt' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  test('never shows .DS_Store while keeping other hidden files controlled by showHiddenFiles', async ({
    page,
  }) => {
    await installMockIpc(page, {
      files: {
        '/proj/readme.md': { kind: 'markdown', text: '# Readme\n' },
        '/proj/.DS_Store': { kind: 'text', text: 'finder' },
        '/proj/.env': { kind: 'text', text: 'PORT=3000\n' },
      },
    });
    await page.goto('/');
    await page.getByRole('button', { name: /打开文件夹/ }).click();
    await expect(page.getByRole('treeitem', { name: 'readme.md', exact: true })).toBeVisible();
    await expect(page.getByRole('treeitem', { name: '.env', exact: true })).toBeVisible();
    await expect(page.getByRole('treeitem', { name: '.DS_Store', exact: true })).toHaveCount(0);

    await page.evaluate(() =>
      (
        window as unknown as {
          __mivark: { setPref(patch: { showHiddenFiles: boolean }): void };
        }
      ).__mivark.setPref({ showHiddenFiles: false }),
    );
    await expect(page.getByRole('treeitem', { name: '.env', exact: true })).toHaveCount(0);
    await expect(page.getByRole('treeitem', { name: '.DS_Store', exact: true })).toHaveCount(0);
  });

  test('the root context menu saves the current folder to Projects', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /打开文件夹/ }).click();
    const root = page.getByRole('treeitem', { name: 'proj', exact: true });
    await root.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '添加到项目', exact: true }).click();
    await root.click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: '已添加到项目' })).toBeDisabled();
    await page.reload();
    const projects = page.getByRole('region', { name: '项目', exact: true });
    await expect(projects.getByRole('button', { name: '移除项目 proj' })).toBeVisible();
  });

  test('hovering the root folder reveals quick actions for creating, refreshing, and collapsing all folders', async ({
    page,
  }) => {
    await page.goto('/');
    await page.evaluate(() => {
      const { __MIVARK_MOCK_FILES__: files } = window as unknown as {
        __MIVARK_MOCK_FILES__: Record<string, MockFile>;
      };
      files['/proj/notes/deep/keep.md'] = { kind: 'markdown', text: '# Keep\n' };
      files['/proj/archive/old.md'] = { kind: 'markdown', text: '# Old\n' };
    });
    await page.getByRole('button', { name: /打开文件夹/ }).click();

    const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
    const rootRow = row('proj');
    const actions = page.getByTestId('explorer-root-actions');
    const newFileBtn = page.getByTestId('explorer-action-new-file');
    const newFolderBtn = page.getByTestId('explorer-action-new-folder');
    const refreshBtn = page.getByTestId('explorer-action-refresh');
    const collapseBtn = page.getByTestId('explorer-action-collapse-all');

    // Actions stay hidden until the pointer moves onto the root folder.
    await expect(actions).toHaveCSS('opacity', '0');
    await expect(actions).toHaveCSS('pointer-events', 'none');

    await rootRow.hover();
    await expect(actions).toHaveCSS('opacity', '1');
    await expect(actions).toHaveCSS('pointer-events', 'auto');
    await expect(newFileBtn).toHaveAttribute('aria-label', '新建文件');
    await expect(newFolderBtn).toHaveAttribute('aria-label', '新建文件夹');
    await expect(refreshBtn).toHaveAttribute('aria-label', '刷新');
    await expect(collapseBtn).toHaveAttribute('aria-label', '文件夹全部闭合');

    // Expand notes -> select file todo.md -> New File creates a sibling file inside notes/.
    await row('notes').click();
    await row('todo.md').click();
    await rootRow.hover();
    await newFileBtn.click();
    const fileInput = page.getByRole('textbox', { name: '项目名称' });
    await expect(fileInput).toBeFocused();
    await fileInput.fill('sibling.md');
    await fileInput.press('Enter');
    await expect(row('sibling.md')).toBeVisible();
    expect(await readMockFile(page, '/proj/notes/sibling.md')).toEqual({
      kind: 'markdown',
      text: '',
    });

    // With file sibling.md selected -> New Folder creates a sibling folder inside notes/.
    await rootRow.hover();
    await newFolderBtn.click();
    const folderInput = page.getByRole('textbox', { name: '项目名称' });
    await expect(folderInput).toBeFocused();
    await folderInput.fill('drafts');
    await folderInput.press('Enter');
    await expect(row('drafts')).toBeVisible();

    // With folder drafts selected -> New File creates inside notes/drafts/.
    await row('drafts').focus();
    await rootRow.hover();
    await newFileBtn.click();
    const nestedFileInput = page.getByRole('textbox', { name: '项目名称' });
    await expect(nestedFileInput).toBeFocused();
    await nestedFileInput.fill('inside.md');
    await nestedFileInput.press('Enter');
    await expect(row('inside.md')).toBeVisible();
    expect(await readMockFile(page, '/proj/notes/drafts/inside.md')).toEqual({
      kind: 'markdown',
      text: '',
    });

    // Refresh loads new files added externally without collapsing expanded folders.
    await row('deep').click();
    await expect(row('keep.md')).toBeVisible();
    await row('archive').click();
    await expect(row('old.md')).toBeVisible();
    await page.evaluate(() => {
      const { __MIVARK_MOCK_FILES__: files } = window as unknown as {
        __MIVARK_MOCK_FILES__: Record<string, MockFile>;
      };
      files['/proj/external.md'] = { kind: 'markdown', text: '# External\n' };
    });
    await rootRow.hover();
    await refreshBtn.click();
    await expect(row('external.md')).toBeVisible();
    await expect(row('keep.md')).toBeVisible();

    // Collapse all closes all opened subfolders (including deeply nested ones).
    await rootRow.hover();
    await collapseBtn.click();
    await expect(rootRow).toHaveAttribute('aria-expanded', 'true');
    await expect(row('notes')).toHaveAttribute('aria-expanded', 'false');
    await expect(row('archive')).toHaveAttribute('aria-expanded', 'false');
    await expect(row('keep.md')).toHaveCount(0);
    await expect(row('old.md')).toHaveCount(0);

    await row('notes').click();
    await expect(row('deep')).toHaveAttribute('aria-expanded', 'false');
    await expect(row('keep.md')).toHaveCount(0);

    // Keyboard Shift+Tab from a nested file jumps straight to the root toolbar without overwriting selection.
    await row('todo.md').click();
    await expect(row('todo.md')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Shift+Tab');
    await expect(collapseBtn).toBeFocused();
    await expect(actions).toHaveCSS('opacity', '1');
    await expect(row('todo.md')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Home');
    await expect(newFileBtn).toBeFocused();
    await page.keyboard.press('Enter');
    const kbInput = page.getByRole('textbox', { name: '项目名称' });
    await expect(kbInput).toBeFocused();
    await kbInput.fill('keyboard.md');
    await kbInput.press('Enter');
    await expect(row('keyboard.md')).toBeVisible();
    expect(await readMockFile(page, '/proj/notes/keyboard.md')).toEqual({
      kind: 'markdown',
      text: '',
    });

    // Refresh when root itself is collapsed expands root and loads newly added files.
    await rootRow.click();
    await expect(rootRow).toHaveAttribute('aria-expanded', 'false');
    await page.evaluate(() => {
      const { __MIVARK_MOCK_FILES__: files } = window as unknown as {
        __MIVARK_MOCK_FILES__: Record<string, MockFile>;
      };
      files['/proj/after-root-collapse.md'] = { kind: 'markdown', text: '# After\n' };
    });
    await rootRow.hover();
    await refreshBtn.click();
    await expect(rootRow).toHaveAttribute('aria-expanded', 'true');
    await expect(row('after-root-collapse.md')).toBeVisible();

    // At minimum 160px sidebar width, hovering root keeps the root name visible without overlapping buttons.
    const resizer = page.getByRole('separator', { name: '侧边栏宽度' });
    await resizer.focus();
    for (let step = 0; step < 6; step++) {
      await page.keyboard.press('ArrowLeft');
    }
    await expect(resizer).toHaveAttribute('aria-valuenow', '160');
    await rootRow.hover({ position: { x: 12, y: 14 } });
    const layout = await page.evaluate(() => {
      const name = document
        .querySelector<HTMLElement>('.explorer-root-slot .explorer-name')!
        .getBoundingClientRect();
      const toolbar = document
        .querySelector<HTMLElement>('[data-testid="explorer-root-actions"]')!
        .getBoundingClientRect();
      return { nameWidth: name.width, nameRight: name.right, toolbarLeft: toolbar.left };
    });
    expect(layout.nameWidth).toBeGreaterThan(10);
    expect(layout.nameRight).toBeLessThanOrEqual(layout.toolbarLeft + 1);
  });

  test('open folder → tree lists files; single click previews; double click pins', async ({
    page,
  }) => {
    await page.goto('/');
    await page.waitForFunction(() => '__mivark' in window);
    await page.evaluate(() => {
      void (
        window as unknown as {
          __mivark: { runMenuAction: (a: string) => Promise<void> };
        }
      ).__mivark.runMenuAction('open-folder');
    });
    await expect(page.getByTestId('explorer')).toBeVisible({ timeout: 10000 });

    // Root listing: dirs first then files.
    await expect(page.locator('.explorer-row', { hasText: 'readme.md' })).toBeVisible();
    await expect(page.locator('.explorer-row', { hasText: 'data.json' })).toBeVisible();

    // Single click on readme.md → preview tab (italic) on the right.
    await page.locator('.explorer-row', { hasText: 'readme.md' }).click();
    await expect(page.getByTestId('tab')).toHaveCount(1);
    await expect(page.locator('.reader').getByRole('heading', { name: 'Readme' })).toBeVisible();
    let state = await page.evaluate(() =>
      (
        window as unknown as { __mivark: { docState: () => { preview: boolean } } }
      ).__mivark.docState(),
    );
    expect(state?.preview).toBe(true);

    // Single click on data.json replaces the preview tab.
    await page.locator('.explorer-row', { hasText: 'data.json' }).click();
    await expect(page.getByTestId('tab')).toHaveCount(1);
    await expect(page.getByTestId('json-raw')).toBeVisible();
    state = await page.evaluate(() =>
      (
        window as unknown as { __mivark: { docState: () => { preview: boolean } } }
      ).__mivark.docState(),
    );
    expect(state?.preview).toBe(true);

    // Double click pins data.json (a dblclick is preceded by two clicks, so
    // the tab exists already and only the pin flag flips).
    await page.locator('.explorer-row', { hasText: 'data.json' }).dblclick();
    await expect(page.getByTestId('tab')).toHaveCount(1);
    state = await page.evaluate(() =>
      (
        window as unknown as { __mivark: { docState: () => { preview: boolean } } }
      ).__mivark.docState(),
    );
    expect(state?.preview).toBe(false);

    // Single click on readme.md adds a NEW preview tab next to the pinned one.
    await page.locator('.explorer-row', { hasText: 'readme.md' }).click();
    await expect(page.getByTestId('tab')).toHaveCount(2);
    state = await page.evaluate(() =>
      (
        window as unknown as { __mivark: { docState: () => { preview: boolean } } }
      ).__mivark.docState(),
    );
    expect(state?.preview).toBe(true);

    // Directory rows expand lazily.
    await page.locator('.explorer-row', { hasText: 'notes' }).click();
    await expect(page.locator('.explorer-row', { hasText: 'todo.md' })).toBeVisible({
      timeout: 5000,
    });
  });

  test('window-focus refreshes preserve expanded folders and a dirty editor', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => {
      const state = window as unknown as {
        __MIVARK_MOCK_IPC__: IpcBackend;
        __MIVARK_MOCK_FILES__: Record<string, MockFile>;
        __listingPaths: string[];
      };
      state.__MIVARK_MOCK_FILES__['/proj/notes/deep/keep.md'] = {
        kind: 'markdown',
        text: '# Keep',
      };
      state.__MIVARK_MOCK_FILES__['/proj/closed/hidden.md'] = {
        kind: 'markdown',
        text: '# Hidden',
      };
      state.__listingPaths = [];
      const list = state.__MIVARK_MOCK_IPC__.list_directory;
      state.__MIVARK_MOCK_IPC__.list_directory = (args) => {
        state.__listingPaths.push(args.path);
        return list(args);
      };
    });
    await page.getByRole('button', { name: /打开文件夹/ }).click();
    const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
    await row('notes').click();
    await row('deep').click();
    await expect(row('keep.md')).toBeVisible();

    await row('readme.md').dblclick();
    await page.getByTestId('mode-source').click();
    const editor = page.locator('.cm-content');
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' unsaved');
    const tab = page.getByTestId('tab');
    await expect(tab).toHaveAttribute('data-dirty', 'true');
    const draft = await editor.innerText();

    await row('todo.md').focus();
    await page.evaluate(() => {
      const { __MIVARK_MOCK_FILES__: files } = window as unknown as {
        __MIVARK_MOCK_FILES__: Record<string, MockFile>;
      };
      files['/proj/notes/renamed.md'] = files['/proj/notes/todo.md']!;
      delete files['/proj/notes/todo.md'];
      window.dispatchEvent(new FocusEvent('focus'));
    });
    await expect(row('renamed.md')).toBeVisible();
    await expect(row('todo.md')).toHaveCount(0);
    await expect(row('notes')).toHaveAttribute('aria-selected', 'true');
    await expect(row('notes')).toBeFocused();

    await page.evaluate(() => {
      const { __MIVARK_MOCK_FILES__: files } = window as unknown as {
        __MIVARK_MOCK_FILES__: Record<string, MockFile>;
      };
      files['/proj/new.md'] = { kind: 'markdown', text: '# New' };
    });
    await expect(page.getByRole('button', { name: '刷新文件树' })).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new FocusEvent('focus')));
    await expect(row('new.md')).toBeVisible();
    await expect(row('notes')).toHaveAttribute('aria-selected', 'true');

    await row('readme.md').focus();
    await editor.focus();
    await page.clock.install();
    await page.evaluate(() => {
      const state = window as unknown as {
        __MIVARK_MOCK_FILES__: Record<string, MockFile>;
        __listingPaths: string[];
      };
      state.__listingPaths.length = 0;
      delete state.__MIVARK_MOCK_FILES__['/proj/readme.md'];
      for (let event = 0; event < 3; event++) window.dispatchEvent(new FocusEvent('focus'));
    });
    await page.clock.runFor(150);
    await expect(row('readme.md')).toHaveCount(0);
    await expect(row('proj')).toHaveAttribute('aria-selected', 'true');
    await expect(row('closed')).toHaveAttribute('aria-expanded', 'false');
    await expect(row('notes')).toHaveAttribute('aria-expanded', 'true');
    await expect(row('deep')).toHaveAttribute('aria-expanded', 'true');
    await expect(row('keep.md')).toBeVisible();
    expect(
      await page.evaluate(() =>
        (window as unknown as { __listingPaths: string[] }).__listingPaths.sort(),
      ),
    ).toEqual(['/proj', '/proj/notes', '/proj/notes/deep']);
    await expect(tab).toHaveAttribute('data-dirty', 'true');
    await expect(editor).toBeFocused();
    expect(await editor.innerText()).toBe(draft);
  });

  test('refresh localizes permission failures and retry restores expanded descendants', async ({
    page,
  }) => {
    await page.goto('/');
    await page.evaluate(() => {
      const state = window as unknown as {
        __MIVARK_MOCK_IPC__: IpcBackend;
        __MIVARK_MOCK_FILES__: Record<string, MockFile>;
        __notesDenied: boolean;
      };
      state.__MIVARK_MOCK_FILES__['/proj/notes/deep/keep.md'] = {
        kind: 'markdown',
        text: '# Keep',
      };
      const list = state.__MIVARK_MOCK_IPC__.list_directory;
      state.__MIVARK_MOCK_IPC__.list_directory = (args) =>
        args.path === '/proj/notes' && state.__notesDenied
          ? Promise.reject({ code: 'PERMISSION_DENIED', message: '', recoverable: true })
          : list(args);
    });
    await page.getByRole('button', { name: /打开文件夹/ }).click();
    const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
    await row('notes').click();
    await row('deep').click();
    await row('keep.md').focus();
    await page.evaluate(() => {
      (window as unknown as { __notesDenied: boolean }).__notesDenied = true;
      window.dispatchEvent(new FocusEvent('focus'));
    });
    const group = page.getByRole('group', { name: 'notes' });
    await expect(group.getByRole('alert')).toContainText('没有权限访问该文件或目录');
    await expect(row('keep.md')).toHaveCount(0);
    await expect(row('notes')).toHaveAttribute('aria-selected', 'true');
    await expect(row('readme.md')).toBeVisible();

    const setLocale = (locale: string) =>
      page.evaluate((language) => {
        localStorage.setItem('mivark.locale', language);
        window.dispatchEvent(new StorageEvent('storage', { key: 'mivark.locale' }));
      }, locale);
    await setLocale('en');
    await expect(group.getByRole('alert')).toContainText('Could not read the folder');
    await expect(group.getByRole('alert')).toContainText('You do not have permission');
    await expect(group.getByRole('button', { name: 'Retry' })).toBeVisible();

    await setLocale('ja');
    await expect(group.getByRole('alert')).toContainText('アクセスする権限がありません');
    await page.evaluate(() => {
      (window as unknown as { __notesDenied: boolean }).__notesDenied = false;
    });
    await group.getByRole('button', { name: '再試行' }).click();
    await expect(group.getByRole('alert')).toHaveCount(0);
    await expect(row('deep')).toHaveAttribute('aria-expanded', 'true');
    await expect(row('keep.md')).toBeVisible();
  });

  test('a delayed refresh from the old project cannot change the new project tree', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /打开文件夹/ }).click();
    const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
    await expect(row('readme.md')).toBeVisible();
    await page.evaluate(() => {
      const state = window as unknown as {
        __MIVARK_MOCK_IPC__: IpcBackend;
        __MIVARK_MOCK_FILES__: Record<string, MockFile>;
        __finishOldRefresh?: () => void;
        __oldRefresh?: Promise<DirListing>;
      };
      state.__MIVARK_MOCK_FILES__['/other/fresh.md'] = { kind: 'markdown', text: '# Fresh' };
      state.__MIVARK_MOCK_FILES__['/proj/stale.md'] = { kind: 'markdown', text: '# Stale' };
      const backend = state.__MIVARK_MOCK_IPC__;
      backend.pick_folder = () => Promise.resolve('/other');
      const list = backend.list_directory;
      backend.list_directory = (args) => {
        const result = list(args);
        if (args.path !== '/proj') return result;
        const delayed = new Promise<DirListing>((resolve) => {
          state.__finishOldRefresh = () => resolve(result);
        });
        state.__oldRefresh = delayed;
        return delayed;
      };
    });
    await page.evaluate(() => window.dispatchEvent(new FocusEvent('focus')));
    await page.waitForFunction(() => '__finishOldRefresh' in window);
    await page.evaluate(() =>
      (
        window as unknown as { __mivark: { runMenuAction(action: string): Promise<void> } }
      ).__mivark.runMenuAction('open-folder'),
    );
    await expect(row('fresh.md')).toBeVisible();
    await row('fresh.md').focus();
    await page.evaluate(async () => {
      const state = window as unknown as {
        __finishOldRefresh: () => void;
        __oldRefresh: Promise<DirListing>;
      };
      state.__finishOldRefresh();
      await state.__oldRefresh;
    });
    await expect(row('fresh.md')).toBeFocused();
    await expect(row('fresh.md')).toHaveAttribute('aria-selected', 'true');
    await expect(row('stale.md')).toHaveCount(0);
  });

  test('reopening a project restores open tabs, their order, and the active file', async ({
    page,
  }) => {
    await page.goto('/');
    const openFolder = () => page.getByRole('button', { name: /打开文件夹/ }).click();
    const tab = (name: string) => page.getByRole('tab', { name, exact: true });
    await openFolder();
    await page.getByRole('treeitem', { name: 'readme.md' }).dblclick();
    await tab('readme.md').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '固定', exact: true }).click();
    await page.getByRole('treeitem', { name: 'notes', exact: true }).click();
    await page.getByRole('treeitem', { name: 'todo.md' }).dblclick();
    await page.getByRole('treeitem', { name: 'data.json' }).click();
    await tab('todo.md').click();

    // Opening the start page to select a project leaves the last file selected
    // for the next visit to that project.
    await page.evaluate(() =>
      (
        window as unknown as { __mivark: { runMenuAction(action: string): Promise<void> } }
      ).__mivark.runMenuAction('open-welcome'),
    );
    await page.reload();
    await openFolder();

    await expect(page.getByRole('tab')).toHaveText(['readme.md', 'todo.md', 'data.json']);
    await expect(page.getByTestId('tab').filter({ has: tab('readme.md') })).toHaveAttribute(
      'data-pinned',
      'true',
    );
    await expect(tab('todo.md')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('tab').filter({ has: tab('data.json') })).toHaveClass(
      /\bpreview\b/,
    );
  });

  test('reveals a background tab in a hidden sidebar with collapsed ancestors', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /打开文件夹/ }).click();
    const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
    await row('notes').click();
    await row('todo.md').dblclick();
    await row('notes').click();
    await row('data.json').click();
    await page.getByRole('button', { name: '隐藏侧边栏' }).click();

    const tab = page.getByRole('tab', { name: 'todo.md' });
    await tab.press('Shift+F10');
    await page.getByRole('menuitem', { name: '在侧边栏定位' }).click();
    await expect(page.getByTestId('explorer')).toBeVisible();
    await expect(row('notes')).toHaveAttribute('aria-expanded', 'true');
    await expect(row('todo.md')).toBeFocused();
    await expect(row('todo.md')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tab', { name: 'data.json' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  test('opens the containing folder in the sidebar for a standalone file', async ({ page }) => {
    await page.goto('/');
    await page.waitForFunction(() => '__mivark' in window);
    await page.evaluate(() =>
      (
        window as unknown as { __mivark: { openPaths(paths: string[]): Promise<void> } }
      ).__mivark.openPaths(['/proj/notes/todo.md']),
    );
    await page.getByRole('tab', { name: 'todo.md' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '在侧边栏定位' }).click();
    await expect(page.getByRole('tree', { name: 'notes' })).toBeVisible();
    await expect(page.getByRole('treeitem', { name: 'todo.md' })).toBeFocused();
    await expect(page.getByTestId('tab')).toHaveCount(1);
  });

  test('drags a file into a folder and moves that folder with the context menu', async ({
    page,
  }) => {
    await page.goto('/');
    await page.evaluate(() => {
      const { __MIVARK_MOCK_FILES__: files } = window as unknown as {
        __MIVARK_MOCK_FILES__: Record<string, MockFile>;
      };
      files['/proj/archive/keep.md'] = { kind: 'markdown', text: '# Keep' };
    });
    await page.getByRole('button', { name: /打开文件夹/ }).click();
    const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
    await row('data.json').dblclick();
    const tab = page.getByRole('tab', { name: 'data.json' });
    const id = await page.getByTestId('tab').getAttribute('data-tab-id');
    const from = (await row('data.json').boundingBox())!;
    const to = (await row('notes').boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
    await expect(row('notes')).toHaveAttribute('data-drop-target', 'true');
    await page.mouse.up();
    await expect(tab).toHaveAttribute('title', '/proj/notes/data.json');
    expect(await readMockFile(page, '/proj/data.json')).toBeUndefined();

    await row('notes').press('Shift+F10');
    await page.getByRole('menuitem', { name: '移动到…' }).click();
    const picker = page.getByRole('dialog', { name: '移动「notes」到' });
    await expect(picker.getByRole('treeitem', { name: 'proj', exact: true })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await expect(picker.getByRole('treeitem', { name: 'notes', exact: true })).toHaveCount(0);
    await expect(picker.getByRole('button', { name: '移动到此处' })).toBeDisabled();
    await picker.getByRole('treeitem', { name: 'archive', exact: true }).click();
    await expect(picker.getByRole('treeitem', { name: 'archive', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await picker.getByRole('button', { name: '移动到此处' }).click();
    await expect(tab).toHaveAttribute('title', '/proj/archive/notes/data.json');
    await expect(page.getByTestId('tab')).toHaveCount(1);
    await expect(page.getByTestId('tab')).toHaveAttribute('data-tab-id', id!);
    expect(await readMockFile(page, '/proj/archive/notes/data.json')).toMatchObject({
      kind: 'json',
    });
    expect(await readMockFile(page, '/proj/notes/data.json')).toBeUndefined();
  });

  test('splits tabs horizontally and vertically with independent editors and commands', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /打开文件夹/ }).click();
    await page.getByRole('treeitem', { name: 'readme.md' }).dblclick();
    await page.getByRole('treeitem', { name: 'notes', exact: true }).click();
    await page.getByRole('treeitem', { name: 'todo.md' }).dblclick();
    const todo = page.getByRole('tab', { name: 'todo.md' });
    await todo.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '向右分屏' }).click();

    const left = page.getByRole('region', { name: '左侧窗格' });
    const right = page.getByRole('region', { name: '右侧窗格' });
    await expect(left.getByRole('tab', { name: 'readme.md' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(right.getByRole('tab', { name: 'todo.md' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(left.getByRole('heading', { name: 'Readme' })).toBeVisible();
    await expect(right.getByRole('heading', { name: 'Todo' })).toBeVisible();
    expect((await left.boundingBox())!.x).toBeLessThan((await right.boundingBox())!.x);
    const divider = page.getByRole('separator', { name: '调整分屏大小' });
    await divider.press('ArrowRight');
    await expect(divider).toHaveAttribute('aria-valuenow', '55');

    await left.getByRole('tab', { name: 'readme.md' }).click();
    await left.getByTestId('mode-source').click();
    const source = (pane: typeof left) => pane.locator('.cm-content');
    await source(left).click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type('\nLeft draft');
    await right.getByRole('tab', { name: 'todo.md' }).click();
    await right.getByTestId('mode-source').click();
    await source(right).click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type('\nRight draft');
    await page.keyboard.press('ControlOrMeta+s');
    await expect
      .poll(() => readMockFile(page, '/proj/notes/todo.md'))
      .toMatchObject({
        text: expect.stringContaining('Right draft'),
      });
    expect(await readMockFile(page, '/proj/readme.md')).toMatchObject({
      text: '# Readme\n\nProject root.\n',
    });
    await right.getByRole('button', { name: '搜索文档' }).click();
    await expect(right.getByRole('textbox', { name: '查找', exact: true })).toBeFocused();
    await expect(left.getByRole('textbox', { name: '查找', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');

    await right.getByRole('tab', { name: 'todo.md' }).press('Shift+F10');
    await page.getByRole('menuitem', { name: '向下分屏' }).click();
    const top = page.getByRole('region', { name: '上方窗格' });
    const bottom = page.getByRole('region', { name: '下方窗格' });
    expect((await top.boundingBox())!.y).toBeLessThan((await bottom.boundingBox())!.y);
    await expect(source(top)).toContainText('Left draft');
    await expect(source(bottom)).toContainText('Right draft');
    await top.getByRole('button', { name: '关闭上方窗格' }).click();
    await expect(divider).toHaveCount(0);
    await expect(page.getByRole('tab', { name: 'todo.md' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const readme = page.getByRole('tab', { name: 'readme.md' });
    await readme.click();
    await expect(page.locator('.cm-content')).toContainText('Left draft');
  });

  test('opens new tabs in an empty pane and keeps the other pane visible during previews', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /打开文件夹/ }).click();
    const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
    await row('readme.md').dblclick();
    await page.getByRole('tab', { name: 'readme.md' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '向下分屏' }).click();
    const top = page.getByRole('region', { name: '上方窗格' });
    const bottom = page.getByRole('region', { name: '下方窗格' });
    await expect(bottom).toHaveAttribute('data-active-pane', 'true');
    await expect(bottom.getByText('选择标签页，或在此处打开文件。')).toBeVisible();
    await row('data.json').click();
    await expect(bottom.getByRole('tab', { name: 'data.json' })).toBeVisible();
    await expect(bottom.getByTestId('json-raw')).toBeVisible();
    await top.getByRole('tab', { name: 'readme.md' }).click();
    await row('notes').click();
    await row('todo.md').click();
    await expect(top.getByRole('tab', { name: 'todo.md' })).toBeVisible();
    await expect(top.getByRole('heading', { name: 'Todo' })).toBeVisible();
    await expect(bottom.getByTestId('json-raw')).toBeVisible();
    await top.getByRole('button', { name: '关闭 todo.md' }).click();
    await expect(top.getByRole('tab', { name: 'readme.md' })).toBeVisible();
    await expect(bottom.getByTestId('json-raw')).toBeVisible();
  });

  test('toggle the explorer, save all dirty tabs, and close the folder', async ({ page }) => {
    await page.goto('/');
    await page.waitForFunction(() => '__mivark' in window);
    await page.evaluate(() => {
      void (
        window as unknown as {
          __mivark: { runMenuAction: (a: string) => Promise<void> };
        }
      ).__mivark.runMenuAction('open-folder');
    });
    await expect(page.getByTestId('explorer')).toBeVisible();

    await page.locator('.explorer-row', { hasText: 'readme.md' }).dblclick(); // pinned
    await expect(page.getByTestId('tab')).toHaveCount(1);
    // Make it dirty through the source editor.
    await page.getByTestId('mode-source').click();
    await page.locator('.cm-content').click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type('\nChanged.');
    await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'true');

    await page.evaluate(() => {
      void (
        window as unknown as {
          __mivark: { runMenuAction: (a: string) => Promise<void> };
        }
      ).__mivark.runMenuAction('save-all');
    });
    await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false', { timeout: 5000 });
    const saved = await page.evaluate(() => {
      const files = (
        window as unknown as { __MIVARK_MOCK_FILES__: Record<string, { text: string }> }
      ).__MIVARK_MOCK_FILES__;
      return files['/proj/readme.md']?.text ?? '';
    });
    expect(saved).toContain('Changed.');

    await page.getByRole('treeitem', { name: 'notes' }).click();
    await expect(page.getByRole('treeitem', { name: 'todo.md' })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+Shift+E', { delay: 40 });
    await expect(page.getByTestId('explorer')).toBeHidden();
    await page.keyboard.press('ControlOrMeta+Shift+E');
    await expect(page.getByRole('treeitem', { name: 'todo.md' })).toBeVisible();
    await page.getByRole('button', { name: '隐藏侧边栏' }).click();
    await expect(page.getByTestId('explorer')).toBeHidden();
    await page.getByRole('button', { name: '显示侧边栏' }).click();
    await expect(page.getByRole('tab', { name: 'readme.md' })).toBeVisible();

    await page.evaluate(() => {
      void (
        window as unknown as {
          __mivark: { runMenuAction: (a: string) => Promise<void> };
        }
      ).__mivark.runMenuAction('close-folder');
    });
    await expect(page.getByTestId('explorer')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '显示侧边栏' })).toBeDisabled();
  });
});

test('only reorders tabs within their own pinned group', async ({ page }) => {
  const names = ['first.md', 'second.md', 'third.md', 'fourth.md'];
  await installMockIpc(page, {
    files: Object.fromEntries(
      names.map((name) => [`/proj/${name}`, { kind: 'markdown', text: name }]),
    ),
  });
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(
    (paths) => {
      void (
        window as unknown as { __mivark: { openPaths(paths: string[]): Promise<void> } }
      ).__mivark.openPaths(paths);
    },
    names.map((name) => `/proj/${name}`),
  );
  const tab = (name: string) => page.getByRole('tab', { name, exact: true });
  for (const name of names.slice(0, 2)) {
    await tab(name).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '固定', exact: true }).click();
  }
  const drag = async (from: string, to: string, cancel = false) => {
    const source = (await tab(from).boundingBox())!;
    const target = (await tab(to).boundingBox())!;
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 8 });
    if (cancel) await page.keyboard.press('Escape');
    await page.mouse.up();
  };
  const tabs = page.getByRole('tab');

  await drag('first.md', 'second.md');
  await expect(tabs).toHaveText(['second.md', 'first.md', '起始页', 'third.md', 'fourth.md']);
  await drag('fourth.md', 'third.md');
  const reordered = ['second.md', 'first.md', '起始页', 'fourth.md', 'third.md'];
  await expect(tabs).toHaveText(reordered);
  await drag('third.md', 'second.md');
  await drag('first.md', 'fourth.md');
  await drag('third.md', 'fourth.md', true);
  await expect(tabs).toHaveText(reordered);
  await expect(tab('fourth.md')).toHaveAttribute('aria-selected', 'true');

  await tab('third.md').press('Shift+F10');
  await expect(page.getByRole('menuitem', { name: '向右移动' })).toBeDisabled();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(tabs).toHaveText(['second.md', 'first.md', '起始页', 'third.md', 'fourth.md']);
  await expect(tab('third.md')).toBeFocused();
});

test('the tab strip scrolls with the wheel and its arrows stop at either end', async ({ page }) => {
  await page.setViewportSize({ width: 740, height: 600 });
  const names = Array.from({ length: 8 }, (_, index) => `Long tab name ${index + 1}.md`);
  await installMockIpc(page, {
    files: Object.fromEntries(
      names.map((name) => [`/proj/${name}`, { kind: 'markdown', text: '# Test\n' }]),
    ),
  });
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(
    (paths) => {
      void (
        window as unknown as { __mivark: { openPaths(paths: string[]): Promise<void> } }
      ).__mivark.openPaths(paths);
    },
    names.map((name) => `/proj/${name}`),
  );
  const bar = page.getByTestId('tab-bar');
  const first = page.getByRole('tab', { name: '起始页' });
  const last = page.getByRole('tab', { name: names.at(-1) });
  const previous = page.getByRole('button', { name: '上一个标签页' });
  const next = page.getByRole('button', { name: '下一个标签页' });
  await expect(bar).toHaveCSS('scrollbar-width', 'none');
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(next).toBeDisabled();
  await previous.click();
  await expect(page.getByRole('tab', { name: names.at(-2) })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await next.click();
  await expect(last).toHaveAttribute('aria-selected', 'true');
  const offset = () => bar.evaluate((element) => element.scrollLeft);
  await expect.poll(offset).toBeGreaterThan(0);
  await bar.hover();
  await page.mouse.wheel(0, -1500);
  await expect.poll(offset).toBe(0);
  await page.mouse.wheel(0, 300);
  await expect.poll(offset).toBeGreaterThan(0);
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await page.mouse.wheel(0, -1500);
  await expect.poll(offset).toBe(0);
  await first.click();
  await expect(previous).toBeDisabled();
  await next.click();
  await expect(page.getByRole('tab', { name: names[0] })).toHaveAttribute('aria-selected', 'true');

  await page.getByTestId('mode-source').click();
  const rightEdge = (selector: string) =>
    page.locator(selector).evaluate((element) => element.getBoundingClientRect().right);
  await expect(page.locator('.cm-gutters')).toBeVisible();
  await page.evaluate(() =>
    (
      window as unknown as { __mivark: { setPref(prefs: { fontSize: number }): void } }
    ).__mivark.setPref({ fontSize: 40 }),
  );
  await expect
    .poll(() =>
      page.locator('.cm-gutters').evaluate((element) => element.getBoundingClientRect().width),
    )
    .toBeGreaterThan(57);
  await expect
    .poll(async () =>
      Math.abs((await rightEdge('.tab-navigation')) - (await rightEdge('.cm-gutters'))),
    )
    .toBeLessThan(0.5);
});

test('keeps a preview on double click and preserves pinned tabs when closing others', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {
      '/proj/first.md': { kind: 'markdown', text: '# First' },
      '/proj/second.md': { kind: 'markdown', text: '# Second' },
      '/proj/third.md': { kind: 'markdown', text: '# Third' },
    },
  });
  await page.goto('/');
  await page.getByRole('button', { name: /打开文件夹/ }).click();
  const file = (name: string) => page.getByRole('treeitem', { name, exact: true });
  const tab = (name: string) => page.getByRole('tab', { name, exact: true });
  await file('first.md').click();
  await tab('first.md').dblclick();
  await file('second.md').click();
  await expect(tab('first.md')).toBeVisible();
  await tab('second.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '固定', exact: true }).click();
  await expect(page.getByRole('tab').first()).toHaveAccessibleName('second.md');
  await tab('first.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '固定', exact: true }).click();
  await expect(page.getByRole('tab').nth(0)).toHaveAccessibleName('second.md');
  await expect(page.getByRole('tab').nth(1)).toHaveAccessibleName('first.md');

  await file('third.md').click();
  await expect(page.getByTestId('tab')).toHaveCount(3);
  await tab('first.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '关闭其他' }).click();
  await expect(tab('third.md')).toHaveCount(0);
  await expect(tab('first.md')).toBeVisible();
  await expect(tab('second.md')).toBeVisible();
  await file('third.md').click();
  await tab('first.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '关闭右侧所有' }).click();
  await expect(tab('third.md')).toHaveCount(0);
  await expect(tab('second.md')).toBeVisible();
});

test('pinned tabs stay stationary while wheel scrolling moves only the regular tab strip', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 600 });
  const names = [
    'pin-one.md',
    'pin-two.md',
    ...Array.from({ length: 8 }, (_, index) => `Overflow regular tab ${index + 1}.md`),
  ];
  await installMockIpc(page, {
    files: Object.fromEntries(
      names.map((name) => [`/proj/${name}`, { kind: 'markdown', text: '# Tab\n' }]),
    ),
  });
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(
    (paths) =>
      (
        window as unknown as { __mivark: { openPaths(paths: string[]): Promise<void> } }
      ).__mivark.openPaths(paths),
    names.map((name) => `/proj/${name}`),
  );
  const tab = (name: string) => page.getByRole('tab', { name, exact: true });
  for (const name of ['pin-one.md', 'pin-two.md']) {
    await tab(name).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '固定', exact: true }).click();
  }

  const pinnedGroup = page.getByTestId('tab-pinned-group');
  const bar = page.getByTestId('tab-bar');
  await expect(pinnedGroup).toBeVisible();
  const pinnedBefore = (await pinnedGroup.boundingBox())!;
  const offset = () => bar.evaluate((el) => el.scrollLeft);
  await bar.hover();
  await page.mouse.wheel(0, 1200);
  await expect.poll(offset).toBeGreaterThan(0);

  // Wheel over pinned group must not scroll either pinned tabs or regular tabs.
  const initialOffset = await offset();
  await tab('pin-one.md').hover();
  await page.mouse.wheel(0, -1200);
  await page.mouse.wheel(0, 1200);
  expect(await offset()).toBe(initialOffset);
  expect((await pinnedGroup.boundingBox())!.x).toBe(pinnedBefore.x);

  // Wheel over regular tabs scrolls only regular tabs; pinned tabs stay in place.
  await bar.hover();
  await page.mouse.wheel(0, -1500);
  await expect.poll(offset).toBe(0);
  expect((await pinnedGroup.boundingBox())!.x).toBe(pinnedBefore.x);
  expect((await tab('pin-one.md').boundingBox())!.x).toBeGreaterThanOrEqual(pinnedBefore.x);

  // Left/right navigation arrows still step through tabs and reveal the active regular tab.
  const previous = page.getByRole('button', { name: '上一个标签页' });
  const next = page.getByRole('button', { name: '下一个标签页' });
  await tab(names.at(-1)!).click();
  await expect.poll(offset).toBeGreaterThan(0);
  await expect(next).toBeDisabled();
  await previous.click();
  await expect(tab(names.at(-2)!)).toHaveAttribute('aria-selected', 'true');
});

test('tabs are full-height square-cornered without extra dividers and vertical scrollbars are thin', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {
      '/proj/alpha.md': {
        kind: 'markdown',
        text: Array.from({ length: 80 }, (_, index) => `- Item ${index + 1}`).join('\n') + '\n',
      },
      '/proj/beta.md': { kind: 'markdown', text: '# Beta\n' },
      '/proj/gamma.md': { kind: 'markdown', text: '# Gamma\n' },
    },
  });
  await page.goto('/');
  await expect(page.locator('.welcome-scroll')).toBeVisible();
  expect(
    await page.locator('.welcome-scroll').evaluate((el) => getComputedStyle(el).scrollbarWidth),
  ).toBe('thin');

  await page.getByRole('button', { name: /打开文件夹/ }).click();
  await expect(page.getByTestId('explorer')).toBeVisible();

  const file = (name: string) => page.getByRole('treeitem', { name, exact: true });
  const tab = (name: string) => page.getByRole('tab', { name, exact: true });
  await file('alpha.md').click();
  await tab('alpha.md').dblclick();
  await file('beta.md').click();
  await tab('beta.md').dblclick();
  await file('gamma.md').click();

  await tab('alpha.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '固定', exact: true }).click();
  await tab('alpha.md').click();

  const metrics = await page.evaluate(() => {
    const row = document.querySelector<HTMLElement>('.tab-row')!;
    const nav = document.querySelector<HTMLElement>('.tab-navigation')!;
    const pinnedGroup = document.querySelector<HTMLElement>('[data-testid="tab-pinned-group"]')!;
    const bar = document.querySelector<HTMLElement>('[data-testid="tab-bar"]')!;
    const tabs = Array.from(document.querySelectorAll<HTMLElement>('.tab'));
    const barRect = bar.getBoundingClientRect();
    const rowStyle = getComputedStyle(row);
    const rowRect = row.getBoundingClientRect();
    return {
      rowBorderBottom: rowStyle.borderBottomWidth,
      rowBoxShadow: rowStyle.boxShadow,
      rowBottom: rowRect.bottom,
      navBorderRight: getComputedStyle(nav).borderRightWidth,
      pinnedBorderRight: getComputedStyle(pinnedGroup).borderRightWidth,
      barHeight: barRect.height,
      barScrollbarWidth: getComputedStyle(bar).scrollbarWidth,
      explorerScrollbarWidth: getComputedStyle(document.querySelector('.explorer-body')!)
        .scrollbarWidth,
      readerScrollbarWidth: getComputedStyle(document.querySelector('.reader-scroll')!)
        .scrollbarWidth,
      tabs: tabs.map((t, index) => {
        const s = getComputedStyle(t);
        const r = t.getBoundingClientRect();
        const prevR = index > 0 ? tabs[index - 1]!.getBoundingClientRect() : null;
        return {
          active: t.classList.contains('active'),
          boxShadow: s.boxShadow,
          bottom: r.bottom,
          borderRadius: s.borderRadius,
          borderTop: s.borderTopWidth,
          borderBottom: s.borderBottomWidth,
          borderLeft: s.borderLeftWidth,
          borderRight: s.borderRightWidth,
          height: r.height,
          gapFromPrev: prevR ? r.left - prevR.right : 0,
        };
      }),
    };
  });

  expect(metrics.rowBorderBottom).toBe('0px');
  expect(metrics.rowBoxShadow).not.toBe('none');
  expect(metrics.navBorderRight).toBe('0px');
  expect(metrics.pinnedBorderRight).toBe('0px');
  expect(metrics.barScrollbarWidth).toBe('none');
  expect(metrics.explorerScrollbarWidth).toBe('thin');
  expect(metrics.readerScrollbarWidth).toBe('thin');
  expect(metrics.tabs.length).toBe(3);
  for (const [index, t] of metrics.tabs.entries()) {
    expect(t.borderRadius).toBe('0px');
    expect(t.borderTop).toBe('0px');
    expect(t.borderBottom).toBe('0px');
    expect(t.borderRight).toBe('0px');
    expect(t.borderLeft).toBe(index === 0 ? '0px' : '1px');
    expect(Math.abs(t.height - metrics.barHeight)).toBeLessThan(0.5);
    expect(Math.abs(t.bottom - metrics.rowBottom)).toBeLessThan(0.5);
    if (t.active) {
      expect(t.boxShadow).toBe('none');
    } else {
      expect(t.boxShadow).not.toBe('none');
    }
    if (index > 0) expect(Math.abs(t.gapFromPrev)).toBeLessThan(0.5);
  }

  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  expect(
    await page
      .locator('.rich-editor-wrap > div:not([class])')
      .evaluate((el) => getComputedStyle(el).scrollbarWidth),
  ).toBe('thin');

  await page.getByTestId('mode-source').click();
  await expect(page.locator('.cm-scroller')).toBeVisible();
  expect(
    await page.locator('.cm-scroller').evaluate((el) => getComputedStyle(el).scrollbarWidth),
  ).toBe('thin');
});

test('displays all files, opens extensionless text for editing, reports unreadable files, and keeps root actions inside row bounds', async ({
  page,
}) => {
  const manyFiles: Record<string, MockFile> = {
    '/proj/notes': { kind: 'text', text: 'hello without extension\n' },
    '/proj/archive.bin': { kind: null, text: '' },
    '/proj/readme.md': { kind: 'markdown', text: '# Readme\n' },
  };
  for (let i = 1; i <= 40; i++) {
    manyFiles[`/proj/item-${String(i).padStart(2, '0')}.md`] = {
      kind: 'markdown',
      text: `# Item ${i}\n`,
    };
  }
  await installMockIpc(page, { files: manyFiles });
  await page.setViewportSize({ width: 900, height: 500 });
  await page.goto('/');
  await page.getByRole('button', { name: /打开文件夹/ }).click();

  const explorer = page.getByTestId('explorer');
  const rootRow = explorer.getByRole('treeitem', { name: 'proj', exact: true });
  const notesRow = explorer.getByRole('treeitem', { name: 'notes', exact: true });
  const binaryRow = explorer.getByRole('treeitem', { name: 'archive.bin', exact: true });

  await expect(notesRow).toBeVisible();
  await expect(binaryRow).toBeVisible();

  // Root actions stay inside the root row's background box even when the sidebar scrolls.
  await rootRow.hover();
  const actions = page.getByTestId('explorer-root-actions');
  await expect(actions).toHaveCSS('opacity', '1');
  const rootBox = (await rootRow.boundingBox())!;
  const actionsBox = (await actions.boundingBox())!;
  expect(actionsBox.x + actionsBox.width).toBeLessThanOrEqual(rootBox.x + rootBox.width);

  // Clicking an extensionless text file opens it in the text editor and allows editing + saving.
  await notesRow.click();
  const editor = page.getByRole('textbox', { name: '文本编辑器' });
  await expect(editor).toBeVisible();
  await expect(editor).toHaveText('hello without extension');
  await editor.fill('edited without extension');
  await page.keyboard.press('ControlOrMeta+s');
  expect((await readMockFile(page, '/proj/notes'))?.text).toBe('edited without extension');

  // Clicking an unreadable binary file shows a toast and does not create a new tab.
  await binaryRow.click();
  await expect(page.getByTestId('toasts')).toContainText('不支持的文件类型');
  await expect(page.getByTestId('tab')).toHaveCount(1);
});
