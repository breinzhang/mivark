import { expect, test, type Page } from '@playwright/test';
import { prepareMarkdown } from '../../src/features/markdown/prepareMarkdown';
import { installMockIpc, readMockFile } from './helpers/mock-ipc';

type Harness = {
  __mivark: {
    openPaths(paths: string[]): Promise<void>;
    docState(): { canonicalText: string };
  };
};

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGBkAAAAASUVORK5CYII=',
  'base64',
);

const open = (page: Page, path: string) =>
  page.evaluate((target) => (window as unknown as Harness).__mivark.openPaths([target]), path);

const canonicalText = (page: Page) =>
  page.evaluate(() => (window as unknown as Harness).__mivark.docState().canonicalText);

test('WYSIWYG allows typing plain text before and after a hyperlink', async ({ page }) => {
  await installMockIpc(page, {
    files: {
      '/proj/link.md': {
        kind: 'markdown',
        text: '[Example](https://example.com)\n',
      },
    },
  });
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await open(page, '/proj/link.md');
  await page.getByTestId('mode-wysiwyg').click();

  const editor = page.locator('.ProseMirror');
  const link = editor.getByRole('link', { name: 'Example', exact: true });
  await expect(link).toBeVisible();

  const lineStart = process.platform === 'darwin' ? 'Meta+ArrowLeft' : 'Home';
  const lineEnd = process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End';

  await link.click();
  await page.keyboard.press(lineStart);
  await page.keyboard.type('Before ');
  await page.keyboard.press(lineEnd);
  await page.keyboard.type(' After');

  await expect(link).toHaveText('Example');
  await expect(editor.locator('p').first()).toHaveText('Before Example After');
  await expect
    .poll(async () => (await canonicalText(page)).trim())
    .toBe('Before [Example](https://example.com) After');
});

test('WYSIWYG renders typed and pasted Markdown file and image syntax immediately', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {
      '/proj/doc.md': { kind: 'markdown', text: '' },
      '/proj/my report.md': { kind: 'markdown', text: '# Report\n' },
    },
  });
  await page.route(/^http:\/\/mdasset\.(?:test|localhost)\//, (route) =>
    route.fulfill({ contentType: 'image/png', body: PNG_1X1 }),
  );
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await open(page, '/proj/doc.md');
  await page.getByTestId('mode-wysiwyg').click();

  const editor = page.locator('.ProseMirror');
  await expect(editor).toBeVisible();
  await editor.locator('p').first().click();

  // File link with spaces in path.
  await page.keyboard.type('[Report](./my report.md)');
  const reportLink = editor.getByRole('link', { name: 'Report', exact: true });
  await expect(reportLink).toBeVisible();
  await expect(reportLink).toHaveAttribute('data-file-reference', './my%20report.md');

  // Standalone image syntax renders as an image block and places caret in the following paragraph.
  await page.keyboard.press('Enter');
  await page.keyboard.type('![Chart](assets/my chart.png)');
  const blockImage = editor.locator('.milkdown-image-block img');
  await expect(blockImage).toHaveCount(1);
  await expect.poll(() => blockImage.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);

  // Typing immediately after the image block writes into the following paragraph (inline image).
  await page.keyboard.type('Inline ![Icon](assets/icon.png)');
  const inlineImage = editor.locator('img.image-inline');
  await expect(inlineImage).toHaveCount(1);
  await expect
    .poll(() => inlineImage.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBe(1);

  // Pasting Markdown link syntax with spaces renders directly as a link.
  await page.keyboard.press('Enter');
  await editor.evaluate((node) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', '[Pasted Report](./my report.md)');
    node.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  });
  await expect(editor.getByRole('link', { name: 'Pasted Report', exact: true })).toHaveAttribute(
    'data-file-reference',
    './my%20report.md',
  );

  await expect.poll(() => canonicalText(page)).toContain('[Report](./my%20report.md)');
  await expect.poll(() => canonicalText(page)).toContain('![Chart](assets/my%20chart.png)');
  await expect.poll(() => canonicalText(page)).toContain('Inline ![Icon](assets/icon.png)');
  await expect.poll(() => canonicalText(page)).toContain('[Pasted Report](./my%20report.md)');
});

test('WYSIWYG search closes on Escape from the editor and updates on subsequent Ctrl+F selections', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {
      '/proj/search.md': {
        kind: 'markdown',
        text: 'Alpha, beta, alpha.\n\nMiddle spacer one.\n\nMiddle spacer two.\n\nGamma, delta, gamma.\n',
      },
    },
  });
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await open(page, '/proj/search.md');
  await page.getByTestId('mode-wysiwyg').click();

  const editor = page.locator('.ProseMirror');
  const firstPara = editor.getByText('Alpha, beta, alpha.', { exact: true });
  const secondPara = editor.getByText('Gamma, delta, gamma.', { exact: true });
  const find = page.getByRole('textbox', { name: '查找', exact: true });
  const count = page.locator('.document-search:visible .search-count');

  // First selection -> Ctrl+F populates the search input.
  await firstPara.dblclick({ position: { x: 16, y: 8 } });
  await expect.poll(() => page.evaluate(() => getSelection()?.toString().trim())).toBe('Alpha');
  await page.keyboard.press('ControlOrMeta+f');
  await expect(find).toBeVisible();
  await expect(find).toHaveValue('Alpha');
  await expect(count).toHaveText('0/2');

  // Select a second word while the search bar is still open -> Ctrl+F updates the query.
  await secondPara.dblclick({ position: { x: 16, y: 8 } });
  await expect.poll(() => page.evaluate(() => getSelection()?.toString().trim())).toBe('Gamma');
  await page.keyboard.press('ControlOrMeta+f');
  await expect(find).toHaveValue('Gamma');
  await expect(count).toHaveText('0/2');

  // Clicking back into the editor and pressing Escape closes the search bar.
  await firstPara.click();
  await expect(find).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(find).toBeHidden();
});

test('explorer supports keyboard copy, cut, and paste shortcuts for files and folders', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {
      '/proj/readme.md': { kind: 'markdown', text: '# Readme\n' },
      '/proj/folder-a/note.md': { kind: 'markdown', text: '# Note\n' },
      '/proj/folder-b/keep.md': { kind: 'markdown', text: '# Keep\n' },
    },
  });
  await page.goto('/');
  await page.getByRole('button', { name: /打开文件夹/ }).click();

  const explorer = page.getByTestId('explorer');
  const row = (name: string) => explorer.getByRole('treeitem', { name, exact: true });

  // Copy file into folder-b via Ctrl/Cmd+C and Ctrl/Cmd+V.
  await row('readme.md').focus();
  await page.keyboard.press('ControlOrMeta+c');
  await row('folder-b').focus();
  await page.keyboard.press('ControlOrMeta+v');

  await expect(row('readme.md')).toHaveCount(2);
  expect(await readMockFile(page, '/proj/folder-b/readme.md')).toEqual({
    kind: 'markdown',
    text: '# Readme\n',
  });

  // Cut folder-a and paste into folder-b via Ctrl/Cmd+X and Ctrl/Cmd+V.
  await row('folder-a').focus();
  await page.keyboard.press('ControlOrMeta+x');
  await expect(row('folder-a')).toHaveAttribute('data-cut', 'true');
  await row('folder-b').focus();
  await page.keyboard.press('ControlOrMeta+v');

  await expect
    .poll(() => readMockFile(page, '/proj/folder-b/folder-a/note.md'))
    .toEqual({ kind: 'markdown', text: '# Note\n' });
  expect(await readMockFile(page, '/proj/folder-a/note.md')).toBeUndefined();
});

test('reader mode parses YAML frontmatter instead of rendering raw dashes or Setext headings', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {
      '/proj/meta.md': {
        kind: 'markdown',
        text: [
          '---',
          'title: "Guide"',
          'tags:',
          '  - alpha',
          '  - beta',
          '---',
          '',
          '# Real Heading',
          '',
          'Body paragraph.',
          '',
          '---',
          '',
          'After divider.',
          '',
        ].join('\n'),
      },
    },
  });
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await open(page, '/proj/meta.md');

  const reader = page.locator('.reader');
  const frontmatter = reader.getByTestId('markdown-frontmatter');
  await expect(frontmatter).toBeVisible();
  await expect(frontmatter).toContainText('title');
  await expect(frontmatter).toContainText('Guide');
  await expect(frontmatter.locator('.reader-frontmatter-tag')).toHaveText(['alpha', 'beta']);

  // Only the real heading and real body divider exist — YAML was not turned into hr/h2.
  await expect(reader.locator('h1')).toHaveText(['Real Heading']);
  await expect(reader.locator('h2')).toHaveCount(0);
  await expect(reader.locator('hr')).toHaveCount(1);
});

test('WYSIWYG preserves multi-level Windows relative links when editing another paragraph', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {
      '/proj/a/b/doc.md': {
        kind: 'markdown',
        text: '[L](..\\..\\shared\\intro.md#sec)\n\nSecond paragraph.\n',
      },
    },
  });
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await open(page, '/proj/a/b/doc.md');

  // Reader mode initially resolves the multi-level backslash link target.
  const readerLink = page.locator('.reader').getByRole('link', { name: 'L', exact: true });
  await expect(readerLink).toHaveAttribute('title', '../../shared/intro.md#sec');

  // Switch to WYSIWYG and edit only the second paragraph.
  await page.getByTestId('mode-wysiwyg').click();
  const editor = page.locator('.ProseMirror');
  const secondParagraph = editor.getByText('Second paragraph.', { exact: true });
  await expect(secondParagraph).toBeVisible();
  await secondParagraph.click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End');
  await page.keyboard.type(' abc');

  await expect.poll(() => canonicalText(page)).toContain('Second paragraph. abc');
  await expect.poll(() => canonicalText(page)).toContain('[L](../../shared/intro.md#sec)');
  expect(await canonicalText(page)).not.toContain('....');

  // Switching back to Reader mode still points at the exact original target.
  await page.getByTestId('mode-read').click();
  await expect(
    page.locator('.reader').getByRole('link', { name: 'L', exact: true }),
  ).toHaveAttribute('title', '../../shared/intro.md#sec');
});

test('WYSIWYG and Reader preserve Markdown escapes, encoded Windows links/fragments, and raw OS path pastes', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {
      '/proj/escapes.md': {
        kind: 'markdown',
        text: '[Guide](docs/release\\_notes.md)\n\n![Icon](assets/icon\\-dark.png)\n',
      },
      '/proj/edit.md': { kind: 'markdown', text: '' },
    },
  });
  await page.route(/^http:\/\/mdasset\.(?:test|localhost)\//, (route) =>
    route.fulfill({ contentType: 'image/png', body: PNG_1X1 }),
  );
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);

  // Reader mode keeps CommonMark punctuation escapes intact instead of turning \_ or \- into slashes.
  await open(page, '/proj/escapes.md');
  const reader = page.locator('.reader');
  await expect(reader.getByRole('link', { name: 'Guide', exact: true })).toHaveAttribute(
    'title',
    'docs/release_notes.md',
  );
  await expect(reader.locator('img[alt="Icon"]')).toBeVisible();

  // WYSIWYG typing & pasting distinguishes Markdown references from raw OS paths.
  await open(page, '/proj/edit.md');
  await page.getByTestId('mode-wysiwyg').click();
  const editor = page.locator('.ProseMirror');
  await expect(editor).toBeVisible();
  await editor.locator('p').first().click();

  await page.keyboard.type('[A](C:/Docs/my%20report.md#intro)');
  await page.keyboard.press('Enter');
  await page.keyboard.type('![Img](C:/Docs/my%20report.png)');
  await page.keyboard.type('[Guide](docs/release\\_notes.md)');
  await page.keyboard.press('Enter');

  // Paste an already-encoded Markdown link and a raw Windows OS path containing literal # and %.
  await editor.evaluate((node) => {
    const paste = (text: string) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', text);
      node.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
      );
    };
    paste('[Pasted](C:/Docs/my%20report.md#intro)');
  });
  await page.keyboard.press('Enter');
  await editor.evaluate((node) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'C:\\Docs\\report #1 100%.md');
    node.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  });

  await expect.poll(() => canonicalText(page)).toContain('[A](C:/Docs/my%20report.md#intro)');
  await expect.poll(() => canonicalText(page)).toContain('![Img](C:/Docs/my%20report.png)');
  await expect.poll(() => canonicalText(page)).toContain('[Guide](docs/release_notes.md)');
  await expect.poll(() => canonicalText(page)).toContain('[Pasted](C:/Docs/my%20report.md#intro)');
  await expect
    .poll(() => canonicalText(page))
    .toContain('[C:\\Docs\\report #1 100%.md](C:/Docs/report%20%231%20100%25.md)');
  expect(await canonicalText(page)).not.toContain('%2520');
  expect(await canonicalText(page)).not.toContain('%23intro');
  expect(await canonicalText(page)).not.toContain('release/_notes.md');
});

function collectParsedReferences(markdown: string) {
  const { tree } = prepareMarkdown(markdown);
  const refs: Array<{ type: 'link' | 'image'; url: string; title: string | null }> = [];
  const walk = (node: {
    type?: string;
    url?: string;
    title?: string | null;
    children?: unknown[];
  }) => {
    if (node.type === 'link' || node.type === 'image') {
      refs.push({
        type: node.type,
        url: node.url ?? '',
        title: node.title ?? null,
      });
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child as { type?: string; url?: string; title?: string | null; children?: unknown[] });
      }
    }
  };
  walk(
    tree as unknown as { type?: string; url?: string; title?: string | null; children?: unknown[] },
  );
  return refs;
}

test('WYSIWYG load, type, and paste produce identical parsed targets and titles for Windows links and images', async ({
  page,
}) => {
  const cases = [
    {
      name: 'relative-paren-title',
      raw: '[L](..\\..\\shared\\intro.md (Guide))',
      expected: { type: 'link' as const, url: '../../shared/intro.md', title: 'Guide' },
    },
    {
      name: 'relative-escaped-quote-title',
      raw: '[Q](..\\..\\shared\\intro.md "A \\"quote\\"")',
      expected: { type: 'link' as const, url: '../../shared/intro.md', title: 'A "quote"' },
    },
    {
      name: 'drive-escaped-parens',
      raw: '[A](C:\\Docs\\test\\(1\\).md)',
      expected: { type: 'link' as const, url: 'C:/Docs/test(1).md', title: null },
    },
    {
      name: 'image-paren-title',
      raw: '![Img](..\\..\\assets\\pic.png (Guide))',
      expected: { type: 'image' as const, url: '../../assets/pic.png', title: 'Guide' },
    },
    {
      name: 'image-drive-escaped-parens-title',
      raw: '![WinImg](C:\\Docs\\test\\(1\\).png "A \\"quote\\"")',
      expected: { type: 'image' as const, url: 'C:/Docs/test(1).png', title: 'A "quote"' },
    },
    {
      name: 'quoted-title-with-paren-link',
      raw: '[L](docs/intro.md "Step 1) Open")',
      expected: { type: 'link' as const, url: 'docs/intro.md', title: 'Step 1) Open' },
    },
    {
      name: 'quoted-title-with-paren-image',
      raw: '![StepImg](docs/pic.png "Step 1) Open")',
      expected: { type: 'image' as const, url: 'docs/pic.png', title: 'Step 1) Open' },
    },
    {
      name: 'unc-link',
      raw: '[Doc](\\\\server\\share\\readme.md#top)',
      expected: { type: 'link' as const, url: 'file://server/share/readme.md#top', title: null },
    },
    {
      name: 'unc-encoded-link',
      raw: '[DocEnc](\\\\server\\share\\my%20doc.md#top)',
      expected: {
        type: 'link' as const,
        url: 'file://server/share/my%20doc.md#top',
        title: null,
      },
    },
  ];

  const files: Record<string, { kind: 'markdown'; text: string }> = {};
  for (const item of cases) {
    files[`/proj/load-${item.name}.md`] = {
      kind: 'markdown',
      text: `Keep me.\n\n${item.raw}\n`,
    };
    files[`/proj/type-${item.name}.md`] = { kind: 'markdown', text: '' };
    files[`/proj/paste-${item.name}.md`] = { kind: 'markdown', text: '' };
  }

  await installMockIpc(page, { files });
  await page.route(/^http:\/\/mdasset\.(?:test|localhost)\//, (route) =>
    route.fulfill({ contentType: 'image/png', body: PNG_1X1 }),
  );
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);

  for (const item of cases) {
    // 1. Load existing document in WYSIWYG, edit another paragraph, and re-parse export.
    await open(page, `/proj/load-${item.name}.md`);
    await page.getByTestId('mode-wysiwyg').click();
    const editor = page.locator('.ProseMirror');
    const otherPara = editor.getByText('Keep me.', { exact: true });
    await expect(otherPara).toBeVisible();
    await otherPara.click();
    await page.keyboard.type('edited-');
    await expect.poll(() => canonicalText(page)).toContain('edited-');
    expect(collectParsedReferences(await canonicalText(page))).toEqual([item.expected]);

    // 2. Type raw Markdown syntax into a blank WYSIWYG editor and re-parse export.
    await open(page, `/proj/type-${item.name}.md`);
    await page.getByTestId('mode-wysiwyg').click();
    await expect(editor).toBeVisible();
    await editor.locator('p').first().click();
    await page.keyboard.type(item.raw);
    await expect
      .poll(async () => collectParsedReferences(await canonicalText(page)))
      .toEqual([item.expected]);

    // 3. Paste raw Markdown syntax as plain text into a blank WYSIWYG editor and re-parse export.
    await open(page, `/proj/paste-${item.name}.md`);
    await page.getByTestId('mode-wysiwyg').click();
    await expect(editor).toBeVisible();
    await editor.locator('p').first().click();
    await editor.evaluate((node, rawText) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', rawText);
      node.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
      );
    }, item.raw);
    await expect
      .poll(async () => collectParsedReferences(await canonicalText(page)))
      .toEqual([item.expected]);
  }

  // Exported UNC Markdown can be saved and reopened into WYSIWYG without richGuardMismatch.
  const exportedUnc = await canonicalText(page);
  expect(exportedUnc).toContain('[DocEnc](file://server/share/my%20doc.md#top)');
  await page.evaluate((text) => {
    const mockFiles = (window as unknown as { __MIVARK_MOCK_FILES__?: Record<string, unknown> })
      .__MIVARK_MOCK_FILES__;
    if (mockFiles) {
      mockFiles['/proj/reopened-unc.md'] = { kind: 'markdown', text };
    }
  }, exportedUnc);
  await open(page, '/proj/reopened-unc.md');
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.getByTestId('mode-wysiwyg')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.ProseMirror').getByRole('link', { name: 'DocEnc' })).toHaveAttribute(
    'data-file-reference',
    'file://server/share/my%20doc.md#top',
  );
  expect(collectParsedReferences(await canonicalText(page))).toEqual([
    { type: 'link', url: 'file://server/share/my%20doc.md#top', title: null },
  ]);
});

function collectLinkedImages(markdown: string) {
  const { tree } = prepareMarkdown(markdown);
  const results: Array<{
    linkUrl: string;
    linkTitle: string | null;
    images: Array<{ url: string; alt: string }>;
  }> = [];
  const walk = (node: {
    type?: string;
    url?: string;
    title?: string | null;
    alt?: string;
    children?: unknown[];
  }) => {
    if (node.type === 'link') {
      const images: Array<{ url: string; alt: string }> = [];
      const findImages = (child: {
        type?: string;
        url?: string;
        alt?: string;
        children?: unknown[];
      }) => {
        if (child.type === 'image') {
          images.push({ url: child.url ?? '', alt: child.alt ?? '' });
        }
        if (Array.isArray(child.children)) {
          for (const nested of child.children) {
            findImages(
              nested as { type?: string; url?: string; alt?: string; children?: unknown[] },
            );
          }
        }
      };
      findImages(node);
      results.push({
        linkUrl: node.url ?? '',
        linkTitle: node.title ?? null,
        images,
      });
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(
          child as {
            type?: string;
            url?: string;
            title?: string | null;
            alt?: string;
            children?: unknown[];
          },
        );
      }
    }
  };
  walk(
    tree as unknown as {
      type?: string;
      url?: string;
      title?: string | null;
      alt?: string;
      children?: unknown[];
    },
  );
  return results;
}

test('WYSIWYG preserves nested image inside linked image across load, character-by-character typing, and paste', async ({
  page,
}) => {
  const cases = [
    {
      name: 'simple',
      raw: '[![Logo](assets/logo.png)](guide.md)',
      expected: {
        linkUrl: 'guide.md',
        linkTitle: null,
        images: [{ url: 'assets/logo.png', alt: 'Logo' }],
      },
    },
    {
      name: 'windows-titled',
      raw: '[![Logo](assets/logo.png)](..\\..\\shared\\guide.md "Step 1) Open")',
      expected: {
        linkUrl: '../../shared/guide.md',
        linkTitle: 'Step 1) Open',
        images: [{ url: 'assets/logo.png', alt: 'Logo' }],
      },
    },
  ];

  const files: Record<string, { kind: 'markdown'; text: string }> = {};
  for (const item of cases) {
    files[`/proj/li-load-${item.name}.md`] = {
      kind: 'markdown',
      text: `Keep me.\n\n${item.raw}\n`,
    };
    files[`/proj/li-type-${item.name}.md`] = { kind: 'markdown', text: '' };
    files[`/proj/li-paste-${item.name}.md`] = { kind: 'markdown', text: '' };
  }

  await installMockIpc(page, { files });
  await page.route(/^http:\/\/mdasset\.(?:test|localhost)\//, (route) =>
    route.fulfill({ contentType: 'image/png', body: PNG_1X1 }),
  );
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);

  const editor = page.locator('.ProseMirror');

  for (const item of cases) {
    // 1. Load existing document in WYSIWYG and edit another paragraph.
    await open(page, `/proj/li-load-${item.name}.md`);
    await page.getByTestId('mode-wysiwyg').click();
    const otherPara = editor.getByText('Keep me.', { exact: true });
    await expect(otherPara).toBeVisible();
    await otherPara.click();
    await page.keyboard.type('edited-');
    await expect.poll(() => canonicalText(page)).toContain('edited-');
    expect(await canonicalText(page)).not.toContain('\ufffc');
    expect(collectLinkedImages(await canonicalText(page))).toEqual([item.expected]);

    // 2. Type character-by-character into a blank WYSIWYG editor.
    await open(page, `/proj/li-type-${item.name}.md`);
    await page.getByTestId('mode-wysiwyg').click();
    await expect(editor).toBeVisible();
    await editor.locator('p').first().click();
    await page.keyboard.type(item.raw);
    await expect
      .poll(async () => collectLinkedImages(await canonicalText(page)))
      .toEqual([item.expected]);
    const typedExport = await canonicalText(page);
    expect(typedExport).not.toContain('\ufffc');

    // 3. Paste as plain text into a blank WYSIWYG editor.
    await open(page, `/proj/li-paste-${item.name}.md`);
    await page.getByTestId('mode-wysiwyg').click();
    await expect(editor).toBeVisible();
    await editor.locator('p').first().click();
    await editor.evaluate((node, rawText) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', rawText);
      node.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
      );
    }, item.raw);
    await expect
      .poll(async () => collectLinkedImages(await canonicalText(page)))
      .toEqual([item.expected]);
    expect(await canonicalText(page)).not.toContain('\ufffc');

    // 4. Reopen typed export into WYSIWYG and confirm linked image still survives.
    await page.evaluate(
      ({ path, text }) => {
        const mockFiles = (window as unknown as { __MIVARK_MOCK_FILES__?: Record<string, unknown> })
          .__MIVARK_MOCK_FILES__;
        if (mockFiles) mockFiles[path] = { kind: 'markdown', text };
      },
      { path: `/proj/li-reopen-${item.name}.md`, text: typedExport },
    );
    await open(page, `/proj/li-reopen-${item.name}.md`);
    await page.getByTestId('mode-wysiwyg').click();
    await expect(page.getByTestId('mode-wysiwyg')).toHaveAttribute('aria-pressed', 'true');
    expect(collectLinkedImages(await canonicalText(page))).toEqual([item.expected]);
  }
});

test('WYSIWYG renders []() skeleton-edited links, inline-code neighbors, underscore paths, partial pastes, and IME commits', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {
      '/proj/skeleton.md': { kind: 'markdown', text: '' },
      '/proj/escaped.md': {
        kind: 'markdown',
        text: 'Escaped \\[literal\\](./keep.md) stays text.\n',
      },
    },
  });
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await open(page, '/proj/skeleton.md');
  await page.getByTestId('mode-wysiwyg').click();

  const editor = page.locator('.ProseMirror');
  await expect(editor).toBeVisible();
  await editor.locator('p').first().click();

  // 1. Type []() skeleton first, fill [Report] and (./my report.md), then ArrowRight past ')'.
  await page.keyboard.type('[]()');
  await expect(editor.locator('p').first()).toHaveText('[]()');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('Report');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('./my report.md');
  // Still editing inside (...) so it has not converted prematurely.
  await expect(editor.getByRole('link', { name: 'Report', exact: true })).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  const reportLink = editor.getByRole('link', { name: 'Report', exact: true });
  await expect(reportLink).toBeVisible();
  await expect(reportLink).toHaveAttribute('data-file-reference', './my%20report.md');
  await page.keyboard.type(' tail');
  await expect(reportLink).toHaveText('Report');

  // 2. Skeleton []() completed by overtyping ')' right before closing ')'.
  await page.keyboard.press('Enter');
  await page.keyboard.type('[]()');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('Spec');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('./spec.md)');
  const specLink = editor.getByRole('link', { name: 'Spec', exact: true });
  await expect(specLink).toBeVisible();
  await expect(specLink).toHaveAttribute('data-file-reference', './spec.md');
  await expect(editor.locator('p').nth(1)).toHaveText('Spec');

  // 3. Skeleton []() completed by pressing Enter right before closing ')'.
  await page.keyboard.press('Enter');
  await page.keyboard.type('[]()');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('Guide');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('./guide.md');
  await page.keyboard.press('Enter');
  const guideLink = editor.getByRole('link', { name: 'Guide', exact: true });
  await expect(guideLink).toBeVisible();
  await expect(guideLink).toHaveAttribute('data-file-reference', './guide.md');

  // 4. Skeleton []() with destination filled before label, then leaving via ArrowRight.
  await page.keyboard.type('[]()');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('./readme.md');
  // Move back into [] without leaving the span; must stay unrendered while typing label.
  for (let i = 0; i < './readme.md'.length + 2; i++) {
    await page.keyboard.press('ArrowLeft');
  }
  await page.keyboard.type('Readme');
  await expect(editor.getByRole('link', { name: 'Readme', exact: true })).toHaveCount(0);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End');
  const readmeLink = editor.getByRole('link', { name: 'Readme', exact: true });
  await expect(readmeLink).toBeVisible();
  await expect(readmeLink).toHaveAttribute('data-file-reference', './readme.md');

  // 5. Inline code earlier in the same paragraph and inside link label, plus underscore path.
  await page.keyboard.press('Enter');
  await page.keyboard.type('Use `cmd` then [Draft](./_draft_v1.md) and [`api`](./api.md)');
  const draftLink = editor.getByRole('link', { name: 'Draft', exact: true });
  await expect(draftLink).toBeVisible();
  await expect(draftLink).toHaveAttribute('data-file-reference', './_draft_v1.md');
  const apiLink = editor.getByRole('link', { name: 'api', exact: true });
  await expect(apiLink).toBeVisible();
  await expect(apiLink).toHaveAttribute('data-file-reference', './api.md');
  await expect.poll(() => canonicalText(page)).toContain('[`api`](./api.md)');

  // 6. Partial paste completing an open Markdown link and mixed-text paste with spaces.
  await page.keyboard.press('Enter');
  await page.keyboard.type('[Partial](');
  await editor.evaluate((node) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', './part.md)');
    node.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  });
  const partialLink = editor.getByRole('link', { name: 'Partial', exact: true });
  await expect(partialLink).toBeVisible();
  await expect(partialLink).toHaveAttribute('data-file-reference', './part.md');

  await page.keyboard.press('Enter');
  await editor.evaluate((node) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'See [Mixed](./my mixed.md) here');
    node.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  });
  const mixedLink = editor.getByRole('link', { name: 'Mixed', exact: true });
  await expect(mixedLink).toBeVisible();
  await expect(mixedLink).toHaveAttribute('data-file-reference', './my%20mixed.md');

  // 7. IME composition committing a Chinese Markdown file link.
  await page.keyboard.press('Enter');
  await editor.evaluate((node) => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    node.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
    const textNode = document.createTextNode('[测试](./测试.md)');
    range.insertNode(textNode);
    range.setStart(textNode, textNode.data.length);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    node.dispatchEvent(
      new CompositionEvent('compositionend', { data: '[测试](./测试.md)', bubbles: true }),
    );
  });
  const imeLink = editor.getByRole('link', { name: '测试', exact: true });
  await expect(imeLink).toBeVisible();
  await expect(imeLink).toHaveAttribute('data-file-reference', './测试.md');

  // 8. Undo reverts conversion without immediately re-converting on cursor movement.
  await page.keyboard.press('Enter');
  await page.keyboard.type('[]()');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('UndoMe');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('./undo.md');
  await page.keyboard.press('ArrowRight');
  await expect(editor.getByRole('link', { name: 'UndoMe', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor.getByRole('link', { name: 'UndoMe', exact: true })).toHaveCount(0);
  await page.keyboard.press('ArrowLeft');
  await expect(editor.getByRole('link', { name: 'UndoMe', exact: true })).toHaveCount(0);

  // 9. Editing unrelated text in a paragraph with an escaped literal does not convert it.
  await open(page, '/proj/escaped.md');
  await page.getByTestId('mode-wysiwyg').click();
  const escapedPara = editor.getByText('Escaped [literal](./keep.md) stays text.');
  await expect(escapedPara).toBeVisible();
  await escapedPara.click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End');
  await page.keyboard.type(' Always.');
  await expect(editor.getByRole('link', { name: 'literal', exact: true })).toHaveCount(0);
  await expect.poll(() => canonicalText(page)).toContain('stays text. Always.');
  expect(collectParsedReferences(await canonicalText(page))).toEqual([]);
});

test('WYSIWYG does not swallow nested references on paste or IME commit', async ({ page }) => {
  await installMockIpc(page, {
    files: {
      '/proj/nested-paste.md': { kind: 'markdown', text: '' },
      '/proj/nested-ime.md': { kind: 'markdown', text: '' },
    },
  });
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);

  const editor = page.locator('.ProseMirror');

  // 1. Paste nested references: only inner links convert, outer text is preserved.
  await open(page, '/proj/nested-paste.md');
  await page.getByTestId('mode-wysiwyg').click();
  await expect(editor).toBeVisible();
  await editor.locator('p').first().click();
  await editor.evaluate((node) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', '[a](./a.md y [b](./b.md))');
    node.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  });
  await expect(editor.getByRole('link', { name: 'b', exact: true })).toHaveAttribute(
    'data-file-reference',
    './b.md',
  );
  await expect(editor.getByRole('link', { name: 'a', exact: true })).toHaveCount(0);
  await expect(editor.locator('p').first()).toHaveText('[a](./a.md y b)');

  await page.keyboard.press('Enter');
  await editor.evaluate((node) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', '[a [b](c.md) d](e.md)');
    node.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  });
  await expect(
    editor.locator('p').nth(1).getByRole('link', { name: 'b', exact: true }),
  ).toHaveAttribute('data-file-reference', 'c.md');
  await expect(editor.locator('p').nth(1)).toHaveText('[a b d](e.md)');

  // 2. IME commit of nested references behaves identically to paste and typing.
  await open(page, '/proj/nested-ime.md');
  await page.getByTestId('mode-wysiwyg').click();
  await expect(editor).toBeVisible();
  await editor.locator('p').first().click();
  const commitIme = async (text: string) => {
    await editor.evaluate((node, committed) => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      node.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
      const textNode = document.createTextNode(committed);
      range.insertNode(textNode);
      range.setStart(textNode, textNode.data.length);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      node.dispatchEvent(
        new CompositionEvent('compositionend', { data: committed, bubbles: true }),
      );
    }, text);
  };

  await commitIme('[a](./a.md y [b](./b.md))');
  await expect(editor.getByRole('link', { name: 'b', exact: true })).toHaveAttribute(
    'data-file-reference',
    './b.md',
  );
  await expect(editor.getByRole('link', { name: 'a', exact: true })).toHaveCount(0);
  await expect(editor.locator('p').first()).toHaveText('[a](./a.md y b)');

  await page.keyboard.press('Enter');
  await commitIme('[a [b](c.md) d](e.md)');
  await expect(
    editor.locator('p').nth(1).getByRole('link', { name: 'b', exact: true }),
  ).toHaveAttribute('data-file-reference', 'c.md');
  await expect(editor.locator('p').nth(1)).toHaveText('[a b d](e.md)');
});
