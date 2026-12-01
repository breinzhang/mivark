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
  const dialog = page.getByRole('dialog');
  const language = dialog.getByRole('button', { name: /^界面语言 / });
  await language.click();
  const languageMenu = dialog.getByRole('radiogroup', { name: '界面语言' });
  await expect(languageMenu.getByRole('radio', { name: '日本語' })).toHaveAttribute('lang', 'ja');
  await languageMenu.getByRole('radio', { name: 'English' }).click();
  await expect(dialog).toHaveAccessibleName('Settings');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(placeholder).toHaveAttribute('data-placeholder', /Type Markdown/);
  await expect(other.getByRole('button', { name: /New Document/ })).toBeVisible();
  await dialog.getByRole('button', { name: 'Done' }).click();

  await editor.click();
  await page.keyboard.insertText('Unsaved draft');
  await page.getByRole('button', { name: 'Search document', exact: true }).click();
  const search = page.getByRole('search');
  await search.getByRole('textbox', { name: 'Find' }).fill('draft');

  await page.keyboard.press('Control+,');
  await dialog.getByRole('button', { name: /^Language / }).click();
  await dialog
    .getByRole('radiogroup', { name: 'Language' })
    .getByRole('radio', { name: '日本語' })
    .click();
  await expect(dialog).toHaveAccessibleName('設定');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await expect(editor).toContainText('Unsaved draft');
  await expect(page.getByTestId('tab')).toHaveAttribute('data-dirty', 'true');
  await dialog.getByRole('button', { name: '完了' }).click();
  await expect(search.getByRole('textbox', { name: '検索' })).toHaveValue('draft');
  await search.getByRole('button', { name: '検索を閉じる' }).click();

  await editor.click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor).not.toContainText('Unsaved draft');
  await expect(placeholder).toHaveAttribute('data-placeholder', /Markdown を入力/);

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
  await page.getByRole('button', { name: /打开文件 Markdown/ }).click();
  await page.getByTestId('json-mode-visual').click();
  await expect(page.getByRole('button', { name: '添加字段' })).toBeEnabled();

  await page.keyboard.press('Control+,');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /^界面语言 / }).click();
  await dialog
    .getByRole('radiogroup', { name: '界面语言' })
    .getByRole('radio', { name: '日本語' })
    .click();
  await dialog.getByRole('button', { name: '完了' }).click();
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

test('uses the selected language when reviewing both versions of a conflict', async ({ page }) => {
  const path = '/docs/notes.md';
  await installMockIpc(page, { files: { [path]: { kind: 'markdown', text: '# Original' } } });
  await page.addInitScript(() => localStorage.setItem('mivark.locale', 'en'));
  await page.goto('/');
  await page.getByRole('button', { name: /Open File Markdown/ }).click();
  await page.getByTestId('mode-source').click();

  await page.locator('.cm-content').click();
  await page.keyboard.insertText('Local draft');
  await externalWrite(page, path, '# External edit');
  await page.keyboard.press('ControlOrMeta+s');
  const conflict = page.getByRole('dialog', { name: /notes.md.*changed on disk/ });
  await expect(conflict.getByRole('textbox', { name: 'Unsaved Local Version' })).toHaveValue(
    /Local draft/,
  );
  await expect(conflict.getByRole('textbox', { name: 'Disk Version' })).toHaveValue(
    '# External edit',
  );
  await expect(conflict.getByRole('button', { name: 'Back' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(conflict).toBeHidden();
  await expect(page.getByRole('button', { name: 'Compare Versions' })).toBeVisible();
});
