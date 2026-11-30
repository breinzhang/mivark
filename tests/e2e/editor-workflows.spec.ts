import { expect, test } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

type Harness = {
  __mivark: {
    openPaths(paths: string[]): Promise<void>;
    runMenuAction(action: string): Promise<void>;
    docState(): { canonicalText: string };
  };
};

test('JSON starts in Raw, restores exact formatting and preserves untouched tokens through form edits', async ({
  page,
}) => {
  const raw = '{"n":9007199254740993,"n":1e400,"settings":{"enabled":false}}';
  await installMockIpc(page, { files: { '/proj/config.json': { kind: 'json', text: raw } } });
  await page.goto('/');
  await page.evaluate(() =>
    (window as unknown as Harness).__mivark.openPaths(['/proj/config.json']),
  );
  await expect(page.getByTestId('json-raw')).toBeVisible();
  const format = page.getByRole('button', { name: '格式化', exact: true });
  const restore = page.getByRole('button', { name: '还原格式化' });
  await expect(format).toHaveText('');
  await expect(restore).toHaveText('');
  await format.click();
  await expect(format).toHaveClass(/active/);
  await expect(page.locator('.cm-content')).toContainText('"n": 9007199254740993');
  await expect(page.locator('.cm-content')).toContainText('"n": 1e400');
  await restore.click();
  await expect(page.locator('.cm-content')).toHaveText(raw);
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'false');

  await page.getByRole('button', { name: '表单', exact: true }).click();
  await expect(format).toHaveCount(0);
  await expect(restore).toHaveCount(0);
  await page.getByRole('button', { name: '展开 settings' }).click();
  await page.getByRole('combobox', { name: '值 enabled' }).selectOption('true');
  await page.getByRole('button', { name: '在 settings 中添加' }).click();
  const field = page.getByRole('textbox', { name: '字段名 新字段', exact: true });
  await expect(field).toBeFocused();
  await field.fill('message');
  await page.getByRole('textbox', { name: '值 message' }).fill('ready');
  await expect(page.getByRole('textbox', { name: '值 message' })).toHaveValue('ready');

  await page.getByRole('button', { name: '原文', exact: true }).click();
  await expect(page.locator('.cm-content')).toHaveText(
    '{"n":9007199254740993,"n":1e400,"settings":{"enabled":true, "message": "ready"}}',
  );
});

test('inline JSON edits keep separate token ranges while the worker refreshes', async ({
  page,
}) => {
  const raw = '{"keep":"\\u0061","a":"old","b":100,"extra":false}';
  await installMockIpc(page, { files: { '/proj/config.json': { kind: 'json', text: raw } } });
  await page.goto('/');
  await page.evaluate(() =>
    (window as unknown as Harness).__mivark.openPaths(['/proj/config.json']),
  );
  await page.getByRole('button', { name: '表单', exact: true }).click();
  const valueA = page.getByRole('textbox', { name: '值 a', exact: true });
  await expect(valueA).toHaveValue('old');
  await page.evaluate(() => {
    const set = (label: string, value: string) => {
      const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        `[aria-label="${label}"]`,
      )!;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(
        input,
        value,
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('字段名 a', 'longerName');
    set('值 a', 'replacement');
    set('值 b', '-17e4');
  });
  await expect(page.getByRole('textbox', { name: '值 longerName' })).toHaveValue('replacement');
  const number = page.getByRole('textbox', { name: '值 b' });
  await expect(number).toHaveValue('-17e4');
  await number.fill('1e');
  await number.press('Tab');
  await expect(number).toHaveAttribute('aria-invalid', 'true');
  await number.press('Escape');
  await expect(number).toHaveValue('-17e4');
  await page.getByRole('combobox', { name: '类型 extra' }).selectOption('array');
  await page.getByRole('button', { name: '在 extra 中添加' }).click();
  await page.getByRole('textbox', { name: '值 [0]', exact: true }).fill('tail');
  await page.getByRole('button', { name: '移除 extra' }).click();
  await page.getByRole('button', { name: '原文', exact: true }).click();
  await expect(page.locator('.cm-content')).toHaveText(
    '{"keep":"\\u0061","longerName":"replacement","b":-17e4}',
  );
});

test('JSON form aligns native controls and keeps surviving branches open after deletion', async ({
  page,
}) => {
  const raw =
    '{"removeFirst":{"gone":false},"stash":{"enabled":true,"count":2},"fastInput":{"removeChild":{"gone":false},"before":"x","after":{"name":"y"}}}';
  await installMockIpc(page, { files: { '/proj/config.json': { kind: 'json', text: raw } } });
  await page.setViewportSize({ width: 1920, height: 800 });
  await page.goto('/');
  await page.evaluate(() =>
    (window as unknown as Harness).__mivark.openPaths(['/proj/config.json']),
  );
  await page.getByRole('button', { name: '表单', exact: true }).click();
  for (const branch of ['removeFirst', 'stash', 'fastInput', 'removeChild', 'after']) {
    await page.getByRole('button', { name: `展开 ${branch}`, exact: true }).click();
  }
  await expect(page.getByRole('textbox', { name: '值 name', exact: true })).toHaveValue('y');

  const rect = async (name: string) =>
    page.locator(`[aria-label="${name}"]`).evaluate((node) => {
      const { x, y, height, right } = node.getBoundingClientRect();
      return { x, y, height, right };
    });
  const rootType = await rect('类型 stash');
  const nestedType = await rect('类型 enabled');
  const nestedKey = await rect('字段名 enabled');
  const nestedValue = await rect('值 enabled');
  const before = await rect('值 before');
  const add = await rect('在 stash 中添加');
  expect(nestedType.x).toBe(rootType.x);
  expect(nestedKey.right).toBe((await rect('字段名 stash')).right);
  expect(nestedValue.x).toBe(before.x);
  expect(nestedValue.x).toBe(add.x);
  for (const control of [nestedKey, nestedValue, before, add]) {
    expect(control.height).toBe(rootType.height);
  }
  expect(nestedKey.y).toBe(nestedType.y);
  expect(nestedValue.y).toBe(nestedType.y);

  const assertOpen = async () => {
    await expect(page.getByRole('button', { name: '收起 stash', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '收起 fastInput', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '收起 after', exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: '值 name', exact: true })).toHaveValue('y');
  };
  await page.getByRole('button', { name: '添加字段', exact: true }).click();
  await page.getByRole('button', { name: '移除 新字段', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '字段名 新字段', exact: true })).toHaveCount(0);
  await assertOpen();

  await page.getByRole('button', { name: '移除 removeFirst', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '字段名 removeFirst', exact: true })).toHaveCount(
    0,
  );
  await assertOpen();

  await page.getByRole('button', { name: '移除 removeChild', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '字段名 removeChild', exact: true })).toHaveCount(
    0,
  );
  await assertOpen();
});

test('Projects live on the start page and survive reload', async ({ page }) => {
  await installMockIpc(page, {
    files: { '/proj/notes.md': { kind: 'markdown', text: '# Notes' } },
  });
  await page.goto('/');
  const projects = page.getByRole('region', { name: '项目', exact: true });
  await projects.getByRole('button', { name: '添加文件夹' }).click();
  await expect(projects.getByRole('button', { name: '移除项目 proj' })).toBeVisible();
  await page.reload();
  await projects.getByRole('button', { name: /^proj/ }).click();
  await expect(page.getByRole('treeitem', { name: 'notes.md' })).toBeVisible();
  await page.evaluate(() => (window as unknown as Harness).__mivark.runMenuAction('open-welcome'));
  await projects.getByRole('button', { name: '移除项目 proj' }).click();
  await expect(projects.getByText('添加常用文件夹，之后可直接打开。')).toBeVisible();
  await expect(page.getByRole('treeitem', { name: 'notes.md' })).toBeVisible();
});

test('a local image inserted in rich mode persists in Reader and on disk', async ({ page }) => {
  await installMockIpc(page, { files: {} });
  await page.goto('/');
  await page.getByRole('button', { name: /新建文档/ }).click();
  await page.locator('.ProseMirror p').first().click();
  await page.keyboard.type('/image');
  await page.locator('.mivark-slash-menu[data-show="true"]').getByText('图片').click();
  await page
    .locator('.ProseMirror input[type="file"]')
    .setInputFiles('tests/fixtures/images/sample.png');
  await expect(page.locator('.ProseMirror img')).toHaveAttribute('src', /^data:image\/png;base64,/);
  await page.getByTestId('mode-read').click();
  const image = page.locator('.reader img');
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  await page.evaluate(() => (window as unknown as Harness).__mivark.runMenuAction('save'));
  await expect(page.getByTestId('tab')).toContainText('untitled.md');
  expect(
    await page.evaluate(() => (window as unknown as Harness).__mivark.docState().canonicalText),
  ).toContain('data:image/png;base64,');
});
