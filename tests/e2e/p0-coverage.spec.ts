import { expect, test } from '@playwright/test';
import { installMockIpc, readAttempts } from './helpers/mock-ipc';

/**
 * P0 evidence that can be automated in Chromium (T-003/T-005/T-014/T-018).
 * The rich-edit cases type into the REAL Milkdown ProseMirror and verify the
 * serialized text reaching the source mode; the image case fulfills the
 * platform's mdasset URL with real PNG bytes.
 */

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const mdassetUrl = /^http:\/\/mdasset\.(?:test|localhost)\//;

test.describe('P0 coverage: rich edit, image viewer, multi-open', () => {
  test.beforeEach(async ({ page }) => {
    await installMockIpc(page, {
      files: {
        '/docs/a.md': { kind: 'markdown', text: '# A\n\nAlpha.\n' },
        '/docs/b.json': { kind: 'json', text: '{"k":1}\n' },
        '/docs/c.md': { kind: 'markdown', text: '# C\n\nGamma.\n' },
        '/docs/pic.png': { kind: 'image', text: 'binary' },
        '/docs/img.md': { kind: 'markdown', text: '# Pics\n\n![logo](pic.png)\n' },
      },
    });
    await page.route(mdassetUrl, (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1PX }),
    );
  });

  test('T-018: one openPaths call with 3 files opens 3 tabs', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => {
      void (
        window as unknown as { __mivark: { openPaths: (p: string[]) => Promise<void> } }
      ).__mivark.openPaths(['/docs/a.md', '/docs/b.json', '/docs/c.md']);
    });
    await expect(page.getByTestId('tab')).toHaveCount(3, { timeout: 10000 });
    await expect(page.getByTestId('tab').nth(0)).toContainText('a.md');
    await expect(page.getByTestId('tab').nth(1)).toContainText('b.json');
    await expect(page.getByTestId('tab').nth(2)).toContainText('c.md');
    // Each kind gets its own view: active tab is the last opened markdown.
    await expect(page.getByTestId('mode-read')).toHaveAttribute('aria-pressed', 'true');
  });

  test('T-003: type in ProseMirror → switch to source keeps the edit', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => {
      void (
        window as unknown as { __mivark: { openText: (n: string, t: string) => string } }
      ).__mivark.openText('edit.md', '# Hello\n\nParagraph one.\n');
    });
    const pm = page.locator('.ProseMirror');
    await expect(pm).toBeVisible({ timeout: 15000 });
    // Past the init-quiet period so user changes are captured.
    await page.waitForTimeout(800);
    // Caret into the heading, then type — real user input through PM.
    await page.getByText('Hello', { exact: true }).click();
    await page.keyboard.type('XYZ');
    // Debounce (200 ms) + margin.
    await page.waitForTimeout(700);
    await page.getByTestId('mode-source').click();
    // The typed characters survive the Milkdown serialize → source round-trip
    // (PM places the caret's insertion point wherever composition lands; the
    // contract is no loss of the edit nor of existing content).
    await expect(page.locator('.cm-content')).toContainText('XYZ', { timeout: 10000 });
    await expect(page.locator('.cm-content')).toContainText('# Hello');
    await expect(page.locator('.cm-content')).toContainText('Paragraph one.');
    const state = await page.evaluate(
      () =>
        (
          window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
        ).__mivark.docState().canonicalText,
    );
    expect(state).toContain('XYZ');
    expect(state).toContain('# Hello');
    expect(state).toContain('Paragraph one.');
  });

  test('T-005: frontmatter bytes unchanged after rich body edit', async ({ page }) => {
    await page.goto('/');
    const header = '---\ntitle: "T"\ncount: 3\n---\n';
    await page.evaluate((h) => {
      void (
        window as unknown as { __mivark: { openText: (n: string, t: string) => string } }
      ).__mivark.openText('fm.md', `${h}\n# Body\n\nParagraph.\n`);
    }, header);
    const pm = page.locator('.ProseMirror');
    await expect(pm).toBeVisible({ timeout: 15000 });
    await page.waitForTimeout(800);
    // The frontmatter is NOT in the editor; typing only touches the body.
    await expect(pm).not.toContainText('title:');
    await page.getByText('Body', { exact: true }).click();
    await page.keyboard.type('EDIT');
    await page.waitForTimeout(700);
    await page.getByTestId('mode-source').click();
    await expect(page.locator('.cm-content')).toContainText('EDIT', { timeout: 10000 });
    const canonical = await page.evaluate(
      () =>
        (
          window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
        ).__mivark.docState().canonicalText,
    );
    // Byte-identical frontmatter at the very top (T-005).
    expect(canonical.startsWith(header)).toBe(true);
    expect(canonical).toContain('# BodyEDIT');
  });

  test('T-014: image viewer fit/100%/zoom controls and asset release on close', async ({
    page,
  }) => {
    await page.goto('/');
    await page.evaluate(() => {
      void (
        window as unknown as { __mivark: { openPaths: (p: string[]) => Promise<void> } }
      ).__mivark.openPaths(['/docs/pic.png']);
    });
    const viewer = page.getByTestId('image-viewer');
    await expect(viewer).toBeVisible({ timeout: 10000 });
    // The mdasset.test URL was fulfilled with real PNG bytes.
    const img = viewer.locator('img');
    await expect(img).toBeVisible();
    await expect
      .poll(async () => img.evaluate((el) => (el as HTMLImageElement).naturalWidth))
      .toBe(1);

    const controls = page.locator('.tab-row').getByRole('toolbar', { name: '图片控制' });
    await expect(controls.getByRole('button')).toHaveCount(4);
    const fit = controls.getByRole('button', { name: '适应窗口' });
    const actualSize = controls.getByRole('button', { name: '实际大小（100%）' });
    await expect(fit).toHaveAttribute('aria-pressed', 'true');
    await actualSize.click();
    await expect(actualSize).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('status-bar')).toContainText('100%');
    await controls.getByRole('button', { name: '放大' }).click();
    await expect(page.getByTestId('status-bar')).toContainText('125%');
    await fit.click();
    await expect(fit).toHaveAttribute('aria-pressed', 'true');

    // Closing the tab releases the session assets exactly once.
    await page.getByTestId('tab-close').click();
    await expect(page.getByTestId('image-viewer')).toHaveCount(0);
    const calls = await page.evaluate(
      () =>
        (
          window as unknown as {
            __MIVARK_CALLS__: { release_document_assets: number; register_asset: number };
          }
        ).__MIVARK_CALLS__,
    );
    expect(calls.release_document_assets).toBe(1);
    expect(calls.register_asset).toBeGreaterThanOrEqual(1);
    // No remote attempts were made for the image bytes.
    const attempts = await readAttempts(page);
    expect(attempts.filter((a) => a.startsWith('fetch:'))).toEqual([]);
  });

  test('R09: WYSIWYG relative image resolves via mdasset, file keeps relative ref', async ({
    page,
  }) => {
    await page.goto('/');
    await page.evaluate(() => {
      void (
        window as unknown as { __mivark: { openPaths: (p: string[]) => Promise<void> } }
      ).__mivark.openPaths(['/docs/img.md']);
    });
    await page.getByTestId('mode-wysiwyg').click();
    const pm = page.locator('.ProseMirror');
    await expect(pm).toBeVisible({ timeout: 15000 });
    const img = pm.locator('img');
    await expect(img).toHaveCount(1, { timeout: 10000 });
    await expect(img).toHaveAttribute('src', mdassetUrl, { timeout: 10000 });
    await expect
      .poll(async () => img.evaluate((el) => (el as HTMLImageElement).naturalWidth))
      .toBe(1);
    // The DOM rewrite is cosmetic: the serialized document keeps the RELATIVE
    // reference (ProseMirror state was never touched).
    await page.getByTestId('mode-source').click();
    await expect(page.locator('.cm-content')).toContainText('![logo](pic.png)', {
      timeout: 10000,
    });
  });

  test('R13: WYSIWYG undo history survives a source-mode round trip', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => {
      void (
        window as unknown as { __mivark: { openText: (n: string, t: string) => string } }
      ).__mivark.openText('undo.md', '# Hello\n\nParagraph one.\n');
    });
    const pm = page.locator('.ProseMirror');
    await expect(pm).toBeVisible({ timeout: 15000 });
    await page.waitForTimeout(800); // quiet period past init suppression
    await page.getByText('Paragraph one.', { exact: true }).click();
    await page.keyboard.press('End'); // deterministic caret: end of the text
    await page.keyboard.type('Q');
    await page.waitForTimeout(700); // debounce + margin
    let canonical = await page.evaluate(
      () =>
        (
          window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
        ).__mivark.docState().canonicalText,
    );
    expect(canonical).toContain('Q');

    // Switch away and back: the stashed editor is re-attached with its edit…
    await page.getByTestId('mode-source').click();
    await expect(page.locator('.cm-content')).toContainText('Q', { timeout: 10000 });
    await page.getByTestId('mode-wysiwyg').click();
    await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('.ProseMirror')).toContainText('Paragraph one');

    // …AND its undo stack: undo removes the edit typed before the switch.
    // A fresh mount (lost history) would leave the Q in place. The caret
    // position does not matter for undo; clicking the paragraph focuses PM.
    await page.locator('.ProseMirror p').first().click();
    const mod = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? 'Meta' : 'Control'));
    await page.keyboard.press(`${mod}+z`);
    await page.waitForTimeout(700);
    canonical = await page.evaluate(
      () =>
        (
          window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
        ).__mivark.docState().canonicalText,
    );
    expect(canonical).not.toContain('Q');
    expect(canonical).toContain('Paragraph one');
  });

  // ---------- RR01: the first keystroke must survive immediate follow-ups.
  // The old async markdownUpdated path debounced 200ms INSIDE the library;
  // switching/saving/closing within that window silently dropped the input.
  // These variants do NOT wait past the debounce after typing.

  for (const waitMs of [0, 50, 150]) {
    test(`RR01: type then switch mode after ${waitMs}ms keeps the input`, async ({ page }) => {
      await page.goto('/');
      await page.evaluate(() => {
        void (
          window as unknown as { __mivark: { openText: (n: string, t: string) => string } }
        ).__mivark.openText('fast.md', '# Hello\n\nOriginal.\n');
      });
      const pm = page.locator('.ProseMirror');
      await expect(pm).toBeVisible({ timeout: 15000 });
      await page.waitForTimeout(800); // init quiet period only
      await page.getByText('Original.', { exact: true }).click();
      await page.keyboard.press('End');
      await page.keyboard.type('FAST');
      await page.waitForTimeout(waitMs);
      await page.getByTestId('mode-source').click();
      await expect(page.locator('.cm-content')).toContainText('FAST', { timeout: 10000 });
      const state = await page.evaluate(
        () =>
          (
            window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
          ).__mivark.docState().canonicalText,
      );
      expect(state).toContain('FAST');
      expect(state).toContain('Original.');
    });
  }

  test('RR01: type then immediately ⌘S writes the input to disk', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => {
      void (
        window as unknown as { __mivark: { openPaths: (p: string[]) => Promise<void> } }
      ).__mivark.openPaths(['/docs/a.md']);
    });
    await page.getByTestId('mode-wysiwyg').click();
    const pm = page.locator('.ProseMirror');
    await expect(pm).toBeVisible({ timeout: 15000 });
    await page.waitForTimeout(800);
    await page.getByText('Alpha.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.type('FAST');
    const mod = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? 'Meta' : 'Control'));
    await page.keyboard.press(`${mod}+s`); // no wait between type and save
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (
                window as unknown as {
                  __MIVARK_MOCK_FILES__: Record<string, { text: string } | undefined>;
                }
              ).__MIVARK_MOCK_FILES__['/docs/a.md']?.text,
          ),
        { timeout: 10000 },
      )
      .toContain('FAST');
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as {
              __mivark: { docState: () => { dirty: boolean } };
            }
          ).__mivark.docState(),
        ),
      )
      .toEqual(expect.objectContaining({ dirty: false }));
  });

  test('RR01: type then immediately close-tab sees the edit (dirty confirm)', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => {
      void (
        window as unknown as { __mivark: { openPaths: (p: string[]) => Promise<void> } }
      ).__mivark.openPaths(['/docs/c.md']);
    });
    await page.getByTestId('mode-wysiwyg').click();
    const pm = page.locator('.ProseMirror');
    await expect(pm).toBeVisible({ timeout: 15000 });
    await page.waitForTimeout(800);
    await page.getByText('Gamma.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.type('FAST');
    await page.getByTestId('tab-close').click(); // immediate close, no wait
    // The flush inside requestClose must see the keystroke: the close guard
    // opens (dirty), never a silent clean close.
    await expect(page.getByTestId('modal-confirm-close')).toBeVisible({ timeout: 5000 });
    await page.getByTestId('modal-cancel').click();
    await expect(page.locator('.cm-editor, .ProseMirror')).toBeVisible();
    const state = await page.evaluate(
      () =>
        (
          window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
        ).__mivark.docState().canonicalText,
    );
    expect(state).toContain('FAST');
  });

  test('RR01: IME-style insertText then immediate mode switch keeps the input', async ({
    page,
  }) => {
    await page.goto('/');
    await page.evaluate(() => {
      void (
        window as unknown as { __mivark: { openText: (n: string, t: string) => string } }
      ).__mivark.openText('ime.md', '# 你好\n\n正文。\n');
    });
    const pm = page.locator('.ProseMirror');
    await expect(pm).toBeVisible({ timeout: 15000 });
    await page.waitForTimeout(800);
    await page.getByText('正文。', { exact: true }).click();
    // insertText models a composition commit (compositionend): one atomic
    // text insertion without per-key transactions.
    await page.keyboard.insertText('输入');
    await page.getByTestId('mode-source').click();
    await expect(page.locator('.cm-content')).toContainText('输入', { timeout: 10000 });
  });

  test('RR02: source-mode revert to the ORIGINAL text must not revive stale WYSIWYG content', async ({
    page,
  }) => {
    await page.goto('/');
    await page.evaluate(() => {
      void (
        window as unknown as { __mivark: { openText: (n: string, t: string) => string } }
      ).__mivark.openText('revive.md', '# Hello\n\nOriginal.\n');
    });
    const pm = page.locator('.ProseMirror');
    await expect(pm).toBeVisible({ timeout: 15000 });
    await page.waitForTimeout(800);

    // WYSIWYG edit → B.
    await page.getByText('Original.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.type('CHANGED');
    await page.waitForTimeout(700); // let B settle into the store
    let canonical = await page.evaluate(
      () =>
        (
          window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
        ).__mivark.docState().canonicalText,
    );
    expect(canonical).toContain('CHANGED');

    // Source mode: revert the buffer to the exact ORIGINAL text A.
    await page.getByTestId('mode-source').click();
    const cm = page.locator('.cm-content');
    await expect(cm).toContainText('CHANGED', { timeout: 10000 });
    const mod = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? 'Meta' : 'Control'));
    await cm.click();
    await page.keyboard.press(`${mod}+a`);
    await page.keyboard.type('# Hello\n\nOriginal.\n');
    // The source editor syncs debounced: poll until the revert landed.
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
            ).__mivark.docState().canonicalText,
        ),
      )
      .toBe('# Hello\n\nOriginal.\n');

    // Back to WYSIWYG: the stash holding B must NOT resume against A.
    await page.getByTestId('mode-wysiwyg').click();
    await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('.ProseMirror')).toContainText('Original.');
    await expect(page.locator('.ProseMirror')).not.toContainText('CHANGED');
    canonical = await page.evaluate(
      () =>
        (
          window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
        ).__mivark.docState().canonicalText,
    );
    expect(canonical).not.toContain('CHANGED');

    // And typing after the fresh mount edits the REAL (reverted) content.
    await page.getByText('Original.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await page.waitForTimeout(700);
    canonical = await page.evaluate(
      () =>
        (
          window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
        ).__mivark.docState().canonicalText,
    );
    expect(canonical).toContain('Original.!');
    expect(canonical).not.toContain('CHANGED');
  });

  // ---------- Fourth-round review regressions (F01/F04) ----------

  test('F01: delete-all in WYSIWYG saves an empty file, never the old body', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => {
      void (
        window as unknown as { __mivark: { openPaths: (p: string[]) => Promise<void> } }
      ).__mivark.openPaths(['/docs/a.md']);
    });
    await page.getByTestId('mode-wysiwyg').click();
    const pm = page.locator('.ProseMirror');
    await expect(pm).toBeVisible({ timeout: 15000 });
    await page.waitForTimeout(800); // init quiet period
    const mod = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? 'Meta' : 'Control'));
    // Select ALL and delete: serialization succeeds to '' (F01).
    await page.getByText('Alpha.', { exact: true }).click();
    await page.keyboard.press(`${mod}+a`);
    await page.keyboard.press('Backspace');
    // Immediate mode switch — no debounce wait (the sync tap must flush '').
    await page.getByTestId('mode-source').click();
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (
                window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
              ).__mivark.docState().canonicalText,
          ),
        { timeout: 10000 },
      )
      .toBe('');
    await expect(page.locator('.cm-content')).not.toContainText('Alpha.');
    // Save: the FILE must match canonicalText (empty) — the old bug wrote the
    // pre-edit body back to disk.
    await page.keyboard.press(`${mod}+s`);
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (
                window as unknown as {
                  __MIVARK_MOCK_FILES__: Record<string, { text: string } | undefined>;
                }
              ).__MIVARK_MOCK_FILES__['/docs/a.md']?.text,
          ),
        { timeout: 10000 },
      )
      .toBe('');
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as { __mivark: { docState: () => { dirty: boolean } } }
            ).__mivark.docState().dirty,
        ),
      )
      .toBe(false);
  });

  test('F01: frontmatter doc with body deleted keeps the header verbatim', async ({ page }) => {
    await page.goto('/');
    const header = '---\ntitle: "T"\n---\n';
    await page.evaluate((h) => {
      void (
        window as unknown as { __mivark: { openText: (n: string, t: string) => string } }
      ).__mivark.openText('fm-del.md', `${h}# Body\n\nParagraph.\n`);
    }, header);
    const pm = page.locator('.ProseMirror');
    await expect(pm).toBeVisible({ timeout: 15000 });
    await page.waitForTimeout(800);
    const mod = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? 'Meta' : 'Control'));
    // Frontmatter is outside PM: select-all + delete clears ONLY the body.
    await page.getByText('Paragraph.', { exact: true }).click();
    await page.keyboard.press(`${mod}+a`);
    await page.keyboard.press('Backspace');
    await page.getByTestId('mode-source').click();
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (
                window as unknown as { __mivark: { docState: () => { canonicalText: string } } }
              ).__mivark.docState().canonicalText,
          ),
        { timeout: 10000 },
      )
      .toBe(header);
    await expect(page.locator('.cm-content')).toContainText('title:');
    await expect(page.locator('.cm-content')).not.toContainText('Paragraph.');
  });

  test('F04: stashed WYSIWYG re-resolves images after a cross-directory saveAs', async ({
    page,
  }) => {
    await page.goto('/');
    await page.evaluate(() => {
      void (
        window as unknown as { __mivark: { openPaths: (p: string[]) => Promise<void> } }
      ).__mivark.openPaths(['/docs/img.md']);
    });
    await page.getByTestId('mode-wysiwyg').click();
    const pm = page.locator('.ProseMirror');
    await expect(pm).toBeVisible({ timeout: 15000 });
    const img = pm.locator('img');
    await expect(img).toHaveCount(1, { timeout: 10000 });
    // Initial resolution: first register_asset call → asset-1-… URL.
    await expect(img).toHaveAttribute('src', mdassetUrl, { timeout: 10000 });
    await expect
      .poll(async () => img.evaluate((el) => (el as HTMLImageElement).naturalWidth))
      .toBe(1);
    const firstSrc = await img.getAttribute('src');
    const callsBeforeSaveAs = await page.evaluate(
      () =>
        (window as unknown as { __MIVARK_CALLS__: { register_asset: number } }).__MIVARK_CALLS__
          .register_asset,
    );

    // Stash the WYSIWYG editor (mode switch)…
    await page.getByTestId('mode-source').click();
    await expect(page.locator('.cm-content')).toContainText('![logo](pic.png)', {
      timeout: 10000,
    });
    // …then saveAs into a DIFFERENT directory (mock picker → /tmp/saved/img.md)
    // while the rich editor is unmounted — the root move bumps the revision.
    await page.evaluate(() => {
      void (
        window as unknown as {
          __mivark: { runMenuAction: (a: string) => Promise<void> };
        }
      ).__mivark.runMenuAction('save-as');
    });
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              !!(
                window as unknown as {
                  __MIVARK_MOCK_FILES__: Record<string, { text: string } | undefined>;
                }
              ).__MIVARK_MOCK_FILES__['/tmp/saved/img.md'],
          ),
        { timeout: 10000 },
      )
      .toBe(true);

    // Back to WYSIWYG: the stashed editor resumes and MUST notice the root
    // change — re-register the asset and rewrite src to the NEW asset id.
    await page.getByTestId('mode-wysiwyg').click();
    await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15000 });
    await expect
      .poll(async () => img.getAttribute('src'), { timeout: 10000 })
      .toContain(`asset-${callsBeforeSaveAs + 1}-`); // next register_asset call, not the stale URL
    const secondSrc = await img.getAttribute('src');
    expect(secondSrc).not.toBe(firstSrc);
    await expect
      .poll(async () => img.evaluate((el) => (el as HTMLImageElement).naturalWidth))
      .toBe(1);
    const calls = await page.evaluate(
      () =>
        (window as unknown as { __MIVARK_CALLS__: { register_asset: number } }).__MIVARK_CALLS__,
    );
    expect(calls.register_asset).toBe(callsBeforeSaveAs + 1); // exactly one re-resolution, no spam
    // The serialized document still carries the RELATIVE reference.
    await page.getByTestId('mode-source').click();
    await expect(page.locator('.cm-content')).toContainText('![logo](pic.png)', {
      timeout: 10000,
    });
  });
});
