import { test, expect, type Page } from '@playwright/test';
import { externalWrite, installMockIpc } from './helpers/mock-ipc';
type Harness = {
  __mivark: {
    openPaths(paths: string[]): Promise<void>;
    notifyExternalChange(path: string): Promise<void>;
    runMenuAction(action: string): Promise<void>;
    requestWindowClose(): Promise<void>;
    restoreLastSession(): Promise<void>;
    docState(): { guardBanner: string | null; canonicalText: string; dirty?: boolean };
    setPref(patch: Record<string, unknown>): void;
  };
};
const open = async (page: Page, text: string) => {
  await installMockIpc(page, { files: { '/proj/a.md': { kind: 'markdown', text } } });
  await page.goto('/');
  await page.waitForFunction(() => !!(window as unknown as Harness).__mivark);
  await page.evaluate(() => (window as unknown as Harness).__mivark.openPaths(['/proj/a.md']));
};
test('B01 rich quotation and table have visible formatting', async ({ page }) => {
  await open(page, '# Heading\n\n> quotation\n\n| A | B |\n| - | - |\n| a | b |\n');
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  expect(
    await page
      .locator('.ProseMirror blockquote')
      .evaluate((el) => parseFloat(getComputedStyle(el).borderLeftWidth)),
  ).toBeGreaterThan(0);
  expect(
    await page
      .locator('.ProseMirror th')
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor),
  ).not.toBe('rgba(0, 0, 0, 0)');
});
test('B02 irregular table stays editable without rewriting unedited source', async ({ page }) => {
  const text = '| A | B | C |\n| - | - | - |\n| a | b | c | extra |\n| short |\n';
  await open(page, text);
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await expect(page.getByTestId('mode-wysiwyg')).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(() => page.evaluate(() => (window as unknown as Harness).__mivark.docState().guardBanner))
    .toBeNull();
  await page.getByTestId('mode-source').click();
  expect(
    await page.evaluate(() => (window as unknown as Harness).__mivark.docState().canonicalText),
  ).toBe(text);
});
test('B03 choosing another folder closes old tabs', async ({ page }) => {
  await open(page, '# old');
  await page.evaluate(() => (window as unknown as Harness).__mivark.runMenuAction('open-folder'));
  await expect(page.getByTestId('tab')).toHaveCount(0);
});

test('restores each open document’s scroll position after switching tabs', async ({ page }) => {
  const markdown = (title: string) =>
    Array.from({ length: 120 }, (_, index) => `## ${title} ${index}\n\nParagraph ${index}.`).join(
      '\n\n',
    );
  await installMockIpc(page, {
    files: {
      '/proj/a.md': { kind: 'markdown', text: markdown('First') },
      '/proj/b.md': { kind: 'markdown', text: markdown('Second') },
      '/proj/data.json': {
        kind: 'json',
        text: JSON.stringify(
          Array.from({ length: 300 }, (_, index) => index),
          null,
          2,
        ),
      },
    },
  });
  await page.goto('/');
  await page.waitForFunction(() => !!(window as unknown as Harness).__mivark);
  await page.evaluate(() =>
    (window as unknown as Harness).__mivark.openPaths([
      '/proj/a.md',
      '/proj/b.md',
      '/proj/data.json',
    ]),
  );

  const first = page.getByRole('tab', { name: 'a.md', exact: true });
  const second = page.getByRole('tab', { name: 'b.md', exact: true });
  const json = page.getByRole('tab', { name: 'data.json', exact: true });
  const setScroll = (selector: string, top: number) =>
    page.locator(selector).evaluate(async (el, offset) => {
      // CodeMirror applies the saved scroll position during its first animation frame.
      await new Promise(requestAnimationFrame);
      el.scrollTop = offset;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      return el.scrollTop;
    }, top);
  const scrollTop = (selector: string) => page.locator(selector).evaluate((el) => el.scrollTop);

  await second.click();
  await expect(page.getByRole('heading', { name: 'Second 0', exact: true })).toBeVisible();
  const secondTop = await setScroll('.reader-scroll', 640);
  expect(secondTop).toBe(640);

  for (const [mode, selector] of [
    ['read', '.reader-scroll'],
    ['source', '.source-editor-wrap .cm-scroller'],
    ['split', '.split-reader'],
    ['wysiwyg', '.rich-editor-wrap > div:not([class])'],
  ] as const) {
    await first.click();
    await page.getByTestId(`mode-${mode}`).click();
    await expect
      .poll(() => page.locator(selector).evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(2000);
    const position = await setScroll(selector, 1600);
    expect(position).toBeGreaterThan(1000);
    await second.click();
    await expect.poll(() => scrollTop('.reader-scroll')).toBe(secondTop);
    await first.click();
    await expect
      .poll(async () => Math.abs((await scrollTop(selector)) - position))
      .toBeLessThan(60);
  }

  await json.click();
  const jsonScroller = '.raw-viewer .cm-scroller';
  await expect
    .poll(() => page.locator(jsonScroller).evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeGreaterThan(1200);
  const jsonPosition = await setScroll(jsonScroller, 1200);
  expect(jsonPosition).toBeGreaterThan(1000);
  await first.click();
  await json.click();
  await expect
    .poll(async () => Math.abs((await scrollTop(jsonScroller)) - jsonPosition))
    .toBeLessThan(60);
});

test('find and replace highlight matches and preserve edits', async ({ page }) => {
  await open(page, '# apple\n\napple apple\n');
  await page.getByTestId('mode-source').click();
  await page.keyboard.press('Control+h');
  await expect(page.getByRole('search', { name: '文档搜索' })).toBeVisible();
  await page.locator('input[name="search"]').pressSequentially('apple');
  await expect(page.locator('.cm-searchMatch')).toHaveCount(3);
  await page.locator('input[name="replace"]').fill('orange');
  await page.locator('button[name="replaceAll"]').click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as Harness).__mivark.docState().canonicalText),
    )
    .toBe('# orange\n\norange orange\n');
});

test('search stays in rich and reading modes and follows focus in split mode', async ({ page }) => {
  await open(page, '# Apple\n\n**apple** and pineapple.\n');
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.getByRole('button', { name: '搜索文档' }).click();
  const find = page.getByRole('textbox', { name: '查找' });
  const count = page.locator('.document-search:visible .search-count');
  await find.fill('apple');
  await expect(count).toHaveText('0/3');
  await page.getByRole('button', { name: '全字匹配' }).click();
  await find.press('Enter');
  await expect(count).toHaveText('1/2');
  await expect(page.locator('.ProseMirror .rich-search-active')).toHaveText('Apple');
  await page.keyboard.press('Control+h');
  await page.getByRole('textbox', { name: '替换', exact: true }).fill('orange');
  await page.getByRole('button', { name: '全部替换' }).click();
  await expect(page.locator('.ProseMirror strong')).toHaveText('orange');
  await expect(page.locator('.ProseMirror')).toContainText('pineapple');

  await page.getByTestId('mode-read').click();
  await page.locator('.reader-scroll').focus();
  await page.keyboard.press('Control+f');
  await find.fill('orange');
  await expect(count).toHaveText('0/2');
  await find.press('Shift+Enter');
  await expect(count).toHaveText('2/2');
  await expect(page.getByTestId('mode-read')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: '显示替换' })).toHaveCount(0);

  await page.getByTestId('mode-split').click();
  await page.locator('.split-reader').click();
  await page.keyboard.press('Control+f');
  await expect(page.locator('.reader-pane .document-search')).toBeVisible();
  await expect(page.locator('.source-editor-wrap .document-search')).toHaveCount(0);
  await page.locator('.cm-content').click();
  await page.getByRole('button', { name: '搜索文档' }).click();
  await expect(page.locator('.source-editor-wrap .document-search')).toBeVisible();
  await expect(page.locator('.reader-pane .document-search')).toBeHidden();
});

const notify = (page: Page, path = '/proj/a.md') =>
  page.evaluate((file) => (window as unknown as Harness).__mivark.notifyExternalChange(file), path);
const reviewConflict = async (page: Page) => {
  await page.getByRole('button', { name: '查看差异' }).click();
  return page.getByTestId('modal-conflict');
};

test('watcher preserves source undo and presents successive disk versions', async ({ page }) => {
  await open(page, '# before');
  await page.getByTestId('mode-source').click();
  const editor = page.locator('.cm-content');
  await editor.click();
  await page.keyboard.insertText('Draft ');
  await externalWrite(page, '/proj/a.md', '# replaced once');
  await notify(page);
  await expect(editor).toContainText('Draft');
  const conflict = await reviewConflict(page);
  await expect(conflict.getByLabel('本地未保存版本')).toHaveText(/Draft/);
  await expect(conflict.getByRole('textbox', { name: '磁盘版本', exact: true })).toHaveText(
    '# replaced once',
  );
  await externalWrite(page, '/proj/a.md', '# replaced twice');
  await notify(page);
  await expect(conflict.getByRole('textbox', { name: '磁盘版本', exact: true })).toHaveText(
    '# replaced twice',
  );
  await page.keyboard.press('Escape');
  await expect(conflict).toBeHidden();
  await expect(page.getByRole('button', { name: '查看差异' })).toBeFocused();

  await editor.press('ControlOrMeta+z');
  await expect(editor).toHaveText('# before');
  await reviewConflict(page);
  await conflict.getByRole('button', { name: '使用外部修改' }).click();
  await expect(editor).toHaveText('# replaced twice');
  await expect(page.getByTestId('mode-source')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
});

test('disk conflict aligns matching lines, highlights differences, and scrolls from either side', async ({
  page,
}) => {
  const lines = Array.from({ length: 180 }, (_, index) => `Shared line ${index + 1}`);
  await open(page, lines.join('\n'));
  await page.getByTestId('mode-source').click();
  const localLines = ['Unsaved heading', ...lines];
  const diskLines = [...lines];
  diskLines[1] = 'External change';
  await page.locator('.cm-content').fill(localLines.join('\n'));
  await externalWrite(page, '/proj/a.md', diskLines.join('\n'));
  await notify(page);

  const conflict = await reviewConflict(page);
  await expect(conflict.getByRole('button')).toHaveText(['使用未保存内容', '使用外部修改', '返回']);
  const local = conflict.getByRole('textbox', { name: '本地未保存版本' });
  const disk = conflict.getByRole('textbox', { name: '磁盘版本' });
  await expect(local.locator('.cm-changedLine')).toContainText([
    'Unsaved heading',
    'Shared line 2',
  ]);
  await expect(disk.locator('.cm-changedLine')).toHaveText('External change');
  await expect(local.locator('.cm-changedText').first()).toBeVisible();
  await expect(disk.locator('.cm-changedText').first()).toBeVisible();
  const sharedLocal = local.getByText('Shared line 7', { exact: true });
  const sharedDisk = disk.getByText('Shared line 7', { exact: true });
  await expect
    .poll(async () => {
      const [left, right] = await Promise.all([
        sharedLocal.boundingBox(),
        sharedDisk.boundingBox(),
      ]);
      return left && right ? Math.abs(left.y - right.y) : Infinity;
    })
    .toBeLessThan(1);

  const scroll = conflict.locator('.cm-mergeView');
  const box = (await scroll.boundingBox())!;
  const scrollTop = () => scroll.evaluate((element) => element.scrollTop);
  await page.mouse.move(box.x + box.width / 4, box.y + 40);
  await page.mouse.wheel(0, 700);
  await expect.poll(scrollTop).toBeGreaterThan(400);
  await page.mouse.move(box.x + box.width * 0.75, box.y + 40);
  await page.mouse.wheel(0, -700);
  await expect.poll(scrollTop).toBe(0);
});

test('watcher preserves pending rich text and its undo history', async ({ page }) => {
  await open(page, '# Original\n\nParagraph\n');
  await page.getByTestId('mode-wysiwyg').click();
  const editor = page.locator('.ProseMirror');
  await editor.locator('p').click();
  await page.keyboard.insertText('Rich draft');
  await externalWrite(page, '/proj/a.md', '# Disk version');
  await notify(page);

  const conflict = await reviewConflict(page);
  await expect(conflict.getByLabel('本地未保存版本')).toHaveText(/Rich draft/);
  await expect(conflict.getByRole('textbox', { name: '磁盘版本', exact: true })).toHaveText(
    '# Disk version',
  );
  await conflict.getByRole('button', { name: '返回' }).click();
  await editor.press('ControlOrMeta+z');
  await expect(editor).not.toContainText('Rich draft');
  await expect(editor).toContainText('Paragraph');
  await expect(page.getByTestId('mode-wysiwyg')).toHaveAttribute('aria-pressed', 'true');
});

test('a deleted JSON file keeps its raw draft available for Save As', async ({ page }) => {
  const path = '/proj/raw.json';
  await installMockIpc(page, { files: { [path]: { kind: 'json', text: '{"old": 1}' } } });
  await page.goto('/');
  await page.waitForFunction(() => !!(window as unknown as Harness).__mivark);
  await page.evaluate((file) => (window as unknown as Harness).__mivark.openPaths([file]), path);
  const editor = page.locator('.cm-content');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('{"draft": 2}');
  await page.evaluate((file) => {
    const disk = (window as unknown as { __MIVARK_MOCK_FILES__: Record<string, unknown> })
      .__MIVARK_MOCK_FILES__;
    delete disk[file];
  }, path);
  await notify(page, path);

  const conflict = await reviewConflict(page);
  await expect(conflict.getByText('磁盘上的文件已删除或移动。')).toBeVisible();
  await expect(conflict.getByLabel('本地未保存版本')).toHaveValue('{"draft": 2}');
  await conflict.getByRole('button', { name: '另存为' }).click();
  await expect(conflict).toBeHidden();
  await expect(editor).toHaveText('{"draft": 2}');
  expect(await diskText(page, '/tmp/saved/raw.json')).toBe('{"draft": 2}');
});

test('two windows on the same file keep their own edits and review the latest disk version', async ({
  page,
  context,
}) => {
  const path = '/proj/a.md';
  await installMockIpc(context, {
    files: { [path]: { kind: 'markdown', text: '# Original' } },
    shareOpenerDisk: true,
  });
  const openFile = async (target: Page) => {
    await target.waitForFunction(() => !!(window as unknown as Harness).__mivark);
    await target.evaluate(
      (file) => (window as unknown as Harness).__mivark.openPaths([file]),
      path,
    );
    await target.getByTestId('mode-source').click();
  };
  await page.goto('/');
  await openFile(page);
  const pop = page.waitForEvent('popup');
  await page.evaluate(() => {
    window.open(location.href);
  });
  const other = await pop;
  await openFile(other);

  const replace = async (target: Page, text: string) => {
    const input = target.locator('.cm-content');
    await input.click();
    await target.keyboard.press('ControlOrMeta+a');
    await target.keyboard.insertText(text);
  };
  await replace(other, '# Other window draft');
  await replace(page, '# First window saved');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
  await notify(other);
  const conflict = await reviewConflict(other);
  await expect(conflict.getByLabel('本地未保存版本')).toHaveText('# Other window draft');
  await expect(conflict.getByRole('textbox', { name: '磁盘版本', exact: true })).toHaveText(
    '# First window saved',
  );

  await replace(page, '# First window saved again');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
  // No watcher delivery this time: the write itself must reject the stale token.
  await conflict.getByRole('button', { name: '使用未保存内容' }).click();
  await expect(conflict.getByRole('textbox', { name: '磁盘版本', exact: true })).toHaveText(
    '# First window saved again',
  );
  expect(await diskText(other, path)).toBe('# First window saved again');
  await conflict.getByRole('button', { name: '使用未保存内容' }).click();
  await expect(conflict).toBeHidden();
  expect(await diskText(page, path)).toBe('# Other window draft');
  await notify(page);
  await expect(page.locator('.cm-content')).toHaveText('# Other window draft');
});

test('split updates preview and synchronizes scrolling both ways', async ({ page }) => {
  await open(
    page,
    Array.from({ length: 100 }, (_, i) => `## Heading ${i}\n\nParagraph ${i}\n`).join('\n'),
  );
  await page.getByTestId('mode-split').click();
  await expect(page.locator('.split-reader h2')).toHaveCount(100);
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+Home');
  await page.keyboard.type('Updated ');
  await expect(page.locator('.split-reader')).toContainText('Updated');
  await page.locator('.cm-scroller').evaluate((el) => {
    el.scrollTop = 600;
  });
  await expect
    .poll(() => page.locator('.split-reader').evaluate((el) => el.scrollTop))
    .toBeGreaterThan(0);
  await page.locator('.split-reader').evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect
    .poll(() =>
      page
        .locator('.cm-scroller')
        .evaluate((el) => el.scrollTop / (el.scrollHeight - el.clientHeight)),
    )
    .toBeGreaterThan(0.95);
});

const diskText = (page: Page, path: string) =>
  page.evaluate(
    (p) =>
      (window as unknown as { __MIVARK_MOCK_FILES__: Record<string, { text: string }> })
        .__MIVARK_MOCK_FILES__[p]?.text,
    path,
  );

const writeCount = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { __MIVARK_CALLS__: { save_text_document: number } }).__MIVARK_CALLS__
        .save_text_document,
  );

test('settings persist font size and delayed autosave uses the save path', async ({ page }) => {
  await open(page, '# initial\n');
  await page.evaluate(() => (window as unknown as Harness).__mivark.runMenuAction('settings'));
  await page.getByRole('button', { name: /^字体 / }).click();
  await page
    .getByRole('radiogroup', { name: '字体' })
    .getByRole('radio', { name: 'Menlo' })
    .click();
  await page.getByLabel('字体大小', { exact: true }).fill('20');
  await page.getByLabel('自动保存可编辑的文件').check();
  await page.getByLabel('自动保存延时', { exact: true }).fill('500');
  await page.getByTestId('tab-settings').getByRole('button', { name: '关闭 设置' }).click();
  await page.getByTestId('mode-source').click();
  expect(
    await page.locator('.cm-scroller').evaluate((el) => getComputedStyle(el).fontFamily),
  ).toContain('Menlo');
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('saved automatically');
  await expect.poll(() => diskText(page, '/proj/a.md')).toContain('saved automatically');
  await page.keyboard.press('Control+=');
  expect(await page.locator('.cm-editor').evaluate((el) => getComputedStyle(el).fontSize)).toBe(
    '21px',
  );
  await page.reload();
  await page.evaluate(() => (window as unknown as Harness).__mivark.runMenuAction('settings'));
  await expect(page.getByLabel('字体大小', { exact: true })).toHaveValue('21');
});

test('settings auto-save writes named files only while enabled', async ({ page }) => {
  const markdownPath = '/proj/a.md';
  const jsonPath = '/proj/data.json';
  const originalJson = '{"value": 1}';
  const draftJson = '{"value": 2}';
  await page.clock.install();
  await installMockIpc(page, {
    files: {
      [markdownPath]: { kind: 'markdown', text: '# Original' },
      [jsonPath]: { kind: 'json', text: originalJson },
    },
  });
  await page.goto('/');
  await page.waitForFunction(() => !!(window as unknown as Harness).__mivark);
  const runAction = (action: string) =>
    page.evaluate((name) => (window as unknown as Harness).__mivark.runMenuAction(name), action);
  const openPath = (path: string) =>
    page.evaluate((file) => (window as unknown as Harness).__mivark.openPaths([file]), path);

  await runAction('settings');
  const autoSave = page.getByLabel('自动保存可编辑的文件');
  const closeSettings = page.getByTestId('tab-settings').getByRole('button', { name: '关闭 设置' });
  await expect(autoSave).not.toBeChecked();
  await autoSave.check();
  await page.getByLabel('自动保存延时', { exact: true }).fill('500');
  await closeSettings.click();

  await openPath(markdownPath);
  await page.getByTestId('mode-source').click();
  const editor = page.locator('.cm-content');
  await editor.fill('# Markdown draft');
  await page.clock.runFor(1000);
  expect(await diskText(page, markdownPath)).toBe('# Markdown draft');
  expect(await writeCount(page)).toBe(1);

  await openPath(jsonPath);
  await editor.fill(draftJson);
  await page.clock.runFor(1000);
  await expect(editor).toHaveText(draftJson);
  expect(await diskText(page, jsonPath)).toBe(draftJson);
  await expect(page.getByTestId('tab').filter({ hasText: 'data.json' })).toHaveAttribute(
    'data-dirty',
    'false',
  );
  expect(await writeCount(page)).toBe(2);

  await page.getByTestId('json-mode-visual').click();
  const field = page.getByRole('textbox', { name: '值 value', exact: true });
  await expect(field).toHaveValue('2');
  await field.fill('3');
  await field.press('Enter');
  await page.clock.runFor(1000);
  expect(JSON.parse((await diskText(page, jsonPath))!)).toEqual({ value: 3 });
  expect(await writeCount(page)).toBe(3);

  await openPath(markdownPath);
  await editor.fill('# Keep this edit local');
  await runAction('settings');
  await autoSave.uncheck();
  await closeSettings.click();
  await page.clock.runFor(1000);
  expect(await writeCount(page)).toBe(3);
  expect(await diskText(page, markdownPath)).toBe('# Markdown draft');
});

test('wide reader table scrolls inside the content width', async ({ page }) => {
  const row = '| ' + Array.from({ length: 30 }, (_, i) => `Column ${i}`).join(' | ') + ' |';
  await open(page, `${row}\n| ${Array(30).fill('---').join(' | ')} |\n${row}\n`);
  await page.getByTestId('mode-read').click();
  const sizes = await page.locator('.table-scroll').evaluate((el) => ({
    client: el.clientWidth,
    scroll: el.scrollWidth,
    outer: el.closest('.document-view')!.clientWidth,
  }));
  expect(sizes.scroll).toBeGreaterThan(sizes.client);
  expect(sizes.client).toBeLessThan(sizes.outer);
  expect(await page.locator('.document-view').evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(
    1280,
  );
});

test('JSON folding arrows and VSCode shortcuts keep original text', async ({ page }) => {
  await installMockIpc(page, {
    files: { '/data.json': { kind: 'json', text: '{\n  "nested": {\n    "value": 1\n  }\n}\n' } },
  });
  await page.goto('/');
  await page.waitForFunction(() => !!(window as unknown as Harness).__mivark);
  await page.evaluate(() => (window as unknown as Harness).__mivark.openPaths(['/data.json']));
  await expect(page.locator('.cm-foldGutter')).toBeVisible();
  await page
    .locator('.cm-foldGutter .cm-gutterElement:visible')
    .filter({ hasText: '▾' })
    .first()
    .click();
  await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(1);
  await page
    .locator('.cm-foldGutter .cm-gutterElement:visible')
    .filter({ hasText: '▸' })
    .first()
    .click();
  await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(0);
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+k');
  await page.keyboard.press('Control+0');
  await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(1);
  await page.keyboard.press('Control+k');
  await page.keyboard.press('Control+j');
  await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(0);
  expect(await diskText(page, '/data.json')).toContain('"value": 1');
});

test('dirty folder switch can be cancelled or saved before switching', async ({ page }) => {
  await open(page, '# original');
  await page.getByTestId('mode-source').click();
  await page.locator('.cm-content').click();
  await page.keyboard.type('Edited ');
  await page.evaluate(() => (window as unknown as Harness).__mivark.runMenuAction('open-folder'));
  const dialog = page.getByRole('dialog', { name: '切换文件夹前保存修改？' });
  const cancel = dialog.getByRole('button', { name: '取消' });
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.locator('.cm-content')).toBeFocused();
  await expect(page.getByTestId('tab')).toHaveCount(1);
  await page.evaluate(() => (window as unknown as Harness).__mivark.runMenuAction('open-folder'));
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: '保存全部并切换' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('tab')).toHaveCount(0);
  expect(await diskText(page, '/proj/a.md')).toContain('Edited');
});

test('autosave pauses on conflict and does not retry after a further edit', async ({ page }) => {
  await open(page, '# original');
  await page.evaluate(() =>
    (window as unknown as Harness).__mivark.setPref({ autoSave: true, autoSaveDelay: 500 }),
  );
  await page.getByTestId('mode-source').click();
  await externalWrite(page, '/proj/a.md', '# external version');
  await page.locator('.cm-content').click();
  await page.keyboard.type('Draft ');
  await expect(page.getByRole('button', { name: '查看差异' })).toBeVisible();
  await expect(page.locator('.cm-content')).toContainText('Draft');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.keyboard.insertText('More ');
  await page.waitForTimeout(800);
  expect(await writeCount(page)).toBe(1);
  expect(await diskText(page, '/proj/a.md')).toBe('# external version');
});

test('blank tab bar double-click creates a new tab', async ({ page }) => {
  await open(page, '# original');
  const bar = page.getByTestId('tab-bar');
  const rect = await bar.boundingBox();
  if (!rect) throw new Error('missing tab bar');
  await bar.dblclick({ position: { x: rect.width - 20, y: rect.height / 2 } });
  await expect(page.getByTestId('tab')).toHaveCount(2);
});

test('legacy preferences migrate to full width and modified wheel scales the page', async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem(
      'mivark.prefs',
      JSON.stringify({
        theme: 'light',
        maxReadingWidth: 800,
        showLineNumbers: true,
        recentFilesEnabled: true,
      }),
    ),
  );
  await open(page, '# Heading\n\nA paragraph');
  await page.getByTestId('mode-read').click();
  expect(await page.locator('.reader').evaluate((el) => el.clientWidth)).toBeGreaterThan(1100);
  await page.locator('.reader').hover();
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await expect
    .poll(() => page.locator('.reader').evaluate((el) => parseFloat(getComputedStyle(el).fontSize)))
    .toBeGreaterThan(16);
});

test('hot exit saves unsaved tabs silently on quit and restores them dirty on relaunch', async ({
  page,
}) => {
  await open(page, '# original\n');
  await page.getByTestId('mode-source').click();
  await page.locator('.cm-content').click();
  await page.keyboard.type('Edited ');
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as Harness).__mivark.docState().canonicalText),
    )
    .toContain('Edited ');
  const expectedNamedText = await page.evaluate(
    () => (window as unknown as Harness).__mivark.docState().canonicalText,
  );

  await page.evaluate(() => (window as unknown as Harness).__mivark.runMenuAction('new'));
  await expect(page.getByTestId('tab')).toHaveCount(2);
  await page.getByTestId('mode-source').click();
  await page.locator('.cm-content').click();
  await page.clock.install();
  await page.keyboard.type('Untitled draft');
  await page.clock.fastForward(1000);
  expect(await page.evaluate(() => localStorage.getItem('mivark.unsavedSession'))).toBeNull();

  await page.evaluate(() => (window as unknown as Harness).__mivark.requestWindowClose());
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __MIVARK_CALLS__: { confirm_close: number } }).__MIVARK_CALLS__
          .confirm_close,
    ),
  ).toBe(1);
  expect(await diskText(page, '/proj/a.md')).toBe('# original\n');

  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Harness).__mivark);
  await page.evaluate(() => (window as unknown as Harness).__mivark.restoreLastSession());

  await expect(page.getByTestId('tab')).toHaveCount(2);
  await expect(page.getByTestId('status-bar')).toContainText('修改未保存');
  expect(
    await page.evaluate(() => (window as unknown as Harness).__mivark.docState().canonicalText),
  ).toContain('Untitled draft');

  await page.getByRole('tab', { name: 'a.md', exact: true }).click();
  expect(
    await page.evaluate(() => (window as unknown as Harness).__mivark.docState().canonicalText),
  ).toBe(expectedNamedText);
  expect(await page.evaluate(() => (window as unknown as Harness).__mivark.docState().dirty)).toBe(
    true,
  );
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => diskText(page, '/proj/a.md')).toBe(expectedNamedText);

  await page.getByRole('button', { name: '关闭 未命名' }).click();
  await expect(page.getByTestId('modal-confirm-close')).toBeVisible();
});
