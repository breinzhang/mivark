import { expect, test } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

// Light/dark theme switching (status-bar toggle + persistence + editors).
// Playwright defaults to a light prefers-color-scheme.

test.beforeEach(async ({ page }) => {
  await installMockIpc(page, {
    files: {
      '/docs/readme.md': {
        kind: 'markdown',
        text: '# Hello\n\nParagraph with `code`.\n',
      },
    },
  });
});

test('theme starts in the OS scheme, toggles between light and dark, and persists', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light'); // OS is light here
  await expect(page.getByTestId('theme-toggle')).toHaveAccessibleName('切换为深色模式');

  await page.getByTestId('theme-toggle').click(); // light → dark
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByTestId('theme-toggle')).toHaveAccessibleName('切换为浅色模式');
  // Dark really applies: body background flips to the dark variable value.
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(bg).toBe('rgb(30, 30, 32)'); // #1e1e20

  // Persisted for the next launch.
  const stored = await page.evaluate(() => localStorage.getItem('mivark.prefs'));
  expect(stored).toContain('"theme":"dark"');

  await page.getByTestId('theme-toggle').click(); // dark → light
  await expect(page.getByTestId('theme-toggle')).toHaveAccessibleName('切换为深色模式');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('dark mode restyles source editor (CodeMirror follows CSS variables)', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('theme-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/readme.md']);
  });
  await page.getByTestId('mode-source').click();
  const editor = page.locator('.cm-editor');
  await expect(editor).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const fg = await editor.evaluate((el) => getComputedStyle(el).color);
  const bg = await editor.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(fg).toBe('rgb(232, 232, 234)'); // #e8e8ea — light text
  expect(bg).toBe('rgb(30, 30, 32)'); // #1e1e20 — dark surface
});
