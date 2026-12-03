import { expect, test, type Page } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

interface Harness {
  __mivark: {
    openPaths(paths: string[]): Promise<void>;
    docState(): { canonicalText: string; revision: number; savedRevision: number; dirty: boolean };
  };
  __MIVARK_MOCK_FILES__: Record<string, { text: string }>;
}

async function openMarkdown(page: Page, path: string) {
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate((file) => (window as unknown as Harness).__mivark.openPaths([file]), path);
}

function outline(page: Page) {
  return page.getByRole('navigation', { name: 'Markdown 大纲' });
}

async function openOutline(page: Page) {
  const toggle = page.getByRole('button', { name: 'Markdown 大纲' });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(outline(page)).toBeVisible();
}

const padding = (label: string) =>
  Array.from({ length: 60 }, (_, i) => `${label} ${i + 1}.`).join('\n\n');

test('outline locates duplicate, formatted and Setext headings in every mode without edits', async ({
  page,
}) => {
  const path = '/docs/outline.md';
  const text =
    [
      '---\ntitle: Metadata\n---',
      '# 文档',
      '## 重复',
      '## 重复-1',
      padding('Start'),
      '## **重复**',
      '### 代码 `Span`',
      padding('Middle'),
      'Setext *标题*\n------------',
      padding('End'),
    ].join('\n\n') + '\n';
  await installMockIpc(page, { files: { [path]: { kind: 'markdown', text } } });
  await page.goto('/');
  await openMarkdown(page, path);
  const before = await page.evaluate(() => (window as unknown as Harness).__mivark.docState());
  await openOutline(page);
  await expect(outline(page).getByRole('button')).toHaveText([
    '文档',
    '重复',
    '重复-1',
    '重复',
    '代码 Span',
    'Setext 标题',
  ]);
  await expect(
    outline(page)
      .getByRole('button', { name: '重复', exact: true })
      .last()
      .locator('xpath=parent::li')
      .getByRole('list')
      .getByRole('button', { name: '代码 Span' }),
  ).toBeVisible();

  const reader = page.getByLabel('Markdown 阅读区');
  const duplicate = reader.locator('#reader-h-重复-2');
  await expect(reader.locator('#reader-h-重复')).toHaveText('重复');
  await expect(reader.locator('#reader-h-重复-1')).toHaveText('重复-1');
  const duplicateButton = outline(page).getByRole('button', { name: '重复', exact: true }).last();
  await duplicateButton.focus();
  await page.keyboard.press('Enter');
  await expect(duplicate).toBeFocused();
  await expect(duplicate).toBeInViewport();

  await page.getByTestId('mode-source').click();
  const activeLine = page.locator('.source-editor-wrap .cm-activeLine');
  await duplicateButton.click();
  await expect(activeLine).toHaveText('## **重复**');
  await expect(activeLine).toBeInViewport();

  const setext = outline(page).getByRole('button', { name: 'Setext 标题' });
  await page.getByTestId('mode-split').click();
  await setext.click();
  await expect(activeLine).toHaveText('Setext *标题*');
  await expect(activeLine).toBeInViewport();
  await expect(reader.getByRole('heading', { name: 'Setext 标题' })).toBeFocused();
  await expect(reader.getByRole('heading', { name: 'Setext 标题' })).toBeInViewport();

  await page.getByTestId('mode-wysiwyg').click();
  const rich = page.getByTestId('rich-editor');
  await expect(rich.locator('.ProseMirror')).toBeVisible();
  await duplicateButton.click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const anchor = window.getSelection()?.anchorNode;
        const element = anchor instanceof Element ? anchor : anchor?.parentElement;
        return element?.closest('.ProseMirror h2')?.getAttribute('data-markdown-heading-id');
      }),
    )
    .toBe('重复-2');
  await expect(rich.getByRole('heading', { name: '重复', exact: true }).last()).toBeInViewport();

  await page.getByTestId('mode-read').click();
  await expect(reader.getByRole('heading', { name: '文档' })).toBeVisible();
  expect(
    await page.evaluate((file) => {
      const harness = window as unknown as Harness;
      return {
        state: harness.__mivark.docState(),
        disk: harness.__MIVARK_MOCK_FILES__[file]?.text,
      };
    }, path),
  ).toEqual({ state: before, disk: text });
});

test('relative links jump in newly opened and existing tabs and tolerate invalid fragments', async ({
  page,
}) => {
  const origin = '/docs/index.md';
  const target = '/docs/linked.md';
  const blank = '/docs/blank.md';
  const text = `# First\n\n${padding('Before')}\n\n## **中文**\n\n${padding('After')}\n`;
  const initial = [
    '# Links',
    '[跳过去](./linked.md?view=reader#%E4%B8%AD%E6%96%87)',
    '[坏的片段](./blank.md#%E4%ZZ)',
    '[不存在](./linked.md#missing)',
    '[坏的页内片段](#%E4)',
    '[无效转义](#%ZZ)',
    '## ZZ',
    '[跳到下方](#本地)',
    padding('Link gap'),
    '## 本地',
  ].join('\n\n');
  await installMockIpc(page, {
    files: {
      [origin]: { kind: 'markdown', text: initial },
      [target]: { kind: 'markdown', text },
      [blank]: { kind: 'markdown', text: 'Only a paragraph.\n' },
    },
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await openMarkdown(page, origin);

  await page.getByRole('link', { name: '跳到下方' }).click();
  await expect(page.getByRole('heading', { name: '本地' })).toBeFocused();
  await page.getByRole('link', { name: '坏的页内片段' }).click();
  const toasts = page.getByTestId('toasts');
  await expect(toasts.getByText('找不到 Markdown 标题。')).toHaveCount(1);
  await page.getByRole('link', { name: '无效转义' }).click();
  await expect(toasts.getByText('找不到 Markdown 标题。')).toHaveCount(2);

  await page.getByRole('link', { name: '跳过去' }).click();
  const linkedHeading = page.getByRole('heading', { name: '中文' });
  await expect(linkedHeading).toBeFocused();
  const originTab = page.getByTestId('tab').filter({ hasText: 'index.md' });
  await page.locator('.reader-scroll').evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect(linkedHeading).not.toBeInViewport();
  await originTab.click();
  await page.getByRole('link', { name: '跳过去' }).click();
  await expect(linkedHeading).toBeInViewport();

  await page.getByTestId('mode-source').click();
  await expect(page.locator('.source-editor-wrap .cm-content')).toBeVisible();
  await originTab.click();
  await page.getByRole('link', { name: '跳过去' }).click();
  await expect(page.getByTestId('mode-source')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.source-editor-wrap .cm-activeLine')).toHaveText('## **中文**');
  await expect(page.locator('.source-editor-wrap .cm-activeLine')).toBeInViewport();

  await originTab.click();
  await page.getByRole('link', { name: '不存在' }).click();
  await expect(toasts.getByText('找不到 Markdown 标题。').last()).toBeVisible();
  await originTab.click();
  await page.getByRole('link', { name: '坏的片段' }).click();
  await expect(page.getByText('Only a paragraph.')).toBeVisible();
  await openOutline(page);
  await expect(outline(page).getByRole('status')).toHaveText('此文档没有标题。');
  expect(errors).toEqual([]);
});

test('a dense outline keeps every entry reachable with bounded rendering', async ({ page }) => {
  const path = '/docs/dense.md';
  const text = Array.from({ length: 234 }, (_, i) => `# Heading ${i + 1}\n`).join('\n');
  await installMockIpc(page, { files: { [path]: { kind: 'markdown', text } } });
  await page.goto('/');
  await openMarkdown(page, path);
  await openOutline(page);
  await expect(outline(page).getByRole('button', { name: 'Heading 201' })).toHaveCount(0);
  await outline(page).getByRole('button', { name: '下一页' }).click();
  await outline(page).getByRole('button', { name: 'Heading 234' }).click();
  await expect(page.getByRole('heading', { name: 'Heading 234' })).toBeFocused();
});

test('cross-file fragments respect the paged preview boundary', async ({ page }) => {
  const path = '/docs/toc.md';
  const large = '/docs/oversize.md';
  await installMockIpc(page, {
    files: {
      [path]: { kind: 'markdown', text: '[Oversize](./oversize.md#heading)' },
      [large]: { kind: 'markdown', text: '# Heading' },
    },
  });
  await page.goto('/');
  await page.evaluate((largePath) => {
    const backend = (
      window as unknown as {
        __MIVARK_MOCK_IPC__: {
          open_document(args: { path: string }): Promise<{
            identity: { sizeBytes: number };
            paged: boolean;
            text: string | null;
          }>;
        };
      }
    ).__MIVARK_MOCK_IPC__;
    const open = backend.open_document;
    backend.open_document = async (args) => {
      const result = await open(args);
      if (args.path !== largePath) return result;
      return {
        ...result,
        identity: { ...result.identity, sizeBytes: 5 * 1024 * 1024 + 1 },
        paged: true,
        text: null,
      };
    };
  }, large);
  await openMarkdown(page, path);
  await page.getByRole('link', { name: 'Oversize' }).click();
  await expect(page.getByText('文件超过 5 MiB,分页只读预览(非完整内容)。')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Markdown 大纲' })).toHaveCount(0);
  await expect(page.getByTestId('toasts')).toContainText('分页预览不支持 Markdown 标题跳转。');
});

test('the open outline and fragment feedback follow the selected language', async ({ page }) => {
  const path = '/docs/language.md';
  await installMockIpc(page, {
    files: { [path]: { kind: 'markdown', text: '#\n\n[Missing](#absent)\n' } },
  });
  await page.addInitScript(() => localStorage.setItem('mivark.locale', 'en'));
  await page.goto('/');
  await openMarkdown(page, path);
  await page.getByRole('button', { name: 'Markdown outline' }).click();
  await expect(
    page
      .getByRole('navigation', { name: 'Markdown outline' })
      .getByRole('button', { name: '(Empty heading)' }),
  ).toBeVisible();

  await page.keyboard.press('Control+,');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /^Language / }).click();
  await dialog
    .getByRole('radiogroup', { name: 'Language' })
    .getByRole('radio', { name: '日本語' })
    .click();
  await dialog.getByRole('button', { name: '完了' }).click();

  await expect(page.getByRole('button', { name: 'Markdown アウトライン' })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await expect(
    page
      .getByRole('navigation', { name: 'Markdown アウトライン' })
      .getByRole('button', { name: '（空の見出し）' }),
  ).toBeVisible();
  await page.getByRole('link', { name: 'Missing' }).click();
  await expect(page.getByTestId('toasts')).toContainText('Markdown の見出しが見つかりません。');
});
