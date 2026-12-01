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
    },
  });
});

const openDoc = async (page: import('@playwright/test').Page, name = '/docs/diagrams.md') => {
  await page.goto('/');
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
          return {
            tag: block.tagName,
            fontSize: style.fontSize,
            fontWeight: style.fontWeight,
            lineHeight: style.lineHeight,
            width: Math.round(box.width),
            height: Math.round(box.height),
            top: Math.round(box.top - origin.top),
            left: Math.round(box.left - origin.left),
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
      await page.mouse.move(x, box.y + box.height + 5, { steps: 8 });
      await page.mouse.up();
      const selection = await page.evaluate(() =>
        getSelection()?.toString().trim().replace(/\s+/g, ' '),
      );
      expect(selection).toBe(expected);
    }
  }
  expect(await docState(page)).toBe(markdown);

  const checkbox = editor.getByRole('checkbox', { name: 'First', exact: true });
  await checkbox.check();
  await expect.poll(() => docState(page)).toMatch(/^[*+-] \[x\] First$/m);
});

test('task and ordered list markers stay aligned as the editor font scales', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    const { openText } = (
      window as unknown as {
        __mivark: { openText(name: string, text: string): string };
      }
    ).__mivark;
    openText('lists.md', '- [ ] One task\n\n123. An ordered item\n');
  });
  const task = page.locator('.ProseMirror .list-item').filter({ hasText: 'One task' });
  const orderedItem = page
    .locator('.ProseMirror .list-item')
    .filter({ hasText: 'An ordered item' });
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
    expect(marker).toEqual({ content: '"123."', whiteSpace: 'nowrap' });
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
  await options.nth(3).hover();
  const count = await options.count();
  for (let i = 0; i <= count; i++) await page.keyboard.press('ArrowDown');
  await expect(options.last()).toHaveClass(/hover/);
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
