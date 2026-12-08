import { expect, test, type Page } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

type Harness = {
  __mivark: {
    openPaths(paths: string[]): Promise<void>;
    runMenuAction(action: string): Promise<void>;
    setPref(patch: { theme: string }): void;
    docState(): { canonicalText: string; dirty: boolean };
  };
};

async function openMarkdown(page: Page, first: string, second = '') {
  await installMockIpc(page, {
    files: {
      '/docs/a.md': { kind: 'markdown', text: first },
      '/docs/b.md': { kind: 'markdown', text: second },
    },
  });
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => (window as unknown as Harness).__mivark.openPaths(['/docs/a.md']));
}

test('reading panes keep their own search highlights', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', {
      value: navigator.userAgent.replace(/Windows/gi, 'Other'),
    });
  });
  await openMarkdown(page, '**Apple** and pineapple.', 'Pear and pear.');
  await page.evaluate(async () => {
    const harness = (window as unknown as Harness).__mivark;
    await harness.openPaths(['/docs/b.md']);
    await harness.runMenuAction('split-right');
  });
  const left = page.locator('[data-pane-index="0"]');
  const right = page.locator('[data-pane-index="1"]');
  await left.getByTestId('mode-read').click();
  await right.getByTestId('mode-read').click();

  const highlights = (name: string) =>
    page.evaluate(
      (key) => [...(CSS.highlights.get(key)?.values() ?? [])].map((range) => range.toString()),
      name,
    );
  const search = async (pane: typeof left, term: string) => {
    await pane.locator('.reader-scroll').focus();
    await page.keyboard.press('Control+f');
    const find = pane.getByRole('textbox', { name: '查找', exact: true });
    await find.fill(term);
    await find.press('Enter');
    return find;
  };
  await search(left, 'apple');
  const rightFind = await search(right, 'pear');
  await expect.poll(() => highlights('mivark-find-active')).toEqual(['Apple', 'Pear']);
  await expect.poll(() => highlights('mivark-find')).toEqual(['apple', 'pear']);
  await rightFind.press('Escape');
  await expect.poll(() => highlights('mivark-find-active')).toEqual(['Apple']);
  await expect.poll(() => highlights('mivark-find')).toEqual(['apple']);
});

for (const testCase of ['without custom highlights', 'on Windows'] as const) {
  test(`reader paints all matches ${testCase}`, async ({ page }) => {
    await page.addInitScript((windows) => {
      if (windows) {
        Object.defineProperty(navigator, 'userAgent', { value: `${navigator.userAgent} Windows` });
      } else {
        Object.defineProperty(CSS, 'highlights', { value: undefined });
      }
    }, testCase === 'on Windows');
    await openMarkdown(page, '**red** apple and red apple.');
    for (const mode of ['read', 'split']) {
      await page.getByTestId(`mode-${mode}`).click();
      await page.locator('.reader-scroll').focus();
      await page.keyboard.press('Control+f');
      const reader = page.locator('.reader-pane');
      const find = reader.getByRole('textbox', { name: '查找', exact: true });
      const layer = reader.locator('.reader-search-layer');
      await find.fill('apple');
      await expect(layer.locator('.rich-search-match')).toHaveCount(2);
      await find.press('Enter');
      await expect(layer.locator('.rich-search-active')).toBeVisible();
      await expect(layer.locator('.rich-search-active')).not.toHaveCSS(
        'background-color',
        'rgba(0, 0, 0, 0)',
      );
      await expect(layer.locator('.rich-search-match')).toHaveCount(1);
      await expect(find).toBeFocused();
      await find.press('Escape');
      await expect(layer.locator('span')).toHaveCount(0);
    }
  });
}

test('reader context menu selects the document and opens search on the reading side', async ({
  page,
}) => {
  await openMarkdown(page, 'An **apple** and a pear.');
  await page.getByTestId('mode-split').click();
  const reader = page.locator('.reader-scroll');
  const menu = page.getByRole('menu', { name: '文档菜单' });
  await reader.locator('p').click({ button: 'right' });
  await expect(menu.getByRole('menuitem', { name: '粘贴' })).toHaveCount(0);
  await expect(menu.getByRole('menuitem', { name: '复制' })).toBeDisabled();
  const selectAll = menu.getByRole('menuitem', { name: '全选' });
  await expect(selectAll).toBeFocused();
  await selectAll.press('Enter');
  await expect(reader).toBeFocused();
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString().trim()))
    .toBe('An apple and a pear.');
  await reader.press('Shift+F10');
  await expect(menu.getByRole('menuitem', { name: '复制' })).toBeEnabled();
  await menu.getByRole('menuitem', { name: '搜索文档' }).click();
  await expect(
    page.locator('.reader-pane').getByRole('textbox', { name: '查找', exact: true }),
  ).toBeFocused();
});

test('editor context menu pastes into the editor that opened it', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.clipboard, 'readText', {
      value: () => Promise.resolve(' replacement'),
    });
  });
  await openMarkdown(page, 'First');
  await page.getByTestId('mode-source').click();
  const editor = page.locator('.cm-content');
  await editor.press('End');
  await editor.press('Shift+F10');
  const menu = page.getByRole('menu', { name: '文档菜单' });
  await menu.getByRole('menuitem', { name: '粘贴' }).click();
  await expect(editor).toHaveText('First replacement');
  await expect(editor).toBeFocused();
});

test('WYSIWYG restores code search highlights across tabs and clears them on exit', async ({
  page,
}) => {
  await openMarkdown(page, '```json\n{"apple":"apple"}\n```\n', 'Another document.');
  await page.evaluate(() => (window as unknown as Harness).__mivark.openPaths(['/docs/b.md']));
  const firstTab = page.getByRole('tab', { name: 'a.md', exact: true });
  await firstTab.click();
  await page.getByTestId('mode-wysiwyg').click();
  const code = page.locator('.milkdown-code-block .cm-content');
  const highlights = code.locator('.rich-search-active, .rich-search-match');
  const search = async () => {
    await expect(code).toBeVisible();
    await page.getByRole('button', { name: '搜索文档' }).click();
    const find = page.getByRole('textbox', { name: '查找', exact: true });
    await find.fill('apple');
    await find.press('Enter');
    await expect(highlights).toHaveCount(2);
  };

  await search();
  await page.getByRole('tab', { name: 'b.md', exact: true }).click();
  await firstTab.click();
  await expect(code).toBeVisible();
  const find = page.getByRole('textbox', { name: '查找', exact: true });
  await expect(find).toHaveValue('apple');
  await expect(code.locator('.rich-search-active')).toHaveText('apple');
  await expect(highlights).toHaveCount(2);
  await page.locator('button[name="close"]').click();
  await expect(highlights).toHaveCount(0);

  await search();
  await page.getByTestId('mode-read').click();
  await page.getByTestId('mode-wysiwyg').click();
  await expect(code).toBeVisible();
  await expect(highlights).toHaveCount(0);
});

for (const mode of ['read', 'wysiwyg', 'source'] as const) {
  test(`Markdown ${mode} keeps its search query and current match across tabs`, async ({
    page,
  }) => {
    await openMarkdown(page, 'First apple. Second apple.', 'A separate document.');
    await page.evaluate(() => (window as unknown as Harness).__mivark.openPaths(['/docs/b.md']));
    const first = page.getByRole('tab', { name: 'a.md', exact: true });
    const second = page.getByRole('tab', { name: 'b.md', exact: true });
    await first.click();
    await page.getByTestId(`mode-${mode}`).click();
    const find = page.getByRole('textbox', { name: '查找', exact: true });
    const count = page.locator('.document-search:visible .search-count');
    await page.getByRole('button', { name: '搜索文档' }).click();
    await find.fill('apple');
    await find.press('Shift+Enter');
    await expect(count).toHaveText('2/2');
    await second.click();
    await expect(find).toBeHidden();
    await first.click();
    await expect(find).toHaveValue('apple');
    await expect(count).toHaveText('2/2');
    await page.keyboard.press('Escape');
    await expect(find).toBeHidden();
    if (mode === 'source') await expect(page.locator('.cm-selectionBackground')).toHaveCount(0);
    await second.click();
    await first.click();
    await expect(find).toBeHidden();
  });
}

test('JSON search restores the selected result in raw and expanded form views', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {
      '/docs/data.json': { kind: 'json', text: '{"items":{"entry":"needle"}}' },
      '/docs/other.md': { kind: 'markdown', text: 'Another document.' },
    },
  });
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() =>
    (window as unknown as Harness).__mivark.openPaths(['/docs/data.json', '/docs/other.md']),
  );
  const json = page.getByRole('tab', { name: 'data.json', exact: true });
  const other = page.getByRole('tab', { name: 'other.md', exact: true });
  const find = page.getByRole('textbox', { name: '查找', exact: true });
  const count = page.locator('.document-search:visible .search-count');
  const search = async () => {
    await page.getByRole('button', { name: '搜索文档' }).click();
    await find.fill('needle');
    await expect(count).toHaveText('0/1');
    await find.press('Enter');
    await expect(count).toHaveText('1/1');
    await other.click();
    await json.click();
    await expect(find).toHaveValue('needle');
    await expect(count).toHaveText('1/1');
  };
  await json.click();
  await page.getByTestId('json-mode-raw').click();
  await search();
  await expect(page.locator('.cm-searchMatch-selected')).toHaveText('needle');
  await page.getByTestId('json-mode-visual').click();
  await page.getByRole('button', { name: '展开 items', exact: true }).click();
  await search();
  await expect(page.locator('.json-visual-row[data-match="active"]')).toContainText('needle');
});

for (const mode of ['read', 'wysiwyg', 'source'] as const) {
  test(`Markdown ${mode} restores a manual selection until the document is used again`, async ({
    page,
  }) => {
    await openMarkdown(page, 'Alpha word.\n\nSecond paragraph.', 'A separate document.');
    await page.evaluate(() => (window as unknown as Harness).__mivark.openPaths(['/docs/b.md']));
    const first = page.getByRole('tab', { name: 'a.md', exact: true });
    const second = page.getByRole('tab', { name: 'b.md', exact: true });
    await first.click();
    await page.getByTestId(`mode-${mode}`).click();
    const text = page.getByText('Alpha word.', { exact: true });
    const elsewhere = page.getByText('Second paragraph.', { exact: true });
    const select = async () => {
      await text.dblclick({ position: { x: 15, y: 8 } });
      await expect.poll(() => page.evaluate(() => getSelection()?.toString().trim())).toBe('Alpha');
      return page.evaluate(() => getSelection()?.toString() ?? '');
    };
    const expectSelection = (value: string) =>
      mode === 'source'
        ? expect(page.locator('.cm-selectionBackground')).toHaveCount(value ? 1 : 0)
        : expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe(value);
    const firstSelection = await select();
    await second.click();
    await first.click();
    await expectSelection(firstSelection);
    await elsewhere.click();
    await expectSelection('');
    const secondSelection = await select();
    await second.click();
    await first.click();
    await expectSelection(secondSelection);
    await page.keyboard.press('Escape');
    await expectSelection('');
    await second.click();
    await first.click();
    await expectSelection('');
  });
}

test('WYSIWYG keeps a manual selection in a code block until clicking elsewhere', async ({
  page,
}) => {
  await openMarkdown(page, 'Paragraph before.\n\n```json\n{"key":"apple"}\n```', 'Other document.');
  await page.evaluate(() => (window as unknown as Harness).__mivark.openPaths(['/docs/b.md']));
  const first = page.getByRole('tab', { name: 'a.md', exact: true });
  await first.click();
  await page.getByTestId('mode-wysiwyg').click();
  const block = page.locator('.milkdown-code-block');
  await block
    .locator('.cm-content')
    .getByText('"apple"', { exact: true })
    .dblclick({
      position: { x: 24, y: 8 },
    });
  const highlight = block.locator('.cm-selectionBackground');
  await expect(highlight).toBeVisible();
  await page.getByRole('tab', { name: 'b.md', exact: true }).click();
  await first.click();
  await expect(highlight).toBeVisible();
  await page.getByText('Paragraph before.').click();
  await expect(highlight).toHaveCount(0);
});

test('WYSIWYG reveals exact JSON hits near the end of an offscreen code block', async ({
  page,
}) => {
  const markdown = [
    ...Array.from({ length: 70 }, (_, i) => `Paragraph ${i}.`),
    [
      '```json',
      '{',
      ...Array.from({ length: 90 }, (_, i) => `  "item${i}": ${i},`),
      '  "apple": "apple"',
      '}',
      '```',
    ].join('\n'),
  ].join('\n\n');
  await openMarkdown(page, markdown);
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('.milkdown-code-block-placeholder')).toBeAttached();
  await page.getByRole('button', { name: '搜索文档' }).click();
  const find = page.getByRole('textbox', { name: '查找', exact: true });
  await find.fill('apple');
  await find.press('Enter');
  const code = page.locator('.milkdown-code-block .cm-content');
  const active = code.locator('.rich-search-active');
  await expect(active).toHaveText('apple');
  await expect(active).toBeInViewport();
  await expect(find).toBeFocused();
  await expect(code.locator('.rich-search-match')).toHaveText('apple');
  const firstHit = await active.boundingBox();
  await find.press('Enter');
  expect((await active.boundingBox())!.x).toBeGreaterThan(firstHit!.x);
  await find.press('Escape');
  await expect(code.locator('.rich-search-active, .rich-search-match')).toHaveCount(0);
  await page.getByTestId('mode-source').click();
  const state = await page.evaluate(() => (window as unknown as Harness).__mivark.docState());
  expect(state.canonicalText).toBe(markdown);
  expect(state.dirty).toBe(false);
});

test('Mermaid search outlines follow the preview toggle', async ({ page }) => {
  await openMarkdown(page, '```mermaid\nflowchart TD\n  A[Start] --> B[Finish]\n```\n');
  await page.getByTestId('mode-wysiwyg').click();
  const block = page.locator('.milkdown-code-block');
  await expect(block.locator('.preview-panel svg')).toBeVisible();
  await page.getByRole('button', { name: '搜索文档' }).click();
  const find = page.getByRole('textbox', { name: '查找', exact: true });
  await find.fill('Finish');
  await find.press('Enter');
  await expect(block).toHaveCSS('outline-width', '2px');

  const toggle = block.locator('.preview-toggle-button');
  await toggle.click();
  await expect(block.locator('.rich-search-active')).toBeVisible();
  await expect(block).toHaveCSS('outline-style', 'none');

  await toggle.click();
  await expect(block).toHaveCSS('outline-width', '2px');
});

test('dark mode keeps selected text readable in Markdown editors', async ({ page }) => {
  await openMarkdown(page, 'Plain text.\n\n```json\n{"key":"value"}\n```\n');
  await page.evaluate(() => (window as unknown as Harness).__mivark.setPref({ theme: 'dark' }));
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const code = page.locator('.milkdown-code-block .cm-content');
  await code.click();
  await code.press('ControlOrMeta+a');
  const selection = page.locator('.milkdown-code-block .cm-selectionBackground').first();
  await expect(selection).toBeVisible();
  const paragraph = page.getByText('Plain text.', { exact: true });
  const nativeSelection = await paragraph.evaluate((el) => ({
    background: getComputedStyle(el, '::selection').backgroundColor,
    color: getComputedStyle(el, '::selection').color,
  }));
  await expect(selection).toHaveCSS('background-color', nativeSelection.background);
  const textColor = await paragraph.evaluate((el) => getComputedStyle(el).color);
  expect(nativeSelection.color).toBe(textColor);
  await expect
    .poll(() =>
      code.locator('.cm-line').evaluate((el) => getComputedStyle(el, '::selection').color),
    )
    .toBe(textColor);

  await page.getByTestId('mode-source').click();
  const source = page.locator('.source-editor-wrap');
  const sourceContent = source.locator('.cm-content');
  await sourceContent.click();
  await sourceContent.press('ControlOrMeta+a');
  await expect(source.locator('.cm-selectionBackground').first()).toHaveCSS(
    'background-color',
    nativeSelection.background,
  );
});
