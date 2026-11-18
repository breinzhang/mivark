import { expect, test } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

// Light/dark/system theme switching (status-bar toggle + persistence + editors).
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

test('boots in system mode → resolves to OS scheme, toggle cycles and persists', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light'); // OS is light here
  await expect(page.getByTestId('theme-toggle')).toHaveText('跟随系统');

  await page.getByTestId('theme-toggle').click(); // system → light
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.getByTestId('theme-toggle')).toHaveText('浅色');

  await page.getByTestId('theme-toggle').click(); // light → dark
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByTestId('theme-toggle')).toHaveText('深色');
  // Dark really applies: body background flips to the dark variable value.
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(bg).toBe('rgb(30, 30, 32)'); // #1e1e20

  // Persisted for the next launch.
  const stored = await page.evaluate(() => localStorage.getItem('mivark.prefs'));
  expect(stored).toContain('"theme":"dark"');

  await page.getByTestId('theme-toggle').click(); // dark → system
  await expect(page.getByTestId('theme-toggle')).toHaveText('跟随系统');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('dark mode restyles source editor (CodeMirror follows CSS variables)', async ({ page }) => {
  await page.goto('/');
  // system → light → dark via the toggle.
  await page.getByTestId('theme-toggle').click();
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
