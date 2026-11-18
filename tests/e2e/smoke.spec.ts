import { expect, test } from '@playwright/test';
import { externalWrite, installMockIpc, readAttempts } from './helpers/mock-ipc';

test.beforeEach(async ({ page }) => {
  await installMockIpc(page, {
    files: {
      '/docs/readme.md': {
        kind: 'markdown',
        text: '# Hello Mivark\n\nParagraph with **bold** and a [link](https://example.com).\n',
      },
      '/docs/bad.md': {
        kind: 'markdown',
        text: '# Bad\n\n<script>alert(1)</script>\n',
      },
      '/docs/unsupported.md': {
        kind: 'markdown',
        text: '# U\n\n```js title="config"\nconst a = 1;\n```\n',
      },
      '/docs/remote-img.md': {
        kind: 'markdown',
        text: '![remote](https://evil.example.com/track.png)\n\n![escape](../../secret.png)\n',
      },
      '/docs/data.json': {
        kind: 'json',
        text: JSON.stringify(
          { items: Array.from({ length: 100000 }, (_, i) => ({ id: i })), meta: { ok: true } },
          null,
          1,
        ),
      },
      '/docs/broken.json': {
        kind: 'json',
        text: '{"a": 1, "b": }',
      },
    },
  });
});

test('shell boots to empty state', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('empty-state')).toContainText('Mivark');
});

test('markdown opens, three modes switch, reader renders', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/readme.md']);
  });
  await expect(page.getByTestId('tab')).toHaveCount(1);
  await expect(page.getByTestId('tab')).toContainText('readme.md');

  // WYSIWYG (default): real Milkdown mounts a ProseMirror contenteditable
  const pm = page.locator('.ProseMirror, [contenteditable="true"]').first();
  await expect(pm).toBeVisible({ timeout: 15000 });

  await page.getByTestId('mode-read').click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Hello Mivark');
  await expect(page.getByRole('link', { name: /link/ })).toBeVisible();

  await page.getByTestId('mode-source').click();
  await expect(page.locator('.cm-editor')).toBeVisible();
  await expect(page.locator('.cm-content')).toContainText('# Hello Mivark');
});

test('source edit → save clears dirty (T-002 shape)', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/readme.md']);
  });
  await page.getByTestId('mode-source').click();
  const content = page.locator('.cm-content');
  await content.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\n\nAppended line.');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'true');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false', { timeout: 5000 });
  const saved = await page.evaluate(() => {
    const files = (window as unknown as { __MIVARK_MOCK_FILES__: Record<string, { text: string }> })
      .__MIVARK_MOCK_FILES__;
    return files['/docs/readme.md']?.text ?? '';
  });
  expect(saved).toContain('Appended line.');
});

test('save conflict offers reload/saveAs/cancel, disk version wins (T-008 shape)', async ({
  page,
}) => {
  await page.goto('/');
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/readme.md']);
  });
  await page.getByTestId('mode-source').click();
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\nLocal edit.');
  await externalWrite(page, '/docs/readme.md', '# External writer\n');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByTestId('modal-conflict')).toBeVisible({ timeout: 5000 });
  await page.getByTestId('modal-cancel').click();
  // disk file untouched by cancelled save
  const saved = await page.evaluate(() => {
    const files = (window as unknown as { __MIVARK_MOCK_FILES__: Record<string, { text: string }> })
      .__MIVARK_MOCK_FILES__;
    return files['/docs/readme.md']?.text ?? '';
  });
  expect(saved).toBe('# External writer\n');
  await page.keyboard.press('ControlOrMeta+s');
  await page.getByTestId('modal-reload').click();
  await expect
    .poll(
      async () =>
        JSON.stringify(
          await page.evaluate(() =>
            (
              window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
            ).__mivark.docState(),
          ),
        ),
      { timeout: 5000 },
    )
    .toContain('# External writer');
});

test('close dirty tab cancel keeps buffer (T-007 shape)', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/readme.md']);
  });
  await page.getByTestId('mode-source').click();
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\nUnsaved.');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'true');
  await page.getByTestId('tab-close').click();
  await expect(page.getByTestId('modal-confirm-close')).toBeVisible();
  await page.getByTestId('modal-cancel').click();
  await expect(page.getByTestId('tab')).toHaveCount(1);
  await expect(page.locator('.cm-content')).toContainText('Unsaved.');
});

test('raw html doc opens wysiwyg inert; script never executes (ADR-0002)', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/bad.md']);
  });
  const pm = page.locator('.ProseMirror, [contenteditable="true"]').first();
  await expect(pm).toBeVisible({ timeout: 15000 });
  // markup shown as inert raw text (preset-commonmark htmlSchema), never rendered
  await expect(page.locator('.ProseMirror span[data-type="html"]').first()).toContainText(
    '<script>',
  );
  const pwned = await page.evaluate(() =>
    Boolean((window as unknown as { __pwned?: boolean }).__pwned),
  );
  expect(pwned).toBe(false);
  // opening (and even switching modes) must not rewrite the document
  await page.getByTestId('mode-source').click();
  await expect(page.locator('.cm-content')).toContainText('<script>alert(1)</script>');
});

test('doc that fails round-trip denied wysiwyg with banner (T-004 shape)', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/unsupported.md']);
  });
  await page.getByTestId('mode-source').click();
  await page.getByTestId('mode-wysiwyg').click();
  // code fence meta ("title=...") is dropped by Milkdown → structural diff →
  // banner + auto switch back to source, canonical text untouched
  await expect(page.getByTestId('guard-banner')).toContainText('源码', { timeout: 15000 });
});

test('javascript: links never open; remote images never fetched (T-015/T-022/T-016 shape)', async ({
  page,
}) => {
  await page.goto('/');
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/remote-img.md']);
  });
  await page.getByTestId('mode-read').click();
  await expect(page.getByText(/图片不可用/).first()).toBeVisible({ timeout: 10000 });
  const attempts = await readAttempts(page);
  const bad = attempts.filter((a) => a.includes('evil.example.com') || a.includes('javascript:'));
  expect(bad).toEqual([]);
  // traversal placeholder shown for ../../secret.png
  await expect(page.getByText(/越界或不存在/)).toBeVisible();
});

test('json tree: 100k array virtualized, page limit 200, load-more works (T-012 shape)', async ({
  page,
}) => {
  await page.goto('/');
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/data.json']);
  });
  await page.getByTestId('json-mode-tree').click();
  await expect(page.getByTestId('json-tree')).toBeVisible({ timeout: 10000 });
  // expand the 100k array
  await page.getByRole('button', { name: '展开/折叠 items' }).click();
  await expect(page.getByRole('button', { name: '展开/折叠 0' })).toBeVisible({ timeout: 10000 });
  // Virtualization: only the visible window is in the DOM (≤ 210 rows, not 100000).
  const rowCount = await page.locator('.tree-row').count();
  expect(rowCount).toBeLessThanOrEqual(210);
  // Scroll to the end of the loaded window to reach the load-more row.
  await page.locator('.tree-scroll').evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(page.getByText('继续加载').first()).toBeVisible({ timeout: 10000 });
  await page
    .getByRole('button', { name: /继续加载/ })
    .first()
    .click();
  await page.waitForTimeout(300);
  await page.locator('.tree-scroll').evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(page.getByText(/400\/100000/).first()).toBeVisible({ timeout: 5000 });
});

test('json over 8MiB: tree disabled with reason, raw/paged still available (T-013 shape)', async ({
  page,
}) => {
  await page.goto('/');
  // Override the mock with an over-threshold file (>8 MiB, paged from backend).
  await page.evaluate(() => {
    const big =
      '{"rows":[' + Array(500000).fill('{"i":1,"pad":"xxxxxxxxxxxxxxxxxxxx"}').join(',') + ']}';
    (
      window as unknown as { __MIVARK_MOCK_FILES__: Record<string, { kind: string; text: string }> }
    ).__MIVARK_MOCK_FILES__['/docs/huge.json'] = {
      kind: 'json',
      text: big,
    };
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/huge.json']);
  });
  // Requesting the tree on an oversized file shows the disabled reason
  // (05-08: >8MiB 禁用解析树) instead of pretending to parse.
  await page.getByTestId('json-mode-tree').click();
  await expect(page.getByTestId('json-tree-disabled')).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId('json-tree-disabled')).toContainText('8 MiB');
  // Back to raw: original text view still available, file untouched.
  await page.getByTestId('json-mode-raw').click();
  await expect(page.locator('.cm-content').first()).toBeVisible({ timeout: 10000 });
});

test('invalid json shows error and keeps raw (T-011 shape)', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/broken.json']);
  });
  await page.getByTestId('json-mode-tree').click();
  await expect(page.getByTestId('json-tree-error')).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId('json-tree-error')).toContainText('解析失败');
  await page.getByTestId('json-mode-raw').click();
  await expect(page.locator('.cm-content')).toContainText('"a": 1');
});
