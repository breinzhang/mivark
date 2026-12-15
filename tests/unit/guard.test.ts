import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MAX_RICH_NONEMPTY_LINES,
  assessRichEditEligibility,
  parseToAst,
  splitFrontmatter,
  structuralEqual,
} from '../../src/features/markdown/guard';

const md = (name: string) =>
  readFileSync(join(__dirname, '../fixtures/markdown', name), 'utf8').replace(/\r\n/g, '\n');

describe('splitFrontmatter', () => {
  it('splits a leading YAML block and preserves its bytes', () => {
    const full = md('frontmatter.md');
    const { headerRaw, body } = splitFrontmatter(full);
    expect(headerRaw.startsWith('---\ntitle: "Fixture doc"')).toBe(true);
    expect(headerRaw.endsWith('---\n')).toBe(true);
    expect(body.startsWith('\nBody starts here')).toBe(true);
  });

  it('keeps files that merely start with a horizontal rule in the body', () => {
    const full = '---\nnot closed';
    const { headerRaw, body } = splitFrontmatter(full);
    expect(headerRaw).toBe('');
    expect(body).toBe(full);
  });

  it('stops empty frontmatter at the first closing delimiter even when a horizontal rule follows', () => {
    const full = '---\r\n---\r\n\r\n# Heading\r\n\r\n---\r\n';
    const { headerRaw, body } = splitFrontmatter(full);
    expect(headerRaw).toBe('---\r\n---\r\n');
    expect(body).toBe('\r\n# Heading\r\n\r\n---\r\n');
  });

  it('returns body unchanged when there is no frontmatter', () => {
    expect(splitFrontmatter('# hi').body).toBe('# hi');
  });
});

describe('assessRichEditEligibility (pre-mount, ADR-0002: verdict via round-trip)', () => {
  it('allows raw html for the inert passthrough representation', () => {
    const text = md('raw-html.md');
    const guard = assessRichEditEligibility(text);
    expect(guard.allowed).toBe(true);
    expect(guard.markdownBody).toBe(text); // body untouched
  });

  it('allows extensions syntax (math/mermaid/directives/templates/JSX)', () => {
    const guard = assessRichEditEligibility(md('extensions.md'));
    expect(guard.allowed).toBe(true);
  });

  it('allows trigger syntax inside fenced code blocks (old pre-scan false positives)', () => {
    const guard = assessRichEditEligibility(md('rich-syntax.md'));
    expect(guard.allowed).toBe(true);
  });

  it('still denies oversized files', () => {
    const guard = assessRichEditEligibility('a'.repeat(1024 * 1024 + 1));
    expect(guard.allowed).toBe(false);
    expect(guard.reasons[0]?.key).toBe('richGuardSize');
  });
});

describe('assessRichEditEligibility (round-trip comparison)', () => {
  it('basic.md is eligible with clean round-trip', () => {
    const text = md('basic.md');
    const quick = assessRichEditEligibility(text);
    expect(quick.allowed).toBe(true);
    const check = assessRichEditEligibility(text, { serializedBody: quick.markdownBody });
    expect(check.semanticEquivalent).toBe(true);
  });

  it('frontmatter is separated so WYSIWYG can edit the body', () => {
    const text = md('frontmatter.md');
    const guard = assessRichEditEligibility(text);
    expect(guard.headerRaw.length).toBeGreaterThan(0);
    expect(guard.allowed).toBe(true);
  });

  it('raw html round-trips when serialization keeps the markup verbatim', () => {
    const text = md('raw-html.md');
    const guard = assessRichEditEligibility(text, {
      serializedBody: assessRichEditEligibility(text).markdownBody,
    });
    expect(guard.semanticEquivalent).toBe(true);
  });

  it('underline <u> tags round-trip cleanly when preserved', () => {
    const text = 'Text with <u>underlined</u> and <u>**bold**</u> words.\n';
    const guard = assessRichEditEligibility(text, { serializedBody: text });
    expect(guard.allowed).toBe(true);
    expect(guard.semanticEquivalent).toBe(true);
  });

  it('detects changed raw html via structural comparison', () => {
    const text = md('raw-html.md');
    const damaged = text.replace('block html', 'block html!');
    const guard = assessRichEditEligibility(text, {
      serializedBody: assessRichEditEligibility(damaged).markdownBody,
    });
    expect(guard.semanticEquivalent).toBe(false);
    expect(guard.allowed).toBe(false);
  });

  it('detects dropped code fence meta (info string) as serialization damage', () => {
    const original = '# T\n\n```js title="config"\nconst a = 1;\n```\n';
    const serialized = '# T\n\n```js\nconst a = 1;\n```\n';
    const guard = assessRichEditEligibility(original, { serializedBody: serialized });
    expect(guard.semanticEquivalent).toBe(false);
    expect(guard.allowed).toBe(false);
  });

  it('detects serialization damage via structural comparison', () => {
    const original = '# Title\n\nParagraph with **bold** text.\n';
    const damaged = '# Title\n\nParagraph with bold text.\n';
    const guard = assessRichEditEligibility(original, { serializedBody: damaged });
    expect(guard.semanticEquivalent).toBe(false);
    expect(guard.allowed).toBe(false);
  });

  it('ignores insignificant whitespace differences', () => {
    const original = '- a\n- b\n';
    const serialized = '-   a\n-   b\n'; // different spacing, same AST
    const guard = assessRichEditEligibility(original, { serializedBody: serialized });
    expect(guard.semanticEquivalent).toBe(true);
  });

  it('requires multi-level Windows backslash links to keep their resolved target on round-trip', () => {
    const original = '[L](..\\..\\shared\\intro.md#sec)\n\nSecond paragraph.\n';
    const preserved = '[L](../../shared/intro.md#sec)\n\nSecond paragraph.\n';
    const corrupted = '[L](....\\shared\\intro.md#sec)\n\nSecond paragraph.\n';

    expect(
      assessRichEditEligibility(original, { serializedBody: preserved }).semanticEquivalent,
    ).toBe(true);
    const denied = assessRichEditEligibility(original, { serializedBody: corrupted });
    expect(denied.semanticEquivalent).toBe(false);
    expect(denied.allowed).toBe(false);
  });

  it('normalizes UNC links consistently on round-trip and still denies corrupted extra backslashes', () => {
    const original = '[Doc](\\\\server\\share\\readme.md#top)\n';
    const normalized = '[Doc](file://server/share/readme.md#top)\n';
    const corrupted = '[Doc](\\\\\\server\\share\\readme.md#top)\n';

    expect(
      assessRichEditEligibility(original, { serializedBody: normalized }).semanticEquivalent,
    ).toBe(true);
    const denied = assessRichEditEligibility(original, { serializedBody: corrupted });
    expect(denied.semanticEquivalent).toBe(false);
    expect(denied.allowed).toBe(false);
  });
});

describe('structuralEqual', () => {
  it('treats identical structure as equal', () => {
    expect(structuralEqual(parseToAst('# a\n'), parseToAst('# a\n'))).toBeNull();
  });

  it('reports heading level changes', () => {
    const diff = structuralEqual(parseToAst('# a\n'), parseToAst('## a\n'));
    expect(diff).toContain('depth');
  });

  it('reports link target changes', () => {
    const diff = structuralEqual(
      parseToAst('[x](https://a.com)\n'),
      parseToAst('[x](https://b.com)\n'),
    );
    expect(diff).toContain('url');
  });

  it('compares raw html values exactly, ignoring only trailing newlines', () => {
    expect(structuralEqual(parseToAst('<div>x</div>\n'), parseToAst('<div>x</div>\n'))).toBeNull();
    expect(
      structuralEqual(parseToAst('<div>x</div>\n'), parseToAst('<div>x</div>\n\n')),
    ).toBeNull();
    const diff = structuralEqual(parseToAst('<div>x</div>\n'), parseToAst('<div>y</div>\n'));
    expect(diff).toContain('value');
  });
});

describe('ragged table preservation (manual B02)', () => {
  it('accepts rectangular empty padding without discarding extra cells', () => {
    const input = '| A | B |\n| - | - |\n| one | two | extra |\n| short |\n';
    const output = '| A | B | |\n| - | - | - |\n| one | two | extra |\n| short | | |\n';
    expect(assessRichEditEligibility(input, { serializedBody: output }).allowed).toBe(true);
    expect(
      assessRichEditEligibility(input, { serializedBody: output.replace('extra', '') }).allowed,
    ).toBe(false);
    expect(
      assessRichEditEligibility(input, {
        serializedBody: output.replace('| - | - | - |', '| - | - | :- |'),
      }).allowed,
    ).toBe(false);
  });
});

it('enforces the 1 MiB limit in UTF-8 bytes for CJK and emoji', () => {
  expect(assessRichEditEligibility('中'.repeat(350000)).allowed).toBe(false);
  expect(assessRichEditEligibility('😀'.repeat(270000)).allowed).toBe(false);
  expect(assessRichEditEligibility('a'.repeat(1024 * 1024)).allowed).toBe(true);
});

describe('rich structural resource budget', () => {
  it('allows the boundary but denies one additional nonempty body line', () => {
    const boundary = 'line\n'.repeat(MAX_RICH_NONEMPTY_LINES);
    expect(assessRichEditEligibility(boundary).allowed).toBe(true);
    const over = boundary + 'last';
    const guard = assessRichEditEligibility(over);
    expect(guard.allowed).toBe(false);
    expect(guard.reasons).toContainEqual({
      key: 'richGuardComplexity',
      params: { limit: MAX_RICH_NONEMPTY_LINES },
    });
    expect(guard.markdownBody).toBe(over);
  });
  it('does not count blank lines or frontmatter as rendered body structure', () => {
    const full =
      '---\n' +
      'key: value\n'.repeat(MAX_RICH_NONEMPTY_LINES + 1) +
      '---\n' +
      ' \t\r\n'.repeat(MAX_RICH_NONEMPTY_LINES + 1) +
      '# Body';
    expect(assessRichEditEligibility(full).allowed).toBe(true);
  });
  it('keeps the byte threshold for sparse text and counts CRLF without normalizing it', () => {
    expect(assessRichEditEligibility('x'.repeat(1024 * 1024)).allowed).toBe(true);
    const full = 'x\r\n'.repeat(MAX_RICH_NONEMPTY_LINES + 1);
    const guard = assessRichEditEligibility(full);
    expect(guard.allowed).toBe(false);
    expect(guard.markdownBody).toBe(full);
  });
});
