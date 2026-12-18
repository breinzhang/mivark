import { expect, test } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

/**
 * TODO 00-06 spike: markdown → Milkdown → markdown in a Playwright browser.
 * For each fixture we record:
 *   - whether the mounted round-trip check passed (ADR-0002: the round-trip
 *     is the verdict; there is no text pre-scan any more)
 *   - Milkdown's initial serialization for allowed docs
 *   - whether any markdown-sourced script executed (must always be false)
 * Results are attached to the Playwright report.
 */

const FIXTURES: Array<{ name: string; text: string }> = [
  {
    name: 'basic',
    text: '# Title\n\nParagraph with **bold**, *italic* and `code`.\n\n- one\n- two\n\n> quote\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n- [x] done\n- [ ] todo\n\n[link](https://example.com)\n\n```js\nconsole.log(1);\n```\n\n---\n',
  },
  { name: 'frontmatter', text: '---\ntitle: "T"\ncount: 3\n---\n\n# Body here\n\nText.\n' },
  { name: 'raw-html', text: '# H\n\n<script>alert(1)</script>\n\nInline <b>bold</b>.\n' },
  {
    name: 'extensions',
    text: '# E\n\nimport X from "mod"\n\n<X value={1} />\n\n::: note\nfolded\n:::\n\n$$\nE=mc^2\n$$\n\n```mermaid\ngraph TD; A-->B;\n```\n',
  },
  {
    name: 'rich-syntax',
    text: '# R\n\n```math\na^2 + b^2 = c^2\n```\n\n```mdx\nimport W from "./w"\n\n<W />\n```\n\n```jsx\nconst G = () => <span>hi</span>;\n```\n\n```tsx\ntype P = { n: string };\n```\n\n```text\n::: fenced directive\n\n{{tpl}}\n```\n\n::: direct\ndirective\n:::\n\n{{template}}\n\nInline math $a^2$ plus <em>raw</em> markup.\n',
  },
  // ```latex fences are rewritten to $$…$$ by the Latex feature serializer →
  // structural diff → denied (documented ADR-0002 limitation).
  { name: 'latex-fence', text: '# L\n\n```latex\n\\int_0^1 x dx\n```\n' },
  // code fence meta (info string beyond the language) is not stored by the
  // code block schema → structural diff → denied (documented ADR-0002 limitation).
  { name: 'meta-code', text: '# M\n\n```js title="config"\nconst a = 1;\n```\n' },
  {
    name: 'unicode',
    text: '# 中文标题\n\n汉字与**粗体**、日本語ひらがな、emoji 🎉、RTL السلام عليكم。\n\n- 中文列表\n- ひらがな\n',
  },
  {
    name: 'tasklist-table',
    text: '| A | B |\n| --- | --- |\n| 1 | 2 |\n\n- [ ] open\n- [x] closed\n\n~~strike~~ text with an autolink: https://example.com\n',
  },
  {
    name: 'nested-quotes',
    text: '> outer\n> > inner\n> > - list in quote\n\n1. one\n2. two\n   - nested\n',
  },
  {
    name: 'list-followed-by-paren-marker',
    text: '- 1) first\n- 2) second\n\n1. 1) nested ordered\n\n- item\n\n1)\n\n- [ ] 1) task item\n',
  },
  { name: 'empty', text: '' },
];

test('milkdown round-trip spike over fixtures', async ({ page }, testInfo) => {
  await installMockIpc(page, { files: {} });
  await page.goto('/');

  const results: Array<Record<string, unknown>> = [];
  for (const fixture of FIXTURES) {
    await page.evaluate((f) => {
      const hook = (
        window as unknown as { __mivark?: { openText: (n: string, t: string) => string } }
      ).__mivark;
      if (!hook) throw new Error('dev hook missing');
      return hook.openText(f.name, f.text);
    }, fixture);

    const state = await page
      .waitForFunction(
        () => {
          const hook = (
            window as unknown as {
              __mivark?: {
                docState: (i?: number) => {
                  id: string;
                  mode: string;
                  guardBanner: string | null;
                  richEligibility: { allowed: boolean; reasons: string[] };
                  canonicalText: string;
                } | null;
              };
            }
          ).__mivark;
          const s = hook?.docState();
          return s && s.guardBanner !== undefined && s.richEligibility !== undefined ? s : null;
        },
        undefined,
        { timeout: 20000 },
      )
      .then(
        (h) =>
          h.jsonValue() as Promise<{
            id: string;
            mode: string;
            guardBanner: string | null;
            richEligibility: { allowed: boolean; reasons: string[] };
            canonicalText: string;
          }>,
      );

    // For allowed docs Milkdown mounted; grab its initial serialization.
    let serialized: string | null = null;
    if (state.richEligibility.allowed && state.mode === 'wysiwyg') {
      try {
        await page.waitForSelector('.ProseMirror', { timeout: 15000 });
        await page.waitForTimeout(800); // quiet period past init suppression
        serialized = await page.evaluate((id) => {
          const hook = (
            window as unknown as { __mivark?: { editorText: (id: string) => string | null } }
          ).__mivark;
          return hook?.editorText(id) ?? null;
        }, state.id);
      } catch {
        serialized = null; // mount failed; recorded as diagnostic
      }
    }

    // script-sourced markdown must never execute (02 safety invariant)
    const pwned = await page.evaluate(() =>
      Boolean((window as unknown as { __pwned?: boolean }).__pwned),
    );

    results.push({
      fixture: fixture.name,
      original: fixture.text,
      guardAllowed: state.richEligibility.allowed,
      guardReasons: state.richEligibility.reasons,
      finalMode: state.mode,
      guardBanner: state.guardBanner,
      dirtyOnOpen: undefined,
      serialized,
      pwned,
    });
  }

  await testInfo.attach('milkdown-roundtrip.json', {
    body: JSON.stringify(results, null, 2),
    contentType: 'application/json',
  });

  // basic GFM must survive cleanly
  const basic = results.find((r) => r.fixture === 'basic');
  expect(basic?.guardAllowed).toBe(true);
  expect(basic?.finalMode).toBe('wysiwyg');
  expect(typeof basic?.serialized).toBe('string');
  // raw html / extensions / rich syntax round-trip losslessly (ADR-0002)
  const rawHtml = results.find((r) => r.fixture === 'raw-html');
  expect(rawHtml?.guardAllowed).toBe(true);
  expect(rawHtml?.finalMode).toBe('wysiwyg');
  expect(typeof rawHtml?.serialized).toBe('string');
  expect(rawHtml?.serialized).toContain('<script>alert(1)</script>');
  const ext = results.find((r) => r.fixture === 'extensions');
  expect(ext?.guardAllowed).toBe(true);
  expect(ext?.finalMode).toBe('wysiwyg');
  expect(ext?.serialized).toContain('```mermaid');
  expect(ext?.serialized).toContain('$$');
  const rich = results.find((r) => r.fixture === 'rich-syntax');
  expect(rich?.guardAllowed).toBe(true);
  expect(rich?.finalMode).toBe('wysiwyg');
  expect(rich?.serialized).toContain('```mdx');
  expect(rich?.serialized).toContain('```tsx');
  expect(rich?.serialized).toContain('::: direct');
  // latex fence / code meta are mangled by Milkdown → still denied
  const latexFence = results.find((r) => r.fixture === 'latex-fence');
  expect(latexFence?.guardAllowed).toBe(false);
  expect(latexFence?.finalMode).toBe('source');
  const metaCode = results.find((r) => r.fixture === 'meta-code');
  expect(metaCode?.guardAllowed).toBe(false);
  // markdown-sourced script must never have executed anywhere
  for (const r of results) expect(r.pwned).toBe(false);
  // frontmatter allowed; the header must round-trip byte-identically
  const fm = results.find((r) => r.fixture === 'frontmatter');
  expect(fm?.guardAllowed).toBe(true);
  const fmSerialized = String(fm?.serialized ?? '');
  expect(fmSerialized.startsWith('---\ntitle: "T"\ncount: 3\n---\n')).toBe(true);
  expect(fmSerialized).toContain('# Body here');
  const listParen = results.find((r) => r.fixture === 'list-followed-by-paren-marker');
  expect(listParen?.guardAllowed).toBe(true);
  expect(listParen?.finalMode).toBe('wysiwyg');
  expect(listParen?.guardBanner).toBeNull();
});
