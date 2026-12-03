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
  await page.waitForFunction(() => '__mivark' in window);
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

function statusThemeTrigger(page: Page) {
  return page.getByTestId('status-bar').getByRole('button', { name: '切换主题' });
}

function statusThemeGroup(page: Page) {
  return page.getByTestId('status-bar').getByRole('radiogroup', { name: '切换主题' });
}

async function selectStatusTheme(page: Page, name: string) {
  await statusThemeTrigger(page).click();
  await statusThemeGroup(page).getByRole('radio', { name, exact: true }).click();
  await expect(statusThemeTrigger(page)).toHaveAttribute('aria-expanded', 'false');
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

test('status bar applies any theme, opens above bar, stays inside narrow viewport, and persists', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light'); // OS is light here
  const trigger = statusThemeTrigger(page);
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');

  await trigger.click();
  const group = statusThemeGroup(page);
  await expect(group).toBeVisible();
  await expect(group.locator('input[type="radio"]')).toHaveCount(0);
  await expect(group.getByRole('radio')).toHaveCount(9);
  const firstOption = group.getByRole('radio').first();
  await expect(firstOption).toHaveCSS('border-top-width', '0px');
  const barBox = (await page.getByTestId('status-bar').boundingBox())!;
  const groupBox = (await group.boundingBox())!;
  expect(groupBox.y + groupBox.height).toBeLessThanOrEqual(barBox.y + 1);

  await group.getByRole('radio', { name: 'Mivark 深色', exact: true }).click();
  await expect(trigger).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(bg).toBe('rgb(30, 30, 32)'); // #1e1e20

  // Clicking swatch or trailing whitespace selects as well.
  await trigger.click();
  const nordOption = group.getByRole('radio', { name: 'Nord', exact: true });
  await nordOption.locator('.theme-swatch').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');
  await trigger.click();
  await expect(group.getByRole('radio', { name: 'Nord', exact: true })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();

  // Narrow viewport keeps status theme panel inside viewport bounds above status bar.
  await page.setViewportSize({ width: 320, height: 480 });
  await trigger.click();
  const narrowBox = (await group.boundingBox())!;
  const narrowBar = (await page.getByTestId('status-bar').boundingBox())!;
  expect(narrowBox.x).toBeGreaterThanOrEqual(0);
  expect(narrowBox.x + narrowBox.width).toBeLessThanOrEqual(320);
  expect(narrowBox.y + narrowBox.height).toBeLessThanOrEqual(narrowBar.y + 1);
  await group.getByRole('radio', { name: 'Mivark 浅色', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('dark mode restyles source editor (CodeMirror follows CSS variables)', async ({ page }) => {
  await page.goto('/');
  await selectStatusTheme(page, 'Mivark 深色');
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
  const done = dialog.getByRole('button', { name: '完成' });
  await expect(done).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(settingsThemePicker(dialog)).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(done).toBeFocused();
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
    await expect(options.locator('input[type="radio"]')).toHaveCount(0);
    const trigger = (await picker.boundingBox())!;
    for (const option of await options.getByRole('radio').all()) {
      await expect(option).toHaveCSS('border-top-width', '0px');
      const bounds = (await option.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(trigger.x);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(trigger.x + trigger.width + 1);
    }
    const option = options.getByRole('radio', { name, exact: true });
    const box = (await option.boundingBox())!;
    // Click near the trailing whitespace of the row to verify full-row clickability.
    await page.mouse.click(box.x + box.width - 8, box.y + box.height / 2);
    await expect(picker).toHaveAttribute('aria-expanded', 'false');
    await expect(picker).toBeFocused();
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
  await expect(dialog.getByRole('radio', { name: 'Nord' })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(settingsThemePicker(dialog)).toHaveAttribute('aria-expanded', 'false');
  await expect(settingsThemePicker(dialog)).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');
  await dialog.getByRole('button', { name: '完成' }).click();

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');
  await statusThemeTrigger(page).click();
  await expect(statusThemeGroup(page).getByRole('radio', { name: 'Nord' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await statusThemeGroup(page).getByRole('radio', { name: 'Mivark 浅色' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  const reopened = await openSettings(page);
  await expect(settingsThemePicker(reopened)).toHaveAccessibleName('主题：Mivark 浅色');
});

test('settings place theme in the group, align all controls at a 2:1 ratio, and match custom dropdown styles', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await expect(statusThemeTrigger(page)).toBeVisible();
  await page.evaluate(() => {
    const ipc = (
      window as unknown as { __MIVARK_MOCK_IPC__: { list_system_fonts(): Promise<string[]> } }
    ).__MIVARK_MOCK_IPC__;
    ipc.list_system_fonts = () =>
      Promise.resolve([
        'Arial',
        'Menlo',
        ...Array.from({ length: 16 }, (_, index) => `System Font ${index + 1}`),
      ]);
  });
  const dialog = await openSettings(page);
  const group = dialog.locator('.settings-group').first();
  await expect(group.locator('.theme-picker')).toBeVisible();
  const theme = settingsThemePicker(dialog);
  const language = dialog.getByRole('button', { name: /^界面语言 / });
  const font = dialog.getByRole('button', { name: /^字体 / });
  const fontSize = dialog.getByRole('spinbutton', { name: '字体大小' });
  const delay = dialog.getByRole('spinbutton', { name: '自动保存延时' });
  const standardFields = [language, font, fontSize, delay];

  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 800 });
    const themeLabelBox = (await group.locator('.theme-picker > span').boundingBox())!;
    const languageLabelBox = (await group
      .locator('.settings-row')
      .nth(1)
      .locator('> span')
      .boundingBox())!;
    expect(themeLabelBox.x).toBeCloseTo(languageLabelBox.x, 0);

    const themeBox = (await theme.boundingBox())!;
    const fieldBox = (await language.boundingBox())!;
    expect(fieldBox.width * 2).toBeCloseTo(themeBox.width, 0);
    expect(fieldBox.x + fieldBox.width).toBeCloseTo(themeBox.x + themeBox.width, 0);
    for (const field of standardFields) {
      const box = (await field.boundingBox())!;
      expect(box.x).toBeCloseTo(fieldBox.x, 0);
      expect(box.width).toBeCloseTo(fieldBox.width, 0);
      expect(box.height).toBeCloseTo(themeBox.height);
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  const borderColor = (field: Locator) => field.evaluate((el) => getComputedStyle(el).borderColor);
  await theme.click();
  await expect(theme).toHaveCSS('outline-style', 'none');
  const expandedBorder = await borderColor(theme);
  await page.keyboard.press('Escape');
  for (const field of [theme, ...standardFields]) {
    const defaultBorder = await borderColor(field);
    await field.focus();
    await expect(field).toHaveCSS('outline-style', 'none');
    await expect(field).toHaveCSS('border-color', defaultBorder);
  }

  await language.click();
  await expect(language).toHaveCSS('outline-style', 'none');
  await expect(language).toHaveCSS('border-color', expandedBorder);
  const languageMenu = dialog.getByRole('radiogroup', { name: '界面语言' });
  const languageTriggerBox = (await language.boundingBox())!;
  const languageMenuBox = (await languageMenu.boundingBox())!;
  expect(languageMenuBox.x).toBeCloseTo(languageTriggerBox.x, 0);
  expect(languageMenuBox.width).toBeCloseTo(languageTriggerBox.width, 0);
  await page.keyboard.press('Escape');
  await expect(languageMenu).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(language).toBeFocused();

  await font.press('ArrowDown');
  await expect(font).toHaveCSS('outline-style', 'none');
  await expect(font).toHaveCSS('border-color', expandedBorder);

  const fonts = dialog.getByRole('radiogroup', { name: '字体' });
  const fontTriggerBox = (await font.boundingBox())!;
  const fontsMenuBox = (await fonts.boundingBox())!;
  expect(fontsMenuBox.x).toBeCloseTo(fontTriggerBox.x, 0);
  expect(fontsMenuBox.width).toBeCloseTo(fontTriggerBox.width, 0);
  await expect(fonts.getByRole('radio', { checked: true })).toBeFocused();
  await expect(fonts.getByRole('radio', { name: 'Menlo' })).toBeVisible();
  await page.keyboard.press('m');
  await expect(fonts.getByRole('radio', { name: 'Menlo', checked: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(font).toBeFocused();
  await expect(font).toContainText('Menlo');

  await font.click();
  await expect(font).toHaveCSS('outline-style', 'none');
  await expect(font).toHaveCSS('border-color', expandedBorder);
  await fonts.getByRole('radio', { name: 'Arial' }).click();
  await expect(font).toContainText('Arial');
  await expect(fonts).toBeHidden();
  await expect
    .poll(() =>
      page.evaluate(() => document.documentElement.style.getPropertyValue('--document-font')),
    )
    .toBe('"Arial", var(--sans)');

  await page.setViewportSize({ width: 640, height: 420 });
  await font.press('ArrowDown');
  await page.keyboard.press('End');
  const lastFont = fonts.getByRole('radio', { name: 'System Font 16' });
  await expect(lastFont).toBeFocused();
  await expect(lastFont).toBeInViewport({ ratio: 1 });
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

  await selectStatusTheme(page, 'Mivark 浅色');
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
  // Typing immediately after closing replaces the preserved selection.
  await expect(content).toBeFocused();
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
