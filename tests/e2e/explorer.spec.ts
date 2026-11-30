import { expect, test } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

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

  test('open folder → tree lists files; single click previews; double click pins', async ({
    page,
  }) => {
    await page.goto('/');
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

  test('toggle the explorer, save all dirty tabs, and close the folder', async ({ page }) => {
    await page.goto('/');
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
    await page.getByRole('button', { name: '隐藏侧边栏' }).click();
    await expect(page.getByTestId('explorer')).toBeHidden();
    await page.getByRole('button', { name: '显示侧边栏' }).click();
    await expect(page.getByRole('treeitem', { name: 'todo.md' })).toBeVisible();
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
