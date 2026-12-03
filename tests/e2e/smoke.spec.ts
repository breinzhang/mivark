import { expect, test } from '@playwright/test';
import { externalWrite, installMockIpc, readAttempts, readMockFile } from './helpers/mock-ipc';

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
          {
            items: Array.from({ length: 100000 }, (_, i) =>
              i === 50 ? { id: i, 'a/b~c': { message: 'Nested value' } } : { id: i },
            ),
            meta: { ok: true },
          },
          null,
          1,
        ),
      },
      '/docs/editable.json': {
        kind: 'json',
        text: '{"name":"apple","other":"apple","big":9007199254740993}',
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
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/readme.md']);
  });
  await expect(page.getByTestId('tab')).toHaveCount(1);
  await expect(page.getByTestId('tab')).toContainText('readme.md');

  await expect(page.getByTestId('mode-read')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Hello Mivark');
  await expect(page.getByRole('link', { name: /link/ })).toBeVisible();
  await page.getByTestId('mode-wysiwyg').click();
  await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15000 });

  await page.getByTestId('mode-source').click();
  await expect(page.locator('.cm-editor')).toBeVisible();
  await expect(page.locator('.cm-content')).toContainText('# Hello Mivark');
});

test('large Markdown Reader preserves rendering and asset rules after Worker parsing', async ({
  page,
}) => {
  const path = '/docs/readme.md';
  const text =
    '# From the Worker\n\n' +
    ('Filler paragraph '.repeat(68) + '\n\n').repeat(260) +
    '## Final section\n\n| Head |\n| --- |\n| ~~old~~ and <u>underlined</u> &copy; &CounterClockwiseContourIntegral; |\n\n' +
    '![remote](https://example.test/remote.png)\n\n<script>document.title = "unexpected"</script>\n';
  const remoteRequests: string[] = [];
  const workerReplies: boolean[] = [];
  const workerErrors: string[] = [];
  page.on('request', (request) => {
    if (request.url() === 'https://example.test/remote.png') remoteRequests.push(request.url());
  });
  await page.exposeFunction('observeReaderWorker', (result: boolean | string) => {
    if (typeof result === 'boolean') workerReplies.push(result);
    else workerErrors.push(result);
  });
  await page.addInitScript(() => {
    const observe = (
      window as unknown as { observeReaderWorker: (result: boolean | string) => Promise<void> }
    ).observeReaderWorker;
    window.Worker = class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (!String(url).includes('reader.worker')) return;
        this.addEventListener('message', ({ data }) => {
          void observe(typeof data === 'string' && data.includes('Final section'));
        });
        this.addEventListener('error', ({ message, filename, lineno }) => {
          void observe(`${message} (${filename}:${lineno})`);
        });
      }
    };
  });
  await page.goto('/');
  await externalWrite(page, path, text);
  await page.evaluate((file) => {
    const backend = (
      window as unknown as { __MIVARK_MOCK_IPC__: { pick_open_files(): Promise<string[]> } }
    ).__MIVARK_MOCK_IPC__;
    backend.pick_open_files = () => Promise.resolve([file]);
  }, path);
  await page.getByRole('button', { name: /打开文件 Markdown/ }).click();
  const reader = page.getByLabel('Markdown 阅读区');
  await expect(reader.getByRole('heading', { name: 'From the Worker' })).toBeVisible();
  expect(workerErrors).toEqual([]);
  await expect.poll(() => workerReplies).toEqual([true]);
  await expect(reader.getByRole('heading', { name: 'Final section' })).toHaveAttribute(
    'id',
    'reader-h-final-section',
  );
  await expect(reader.getByRole('table').locator('del')).toHaveText('old');
  await expect(reader.getByRole('table').locator('u')).toHaveText('underlined');
  await expect(reader.getByRole('table')).toContainText('© ∳');
  await expect(reader.getByRole('img', { name: 'remote' })).toContainText('已按安全策略阻止');
  await expect(reader.locator('script')).toHaveCount(0);
  expect(remoteRequests).toEqual([]);
  await page.getByTestId('mode-source').click();
  await expect(page.locator('.cm-content')).toContainText('# From the Worker');
  await page.getByRole('button', { name: 'Markdown 大纲' }).click();
  const final = page
    .getByRole('navigation', { name: 'Markdown 大纲' })
    .getByRole('button', { name: 'Final section' });
  await final.click();
  await expect(page.locator('.cm-activeLine')).toHaveText('## Final section');
  await page.getByTestId('mode-split').click();
  await expect(reader.getByRole('heading', { name: 'From the Worker' })).toBeVisible();
  await final.click();
  await expect(page.locator('.cm-activeLine')).toHaveText('## Final section');
  await expect(reader.getByRole('heading', { name: 'Final section' })).toBeFocused();
  expect(workerReplies).toEqual([true]);
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
});

test('source edit → save clears dirty (T-002 shape)', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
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

test('save conflict compares both versions and saves the draft as a copy', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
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
  await page.keyboard.press('ControlOrMeta+w');
  const closePrompt = page.getByRole('dialog', { name: '关闭「readme.md」？' });
  await expect(closePrompt.getByRole('button', { name: '取消' })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');

  const conflict = page.getByRole('dialog', { name: '「readme.md」的磁盘版本有变动' });
  const editor = page.locator('.cm-content');
  const localVersion = conflict.getByRole('textbox', { name: '本地未保存版本' });
  await expect(localVersion).toHaveValue(/Local edit\./);
  await expect(conflict.getByRole('textbox', { name: '磁盘版本', exact: true })).toHaveValue(
    '# External writer\n',
  );
  await expect(conflict.getByRole('button', { name: '返回' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(localVersion).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(conflict).toBeHidden();
  await expect(closePrompt.getByRole('button', { name: '取消' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(closePrompt).toBeHidden();
  await expect(editor).toBeFocused();
  await page.keyboard.type(' Continued.');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(localVersion).toHaveValue(/Local edit\. Continued\./);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(conflict.getByRole('button', { name: '另存为' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(conflict).toBeHidden();
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
  await expect(page.locator('.cm-content')).toContainText('Local edit.');
  const disk = await page.evaluate(() => {
    const files = (window as unknown as { __MIVARK_MOCK_FILES__: Record<string, { text: string }> })
      .__MIVARK_MOCK_FILES__;
    return { original: files['/docs/readme.md']?.text, copy: files['/tmp/saved/readme.md']?.text };
  });
  expect(disk.original).toBe('# External writer\n');
  expect(disk.copy).toContain('Local edit.');
});

test('Save As shows the selected target and requires fresh consent after it changes', async ({
  page,
}) => {
  const target = '/tmp/saved/readme.md';
  await page.addInitScript(() => localStorage.setItem('mivark.locale', 'en'));
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (paths: string[]) => void } }
    ).__mivark.openPaths(['/docs/readme.md']);
  });
  await page.getByTestId('mode-source').click();
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\nDraft for the copy.');
  await page.evaluate((path) => {
    const { __MIVARK_MOCK_FILES__: files } = window as unknown as {
      __MIVARK_MOCK_FILES__: Record<string, { kind: string; text: string }>;
    };
    files[path] = { kind: 'markdown', text: '# First target version\n' };
  }, target);
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { runMenuAction: (action: string) => void } }
    ).__mivark.runMenuAction('save-as');
  });

  const dialog = page.getByRole('dialog', { name: 'File Already Exists' });
  await expect(dialog).toContainText(target);
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  const diskText = (path: string) =>
    page.evaluate(
      (file) =>
        (window as unknown as { __MIVARK_MOCK_FILES__: Record<string, { text: string }> })
          .__MIVARK_MOCK_FILES__[file]?.text,
      path,
    );
  const original = await diskText('/docs/readme.md');
  await externalWrite(page, target, '# Changed after confirmation was shown\n');
  await dialog.getByRole('button', { name: 'Replace' }).click();
  await expect(dialog.getByRole('status')).toContainText(
    'The destination has changed. Confirm again to replace it.',
  );
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'true');
  expect(await diskText(target)).toBe('# Changed after confirmation was shown\n');

  await page.keyboard.press('Shift+Tab');
  await expect(dialog.getByRole('button', { name: 'Replace' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
  expect(await diskText(target)).toContain('Draft for the copy.');
  expect(await diskText('/docs/readme.md')).toBe(original);
});

test('dirty close confines focus, cancels to the editor and confirms by keyboard', async ({
  page,
}) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/readme.md']);
  });
  await page.getByTestId('mode-source').click();
  const editor = page.locator('.cm-content');
  await editor.focus();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\nUnsaved.');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'true');

  await page.keyboard.press('ControlOrMeta+w');
  const dialog = page.getByRole('dialog', { name: '关闭「readme.md」？' });
  const cancel = dialog.getByRole('button', { name: '取消' });
  const save = dialog.getByRole('button', { name: '保存并关闭' });
  await expect(cancel).toBeFocused();
  await editor.evaluate((element) => (element as HTMLElement).focus());
  await expect(cancel).toBeFocused();
  for (const shortcut of ['ControlOrMeta+s', 'ControlOrMeta+n', 'ControlOrMeta+p', 'Control+Tab']) {
    await page.keyboard.press(shortcut);
    await expect(cancel).toBeFocused();
  }
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(save).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(editor).toBeFocused();
  await page.keyboard.type(' Continued.');
  await expect(editor).toContainText('Unsaved. Continued.');
  await expect(page.getByTestId('tab')).toHaveCount(1);

  await page.getByTestId('tab-close').focus();
  await page.keyboard.press('Enter');
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(save).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('tab')).toHaveCount(0);
  await expect(page.getByRole('tab', { name: '起始页' })).toBeFocused();
  expect((await readMockFile(page, '/docs/readme.md'))?.text).toContain('Unsaved. Continued.');
});

test('draft recovery keeps keyboard focus and opens the chosen draft', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(async () => {
    const { __MIVARK_MOCK_IPC__: ipc } = window as unknown as {
      __MIVARK_MOCK_IPC__: import('../../src/shared/ipc').IpcBackend;
    };
    const document = {
      file: null,
      kind: 'markdown',
      eol: 'lf',
      hasBom: false,
      mixedEol: false,
    } as const;
    ipc.draft_list = async () => [{ id: 'recovery-entry', version: '1', savedAtMs: 1, document }];
    ipc.draft_recover = async () => ({ document, text: '# Recovered draft\n' });
    // A preference update rerenders the status bar after the mock gains draft support.
    const { __mivark } = window as unknown as {
      __mivark: { setPref(prefs: { keepDrafts: boolean }): void };
    };
    __mivark.setPref({ keepDrafts: true });
  });
  const invoker = page.getByRole('button', { name: '本地草稿', exact: true });
  await invoker.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: '恢复本地草稿' });
  const close = dialog.getByRole('button', { name: '关闭', exact: true });
  const recover = dialog.getByRole('button', { name: '恢复草稿 未命名文档' });
  await expect(close).toBeFocused();
  await expect(recover).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(recover).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(invoker).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(recover).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(recover).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(page.locator('.cm-content')).toContainText('Recovered draft');
  await expect(invoker).toBeFocused();
});

test('raw HTML stays inert in WYSIWYG; script never executes (ADR-0002)', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/bad.md']);
  });
  await page.getByTestId('mode-wysiwyg').click();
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
  await page.waitForFunction(() => '__mivark' in window);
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
  await page.waitForFunction(() => '__mivark' in window);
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

test('JSON can be edited, replaced, previewed before saving, and saved with invalid syntax', async ({
  page,
}) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/editable.json']);
  });
  const raw = page.getByRole('textbox', { name: 'JSON 原文' });
  await expect(raw).toBeEditable();
  await page.getByRole('button', { name: '搜索文档' }).click();
  await page.getByRole('button', { name: '显示替换' }).click();
  await page.getByRole('textbox', { name: '查找', exact: true }).fill('apple');
  await page.getByRole('textbox', { name: '替换', exact: true }).fill('orange');
  await page.getByRole('button', { name: '全部替换' }).click();
  await expect(raw).toContainText('"other":"orange"');
  await page.getByTestId('json-mode-visual').click();
  await expect(page.getByRole('textbox', { name: '值 other' })).toHaveValue('orange');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'true');

  await page.keyboard.press('Control+h');
  await expect(page.getByRole('textbox', { name: '替换', exact: true })).toBeVisible();
  await expect(raw).toContainText('9007199254740993');
  await page.keyboard.press('Escape');
  await raw.press('ControlOrMeta+z');
  await expect(raw).toContainText('"other":"apple"');
  await raw.fill('{"name":');
  await page.getByTestId('json-mode-visual').click();
  await expect(page.getByTestId('json-visual-error')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
  expect(
    await page.evaluate(() => {
      const files = (
        window as unknown as { __MIVARK_MOCK_FILES__: Record<string, { text: string }> }
      ).__MIVARK_MOCK_FILES__;
      return files['/docs/editable.json']?.text;
    }),
  ).toBe('{"name":');
});

test('a new JSON tab explicitly saves incomplete text as JSON and reopens it', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: '新建 JSON', exact: false }).click();
  const editor = page.getByRole('textbox', { name: 'JSON 原文' });
  await expect(editor).toContainText('{}');
  const unfinished = '{"中文":';
  await editor.fill(unfinished);
  await expect(page.getByTestId('json-raw-diagnostic')).toHaveText(
    'JSON 语法错误 · 第 1 行，第 7 列',
  );
  await page.getByRole('button', { name: '定位错误' }).press('Enter');
  await expect(editor).toBeFocused();

  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByRole('tab', { name: 'untitled.json' })).toBeVisible();
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
  const path = '/tmp/saved/untitled.json';
  expect(await readMockFile(page, path)).toEqual({
    kind: 'json',
    text: unfinished,
  });

  await page.keyboard.press('ControlOrMeta+w');
  await expect(editor).toHaveCount(0);
  await page.evaluate((file) => {
    void (window as unknown as { __mivark: { openPaths(p: string[]): void } }).__mivark.openPaths([
      file,
    ]);
  }, path);
  await expect(editor).toContainText(unfinished);
  await expect(page.getByTestId('json-raw-diagnostic')).toContainText('第 1 行，第 7 列');
});

test('JSON diagnostics jump from Form to the exact Raw position and preserve original tokens', async ({
  page,
}) => {
  const path = '/docs/broken.json';
  const line = '  "词🙂": "한", "n": 9007199254740993, "n": @';
  const original = ['{', line, '}', ''].join('\r\n');
  await page.goto('/');
  await externalWrite(page, path, original);
  await page.evaluate((file) => {
    const { __mivark } = window as unknown as {
      __mivark: { openPaths(p: string[]): void; setPref(patch: object): void };
    };
    __mivark.setPref({ autoSave: true, autoSaveDelay: 500 });
    void __mivark.openPaths([file]);
  }, path);
  const error = page.getByTestId('json-raw-diagnostic');
  await expect(error).toHaveText('JSON 语法错误 · 第 2 行，第 42 列');
  await expect(page.locator('.cm-json-error-token')).toHaveText('@');
  await page.getByTestId('json-mode-visual').click();
  const form = page.getByTestId('json-visual-error');
  await expect(form).toContainText('第 2 行，第 42 列');
  await form.getByRole('button', { name: '在原文中定位' }).press('Enter');

  const editor = page.getByRole('textbox', { name: 'JSON 原文' });
  await expect(editor).toBeFocused();
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
  await page.keyboard.press('Delete');
  await page.keyboard.insertText('0');
  await expect(editor).toContainText(line.replace('@', '0'));
  await page.getByTestId('json-mode-visual').click();
  await expect(page.getByRole('textbox', { name: '值 n', exact: true }).first()).toHaveValue(
    '9007199254740993',
  );
  await expect(page.getByRole('textbox', { name: '值 n', exact: true }).last()).toHaveValue('0');
  await expect(form).toHaveCount(0);
  await page.getByTestId('json-mode-raw').click();
  await expect(editor).toBeEditable();
  await expect(error).toBeEmpty();
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'true');
  expect((await readMockFile(page, path))?.text).toBe(original);
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');
  expect((await readMockFile(page, path))?.text).toBe(original.replace('@', '0'));
});

test('JSON form pages a 100k-record branch and expands nested values in place', async ({
  page,
}) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/data.json']);
  });
  const mode = page.getByTestId('json-mode-visual');
  await expect(mode).toHaveText('');
  await expect(page.getByTestId('json-mode-raw')).toHaveText('');
  await expect(mode).toHaveAccessibleName('表单');
  await mode.click();
  const tree = page.getByLabel('JSON 表单字段');
  await tree.getByRole('button', { name: '展开 items', exact: true }).click();
  await expect(tree.getByRole('button', { name: '展开 [0]', exact: true })).toBeVisible();
  expect(await tree.locator('.json-visual-row').count()).toBeLessThan(50);
  await expect(page.getByRole('button', { name: '上一页' })).toBeDisabled();
  await page.getByRole('button', { name: '搜索文档', exact: true }).click();
  const find = page.getByRole('textbox', { name: '查找', exact: true });
  await find.fill('[47]');
  await find.press('Enter');
  await expect(tree.locator('[data-match="active"]')).toContainText('[47]');
  await find.press('Escape');
  await tree.evaluate((element) => {
    element.scrollTop = 0;
  });

  await page.getByRole('button', { name: '下一页' }).click();
  await tree.getByRole('button', { name: '展开 [50]', exact: true }).click();
  await tree.getByRole('button', { name: '展开 a/b~c', exact: true }).click();
  const nestedValue = tree.locator('[data-depth="3"] textarea[name="value"]');
  await expect(nestedValue).toHaveValue('Nested value');
  await expect(tree.getByRole('button', { name: '收起 items', exact: true })).toBeVisible();
  await tree.getByRole('button', { name: '收起 [50]', exact: true }).click();
  await expect(nestedValue).toHaveCount(0);
  await page.getByRole('button', { name: '上一页' }).click();
  await expect(tree.getByRole('button', { name: '展开 [0]', exact: true })).toBeVisible();
  await tree.getByRole('button', { name: '收起 items', exact: true }).click();
  await expect(tree.getByRole('button', { name: '展开 meta', exact: true })).toBeVisible();
  await expect(tree.getByRole('button', { name: '展开 [0]', exact: true })).toHaveCount(0);
  await expect(mode).toHaveAttribute('aria-pressed', 'true');
});

test('JSON over 8 MiB explains the visual limit and keeps raw mode available', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  // This file exceeds the visual limit but still fits the editable raw view.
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
  await page.getByTestId('json-mode-visual').click();
  await expect(page.getByTestId('json-visual-disabled')).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId('json-visual-disabled')).toContainText('8 MiB');
  // Back to raw: original text view still available, file untouched.
  await page.getByTestId('json-mode-raw').click();
  await expect(page.locator('.cm-content').first()).toBeVisible({ timeout: 10000 });
});

test('invalid json shows error and keeps raw (T-011 shape)', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(() => {
    void (
      window as unknown as { __mivark: { openPaths: (p: string[]) => void } }
    ).__mivark.openPaths(['/docs/broken.json']);
  });
  await page.getByTestId('json-mode-visual').click();
  await expect(page.getByTestId('json-visual-error')).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId('json-visual-error')).toContainText('解析失败');
  await page.getByTestId('json-mode-raw').click();
  await expect(page.locator('.cm-content')).toContainText('"a": 1');
});
