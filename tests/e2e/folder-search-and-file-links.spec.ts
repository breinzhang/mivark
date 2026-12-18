import { expect, test, type Page } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

type Harness = {
  __mivark: {
    openPaths(paths: string[]): Promise<void>;
    runMenuAction(action: string): Promise<void>;
    docState(): { canonicalText: string };
  };
};

const open = (page: Page, path: string) =>
  page.evaluate((path) => (window as unknown as Harness).__mivark.openPaths([path]), path);

const text = (page: Page) =>
  page.evaluate(() => (window as unknown as Harness).__mivark.docState().canonicalText);

test.beforeEach(async ({ page }) => {
  await installMockIpc(page, {
    files: {
      '/proj/notes/main.md': {
        kind: 'markdown',
        text: '| Header |\n| --- |\n| First |\n\nEditable paragraph.\n',
      },
      '/proj/write.md': {
        kind: 'markdown',
        text: 'Editable paragraph.\n',
      },
      '/proj/notes/find.md': { kind: 'markdown', text: '# Search fixture\r\n🍎 KEY and KEY\r\n' },
      '/proj/outside.md': { kind: 'markdown', text: '# Outside KEY' },
      '/shared/absolute.md': { kind: 'markdown', text: '# Absolute target' },
      'C:/Shared File/win#note.md': { kind: 'markdown', text: '# Windows target' },
      '//server/share/remote.md': { kind: 'markdown', text: '# UNC target' },
      '/proj/links.md': {
        kind: 'markdown',
        text: String.raw`[Absolute](/shared/absolute.md) [Windows](C:\Shared%20File\win%23note.md)`,
      },
      '/proj/copy-links.md': {
        kind: 'markdown',
        text: '[Absolute](/shared/absolute.md) and [Titled](/shared/absolute.md "Custom title")\n',
      },
    },
    markdownFilePick: '/shared/absolute.md',
  });
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
});

test('searches a nested folder from its context menu and selects the exact occurrence', async ({
  page,
}) => {
  await page.evaluate(() => (window as unknown as Harness).__mivark.runMenuAction('open-folder'));
  await page.getByRole('treeitem', { name: 'notes' }).click({ button: 'right' });
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('separator').first()).toBeVisible();
  await menu.getByRole('menuitem', { name: '在文件夹中搜索' }).click();
  const panel = page.getByRole('complementary', { name: '在文件夹中搜索' });
  const query = panel.getByRole('searchbox');
  await expect(query).toBeFocused();
  await query.fill('key');
  const hits = panel.getByRole('list').getByRole('button');
  await expect(hits).toHaveCount(2);
  await expect(hits.last()).toContainText('find.md:2');
  await hits.last().click();
  const editor = page.locator('.cm-content');
  await expect(editor).toBeFocused();
  await expect.poll(() => editor.evaluate(() => window.getSelection()?.toString())).toBe('KEY');
  await expect
    .poll(() =>
      editor.evaluate(() => {
        const selection = window.getSelection()!;
        const node = selection.anchorNode!;
        const line = node.parentElement!.closest('.cm-line')!;
        const prefix = document.createRange();
        prefix.setStart(line, 0);
        prefix.setEnd(node, selection.anchorOffset);
        return prefix.toString();
      }),
    )
    .toBe('🍎 KEY and ');
  await query.fill('Outside');
  await expect(panel.getByRole('status')).toHaveText('0 个匹配项');
  await query.press('Escape');
  await expect(panel).toBeHidden();
});

test('opens folder search via shortcut, remembers Include/Exclude filters, and supports regex single/batch replace', async ({
  page,
}) => {
  await page.evaluate(() => (window as unknown as Harness).__mivark.runMenuAction('open-folder'));
  await page.keyboard.press('ControlOrMeta+Shift+F');
  const panel = page.getByRole('complementary', { name: '在文件夹中搜索' });
  await expect(panel).toBeVisible();
  const query = panel.getByRole('searchbox');
  const include = panel.getByLabel('Include');
  const exclude = panel.getByLabel('Exclude');
  const replaceInput = panel.getByRole('textbox', { name: '替换' });
  const regexBtn = panel.getByRole('button', { name: '正则表达式' });
  const replaceOneBtn = panel.getByRole('button', { name: '替换', exact: true });
  const replaceAllBtn = panel.getByRole('button', { name: '全部替换', exact: true });

  await expect(query).toBeFocused();
  await expect(include).toHaveValue('');
  await expect(exclude).toHaveValue('');

  await include.fill('notes/**');
  await exclude.fill('main.md');
  await regexBtn.click();
  await expect(regexBtn).toHaveAttribute('aria-pressed', 'true');
  await query.fill('(KEY)');

  const hits = panel.getByRole('list').getByRole('button');
  await expect(hits).toHaveCount(2);

  // Close and re-open via shortcut: Include and Exclude restore last values.
  await query.press('Escape');
  await expect(panel).toBeHidden();
  await page.keyboard.press('ControlOrMeta+Shift+F');
  await expect(panel).toBeVisible();
  await expect(include).toHaveValue('notes/**');
  await expect(exclude).toHaveValue('main.md');

  // Open find.md first to verify live sync without conflict when replacing.
  await open(page, '/proj/notes/find.md');
  await regexBtn.click();
  await query.fill('(K)(EY)');
  await expect(hits).toHaveCount(2);

  // Single replace on the second occurrence using regex capture groups.
  await hits.last().click();
  await replaceInput.fill('$1-$2');
  await replaceOneBtn.click();
  await expect(hits).toHaveCount(1);
  await expect.poll(() => text(page)).toContain('🍎 KEY and K-EY');

  // Batch replace remaining matches in filtered scope.
  await replaceInput.fill('DONE');
  await replaceAllBtn.click();
  await expect(hits).toHaveCount(0);
  await expect.poll(() => text(page)).toContain('🍎 DONE and K-EY');
});

test('Enter in a table cell survives source and reader mode switches', async ({ page }) => {
  await open(page, '/proj/notes/main.md');
  await page.getByTestId('mode-wysiwyg').click();
  const cell = page.locator('.ProseMirror td');
  const paragraph = cell.locator('p');
  await paragraph.click({ position: { x: 25, y: 9 } });
  await expect(paragraph).toHaveClass(/ProseMirror-selectednode/);
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('Second');
  await expect(cell.locator('br[data-table-break]')).toHaveCount(1);
  await expect.poll(() => text(page)).toContain('First<br>Second');
  await page.getByTestId('mode-read').click();
  await expect(page.locator('.reader td br')).toHaveCount(1);
  await page.getByTestId('mode-source').click();
  await expect(page.locator('.cm-content')).toContainText('First<br>Second');
  await page.getByTestId('mode-wysiwyg').click();
  await expect(cell.locator('br[data-table-break]')).toHaveCount(1);
});

test('opens absolute paths in Reader and through the WYSIWYG link preview', async ({ page }) => {
  await open(page, '/proj/links.md');
  await page.getByTestId('mode-read').click();
  await page.locator('.reader').getByRole('link', { name: 'Windows' }).click();
  await expect(page.getByRole('tab', { name: /win#note.md/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await open(page, '/proj/links.md');
  await page.getByTestId('mode-wysiwyg').click();
  const absolute = page.locator('.ProseMirror').getByRole('link', { name: 'Absolute' });
  await absolute.click();
  await absolute.hover({ position: { x: 8, y: 5 } });
  const link = page.locator('.milkdown-link-preview').getByRole('link');
  await expect(link).toHaveText('/shared/absolute.md');
  await link.click();
  await expect(page.getByRole('tab', { name: /absolute.md/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
});

test('converts typed Markdown links, keeps pasted Windows separators and inserts a slash file link', async ({
  page,
}) => {
  await open(page, '/proj/write.md');
  await page.getByTestId('mode-wysiwyg').click();
  const paragraph = page.locator('.ProseMirror p').filter({ hasText: 'Editable paragraph.' });
  await paragraph.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('[Typed](./outside.md)');
  await expect(page.locator('.ProseMirror').getByRole('link', { name: 'Typed' })).toBeVisible();
  await expect.poll(() => text(page)).toContain('[Typed](./outside.md)');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  const path = String.raw`C:\Shared File\win#note.md`;
  await page.locator('.ProseMirror').evaluate((editor, path) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', '"' + path + '"');
    editor.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  }, path);
  const pasted = page.locator('.ProseMirror').getByRole('link', { name: path, exact: true });
  await expect(pasted).toBeVisible();
  await pasted.hover();
  await expect(page.locator('.milkdown-link-preview .link-display')).toHaveText(
    'C:/Shared%20File/win%23note.md',
  );

  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/file');
  await expect(page.locator('.mivark-slash-menu').getByText('引用文件')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(
    page.locator('.ProseMirror').getByRole('link', { name: 'absolute.md' }),
  ).toBeVisible();
  await expect.poll(() => text(page)).toContain('[absolute.md](/shared/absolute.md)');
});

test('opens a pasted UNC path and preserves a Windows target edited in the link popup', async ({
  page,
}) => {
  await open(page, '/proj/write.md');
  await page.getByTestId('mode-wysiwyg').click();
  const editor = page.locator('.ProseMirror');
  const clipboardPath = String.raw`\\server\share\remote.md`;
  await editor.focus();
  await editor.evaluate((node, path) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', path);
    node.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  }, clipboardPath);
  const label = editor.getByRole('link', { name: clipboardPath });
  const preview = page.locator('.milkdown-link-preview');
  await label.hover();
  await expect(preview.getByRole('link')).toHaveText('file://server/share/remote.md');
  await preview.getByRole('link').click();
  await expect(page.getByRole('tab', { name: /remote.md/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );

  await open(page, '/proj/write.md');
  await label.click();
  await label.hover({ position: { x: 10, y: 5 } });
  await preview.getByRole('button', { name: '编辑链接' }).click();
  const input = page.locator('.milkdown-link-edit .input-area');
  await input.fill(String.raw`C:\Shared File\win%23note.md`);
  await input.press('Enter');
  await expect.poll(() => text(page)).toContain('C%3A/Shared File/win%23note.md');
  await label.click();
  await label.hover({ position: { x: 14, y: 5 } });
  await preview.getByRole('link').click();
  await expect(page.getByRole('tab', { name: /win#note.md/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
});

test('encodes bare # in native Windows paths from the link popup while preserving anchors', async ({
  page,
}) => {
  await open(page, '/proj/links.md');
  await page.getByTestId('mode-wysiwyg').click();
  const editor = page.locator('.ProseMirror');
  const preview = page.locator('.milkdown-link-preview');
  const target = editor.getByRole('link', { name: 'Absolute' });

  for (const [path, reference] of [
    [String.raw`C:\Shared File\win#note.md`, 'C%3A/Shared File/win%23note.md'],
    ['C:/Shared File/win%23note.md#section', 'C%3A/Shared File/win%23note.md#section'],
  ] as const) {
    await target.click();
    await target.hover({ position: { x: 8, y: 5 } });
    await preview.getByRole('button', { name: '编辑链接' }).click();
    const input = page.locator('.milkdown-link-edit .input-area');
    await input.fill(path);
    await input.press('Enter');
    await expect.poll(() => text(page)).toContain(reference);
    await target.click();
    await target.hover({ position: { x: 8, y: 5 } });
    await expect(preview.getByRole('link')).toHaveText(reference);
    await preview.getByRole('link').click();
    await expect(page.getByRole('tab', { name: /win#note.md/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await open(page, '/proj/links.md');
  }
});

test('preserves local link titles across copy and paste in WYSIWYG', async ({ page }) => {
  await open(page, '/proj/copy-links.md');
  await page.getByTestId('mode-wysiwyg').click();
  const editor = page.locator('.ProseMirror');
  const untitled = editor.getByRole('link', { name: 'Absolute' });
  await untitled.click();
  await page.keyboard.press('ControlOrMeta+a');
  await expect
    .poll(() => editor.evaluate(() => window.getSelection()?.toString().trim()))
    .toBe('Absolute and Titled');
  const copiedHtml = await editor.evaluate((node) => {
    const clipboardData = new DataTransfer();
    for (const type of ['copy', 'paste']) {
      node.dispatchEvent(
        new ClipboardEvent(type, { clipboardData, bubbles: true, cancelable: true }),
      );
    }
    return clipboardData.getData('text/html');
  });
  expect(copiedHtml).toContain('title="Custom title"');
  expect(copiedHtml).not.toContain('title="/shared/absolute.md"');
  await page.getByTestId('mode-source').click();
  await expect
    .poll(async () => (await text(page)).trim())
    .toBe('[Absolute](/shared/absolute.md) and [Titled](/shared/absolute.md "Custom title")');

  await page.getByTestId('mode-wysiwyg').click();
  const preview = page.locator('.milkdown-link-preview');
  await untitled.click();
  await untitled.hover({ position: { x: 8, y: 5 } });
  await expect(preview.getByRole('link')).toHaveText('/shared/absolute.md');
  await preview.getByRole('link').click();
  await expect(page.getByRole('tab', { name: /absolute.md/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
});
