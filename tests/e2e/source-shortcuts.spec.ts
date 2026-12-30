import { expect, test, type Page, type TestInfo } from '@playwright/test';

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

type Harness = {
  __mivark: {
    openText(name: string, text: string): void;
    docState(): { canonicalText: string };
  };
};

async function capture(page: Page, info: TestInfo, name: string) {
  const text = (await page.locator('.mivark-source-editor .cm-line').allTextContents()).join('\n');
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as Harness).__mivark.docState().canonicalText),
    )
    .toBe(text);
  await info.attach(name, {
    body: await page.screenshot({
      path: info.outputPath(name + '.png'),
      animations: 'disabled',
      caret: 'initial',
    }),
    contentType: 'image/png',
  });
}

const original = '# Release notes\n\nAlpha\nBravo\nDelta';

async function openSource(page: Page) {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate((text) => {
    (window as unknown as Harness).__mivark.openText('shortcuts.md', text);
  }, original);
  await page.getByTestId('mode-source').click();
  const editor = page.locator('.mivark-source-editor');
  const lines = editor.locator('.cm-line');
  await expect(lines).toHaveCount(5);
  const point = async (line: number) =>
    lines.nth(line).evaluate((el) => {
      const box = el.getBoundingClientRect();
      return { x: box.left + 5, y: box.top + box.height / 2 };
    });
  const click = async (line: number) => {
    const { x, y } = await point(line);
    await page.mouse.click(x, y);
  };
  return { lines, point, click, cursors: editor.locator('.cm-cursor') };
}

test('source supports disjoint carets, column drag and mode isolation', async ({ page }, info) => {
  const { lines, point, click, cursors } = await openSource(page);
  await click(2);
  await page.keyboard.down('Alt');
  await click(4);
  await page.keyboard.up('Alt');
  await expect(cursors).toHaveCount(2);
  await page.keyboard.type('X');
  await expect(lines).toHaveText(['# Release notes', '', 'XAlpha', 'Bravo', 'XDelta']);
  await capture(page, info, 'multi-click');
  await page.keyboard.press(mod + '+z');
  await expect(lines.nth(2)).toHaveText('Alpha');
  await page.keyboard.press('Escape');
  await expect(cursors).toHaveCount(1);
  const start = await point(2);
  const end = await point(4);
  await page.keyboard.down('Alt');
  await page.keyboard.down('Shift');
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x, end.y, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await page.keyboard.up('Alt');
  await expect(cursors).toHaveCount(3);
  await page.keyboard.type('- ');
  await expect(lines).toHaveText(['# Release notes', '', '- Alpha', '- Bravo', '- Delta']);
  await capture(page, info, 'column-edit');
  await page.getByTestId('mode-split').click();
  await expect(cursors).toHaveCount(1);
  await click(2);
  await page.keyboard.down('Alt');
  await click(4);
  await page.keyboard.up('Alt');
  await expect(cursors).toHaveCount(1);
});

test('source line commands and keyboard multi-cursor editing', async ({ page }, info) => {
  const { lines, click, cursors } = await openSource(page);
  await click(3);
  await page.keyboard.press('Alt+Shift+ArrowDown');
  await expect(lines).toHaveText(['# Release notes', '', 'Alpha', 'Bravo', 'Bravo', 'Delta']);
  await page.keyboard.press('Alt+ArrowDown');
  await expect(lines).toHaveText(['# Release notes', '', 'Alpha', 'Bravo', 'Delta', 'Bravo']);
  await page.keyboard.press('Alt+ArrowUp');
  await page.keyboard.press(mod + '+Alt+ArrowUp');
  await expect(cursors).toHaveCount(2);
  await page.keyboard.press('Tab');
  await expect
    .poll(() => lines.allTextContents())
    .toEqual(['# Release notes', '', 'Alpha', '  Bravo', '  Bravo', 'Delta']);
  await page.keyboard.press('Shift+Tab');
  await expect
    .poll(() => lines.allTextContents())
    .toEqual(['# Release notes', '', 'Alpha', 'Bravo', 'Bravo', 'Delta']);
  await page.keyboard.press('Escape');
  await click(3);
  await page.keyboard.press(mod + '+d');
  await page.keyboard.press(mod + '+Shift+KeyL');
  await page.keyboard.type('Beta');
  await expect(lines).toHaveText(['# Release notes', '', 'Alpha', 'Beta', 'Beta', 'Delta']);
  await page.keyboard.press('Escape');
  await page.keyboard.press(mod + '+Shift+KeyK');
  await expect(lines).toHaveText(['# Release notes', '', 'Alpha', 'Beta', 'Delta']);
  await page.keyboard.press('Alt+Shift+ArrowUp');
  await page.keyboard.press('Alt+ArrowUp');
  await expect(lines).toHaveText(['# Release notes', '', 'Beta', 'Alpha', 'Beta', 'Delta']);
  await page.keyboard.press(mod + '+l');
  await expect(page.locator('.cm-selectionBackground').first()).toBeVisible();
  await capture(page, info, 'line-edit');
  await page.keyboard.type('Start');
  await expect(lines).toHaveText(['# Release notes', '', 'StartAlpha', 'Beta', 'Delta']);
});

test('source restores independent carets across tabs and undoes a multi-cursor edit after switching modes', async ({
  page,
}) => {
  const { click, cursors, lines } = await openSource(page);
  await click(2);
  await page.keyboard.press(mod + '+Alt+ArrowDown');
  await expect(cursors).toHaveCount(2);
  await page.evaluate(() => (window as unknown as Harness).__mivark.openText('other.md', 'Other'));
  await page.getByTestId('mode-source').click();
  await expect(lines).toHaveText(['Other']);
  await expect(cursors).toHaveCount(1);
  await page.getByRole('tab', { name: 'shortcuts.md' }).click();
  await expect(cursors).toHaveCount(2);
  const content = page.locator('.mivark-source-editor .cm-content');
  await content.focus();
  await page.keyboard.insertText('中');
  await page.getByTestId('mode-split').click();
  const edited = '# Release notes\n\n中Alpha\n中Bravo\nDelta';
  const canonical = () =>
    page.evaluate(() => (window as unknown as Harness).__mivark.docState().canonicalText);
  await expect.poll(canonical).toBe(edited);
  await expect(page.locator('.reader-scroll')).toContainText('中Bravo');
  await expect(cursors).toHaveCount(1);
  await content.focus();
  await page.keyboard.press(mod + '+z');
  await expect.poll(canonical).toBe(original);
  await expect(cursors).toHaveCount(1);
  await page.getByTestId('mode-source').click();
  await content.focus();
  await page.keyboard.press(mod === 'Meta' ? 'Meta+Shift+z' : 'Control+y');
  await expect.poll(canonical).toBe(edited);
  await page.getByRole('tab', { name: 'other.md' }).click();
  await expect.poll(canonical).toBe('Other');
  await expect(cursors).toHaveCount(1);
});

test('source line selection includes the line break only when one exists', async ({ page }) => {
  const { lines, click } = await openSource(page);
  const gutter = page.locator('.mivark-source-editor .cm-lineNumbers');
  await gutter.getByText('2', { exact: true }).click();
  await page.keyboard.insertText('正文');
  await expect(lines).toHaveText(['# Release notes', '正文Alpha', 'Bravo', 'Delta']);
  await click(3);
  await page.keyboard.press(mod + '+l');
  await page.keyboard.insertText('末尾');
  await expect(lines).toHaveText(['# Release notes', '正文Alpha', 'Bravo', '末尾']);
  await page.getByTestId('mode-read').click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as Harness).__mivark.docState().canonicalText),
    )
    .toBe('# Release notes\n正文Alpha\nBravo\n末尾');
});

test('selection alone preserves clean Markdown through every mode and closes without prompting', async ({
  page,
}) => {
  const { click, cursors } = await openSource(page);
  await click(2);
  await page.keyboard.press(mod + '+Alt+ArrowDown');
  await expect(cursors).toHaveCount(2);
  await page.keyboard.press(mod + '+l');
  await expect(page.locator('.cm-selectionBackground').first()).toBeVisible();
  for (const mode of ['split', 'read', 'wysiwyg', 'source']) {
    const button = page.getByTestId('mode-' + mode);
    await button.click();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    if (mode === 'wysiwyg') await expect(page.locator('.ProseMirror')).toBeVisible();
    await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
    expect(
      await page.evaluate(() => (window as unknown as Harness).__mivark.docState().canonicalText),
    ).toBe(original);
  }
  await page.getByTestId('tab-close').click();
  await expect(page.getByTestId('tab')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('Vim normal, insert and visual commands edit the canonical source', async ({ page }, info) => {
  const { lines, click } = await openSource(page);
  const toggle = page.getByTestId('vim-toggle');
  const status = page.locator('.cm-vim-panel');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(
    page.locator('[data-testid="vim-toggle"] + [data-testid="markdown-print"]'),
  ).toBeVisible();
  await click(2);
  await toggle.click();
  await expect(status).toContainText('NORMAL');
  await page.keyboard.type('j0');
  await expect(lines.nth(3)).toHaveClass(/cm-activeLine/);
  await capture(page, info, 'vim-normal');
  await page.keyboard.type('iNew ');
  await expect(status).toContainText('INSERT');
  await expect(lines.nth(3)).toHaveText('New Bravo');
  await capture(page, info, 'vim-insert');
  await page.keyboard.press('Escape');
  await page.keyboard.type('0v3l');
  await expect(status).toContainText('VISUAL');
  await expect(page.locator('.cm-selectionBackground').first()).toBeVisible();
  await capture(page, info, 'vim-visual');
  await page.keyboard.press('d');
  await expect(status).toContainText('NORMAL');
  await expect(lines.nth(3)).toHaveText('Bravo');
  await page.keyboard.press('u');
  await expect(lines.nth(3)).toHaveText('New Bravo');
  await page.keyboard.press('Control+r');
  await expect(lines.nth(3)).toHaveText('Bravo');
  await page.keyboard.type('yyp');
  await expect(lines).toHaveText(['# Release notes', '', 'Alpha', 'Bravo', 'Bravo', 'Delta']);
  await page.keyboard.type('dd');
  await expect(lines).toHaveText(original.split('\n'));
  await toggle.click();
  await expect(status).toHaveCount(0);
  await page.keyboard.press(mod + '+z');
  await expect(lines).toHaveText(['# Release notes', '', 'Alpha', 'Bravo', 'Bravo', 'Delta']);
  await click(4);
  await page.keyboard.type('i');
  await expect(lines.nth(4)).toHaveText('iBravo');
});

test('Vim settings persist, mirror the toolbar and leave split editing unchanged', async ({
  page,
}, info) => {
  const { click, lines } = await openSource(page);
  const toggle = page.getByTestId('vim-toggle');
  const toolbar = page.getByTestId('mode-switch');
  const closeSettings = page
    .getByTestId('tab-settings')
    .getByRole('button', { name: /关闭 设置|Close Settings/ });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toolbar.screenshot({ path: info.outputPath('vim-toolbar-off.png') });
  await page.keyboard.press('Control+,');
  const setting = page.getByRole('checkbox', { name: /Vim/ });
  await expect(setting).not.toBeChecked();
  await page.screenshot({ path: info.outputPath('vim-settings-default.png') });
  await closeSettings.click();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await toolbar.screenshot({ path: info.outputPath('vim-toolbar-on.png') });
  await page.keyboard.press('Control+,');
  await expect(setting).toBeChecked();
  await info.attach('vim-settings', {
    body: await page.screenshot({ path: info.outputPath('vim-settings.png') }),
    contentType: 'image/png',
  });
  await setting.uncheck();
  await closeSettings.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('Control+,');
  await setting.check();
  await openSource(page);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.cm-vim-panel')).toContainText('NORMAL');
  await page.getByTestId('mode-split').click();
  await expect(toggle).toHaveCount(0);
  await expect(page.locator('.cm-vim-panel')).toHaveCount(0);
  await click(2);
  await page.keyboard.type('dd');
  await expect(lines.nth(2)).toHaveText('ddAlpha');
});
