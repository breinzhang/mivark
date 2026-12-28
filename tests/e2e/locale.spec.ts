import { expect, test } from '@playwright/test';
import { externalWrite, installMockIpc } from './helpers/mock-ipc';

test('switches languages in open windows without rebuilding the editor', async ({
  page,
  context,
}) => {
  const other = await context.newPage();
  await installMockIpc(page, { files: {} });
  await installMockIpc(other, { files: {} });
  await Promise.all([page.goto('/'), other.goto('/')]);

  await page.getByRole('button', { name: /新建文档/ }).click();
  const editor = page.locator('.milkdown .ProseMirror');
  const placeholder = editor.locator('[data-placeholder]');
  await expect(placeholder).toHaveAttribute('data-placeholder', /输入 Markdown/);

  await page.keyboard.press('Control+,');
  const settingsPage = page.getByTestId('settings-page');
  const language = settingsPage.getByRole('button', { name: /^界面语言 / });
  await language.click();
  const languageMenu = settingsPage.getByRole('radiogroup', { name: '界面语言' });
  await expect(languageMenu.getByRole('radio', { name: '日本語' })).toHaveAttribute('lang', 'ja');
  await languageMenu.getByRole('radio', { name: 'English' }).click();
  await expect(settingsPage).toHaveAccessibleName('Settings');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(other.getByRole('button', { name: /New Document/ })).toBeVisible();
  await page.getByTestId('tab-settings').getByRole('button', { name: 'Close Settings' }).click();
  await expect(placeholder).toHaveAttribute('data-placeholder', /Type Markdown/);

  await editor.click();
  await page.keyboard.insertText('Unsaved draft');
  await page.getByRole('button', { name: 'Search document', exact: true }).click();
  const search = page.getByRole('search');
  await search.getByRole('textbox', { name: 'Find' }).fill('draft');

  await page.keyboard.press('Control+,');
  await settingsPage.getByRole('button', { name: /^Language / }).click();
  await settingsPage
    .getByRole('radiogroup', { name: 'Language' })
    .getByRole('radio', { name: '日本語' })
    .click();
  await expect(settingsPage).toHaveAccessibleName('設定');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await page.getByTestId('tab-settings').getByRole('button', { name: '設定 を閉じる' }).click();
  await expect(editor).toContainText('Unsaved draft');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'true');
  await expect(search.getByRole('textbox', { name: '検索' })).toHaveValue('draft');
  await search.getByRole('button', { name: '検索を閉じる' }).click();

  await editor.click();
  await page.keyboard.insertText('!');
  await expect(editor).toContainText('Unsaved draft!');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor).not.toContainText('Unsaved draft!');

  await other.reload();
  await expect(other.locator('html')).toHaveAttribute('lang', 'ja');
  await expect(other.getByRole('button', { name: /新規ドキュメント/ })).toBeVisible();
});

test('adds a localized JSON field while preserving keys created in another language', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: { '/docs/data.json': { kind: 'json', text: '{"新字段":1,"新規フィールド":2}' } },
  });
  await page.goto('/');
  await page.getByRole('button', { name: /打开文件(?!夹)/ }).click();
  await page.getByTestId('json-mode-visual').click();
  await expect(page.getByRole('button', { name: '添加字段' })).toBeEnabled();

  await page.keyboard.press('Control+,');
  const settingsPage = page.getByTestId('settings-page');
  await settingsPage.getByRole('button', { name: /^界面语言 / }).click();
  await settingsPage
    .getByRole('radiogroup', { name: '界面语言' })
    .getByRole('radio', { name: '日本語' })
    .click();
  await page.getByTestId('tab-settings').getByRole('button', { name: '設定 を閉じる' }).click();
  const add = page.getByRole('button', { name: 'フィールドを追加' });
  await expect(add).toBeEnabled();
  await add.click();
  const added = page.getByRole('textbox', { name: '新規フィールド 2 のフィールド名' });
  await expect(added).toHaveValue('新規フィールド 2');

  await page.getByTestId('json-mode-raw').click();
  const source = page.getByRole('textbox', { name: 'JSON ソース' });
  await expect(source).toContainText('"新字段":1');
  await expect(source).toContainText('"新規フィールド":2');
  await expect(source).toContainText('"新規フィールド 2": ""');
});

test('localizes JSON authoring and jumps beyond the saved Raw scroll position', async ({
  page,
}) => {
  await installMockIpc(page, { files: {} });
  await page.addInitScript(() => localStorage.setItem('mivark.locale', 'en'));
  await page.goto('/?chrome=windows');
  await page.waitForFunction(() => '__mivark' in window);
  await page.getByRole('menuitem', { name: 'File', exact: true }).click();
  await expect(page.getByRole('menubar').getByText('New JSON', { exact: true })).toHaveCount(0);
  await page.evaluate(() =>
    (
      window as unknown as { __mivark: { runMenuAction(action: string): Promise<void> } }
    ).__mivark.runMenuAction('new-json'),
  );
  await expect(page.getByRole('tab', { name: 'Untitled.json' })).toBeVisible();

  const editor = page.getByRole('textbox', { name: 'Raw JSON' });
  const prefix = '{\n' + '\n'.repeat(100);
  await editor.fill(prefix + '  "n": @\n}');
  await expect(page.getByTestId('json-raw-diagnostic')).toHaveText(
    'JSON syntax error · Line 102, column 8',
  );
  const scroller = page.getByTestId('json-raw').locator('.cm-scroller');
  await scroller.evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.getByTestId('json-mode-visual').click();
  const error = page.getByTestId('json-visual-error');
  await expect(error).toContainText('Line 102, column 8');

  await page.keyboard.press('Control+,');
  const settingsPage = page.getByTestId('settings-page');
  await expect(settingsPage).toHaveAccessibleName('Settings');
  await settingsPage.getByRole('button', { name: /^Language / }).click();
  await settingsPage.getByRole('radio', { name: '日本語' }).click();
  await expect(settingsPage).toHaveAccessibleName('設定');
  await page.getByTestId('tab-settings').getByRole('button', { name: '設定 を閉じる' }).click();
  await expect(error).toContainText('102 行 8 列');
  await error.getByRole('button', { name: 'ソースビューでエラー箇所へ移動' }).press('Enter');

  const localizedEditor = page.getByRole('textbox', { name: 'JSON ソース' });
  await expect(localizedEditor).toBeFocused();
  await expect(scroller.locator('.cm-json-error-token')).toBeInViewport();
  await expect(page.getByTestId('json-raw-diagnostic')).toHaveText(
    'JSON の構文エラー · 102 行 8 列',
  );
  await page.keyboard.press('Delete');
  await page.keyboard.insertText('0');
  await expect(localizedEditor).toContainText('"n": 0');
  await expect(page.getByTestId('json-raw-diagnostic')).toBeEmpty();
});

test('uses the selected language when reviewing both versions of a conflict', async ({ page }) => {
  const path = '/docs/notes.md';
  await installMockIpc(page, { files: { [path]: { kind: 'markdown', text: '# Original' } } });
  await page.addInitScript(() => localStorage.setItem('mivark.locale', 'en'));
  await page.goto('/');
  await page.getByRole('button', { name: /Open File/ }).click();
  await page.getByTestId('mode-source').click();

  await page.locator('.cm-content').click();
  await page.keyboard.insertText('Local draft');
  await externalWrite(page, path, '# External edit');
  await page.keyboard.press('ControlOrMeta+s');
  const conflict = page.getByRole('dialog', { name: /notes.md.*changed on disk/ });
  await expect(conflict.getByRole('textbox', { name: 'Unsaved Local Version' })).toHaveText(
    /Local draft/,
  );
  await expect(conflict.getByRole('textbox', { name: 'Disk Version' })).toHaveText(
    '# External edit',
  );
  await expect(conflict.getByRole('button', { name: 'Back' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(conflict).toBeHidden();
  await expect(page.getByRole('button', { name: 'Compare Versions' })).toBeVisible();
});
