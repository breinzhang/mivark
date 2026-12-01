import { expect, test, type Locator, type Page } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

const markdown = '# Hello\n\nParagraph with `code`.\n';
const json = '{\n  "name": "mivark"\n}\n';
const diagramMarkdown = [
  '# Diagrams',
  '',
  '```mermaid',
  'flowchart TD',
  '  A --> B',
  '```',
  '',
  '```javascript',
  'const x = 1',
  '```',
  '',
].join('\n');

async function openDocument(page: Page, path: string) {
  await page.evaluate(
    (path) =>
      (
        window as unknown as { __mivark: { openPaths: (paths: string[]) => Promise<void> } }
      ).__mivark.openPaths([path]),
    path,
  );
}

async function openSettings(page: Page) {
  await page.keyboard.press('Control+,');
  const dialog = page.getByRole('dialog', { name: '设置' });
  await expect(dialog).toBeVisible();
  return dialog;
}

function settingsThemePicker(dialog: Locator) {
  return dialog.getByRole('button', { name: /^主题：/ });
}

async function chooseTheme(dialog: Locator, name: string) {
  await settingsThemePicker(dialog).click();
  await dialog.getByRole('radio', { name, exact: true }).click();
  await expect(settingsThemePicker(dialog)).toHaveAttribute('aria-expanded', 'false');
}

function statusThemePicker(page: Page) {
  return page.getByRole('combobox', { name: '切换主题' });
}

function documentText(page: Page) {
  return page.evaluate(
    () =>
      (
        window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
      ).__mivark.docState().canonicalText,
  );
}

test.beforeEach(async ({ page }) => {
  await installMockIpc(page, {
    files: {
      '/docs/readme.md': { kind: 'markdown', text: markdown },
      '/docs/long.md': { kind: 'markdown', text: markdown.repeat(80) },
      '/docs/diagram.md': { kind: 'markdown', text: diagramMarkdown },
      '/docs/data.json': { kind: 'json', text: json },
    },
  });
});

test('status bar applies any theme and preserves the selection across reloads', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light'); // OS is light here
  const picker = statusThemePicker(page);
  await expect(picker).toHaveValue('light');
  await expect(picker.locator('option')).toHaveCount(9);
  await picker.focus();
  await expect(picker).toHaveCSS('outline-style', 'none');
  await expect(page.locator('.status-theme-picker')).toHaveCSS('outline-style', 'none');

  await picker.selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  // Dark really applies: body background flips to the dark variable value.
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(bg).toBe('rgb(30, 30, 32)'); // #1e1e20

  await picker.selectOption('nord');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');
  await page.reload();
  await expect(picker).toHaveValue('nord');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');

  await picker.selectOption('light');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('dark mode restyles source editor (CodeMirror follows CSS variables)', async ({ page }) => {
  await page.goto('/');
  await statusThemePicker(page).selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await openDocument(page, '/docs/readme.md');
  await page.getByTestId('mode-source').click();
  const editor = page.locator('.cm-editor');
  await expect(editor).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const fg = await editor.evaluate((el) => getComputedStyle(el).color);
  const bg = await editor.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(fg).toBe('rgb(232, 232, 234)'); // #e8e8ea — light text
  expect(bg).toBe('rgb(30, 30, 32)'); // #1e1e20 — dark surface
});

test('settings apply each palette immediately and sync it across windows and reloads', async ({
  page,
  context,
}) => {
  await page.goto('/');
  const secondWindow = await context.newPage();
  await installMockIpc(secondWindow, { files: {} });
  await secondWindow.goto('/');
  const dialog = await openSettings(page);
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  const variants = [
    ['Mivark 浅色', 'light', 'light', 'rgb(255, 255, 255)'],
    ['Mivark 深色', 'dark', 'dark', 'rgb(30, 30, 32)'],
    ['Catppuccin Latte', 'catppuccin-latte', 'light', 'rgb(239, 241, 245)'],
    ['Catppuccin Frappé', 'catppuccin-frappe', 'dark', 'rgb(48, 52, 70)'],
    ['Catppuccin Macchiato', 'catppuccin-macchiato', 'dark', 'rgb(36, 39, 58)'],
    ['Catppuccin Mocha', 'catppuccin-mocha', 'dark', 'rgb(30, 30, 46)'],
    ['Solarized Light', 'solarized-light', 'light', 'rgb(253, 246, 227)'],
    ['Nord', 'nord', 'dark', 'rgb(46, 52, 64)'],
    ['Dracula', 'dracula', 'dark', 'rgb(40, 42, 54)'],
  ] as const;
  for (const [name, id, scheme, background] of variants) {
    const picker = settingsThemePicker(dialog);
    await picker.click();
    const options = dialog.getByRole('radiogroup', { name: '主题' });
    const trigger = (await picker.boundingBox())!;
    for (const option of await options.locator('label').all()) {
      const bounds = (await option.boundingBox())!;
      expect(bounds.x).toBeCloseTo(trigger.x, 0);
      expect(bounds.width).toBeCloseTo(trigger.width, 0);
    }
    await options.getByText(name, { exact: true }).click();
    await expect(picker).toHaveAttribute('aria-expanded', 'false');
    await expect(settingsThemePicker(dialog)).toHaveAccessibleName(`主题：${name}`);
    await expect(page.locator('html')).toHaveAttribute('data-theme', id);
    await expect(page.locator('html')).toHaveCSS('color-scheme', scheme);
    await expect(page.locator('body')).toHaveCSS('background-color', background);
    await expect(dialog.locator(`.theme-swatch[data-theme="${id}"]`)).toHaveCSS(
      'background-color',
      background,
    );
  }
  await expect(secondWindow.locator('html')).toHaveAttribute('data-theme', 'dracula');

  await settingsThemePicker(dialog).press('ArrowDown');
  await dialog.getByRole('radio', { name: 'Dracula' }).press('ArrowLeft');
  await expect(dialog.getByRole('radio', { name: 'Nord' })).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(settingsThemePicker(dialog)).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');
  await expect(statusThemePicker(page)).toHaveValue('nord');
  await statusThemePicker(page).selectOption('light');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('startup uses the OS scheme for invalid preferences and respects a saved Mivark theme', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  await page.evaluate(() => localStorage.setItem('mivark.prefs', '{"theme":"unknown-theme"}'));
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  await statusThemePicker(page).selectOption('light');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('switching themes keeps the Markdown source editor, its edits, selection and scroll', async ({
  page,
}) => {
  await page.goto('/');
  await openDocument(page, '/docs/long.md');
  await page.getByTestId('mode-source').click();
  const editor = page.locator('.source-editor-wrap .cm-editor');
  const content = editor.locator('.cm-content');
  await content.press('ControlOrMeta+End');
  await page.keyboard.insertText('draft ');
  await content.press('Shift+ArrowLeft');
  const instance = await editor.elementHandle();
  const scroller = editor.locator('.cm-scroller');
  await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(360);
  await expect(page.getByTestId('status-bar')).toContainText('修改未保存');

  const dialog = await openSettings(page);
  const scrollTop = await scroller.evaluate((node) => node.scrollTop);
  await chooseTheme(dialog, 'Catppuccin Mocha');
  await expect(editor).toHaveCSS('background-color', 'rgb(30, 30, 46)');
  expect(await instance.evaluate((node) => node.isConnected)).toBe(true);
  expect(await scroller.evaluate((node) => node.scrollTop)).toBe(scrollTop);
  await expect(page.getByTestId('status-bar')).toContainText('修改未保存');
  await dialog.getByRole('button', { name: '完成' }).click();
  // Typing replaces the preserved one-character selection instead of inserting beside it.
  await content.focus();
  await page.keyboard.insertText('-');
  await expect(content).toContainText('draft-');
  await content.press('ControlOrMeta+z');
  await expect(content).not.toContainText('draft-');
});

test('JSON raw edits are undoable after a switch and the visual view picks up the palette', async ({
  page,
}) => {
  await page.goto('/');
  await openDocument(page, '/docs/data.json');
  const editor = page.getByTestId('json-raw').locator('.cm-editor');
  const content = editor.locator('.cm-content');
  await content.press('ControlOrMeta+Home');
  await page.keyboard.insertText('  ');
  await expect.poll(() => documentText(page)).toBe(`  ${json}`);

  const dialog = await openSettings(page);
  await chooseTheme(dialog, 'Catppuccin Latte');
  await expect(editor).toHaveCSS('background-color', 'rgb(239, 241, 245)');
  await expect(page.getByTestId('status-bar')).toContainText('修改未保存');
  await dialog.getByRole('button', { name: '完成' }).click();
  await content.press('ControlOrMeta+z');
  await expect.poll(() => documentText(page)).toBe(json);

  await page.getByTestId('json-mode-visual').click();
  await expect(page.getByTestId('json-visual')).toHaveCSS('color', 'rgb(76, 79, 105)');
});

test('open Mermaid diagrams and rich code highlighting refresh to the latest theme in place', async ({
  page,
}) => {
  await page.goto('/');
  await openDocument(page, '/docs/diagram.md');
  await page.getByTestId('mode-wysiwyg').click();
  const rich = page.locator('.ProseMirror');
  const richNode = rich.locator('.preview-panel svg .node rect').first();
  const keyword = rich.locator('.mivark-syntax-keyword').filter({ hasText: 'const' });
  await expect(richNode).toBeVisible();
  await expect(keyword).toBeVisible();
  const originalStroke = await richNode.evaluate((node) => getComputedStyle(node).stroke);
  const originalKeywordColor = await keyword.evaluate((node) => getComputedStyle(node).color);
  const instance = await rich.elementHandle();

  let dialog = await openSettings(page);
  await chooseTheme(dialog, 'Catppuccin Latte');
  await chooseTheme(dialog, 'Catppuccin Mocha');
  await expect(richNode).toHaveCSS('stroke', 'rgb(203, 166, 247)');
  await expect(keyword).toHaveCSS('color', 'rgb(203, 166, 247)');
  await chooseTheme(dialog, 'Dracula');
  await expect(richNode).toHaveCSS('stroke', 'rgb(189, 147, 249)');
  await expect(keyword).toHaveCSS('color', 'rgb(255, 121, 198)');
  await chooseTheme(dialog, 'Mivark 浅色');
  await expect(richNode).toHaveCSS('stroke', originalStroke);
  await expect(keyword).toHaveCSS('color', originalKeywordColor);
  expect(await instance.evaluate((node) => node.isConnected)).toBe(true);
  expect(await documentText(page)).toBe(diagramMarkdown);
  await dialog.getByRole('button', { name: '完成' }).click();

  await page.getByTestId('mode-read').click();
  const readerNode = page.getByTestId('mermaid-diagram').locator('svg .node rect').first();
  await expect(readerNode).toBeVisible();
  dialog = await openSettings(page);
  await chooseTheme(dialog, 'Solarized Light');
  await expect(readerNode).toHaveCSS('stroke', 'rgb(27, 99, 161)');
});
