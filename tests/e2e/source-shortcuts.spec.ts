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

async function openSource(page: Page) {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    const app = (window as unknown as Harness).__mivark;
    app.openText('shortcuts.md', '# Release notes\n\nAlpha\nBravo\nDelta');
  });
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
  await page.keyboard.press(mod + '+Shift+l');
  await page.keyboard.type('Beta');
  await expect(lines).toHaveText(['# Release notes', '', 'Alpha', 'Beta', 'Beta', 'Delta']);
  await page.keyboard.press('Escape');
  await page.keyboard.press(mod + '+Shift+k');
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
