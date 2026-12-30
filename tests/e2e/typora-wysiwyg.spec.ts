import { expect, test } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

const MERMAID_DOC = [
  '# Diagrams',
  '',
  '```mermaid',
  'flowchart TD',
  '  A[Start] --> B{Choice}',
  '  B -->|yes| C[OK]',
  '  B -->|no| D[Cancel]',
  '```',
  '',
  'Plain paragraph after.',
  '',
  '```js',
  'const plain = "code block stays code";',
  '```',
  '',
].join('\n');

test.beforeEach(async ({ page }) => {
  await installMockIpc(page, {
    files: {
      '/docs/diagrams.md': { kind: 'markdown', text: MERMAID_DOC },
      '/docs/editor-tools.md': {
        kind: 'markdown',
        text: 'Editable paragraph.\n\nSecond paragraph.\n',
      },
    },
  });
});

const openDoc = async (page: import('@playwright/test').Page, name = '/docs/diagrams.md') => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate((p) => {
    void (
      window as unknown as { __mivark: { openPaths: (x: string[]) => void } }
    ).__mivark.openPaths([p]);
  }, name);
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15000 });
};

const openEmptyDoc = async (page: import('@playwright/test').Page) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openText: (n: string, t: string) => string } }
    ).__mivark.openText('empty.md', '');
  });
  await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(800); // init quiet period (suppressChange)
};

const docState = (page: import('@playwright/test').Page) =>
  page.evaluate(
    () =>
      (
        window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
      ).__mivark.docState()!.canonicalText,
  );

test('rich editor controls can be toggled independently without losing undo history', async ({
  page,
}) => {
  await openDoc(page, '/docs/editor-tools.md');
  const editor = page.locator('.ProseMirror');
  const paragraph = editor.getByText('Editable paragraph.', { exact: true });
  const toolbar = page.locator('.milkdown-toolbar');
  const blockButton = page.getByRole('button', { name: '编辑段落' });
  const settingsPage = page.getByTestId('settings-page');
  const selectionSetting = settingsPage.getByRole('checkbox', { name: '选中文字时显示工具栏' });
  const blockSetting = settingsPage.getByRole('checkbox', { name: '鼠标划过段落时显示编辑按钮' });
  const closeSettings = page.getByTestId('tab-settings').getByRole('button', { name: '关闭 设置' });

  await page.keyboard.press('Control+,');
  await expect(selectionSetting).toBeChecked();
  await expect(blockSetting).toBeChecked();
  await blockSetting.uncheck();
  await closeSettings.click();
  await paragraph.dblclick({ position: { x: 22, y: 8 } });
  await expect(toolbar).toBeVisible();
  await expect(blockButton).toBeHidden();
  await toolbar.getByRole('button', { name: '加粗' }).click();
  await expect(editor.locator('strong')).toHaveText('Editable');
  await expect.poll(() => docState(page)).toContain('**Editable**');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor.locator('strong')).toHaveCount(0);
  await expect.poll(() => docState(page)).toBe('Editable paragraph.\n\nSecond paragraph.\n');
  await toolbar.getByRole('button', { name: '加粗' }).click();
  await expect(editor.locator('strong')).toHaveText('Editable');

  await page.keyboard.press('Control+,');
  await selectionSetting.uncheck();
  await blockSetting.check();
  await closeSettings.click();
  await expect(editor.locator('strong')).toHaveText('Editable');
  await editor.locator('strong').dblclick();
  await expect(toolbar).toBeHidden();

  await paragraph.hover({ position: { x: 22, y: 8 } });
  await expect(blockButton).toBeVisible();
  await blockButton.click();
  const menu = page.locator('.mivark-slash-menu');
  await expect(menu).toBeVisible();
  await menu.getByText('标题 2', { exact: true }).click();
  await expect(editor.getByRole('heading', { level: 2 })).toContainText('Editable');
  await expect.poll(() => docState(page)).toContain('## **Editable** paragraph.');

  await editor.getByText('Second paragraph.', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' /h3');
  await expect(menu.getByText('标题 3', { exact: true })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(editor.getByRole('heading', { level: 3 })).toHaveText('Second paragraph.');

  await page.keyboard.press('Control+,');
  await selectionSetting.check();
  await closeSettings.click();
  await page.reload();
  await expect(page.getByTestId('status-bar')).toBeVisible();
  await page.keyboard.press('Control+,');
  await expect(selectionSetting).toBeChecked();
  await expect(blockSetting).toBeChecked();
});

test('the paragraph menu dismisses outside and its handle moves a block with undo', async ({
  page,
}) => {
  await openEmptyDoc(page);
  const editor = page.locator('.ProseMirror');
  const blank = editor.locator('p').first();
  await expect(blank).toHaveText('');
  await blank.hover({ position: { x: 6, y: 7 } });
  const handle = page.getByRole('button', { name: '编辑段落' });
  await handle.click();
  const menu = page.locator('.mivark-slash-menu');
  await expect(menu).toBeVisible();
  await blank.click({ position: { x: 6, y: 7 } });
  await expect(menu).toBeHidden();

  await page.evaluate(() => {
    (
      window as unknown as { __mivark: { openText(name: string, text: string): string } }
    ).__mivark.openText('blocks.md', 'First block.\n\nSecond block.\n\nLast block.\n');
  });
  const first = editor.getByText('First block.', { exact: true });
  const last = editor.getByText('Last block.', { exact: true });
  await last.hover({ position: { x: 20, y: 7 } });
  await expect(handle).toHaveText('⋮');
  const source = (await handle.boundingBox())!;
  const target = (await first.boundingBox())!;
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + 20, target.y + 4, { steps: 9 });
  await expect(page.locator('.mivark-block-drop')).toBeVisible();
  await page.mouse.up();
  const paragraphs = editor.locator('p').filter({ hasText: /block\./ });
  await expect(paragraphs).toHaveText(['Last block.', 'First block.', 'Second block.']);
  await expect.poll(() => docState(page)).toMatch(/^Last block\./);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(paragraphs).toHaveText(['First block.', 'Second block.', 'Last block.']);
});

test('reader and rich editor use the same table widths and list markers', async ({ page }) => {
  const markdown = [
    '| A | Description | C |',
    '| --- | --- | --- |',
    '| short | A much longer cell with several words | end |',
    '',
    '- Bullet',
    '',
    '12. Ordered',
    '',
    '- [x] Done',
    '',
  ].join('\n');
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate((text) => {
    (
      window as unknown as { __mivark: { openText(name: string, text: string): string } }
    ).__mivark.openText('styles.md', text);
  }, markdown);
  const metrics = async (root: import('@playwright/test').Locator) =>
    root.evaluate((element) => {
      const widths = Array.from(element.querySelectorAll('table th')).map(
        (cell) => cell.getBoundingClientRect().width,
      );
      const checkbox = getComputedStyle(element.querySelector('input[type="checkbox"]')!);
      const bullet = Array.from(element.querySelectorAll('li')).find(
        (item) => item.textContent === 'Bullet',
      )!;
      return {
        widths,
        checkbox: [checkbox.width, checkbox.height, checkbox.backgroundColor],
        bullet: getComputedStyle(bullet, '::before').content,
      };
    });
  const rich = page.locator('.ProseMirror');
  await expect(rich.locator('table th')).toHaveCount(3);
  const editing = await metrics(rich);
  await page.getByTestId('mode-read').click();
  const reader = page.locator('.reader');
  await expect(reader.locator('table th')).toHaveCount(3);
  const reading = await metrics(reader);
  for (const [index, width] of reading.widths.entries()) {
    expect(Math.abs(editing.widths[index]! - width)).toBeLessThanOrEqual(1);
  }
  expect(editing.checkbox).toEqual(reading.checkbox);
  expect(editing.bullet).toBe(reading.bullet);
  expect(await docState(page)).toBe(markdown);
});

test('dragging from the right keeps list markers unselected without moving the page', async ({
  page,
}) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    const { openText, setPref } = (
      window as unknown as {
        __mivark: {
          openText(name: string, text: string): string;
          setPref(prefs: { showSelectionToolbar: boolean }): void;
        };
      }
    ).__mivark;
    setPref({ showSelectionToolbar: true });
    const padding = Array.from({ length: 32 }, (_, index) => `Line ${index + 1}.`).join('\n\n');
    openText(
      'selection.md',
      `${padding}\n\n- First item\n- Second item\n- Third item\n\n${padding}\n`,
    );
  });
  const items = page.locator('.ProseMirror .milkdown-list-item-block');
  const first = items.first().locator('p');
  const third = items.nth(2).locator('p');
  const scroller = page.getByTestId('rich-editor').locator(':scope > div').last();
  await expect(third).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await third.scrollIntoViewIfNeeded();
  const offset = await scroller.evaluate((element) => element.scrollTop);
  expect(offset).toBeGreaterThan(0);
  const start = (await first.boundingBox())!;
  const stop = (await third.boundingBox())!;
  await page.mouse.move(start.x + start.width - 3, start.y + start.height / 2);
  await page.mouse.down();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  await page.mouse.move(stop.x + 50, stop.y + stop.height / 2, { steps: 9 });
  const toolbar = page.locator('.milkdown-toolbar');
  await expect(toolbar).toBeHidden();
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toContain('Second item');
  await page.mouse.up();
  await expect(toolbar).toBeVisible();
  await expect(items.first().locator('.list-item')).not.toHaveClass(/mivark-list-marker-selected/);
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(offset);
  const bold = toolbar.getByRole('button', { name: '加粗' });
  const ink = await bold.evaluate((element) => getComputedStyle(element).color);
  expect(await bold.locator('svg').evaluate((element) => getComputedStyle(element).fill)).toBe(ink);
});

test('selecting text at the bottom keeps the viewport stable and uses the table toolbar style', async ({
  page,
}) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    const { openText } = (
      window as unknown as { __mivark: { openText(name: string, text: string): string } }
    ).__mivark;
    const paragraphs = Array.from({ length: 65 }, (_, index) => `Paragraph ${index + 1}.`);
    const table = '| A | B |\n| --- | --- |\n| C | D |';
    openText('selection-toolbar.md', [...paragraphs, table].join('\n\n'));
  });
  const editor = page.locator('.ProseMirror');
  const scroller = page.getByTestId('rich-editor').locator(':scope > div').last();
  const paragraph = editor.getByText('Paragraph 59.', { exact: true });
  await expect(paragraph).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await paragraph.click({ position: { x: 1, y: 10 } });
  await expect(editor.locator(':scope > .prosemirror-virtual-cursor')).toHaveCount(1);
  const scrollTop = await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  });
  const paragraphTop = (await paragraph.boundingBox())!.y;
  await paragraph.dblclick({ position: { x: 25, y: 10 } });
  const toolbar = page.locator('.milkdown-toolbar');
  await expect(toolbar).toBeVisible();
  expect(await page.evaluate(() => getSelection()?.toString().trimEnd())).toBe('Paragraph');
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(scrollTop);
  expect((await paragraph.boundingBox())!.y).toBeCloseTo(paragraphTop, 0);

  const panelStyle = (node: Element) => {
    const { backgroundColor, borderRadius, boxShadow } = getComputedStyle(node);
    return { backgroundColor, borderRadius, boxShadow };
  };
  const tableToolbar = editor.locator('.cell-handle .button-group').first();
  expect(await toolbar.evaluate(panelStyle)).toEqual(await tableToolbar.evaluate(panelStyle));
});

test('WYSIWYG matches the reader typography and remains editable', async ({ page }) => {
  const markdown = [
    '# Title',
    '',
    'A paragraph with **bold text**, an `inline code span`, and a [link](#title). '
      .repeat(3)
      .trim(),
    '',
    'A second paragraph.',
    '',
    '## Second level',
    '',
    '### Third level',
    '',
    '#### Fourth level',
    '',
    '##### Fifth level',
    '',
    '###### Sixth level',
    '',
    '> A quote.',
    '',
    '- First item',
    '  - Nested item',
    '- Second item',
    '',
    '1. First loose item',
    '',
    '2. Second loose item',
    '',
    '---',
    '',
    'Final paragraph.',
    '',
  ].join('\n');
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate((text) => {
    const { openText, setPref } = (
      window as unknown as {
        __mivark: {
          openText(name: string, text: string): string;
          setPref(prefs: { fontSize: number; maxReadingWidth: number }): void;
        };
      }
    ).__mivark;
    setPref({ fontSize: 19, maxReadingWidth: 680 });
    openText('typography.md', text);
  }, markdown);

  const measure = (root: import('@playwright/test').Locator) =>
    root.evaluate((element) => {
      const origin = element.getBoundingClientRect();
      return Array.from(element.querySelectorAll('h1,h2,h3,h4,h5,h6,p,blockquote,ul,ol,hr,code,a'))
        .filter((block) => !block.closest('li') || block.matches('ul,ol'))
        .map((block) => {
          const style = getComputedStyle(block);
          const box = block.getBoundingClientRect();
          const parent = block.closest('li')?.getBoundingClientRect() ?? origin;
          return {
            tag: block.tagName,
            fontSize: style.fontSize,
            fontWeight: style.fontWeight,
            lineHeight: style.lineHeight,
            right: Math.round(parent.right - box.right),
            height: Math.round(box.height),
            top: Math.round(box.top - origin.top),
            left: Math.round(box.left - parent.left),
          };
        });
    });

  await page.getByTestId('mode-read').click();
  const reader = page.locator('.reader');
  await expect(reader.getByRole('heading', { level: 1 })).toHaveText('Title');
  await page.evaluate(() => document.fonts.ready);
  const readLayout = await measure(reader);

  await page.getByTestId('mode-wysiwyg').click();
  const editor = page.locator('.ProseMirror');
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  expect(await measure(editor)).toEqual(readLayout);
  expect(await docState(page)).toBe(markdown);

  await editor.getByText('Final paragraph.', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' Edited.');
  await page.getByTestId('mode-read').click();
  await expect(reader.getByText('Final paragraph. Edited.', { exact: true })).toBeVisible();
});

test('dragging along the left gutter selects all WYSIWYG list items', async ({ page }) => {
  const markdown =
    'Before\n\n- Alpha\n- Beta\n- Gamma\n\n1. One\n2. Two\n3. Three\n\n- [ ] First\n- [x] Second\n- [ ] Third\n\nAfter\n';
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate((text) => {
    const { openText } = (
      window as unknown as {
        __mivark: { openText(name: string, text: string): string };
      }
    ).__mivark;
    openText('lists.md', text);
  }, markdown);
  const editor = page.locator('.ProseMirror');
  const lists = editor.locator('ul, ol');
  await expect(lists).toHaveCount(3);

  for (const [index, expected] of [
    'Alpha Beta Gamma',
    'One Two Three',
    'First Second Third',
  ].entries()) {
    const list = lists.nth(index);
    const box = (await list.boundingBox())!;
    const firstLine = (await list.locator('p').first().boundingBox())!;

    for (const x of [box.x - 20, box.x + 4]) {
      await page.mouse.move(x, firstLine.y + firstLine.height / 2);
      await page.mouse.down();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      await page.mouse.move(x, box.y + box.height + 5, { steps: 8 });
      await page.mouse.up();
      await expect(lists).toHaveCount(3);
      await expect
        .poll(() => page.evaluate(() => getSelection()?.toString().trim().replace(/\s+/g, ' ')))
        .toBe(expected);
    }
  }
  expect(await docState(page)).toBe(markdown);

  const checkbox = editor.getByRole('checkbox', { name: 'First', exact: true });
  await checkbox.check();
  await expect.poll(() => docState(page)).toMatch(/^[*+-] \[x\] First$/m);
});

test('double-clicking and vertically dragging bullet, ordered, and task items never select markers', async ({
  page,
}) => {
  const markdown = [
    '- Alpha bullet',
    '- Beta bullet',
    '- Gamma bullet',
    '',
    '1. First ordered',
    '2. Second ordered',
    '3. Third ordered',
    '',
    '- [ ] Pending task',
    '- [x] Completed task',
    '- [ ] Final task',
    '',
    'End',
    '',
  ].join('\n');
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate((text) => {
    const { openText } = (
      window as unknown as { __mivark: { openText(name: string, text: string): string } }
    ).__mivark;
    openText('list-select.md', text);
  }, markdown);

  const checkContainer = async (root: import('@playwright/test').Locator, isRich: boolean) => {
    const lists = root.locator('ul, ol');
    await expect(lists).toHaveCount(3);

    const markerStyles = await root.evaluate((el) => {
      const bullet = el.querySelector('ul li:not(.task-list-item)');
      const ordered = el.querySelector('ol li:not(.task-list-item)');
      const labelWrapper = el.querySelector('.list-item > .label-wrapper');
      const checkbox = el.querySelector('input[type="checkbox"]');
      return {
        bulletUserSelect: bullet ? getComputedStyle(bullet, '::before').userSelect : null,
        orderedUserSelect: ordered ? getComputedStyle(ordered, '::before').userSelect : null,
        labelWrapperUserSelect: labelWrapper ? getComputedStyle(labelWrapper).userSelect : null,
        labelWrapperSelectionBg: labelWrapper
          ? getComputedStyle(labelWrapper, '::selection').backgroundColor
          : null,
        checkboxUserSelect: checkbox ? getComputedStyle(checkbox).userSelect : null,
        checkboxSelectionBg: checkbox
          ? getComputedStyle(checkbox, '::selection').backgroundColor
          : null,
      };
    });
    expect(markerStyles.bulletUserSelect).toBe('none');
    expect(markerStyles.orderedUserSelect).toBe('none');
    expect(markerStyles.checkboxUserSelect).toBe('none');
    expect(markerStyles.checkboxSelectionBg).toBe('rgba(0, 0, 0, 0)');
    if (isRich) {
      expect(markerStyles.labelWrapperUserSelect).toBe('none');
      expect(markerStyles.labelWrapperSelectionBg).toBe('rgba(0, 0, 0, 0)');
    }

    const clearRichToolbar = async () => {
      if (!isRich) return;
      await root.getByText('End', { exact: true }).click();
      await expect(page.locator('.milkdown-toolbar')).toBeHidden();
    };

    const targets = [
      { item: lists.nth(0).locator('li').first(), word: 'Alpha', x: 8 },
      { item: lists.nth(1).locator('li').first(), word: 'First', x: 8 },
      { item: lists.nth(2).locator('li').first(), word: 'Pending', x: 8 },
    ];
    for (const { item, word, x } of targets) {
      await clearRichToolbar();
      const textNode = isRich ? item.locator('p').first() : item;
      await textNode.dblclick({ position: { x, y: 8 } });
      await expect
        .poll(() => page.evaluate(() => getSelection()?.toString().trim() ?? ''))
        .toBe(word);
      expect(
        await page.evaluate(
          () => Array.from(document.querySelectorAll('.mivark-list-marker-selected')).length,
        ),
      ).toBe(0);
    }

    const dragExpected = [
      { list: lists.nth(0), text: 'Alpha bullet Beta bullet Gamma bullet', forbidden: /^[•\d]/ },
      {
        list: lists.nth(1),
        text: 'First ordered Second ordered Third ordered',
        forbidden: /^\d+\./,
      },
      {
        list: lists.nth(2),
        text: 'Pending task Completed task Final task',
        forbidden: /^\[[ x]\]/,
      },
    ];
    for (const { list, text, forbidden } of dragExpected) {
      await clearRichToolbar();
      const rows = isRich ? list.locator('p') : list.locator('li');
      const firstP = (await rows.first().boundingBox())!;
      const lastP = (await rows.last().boundingBox())!;
      await page.mouse.move(firstP.x + 2, firstP.y + firstP.height / 2);
      await page.mouse.down();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      await page.mouse.move(lastP.x + lastP.width - 2, lastP.y + lastP.height / 2, { steps: 10 });
      await page.mouse.up();
      await expect
        .poll(() =>
          page.evaluate(() => getSelection()?.toString().trim().replace(/\s+/g, ' ') ?? ''),
        )
        .toBe(text);
      const raw = await page.evaluate(() => getSelection()?.toString() ?? '');
      expect(raw).not.toMatch(forbidden);
      expect(
        await page.evaluate(
          () => Array.from(document.querySelectorAll('.mivark-list-marker-selected')).length,
        ),
      ).toBe(0);
    }
  };

  await checkContainer(page.locator('.ProseMirror'), true);

  await page.getByTestId('mode-read').click();
  await checkContainer(page.locator('.reader'), false);

  await page.getByTestId('mode-wysiwyg').click();
  const checkbox = page.locator('.ProseMirror').getByRole('checkbox', { name: 'Pending task' });
  await checkbox.check();
  await expect(checkbox).toBeChecked();
});

test('bullet and ordered marker gaps scale with the font without changing task alignment', async ({
  page,
}) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    const { openText } = (
      window as unknown as {
        __mivark: { openText(name: string, text: string): string };
      }
    ).__mivark;
    openText(
      'lists.md',
      '- [ ] One task\n\n999. An ordered item\n1000. Another item\n\n+ A bullet\n',
    );
  });
  const task = page.locator('.ProseMirror .list-item').filter({ hasText: 'One task' });
  const orderedItem = page
    .locator('.ProseMirror .list-item')
    .filter({ hasText: 'An ordered item' });
  const nextOrderedItem = page
    .locator('.ProseMirror .list-item')
    .filter({ hasText: 'Another item' });
  const bullet = page.locator('.ProseMirror .list-item').filter({ hasText: 'A bullet' });
  const paragraph = task.locator('p');
  const checkbox = task.getByRole('checkbox');
  await expect(checkbox).toBeVisible();

  for (const fontSize of [10, 40]) {
    await page.evaluate((size) => {
      (
        window as unknown as { __mivark: { setPref(prefs: { fontSize: number }): void } }
      ).__mivark.setPref({ fontSize: size });
    }, fontSize);
    await expect(paragraph).toHaveCSS('font-size', `${fontSize}px`);
    const firstLineCenter = await paragraph.evaluate((element) => {
      const style = getComputedStyle(element);
      return (
        element.getBoundingClientRect().top +
        parseFloat(style.paddingTop) +
        parseFloat(style.lineHeight) / 2
      );
    });
    const box = (await checkbox.boundingBox())!;
    expect(Math.abs(box.y + box.height / 2 - firstLineCenter)).toBeLessThan(1);
    const marker = await orderedItem.evaluate((element) => {
      const { content, whiteSpace } = getComputedStyle(element, '::before');
      return { content, whiteSpace };
    });
    expect(marker).toEqual({ content: '"999."', whiteSpace: 'nowrap' });
    const orderedLeft = (await orderedItem.boundingBox())!.x;
    expect((await nextOrderedItem.boundingBox())!.x).toBeCloseTo(orderedLeft, 0);
    for (const item of [bullet, orderedItem, nextOrderedItem]) {
      const gap = await item.evaluate((el) => {
        const marker = getComputedStyle(el, '::before');
        return parseFloat(marker.right) - el.getBoundingClientRect().width;
      });
      expect(gap).toBeCloseTo(0.45 * fontSize, 0);
    }
    expect(box.x).toBeCloseTo(
      (await task.evaluate((el) => el.closest('ul')!.getBoundingClientRect().left)) +
        0.35 * fontSize,
      0,
    );
  }
});

// ---------- goal: mode switch buttons are icons with tooltips ----------

test('mode switch uses icon buttons with hover tooltips', async ({ page }) => {
  await openDoc(page);
  const cases: Array<[string, string]> = [
    ['mode-wysiwyg', 'WYSIWYG 编辑'],
    ['mode-read', '阅读模式'],
    ['mode-source', '源码模式'],
  ];
  for (const [testid, label] of cases) {
    const btn = page.getByTestId(testid);
    await expect(btn).toBeVisible();
    await expect(btn).toHaveAttribute('title', label);
    await expect(btn).toHaveAttribute('aria-label', label);
    // icon-only: an svg, no text content
    await expect(btn.locator('svg')).toHaveCount(1);
    await expect(btn).toHaveText('');
  }
});

// ---------- goal: markdown syntax auto-renders once completed (Typora-like)

test('inline markdown syntax renders as soon as it is complete', async ({ page }) => {
  await openEmptyDoc(page);
  // Input rule fires when the closing ** lands — no space/blur needed.
  await page.locator('.ProseMirror').click();
  await page.keyboard.type('**bold**');
  await expect(page.locator('.ProseMirror strong')).toHaveText('bold');

  await page.keyboard.press('Enter');
  await page.keyboard.type('`code`');
  await expect(page.locator('.ProseMirror code')).toHaveText('code');
});

test('block markdown syntax renders as soon as it is complete', async ({ page }) => {
  await openEmptyDoc(page);
  await page.locator('.ProseMirror').click();
  await page.keyboard.type('# ');
  await expect(page.locator('.ProseMirror h1')).toBeVisible();

  await page.keyboard.type('Title');
  await page.keyboard.press('Enter');
  await page.keyboard.type('> ');
  await expect(page.locator('.ProseMirror blockquote')).toBeVisible();

  await page.keyboard.type('quote');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- ');
  await expect(page.locator('.ProseMirror ul')).toBeVisible();
});

// ---------- goal: slash commands (/code inserts a code block) ----------

test('slash menu appears, filters, and /code inserts a code block', async ({ page }) => {
  await openEmptyDoc(page);
  await page.locator('.ProseMirror').click();
  await page.keyboard.type('/');
  const menu = page.locator('.mivark-slash-menu');
  await expect(menu).toHaveAttribute('data-show', 'true');
  await expect(menu.locator('li')).not.toHaveCount(0);

  // filter to the code item and run it with Enter
  await page.keyboard.type('code');
  await expect(menu.locator('li')).toHaveCount(1);
  await expect(menu.locator('li')).toContainText('代码块');
  await page.keyboard.press('Enter');
  await expect(menu).toHaveAttribute('data-show', 'false');

  // The paragraph became a CodeMirror-backed code block.
  await expect(page.locator('.mivark-rich-editor .cm-editor')).toBeVisible({ timeout: 10000 });
  await page.waitForTimeout(700); // debounce
  const text = await docState(page);
  expect(text).toContain('```');
});

test('slash triggers after CJK text and keeps the preceding text', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openText: (n: string, t: string) => string } }
    ).__mivark.openText('cjk.md', '结尾段落。\n');
  });
  await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(800);
  await page.getByText('结尾段落。', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.type('/code');
  const menu = page.locator('.mivark-slash-menu');
  await expect(menu).toHaveAttribute('data-show', 'true');
  await expect(menu.locator('li')).toHaveCount(1);
  await page.keyboard.press('Enter');
  // only the "/code" text is consumed; the CJK sentence stays as plain text
  await expect(page.locator('.ProseMirror')).toContainText('结尾段落。');
  await expect(page.locator('.mivark-rich-editor .cm-editor')).toBeVisible({
    timeout: 10000,
  });
});

test('slash menu keyboard navigation and escape', async ({ page }) => {
  await openEmptyDoc(page);
  await page.locator('.ProseMirror').click();
  await page.keyboard.type('/');
  const menu = page.locator('.mivark-slash-menu');
  await expect(menu).toHaveAttribute('data-show', 'true');
  const first = menu.locator('li').first();
  await expect(first).toHaveClass(/hover/);
  await page.keyboard.press('ArrowDown');
  await expect(menu.locator('li').nth(1)).toHaveClass(/hover/);
  await page.keyboard.press('ArrowUp');
  await expect(first).toHaveClass(/hover/);
  const options = menu.locator('li');
  const fourth = options.nth(3);
  const box = (await fourth.boundingBox())!;
  const pointer = { x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2) };
  await page.mouse.move(pointer.x, pointer.y);
  await expect(fourth).toHaveClass(/hover/);
  const count = await options.count();
  for (let i = 0; i <= count; i++) await page.keyboard.press('ArrowDown');
  await expect(options.last()).toHaveClass(/hover/);

  // WebKit can retarget a stationary pointer when keyboard navigation scrolls the list.
  const underPointer = await page.evaluate(({ x, y }) => {
    const row = document.elementFromPoint(x, y)?.closest('.mivark-slash-menu li');
    if (!row) throw new Error('Expected a slash menu row under the stationary pointer');
    row.dispatchEvent(
      new PointerEvent('pointermove', {
        clientX: x,
        clientY: y,
        pointerType: 'mouse',
        bubbles: true,
      }),
    );
    return Number(row.getAttribute('data-index'));
  }, pointer);
  expect(underPointer).not.toBe(3);
  expect(underPointer).not.toBe(count - 1);
  await expect(options.last()).toHaveClass(/hover/);

  await page.mouse.move(pointer.x + 1, pointer.y);
  await expect(options.nth(underPointer)).toHaveClass(/hover/);
  for (let i = 0; i <= count; i++) await page.keyboard.press('ArrowUp');
  await expect(first).toHaveClass(/hover/);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveAttribute('data-show', 'false');
  // the raw '/' text stays editable markdown, not a stuck popup
  await expect(page.locator('.ProseMirror')).toContainText('/');
});

test('/mermaid inserts a mermaid code block that renders a diagram', async ({ page }) => {
  await openEmptyDoc(page);
  await page.locator('.ProseMirror').click();
  await page.keyboard.type('/mermaid');
  const menu = page.locator('.mivark-slash-menu');
  await expect(menu.locator('li')).toHaveCount(1);
  await page.keyboard.press('Enter');

  const block = page.locator('.milkdown-code-block');
  const cm = block.locator('.codemirror-host .cm-content');
  await expect(cm).toBeVisible();
  await expect(block.locator('.preview-panel')).toHaveCount(0);

  await cm.click();
  await page.keyboard.type('flowchart TD\n  A --> B');
  await expect(block.locator('.preview-panel svg')).toBeVisible({ timeout: 25000 });
  await expect(cm).toBeVisible();
  await expect(cm).toBeFocused();
  await expect(page.locator('body > [id^="dmivark-mermaid-"]')).toHaveCount(0);
  await page.waitForTimeout(700);
  const text = await docState(page);
  expect(text).toContain('```mermaid');
});

// ---------- goal: a stashed editor's slash menu never steals keys (H01) ----------

test('slash menu open across a source-mode switch: Enter stays in source, stash untouched', async ({
  page,
}) => {
  await openEmptyDoc(page);
  await page.locator('.ProseMirror').click();
  await page.keyboard.type('/code');
  const menu = page.locator('.mivark-slash-menu');
  await expect(menu).toHaveAttribute('data-show', 'true');

  // Switch to source WITH the menu open: the rich editor is stashed alive
  // (DOM detached, popup element goes with it — nothing left to see or press).
  await page.getByTestId('mode-source').click();
  await page.waitForSelector('.source-editor-wrap .cm-content');
  await expect(menu).toBeHidden();

  // Enter in the SOURCE editor must land in the source text. Before H01 the
  // stashed menu's window-capture keydown swallowed it and ran the stale
  // "/code" command against the cached background editor — 'tail' then joined
  // the '/code' line directly ('/code\ntail'). With Enter landing, 'tail'
  // starts a line of its own ('/code\n' + '\n' + 'tail').
  const src = page.locator('.source-editor-wrap .cm-content');
  await src.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('tail');
  await page.waitForTimeout(700); // source debounce flush
  const text = await docState(page);
  expect(text).toContain('/code\n\ntail');

  // Back to WYSIWYG: the stash resumed without the old menu ever running —
  // plain "/code" paragraph, no code block, no DOM/text divergence.
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15000 });
  // The parked menu returned detached-hidden and stays closed (H01 pause()).
  await expect(menu).toHaveAttribute('data-show', 'false');
  await expect(page.locator('.ProseMirror')).toContainText('/code');
  await expect(page.locator('.mivark-rich-editor .milkdown-code-block')).toHaveCount(0);
  const finalText = await docState(page);
  expect(finalText).toContain('/code');
  expect(finalText).not.toContain('```');
});

test('slash menu across a read-mode switch never mutates the document (H01)', async ({ page }) => {
  await openEmptyDoc(page);
  await page.locator('.ProseMirror').click();
  await page.keyboard.type('/mermaid');
  const menu = page.locator('.mivark-slash-menu');
  await expect(menu).toHaveAttribute('data-show', 'true');
  await expect(menu.locator('li')).toHaveCount(1);

  // Read mode: no editor focused; stray Enter/Arrow keys must not reach the
  // cached menu (was: window-capture handler ran the command in background).
  await page.getByTestId('mode-read').click();
  await expect(menu).toBeHidden();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  const readText = await docState(page);
  expect(readText).toContain('/mermaid');

  // Back to WYSIWYG: still a plain paragraph, never a diagram block.
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15000 });
  await expect(menu).toHaveAttribute('data-show', 'false');
  await expect(page.locator('.ProseMirror')).toContainText('/mermaid');
  await expect(page.locator('.mivark-rich-editor .milkdown-code-block')).toHaveCount(0);
  expect(await docState(page)).not.toContain('```');
});

// ---------- goal: mermaid WYSIWYG ----------

test('existing mermaid block renders as diagram, toggles to code, live re-renders', async ({
  page,
}) => {
  await openDoc(page);
  await page.waitForTimeout(800);

  // mermaid block: diagram preview; plain js block: no preview panel
  await expect(page.locator('.preview-panel svg')).toBeVisible({ timeout: 25000 });
  expect(await page.locator('.preview-panel').count()).toBe(1);

  // toggle to edit: the CodeMirror host becomes visible
  await page.locator('.preview-toggle-button').first().click();
  const cm = page.locator(
    '.milkdown-code-block:has(.preview-panel) .codemirror-host:not(.hidden) .cm-content',
  );
  await expect(cm).toBeVisible({ timeout: 10000 });
  await expect(cm).toContainText('flowchart TD');

  // live re-render while editing (debounced serial queue)
  const before = await page.locator('.preview-panel svg').getAttribute('viewBox');
  await cm.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('  D --> E[Extra]');
  await expect
    .poll(async () => page.locator('.preview-panel svg').getAttribute('viewBox'), {
      timeout: 25000,
    })
    .not.toBe(before);

  // round-trip guard stays intact: language preserved after edits
  await page.waitForTimeout(700);
  const text = await docState(page);
  expect(text).toContain('```mermaid');
  expect(text).toContain('Extra');
});

test('invalid Mermaid stays quiet while typing and shows a local error after leaving the block', async ({
  page,
}) => {
  await openDoc(page);
  await expect(page.locator('.preview-panel svg')).toBeVisible({ timeout: 25000 });
  await page.locator('.preview-toggle-button').first().click();
  const cm = page.locator(
    '.milkdown-code-block:has(.preview-panel) .codemirror-host:not(.hidden) .cm-content',
  );
  await expect(cm).toBeVisible({ timeout: 10000 });
  await cm.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('flowchart TD\n  A -->-> broken (((');
  const error = page.locator('.preview .mermaid-error');
  await expect(error).toBeAttached({ timeout: 25000 });
  await expect(error).toBeHidden();
  await expect(cm).toBeFocused();
  await expect(page.locator('body > [id^="dmivark-mermaid-"]')).toHaveCount(0);
  await expect(page.locator('.mermaid-render-staging')).toHaveCount(0);

  await page.getByTestId('tab').locator('[role="tab"]').focus();
  await expect(error).toBeVisible();
  await cm.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('flowchart TD\n  A --> Recovered');
  await expect(page.locator('.preview-panel svg')).toBeVisible();
  await expect(error).toHaveCount(0);
});

// ---------- goal: twin mermaid blocks are gated per block (round-7 I01) ----------

const TWIN_MERMAID_DOC = [
  '# Twins',
  '',
  '```mermaid',
  'flowchart TD',
  '  A --> B',
  '```',
  '',
  '```mermaid',
  'flowchart TD',
  '  A --> B',
  '```',
  '',
].join('\n');

test('two identical mermaid blocks both render; switching one to javascript keeps the other', async ({
  page,
}) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(
    ({ text }) => {
      void (
        window as unknown as { __mivark: { openText: (n: string, t: string) => string } }
      ).__mivark.openText('twins.md', text);
    },
    { text: TWIN_MERMAID_DOC },
  );
  await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15000 });

  // Identical content never confuses the two blocks: both previews render.
  await expect(page.locator('.preview-panel svg')).toHaveCount(2, { timeout: 25000 });

  // Switch the FIRST block to JavaScript: its preview clears, the twin keeps
  // its diagram, and the document keeps both fences with their languages.
  // (language-data names it "JavaScript"; the search box filters by alias.)
  const firstBlock = page.locator('.milkdown-code-block').first();
  await firstBlock.locator('.language-button').click();
  await page.locator('.search-input').pressSequentially('javascript');
  await page.locator('.language-list-item[data-language="JavaScript"]').click();
  await expect(page.locator('.preview-panel svg')).toHaveCount(1, { timeout: 10000 });
  await expect(
    page.locator('.milkdown-code-block').nth(1).locator('.preview-panel svg'),
  ).toBeVisible();
  await page.waitForTimeout(700);
  const text = await docState(page);
  expect(text).toContain('```JavaScript'); // language-data names it "JavaScript"
  expect(text).toContain('```mermaid');
});

// ---------- goal: mermaid, block math and plain code coexist (round-8 J01) ----------

const MIXED_PREVIEW_DOC = [
  '# Mixed',
  '',
  '```mermaid',
  'flowchart TD',
  '  A --> B',
  '```',
  '',
  '$$',
  'x^2 + y^2 = z^2',
  '$$',
  '',
  '```js',
  'const plain = "code block stays code";',
  '```',
  '',
].join('\n');

test('mermaid diagram, LaTeX block formula and plain code each keep their preview path', async ({
  page,
}) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(
    ({ text }) => {
      void (
        window as unknown as { __mivark: { openText: (n: string, t: string) => string } }
      ).__mivark.openText('mixed.md', text);
    },
    { text: MIXED_PREVIEW_DOC },
  );
  await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15000 });

  // Three handlers, three outcomes: diagram svg, katex formula, no preview.
  const blocks = page.locator('.milkdown-code-block');
  await expect(blocks).toHaveCount(3, { timeout: 15000 });
  await expect(blocks.nth(0).locator('.preview-panel svg')).toBeVisible({ timeout: 25000 });
  await expect(blocks.nth(1).locator('.preview-panel .katex')).toBeVisible({ timeout: 25000 });
  await expect(blocks.nth(2).locator('.preview-panel')).toHaveCount(0);
  expect(await page.locator('.preview-panel').count()).toBe(2);

  // Switch the mermaid block to LaTeX through the language picker: the old
  // diagram preview is gone, the block renders a formula instead (round-8
  // J01 — the base preview chain must survive the token wrapper).
  await blocks.nth(0).locator('.language-button').click();
  await page.locator('.search-input').pressSequentially('latex');
  await page.locator('.language-list-item[data-language="LaTeX"]').click();
  await expect(page.locator('.preview-panel svg')).toHaveCount(0, { timeout: 10000 });
  await expect(blocks.nth(0).locator('.preview-panel .katex')).toBeVisible({ timeout: 10000 });
  expect(await page.locator('.preview-panel .katex').count()).toBe(2);

  // Round-trip stays honest: the switched block serializes as $$ math (crepe
  // latex serializer rewrites LaTeX code blocks), the formula stays intact,
  // plain code keeps its fence.
  await page.waitForTimeout(700);
  const text = await docState(page);
  expect(text).toContain('$$\nflowchart TD');
  expect(text).toContain('x^2 + y^2 = z^2');
  expect(text).toContain('```js');
  expect(text).not.toContain('```mermaid');
});

// ---------- goal: read mode mermaid ----------

test('read mode renders mermaid diagrams', async ({ page }) => {
  await openDoc(page);
  await page.getByTestId('mode-read').click();
  const diagram = page.getByTestId('mermaid-diagram');
  await expect(diagram).toBeVisible({ timeout: 25000 });
  await expect(diagram.locator('svg')).toBeVisible();
  // plain code blocks stay code, not diagrams
  await expect(page.getByTestId('mermaid-diagram')).toHaveCount(1);
  await expect(page.locator('.reader pre code')).toContainText('code block stays code');
});

// H02: a global staleness token let each new diagram cancel every pending
// one — only the LAST diagram in a document ever rendered.
test('read mode renders multiple mermaid diagrams independently (H02)', async ({ page }) => {
  const multi = [
    '# Two diagrams',
    '',
    '```mermaid',
    'flowchart TD',
    '  A --> B',
    '```',
    '',
    'middle text',
    '',
    '```mermaid',
    'flowchart LR',
    '  C --> D',
    '```',
    '',
  ].join('\n');
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate((t) => {
    void (
      window as unknown as { __mivark: { openText: (n: string, t: string) => string } }
    ).__mivark.openText('two.md', t);
  }, multi);
  await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('mode-read').click();
  // BOTH diagrams deliver their own svg; none is stuck loading forever.
  await expect(page.getByTestId('mermaid-diagram')).toHaveCount(2, { timeout: 25000 });
  await expect(page.getByTestId('mermaid-diagram').locator('svg')).toHaveCount(2);
  await expect(page.getByTestId('mermaid-loading')).toHaveCount(0);

  // One broken diagram shows its own error without taking the other down.
  const broken = multi.replace('  C --> D', '  C -->-> broken (((');
  await page.evaluate(() => {
    const w = window as unknown as { __mivark: { runMenuAction: (a: string) => void } };
    w.__mivark.runMenuAction('close-tab');
  });
  await page.evaluate((t) => {
    void (
      window as unknown as { __mivark: { openText: (n: string, t: string) => string } }
    ).__mivark.openText('broken.md', t);
  }, broken);
  await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('mode-read').click();
  await expect(page.getByTestId('mermaid-diagram')).toHaveCount(1, { timeout: 25000 });
  await expect(page.getByTestId('mermaid-error')).toHaveCount(1);
  await expect(page.getByTestId('mermaid-loading')).toHaveCount(0);
});

test('reader lists use explicit counters, keep start offsets, and align markers with text', async ({
  page,
}) => {
  const markdown = [
    '- Unordered A',
    '- Unordered B',
    '  - Nested bullet',
    '',
    '12. Ordered twelve',
    '13. Ordered thirteen',
    '    1. Nested one',
    '    2. Nested two',
    '',
    'Between lists.',
    '',
    '999. Large start',
    '1000. Thousand',
    '',
    '- [ ] Task open',
    '- [x] Task done',
    '',
  ].join('\n');
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate((text) => {
    (
      window as unknown as { __mivark: { openText(name: string, text: string): string } }
    ).__mivark.openText('reader-lists.md', text);
  }, markdown);
  await page.getByTestId('mode-read').click();
  const reader = page.locator('.reader');
  await expect(reader.locator('ul').first()).toBeVisible();

  for (const fontSize of [16, 32]) {
    await page.evaluate((nextSize) => {
      (
        window as unknown as { __mivark: { setPref(prefs: { fontSize: number }): void } }
      ).__mivark.setPref({ fontSize: nextSize });
    }, fontSize);
    const metrics = await reader.evaluate((root) => {
      const lists = Array.from(root.querySelectorAll('ul, ol'));
      const listStyles = lists.map((list) => ({
        listStyleType: getComputedStyle(list).listStyleType,
        role: list.getAttribute('role'),
      }));
      const item = (text: string) =>
        Array.from(root.querySelectorAll('li')).find((li) => li.textContent?.includes(text))!;
      const ordered12 = item('Ordered twelve');
      const ordered999 = item('Large start');
      const bullet = item('Unordered A');
      const task = item('Task open');
      return {
        listStyles,
        bulletContent: getComputedStyle(bullet, '::before').content,
        bulletFontSize: getComputedStyle(bullet, '::before').fontSize,
        bulletBodyFontSize: getComputedStyle(bullet).fontSize,
        taskBeforeContent: getComputedStyle(task, '::before').content,
        ordered12Start: ordered12.closest('ol')?.style.getPropertyValue('--list-start'),
        ordered999Start: ordered999.closest('ol')?.style.getPropertyValue('--list-start'),
      };
    });
    for (const ls of metrics.listStyles) {
      expect(ls.listStyleType).toBe('none');
      expect(ls.role).toBe('list');
    }
    expect(metrics.bulletContent).toBe('"•"');
    expect(metrics.bulletFontSize).toBe(metrics.bulletBodyFontSize);
    expect(metrics.taskBeforeContent).toBe('none');
    expect(metrics.ordered12Start).toBe('11');
    expect(metrics.ordered999Start).toBe('998');
  }
});

test('selection toolbar supports underline and blockquote without dividers, keeping math working', async ({
  page,
}) => {
  const initial = 'Alpha word here.\n\nMath $a^2 + b^2$ stays.\n';
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate((text) => {
    (
      window as unknown as { __mivark: { openText(name: string, text: string): string } }
    ).__mivark.openText('toolbar.md', text);
  }, initial);
  const editor = page.locator('.ProseMirror');
  await expect(editor).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(800);

  const word = editor.getByText('Alpha word here.', { exact: true });
  await word.dblclick({ position: { x: 20, y: 10 } });
  const toolbar = page.locator('.milkdown-toolbar');
  await expect(toolbar).toBeVisible();
  await expect(toolbar.locator('.divider')).toHaveCount(0);
  await expect(toolbar.getByRole('button', { name: '行内公式' })).toHaveCount(0);

  const buttons = toolbar.locator('> button');
  await expect(buttons).toHaveCount(8);
  await expect(buttons.nth(3)).toHaveAccessibleName('下划线');
  await expect(buttons.nth(5)).toHaveAccessibleName('引用');

  await toolbar.getByRole('button', { name: '下划线' }).click();
  await expect(editor.locator('u')).toHaveText('Alpha');
  await expect.poll(() => docState(page)).toContain('<u>Alpha</u>');

  await page.getByTestId('mode-read').click();
  await expect(page.locator('.reader u')).toHaveText('Alpha');
  await page.getByTestId('mode-source').click();
  await expect(page.locator('.cm-content')).toContainText('<u>Alpha</u>');

  await page.getByTestId('mode-wysiwyg').click();
  await expect(editor.locator('u')).toHaveText('Alpha');
  await editor.locator('u').click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor.locator('u')).toHaveCount(0);

  // Collapse the restored undo selection before re-opening the toolbar.
  await editor
    .getByText('Alpha word here.', { exact: true })
    .click({ position: { x: 280, y: 10 } });
  await expect(toolbar).toBeHidden();

  // Blockquote toggle (wrap, view round-trip, lift, undo) and existing inline math preservation.
  await editor
    .getByText('Alpha word here.', { exact: true })
    .dblclick({ position: { x: 20, y: 10 } });
  await expect(toolbar).toBeVisible({ timeout: 3000 });
  await toolbar.getByRole('button', { name: '引用' }).click();
  await expect(editor.locator('blockquote')).toContainText('Alpha word here.', { timeout: 3000 });
  await expect.poll(() => docState(page)).toContain('> Alpha word here.');
  await page.getByTestId('mode-read').click();
  await expect(page.locator('.reader blockquote')).toContainText('Alpha word here.');
  await page.getByTestId('mode-wysiwyg').click();
  await expect(editor.locator('blockquote')).toContainText('Alpha word here.');
  await editor.locator('blockquote').click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor.locator('blockquote')).toHaveCount(0);
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole('button', { name: '引用' }).click();
  await expect(editor.locator('blockquote')).toContainText('Alpha word here.');
  await toolbar.getByRole('button', { name: '引用' }).click();
  await expect(editor.locator('blockquote')).toHaveCount(0);
  await expect(editor.locator('.katex')).toBeVisible();
  await expect.poll(() => docState(page)).toContain('$a^2 + b^2$');

  // Reopening markdown with safe <u> and untrusted <u onclick> keeps raw HTML inert.
  await page.evaluate(() => {
    (
      window as unknown as { __mivark: { openText(name: string, text: string): string } }
    ).__mivark.openText('underline-safety.md', '<u>Saved</u> and <u onclick="alert(1)">raw</u>\n');
  });
  await expect(editor.locator('u')).toHaveText('Saved');
  await expect(editor.locator('span[data-type="html"]')).toHaveCount(2);
  await page.getByTestId('mode-read').click();
  await expect(page.locator('.reader u')).toHaveText('Saved');
  expect(await page.locator('.reader [onclick]').count()).toBe(0);
});

test('link hover tooltip matches selection toolbar styling and supports edit and remove', async ({
  page,
}) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    (
      window as unknown as { __mivark: { openText(name: string, text: string): string } }
    ).__mivark.openText('links.md', 'Visit [Example](https://example.com) now.\n');
  });
  const editor = page.locator('.ProseMirror');
  const link = editor.locator('a', { hasText: 'Example' });
  await expect(link).toBeVisible({ timeout: 15000 });
  await editor.locator('p').click({ position: { x: 4, y: 10 } });
  await link.hover();

  const preview = page.locator('.milkdown-link-preview .link-preview');
  await expect(preview).toBeVisible();
  const editButton = preview.getByRole('button', { name: '编辑链接' });
  const removeButton = preview.getByRole('button', { name: '移除链接' });
  await expect(editButton).toBeVisible();
  await expect(removeButton).toBeVisible();

  const previewStyle = await preview.evaluate((node) => {
    const { backgroundColor, borderRadius, boxShadow } = getComputedStyle(node);
    return { backgroundColor, borderRadius, boxShadow };
  });
  const elevated = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.backgroundColor = 'var(--bg-elevated)';
    document.body.appendChild(probe);
    const bg = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return bg;
  });
  expect(previewStyle.backgroundColor).toBe(elevated);
  expect(previewStyle.borderRadius).toBe('8px');
  expect(previewStyle.boxShadow).not.toBe('none');

  const iconColor = await editButton.locator('svg').evaluate((svg) => getComputedStyle(svg).color);
  const borderColor = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--border').trim(),
  );
  expect(iconColor).not.toBe(borderColor);

  await editButton.click();
  const input = page.locator('.milkdown-link-edit .input-area');
  await expect(input).toBeVisible();
  await input.fill('https://mivark.example.org');
  await page.locator('.milkdown-link-edit').getByRole('button', { name: '确认链接' }).click();
  await expect.poll(() => docState(page)).toContain('https://mivark.example.org');

  await link.hover();
  await expect(preview).toBeVisible();
  await editButton.press('Enter');
  await expect(input).toBeVisible();
  await input.fill('https://mivark.example.net');
  await page
    .locator('.milkdown-link-edit')
    .getByRole('button', { name: '确认链接' })
    .press('Enter');
  await expect.poll(() => docState(page)).toContain('https://mivark.example.net');

  await link.hover();
  await expect(preview).toBeVisible();
  await removeButton.focus();
  await page.keyboard.down('Space');
  await expect(link).toBeVisible();
  await page.keyboard.up('Space');
  await expect(editor.locator('a')).toHaveCount(0);
});

test('slash menu supports /h4 and /h5 headings', async ({ page }) => {
  await openEmptyDoc(page);
  const editor = page.locator('.ProseMirror');
  const menu = page.locator('.mivark-slash-menu');
  await editor.click();
  await page.keyboard.insertText('/h4');
  await expect(menu.getByText('标题 4', { exact: true })).toBeVisible();
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('Heading four');
  await expect(editor.getByRole('heading', { level: 4 })).toHaveText('Heading four');

  await page.keyboard.press('Enter');
  await page.keyboard.insertText('/h5');
  await expect(menu.getByText('标题 5', { exact: true })).toBeVisible();
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('Heading five');
  await expect(editor.getByRole('heading', { level: 5 })).toHaveText('Heading five');

  await expect.poll(() => docState(page)).toContain('#### Heading four');
  await expect.poll(() => docState(page)).toContain('##### Heading five');
});

test('empty lines entered in WYSIWYG render blank in Reader while keeping inline and code <br /> intact', async ({
  page,
}) => {
  const doc = [
    'First paragraph.',
    '',
    'Second paragraph.',
    '',
    'Inline <br /> stays literal.',
    '',
    '```html',
    '<br />',
    '```',
    '',
    'Last paragraph.',
    '',
  ].join('\n');
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate((text) => {
    (
      window as unknown as { __mivark: { openText(name: string, text: string): string } }
    ).__mivark.openText('empty-lines.md', text);
  }, doc);
  const editor = page.locator('.ProseMirror');
  const placeCaretAtEnd = (text: string) =>
    editor.getByText(text, { exact: true }).evaluate((paragraph) => {
      paragraph.closest<HTMLElement>('.ProseMirror')!.focus();
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      range.collapse(false);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
  await expect(editor).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(800);

  await placeCaretAtEnd('First paragraph.');
  await page.keyboard.press('Enter');
  await placeCaretAtEnd('Last paragraph.');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.insertText('Hard break.');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.getByTestId('mode-source').click();
  const canonical = await docState(page);
  expect(canonical).toMatch(/Last paragraph\.(?: {2}|\\)\nHard break\.\n\n<br \/>\n$/);

  await page.getByTestId('mode-read').click();
  const reader = page.locator('.reader');
  await expect(reader).toBeVisible();
  await expect(reader.locator('.mivark-empty-paragraph').first()).toBeVisible();
  await expect(reader.locator('pre code')).toContainText('<br />');
  await expect(reader.getByText('Inline <br /> stays literal.')).toBeVisible();
  // No standalone <br /> text rendered inside regular paragraphs.
  const paragraphTexts = await reader.locator('p').allTextContents();
  expect(paragraphTexts.filter((t) => t.trim() === '<br />')).toEqual([]);

  await expect(reader.getByText(/Last paragraph/).locator('br')).toHaveCount(1);
  await expect(reader.locator('p').last()).toHaveClass('mivark-empty-paragraph');

  // Reopen from Markdown to exercise a fresh parse, then edit an existing paragraph.
  await page.evaluate((text) => {
    (
      window as unknown as { __mivark: { openText(name: string, text: string): string } }
    ).__mivark.openText('reopened-empty-lines.md', text);
  }, canonical);
  await expect(editor).toBeVisible();
  expect(await docState(page)).toBe(canonical);
  await placeCaretAtEnd('First paragraph.');
  await page.keyboard.insertText(' More.');
  await expect.poll(() => docState(page)).toContain('First paragraph. More.');
  expect(await docState(page)).toMatch(/\n\n<br \/>\n$/);
  await page.getByTestId('mode-read').click();
  await expect(reader.locator('.mivark-empty-paragraph')).toHaveCount(2);
  await expect(reader.locator('p').last()).toHaveClass('mivark-empty-paragraph');
});

test('strikethrough uses muted foreground and decoration color across themes', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    (
      window as unknown as { __mivark: { openText(name: string, text: string): string } }
    ).__mivark.openText(
      'strike.md',
      'Plain ~~muted strike~~, **~~bold strike~~**, [~~link strike~~](https://example.com).\n',
    );
  });
  const editor = page.locator('.ProseMirror');
  await expect(editor.locator('del').first()).toBeVisible({ timeout: 15000 });

  for (const theme of [
    'light',
    'dark',
    'catppuccin-latte',
    'catppuccin-frappe',
    'catppuccin-macchiato',
    'catppuccin-mocha',
    'solarized-light',
    'nord',
    'dracula',
  ]) {
    await page.evaluate((t) => {
      (
        window as unknown as { __mivark: { setPref(prefs: { theme: string }): void } }
      ).__mivark.setPref({ theme: t });
    }, theme);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const colors = await editor.evaluate((root) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--fg-muted)';
      root.appendChild(probe);
      const expected = getComputedStyle(probe).color;
      probe.remove();
      const items = Array.from(root.querySelectorAll('del')).map((del) => {
        const s = getComputedStyle(del);
        return { color: s.color, decorationColor: s.textDecorationColor };
      });
      return { expected, items };
    });
    expect(colors.items.length).toBe(3);
    for (const item of colors.items) {
      expect(item.color).toBe(colors.expected);
      expect(item.decorationColor).toBe(colors.expected);
    }
  }
});
