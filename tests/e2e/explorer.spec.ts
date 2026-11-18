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
    await expect(page.locator('.ProseMirror, [contenteditable="true"]').first()).toBeVisible();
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

  test('close folder removes the explorer; save-all persists dirty tabs', async ({ page }) => {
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

    // Close folder via the explorer header button.
    await page.locator('.explorer-close').click();
    await expect(page.getByTestId('explorer')).toHaveCount(0);
  });
});
