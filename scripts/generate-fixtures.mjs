#!/usr/bin/env node
// Deterministic test-fixture generator (05-QUALITY-AND-TESTS.md section 3).
// Large artifacts are regenerated on demand and gitignored; small ones are stable
// across runs so tests can assert exact bytes.
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mdDir = join(root, 'tests', 'fixtures', 'markdown');
const jsonDir = join(root, 'tests', 'fixtures', 'json');
const imgDir = join(root, 'tests', 'fixtures', 'images');
for (const d of [mdDir, jsonDir, imgDir]) mkdirSync(d, { recursive: true });

const write = (file, content) => writeFileSync(file, content);

// ---------- markdown ----------
write(
  join(mdDir, 'basic.md'),
  `# Basic GFM

A paragraph with **bold**, *italic*, ~~strikethrough~~ and \`inline code\`.

## Task list

- [x] done item
- [ ] open item

## Table

| Column A | Column B |
| -------- | -------- |
| 1        | two      |

> A wise quote.
> Continued.

1. first
2. second

[Example link](https://example.com/docs)

\`\`\`js
console.log('fenced code');
\`\`\`

---

The end.
`,
);

write(
  join(mdDir, 'frontmatter.md'),
  `---
title: "Fixture doc"
tags:
  - alpha
  - beta
count: 3
---

Body starts here after frontmatter.

---

A horizontal rule right after the first paragraph.
`,
);

write(
  join(mdDir, 'raw-html.md'),
  `# Raw HTML fixture

<script>window.__pwned = true;</script>

Inline <b>bold html</b> and an <img src="x" onerror="window.__pwned = true">.

<!-- a comment -->
<div>block html</div>
`,
);

write(
  join(mdDir, 'extensions.md'),
  `# Extensions fixture

import Counter from './counter.jsx'

<Counter value={42} />

Math: $E = mc^2$ and block math:

$$
\\int_0^1 x^2 dx
$$

\`\`\`mermaid
graph TD; A-->B;
\`\`\`

::: note
Unknown directive syntax.
:::

{{unknown_template_syntax}}
`,
);

write(
  join(mdDir, 'unicode.md'),
  `# Unicode 中™文 / 日本語 / Emoji

- 汉字与**粗体中文**、平假名ひらがな、カタカナ。
- Emoji: 🎉 🚀 👨‍👩‍👧‍👦 (ZWJ family), combining: é (e + U+0301: é).
- RTL: السلام عليكم — mixed עברית and English.
- Very long line: ${'lorem ipsum '.repeat(200)}
- Combining marks: á, 课题分解
`,
);

write(join(mdDir, 'crlf.md'), '# CRLF file\r\n\r\nParagraph one.\r\n\r\n- item a\r\n- item b\r\n');
write(join(mdDir, 'bom.md'), '﻿# BOM file\n\nContent after byte order mark.\n');
write(
  join(mdDir, 'mixed-eol.md'),
  '# Mixed EOL\n\nLF line.\r\nCRLF line.\nAnother LF.\r\nLast CRLF.\r\n',
);
write(
  join(mdDir, 'relative-images.md'),
  `# Relative images

Valid: ![ok](./assets/ok.png)

Traversal: ![bad](../../secret.png)

Absolute escape: ![bad2](/etc/passwd.png)

Remote: ![remote](https://example.com/cat.png)

Protocol: ![proto](javascript:alert(1))
`,
);
write(join(mdDir, 'empty.md'), '');

// huge markdown files: deterministic repeated content, gitignored
const hugeUnit = [
  '# Section',
  '',
  'Some paragraph with **bold** and a [link](https://example.com).',
  '',
  '- list item',
  '- another item',
  '',
  '```js',
  "console.log('block');",
  '```',
  '',
].join('\n');
const mkHuge = (mb) => {
  const target = Math.round(mb * 1024 * 1024);
  let out = `# Huge ${mb}MiB\n\n`;
  while (out.length < target) out += hugeUnit;
  return out.slice(0, target);
};
write(join(mdDir, 'huge-1mb.md'), mkHuge(1));
write(join(mdDir, 'huge-5mb.md'), mkHuge(5));
write(join(mdDir, 'huge-10mb.md'), mkHuge(10));

// ---------- json ----------
write(
  join(jsonDir, 'basic.json'),
  JSON.stringify(
    {
      string: 'héllo 世界',
      number: 3.25,
      negative: -12,
      boolTrue: true,
      nothing: null,
      object: { nested: { deep: 'value' } },
      array: [1, 'two', { three: 3 }, [4, 5]],
      unicode: '🎉',
    },
    null,
    2,
  ) + '\n',
);

write(
  join(jsonDir, 'duplicate-key.json'),
  '{"key":"first","nested":{"dup":1,"dup":2},"key":"last"}',
);

write(
  join(jsonDir, 'zero.json'),
  '{"zero":0,"negZero":-0,"emptyObject":{},"emptyArray":[],"emptyString":"","false":false}',
);

write(join(jsonDir, 'invalid.json'), '{"a": 1, "b": [2, 3, }, "c": tru}');

write(join(jsonDir, 'deep.json'), JSON.stringify(buildDeep(150)));
function buildDeep(n) {
  let node = { leaf: true };
  for (let i = 0; i < n; i++) node = { [`level_${n - i}`]: node };
  return node;
}

// 100000-element array (about 700KB) — committed? too big for comfort; deterministic, gitignored
const largeArray = JSON.stringify({
  items: Array.from({ length: 100000 }, (_, i) => ({ id: i, name: `item-${i}` })),
});
write(join(jsonDir, 'large-array.json'), largeArray);

// >32MiB oversize, gitignored
let oversize = '{"rows":[';
{
  let i = 0;
  while (oversize.length < 33 * 1024 * 1024) {
    oversize += `${i ? ',' : ''}{"i":${i},"pad":"${'x'.repeat(64)}"}`;
    i++;
  }
  oversize += ']}';
}
write(join(jsonDir, 'oversize.json'), oversize);

// ---------- images ----------
// 1x1 PNG (transparent), known-good bytes
write(
  join(imgDir, 'sample.png'),
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
);
// 1x1 white JPEG, known-good bytes
write(
  join(imgDir, 'sample.jpg'),
  Buffer.from(
    '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==',
    'base64',
  ),
);
// 1x1 lossy WebP, known-good bytes
write(
  join(imgDir, 'sample.webp'),
  Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=', 'base64'),
);
// 1x1 transparent GIF87a, known-good bytes
write(
  join(imgDir, 'sample.gif'),
  Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
);

// BMP generated from scratch: 2x2 red/green pixels
function makeBmp(width, height) {
  const rowSize = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowSize * height;
  const fileSize = 54 + pixelBytes;
  const buf = Buffer.alloc(fileSize, 0);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(pixelBytes, 34);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = 54 + y * rowSize + x * 3;
      buf.writeUInt8((x + y) % 2 ? 255 : 0, off); // B
      buf.writeUInt8(y % 2 ? 128 : 0, off + 1); // G
      buf.writeUInt8(x % 2 ? 128 : 0, off + 2); // R
    }
  }
  return buf;
}
write(join(imgDir, 'sample.bmp'), makeBmp(2, 2));

// corrupt header: PNG magic but truncated body
write(
  join(imgDir, 'corrupt.png'),
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(64, 0xaa),
  ]),
);
// fake extension: text bytes named .png
write(join(imgDir, 'fake-ext.png'), Buffer.from('this is definitely not a png image\n', 'utf8'));

// malicious SVG: script + remote reference; must never execute or fetch
write(
  join(imgDir, 'malicious.svg'),
  `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
  <script type="text/javascript">window.__svgPwned = true;</script>
  <rect width="64" height="64" fill="navy"/>
  <circle cx="32" cy="32" r="20" fill="gold"/>
  <image href="https://example.com/track.png" width="1" height="1"/>
  <a href="https://example.com"><text x="4" y="60" fill="white" font-size="8">evil</text></a>
</svg>
`,
);
// benign SVG for normal rendering
write(
  join(imgDir, 'benign.svg'),
  `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">
  <rect width="48" height="48" fill="#204060"/>
  <polygon points="24,8 40,40 8,40" fill="#ffd040"/>
</svg>
`,
);

// large image on demand only (>50MiB BMP), gitignored
if (process.argv.includes('--large')) {
  write(join(imgDir, 'huge-60mb.bmp'), makeBmp(5000, 4200)); // ~63MB
}

// .gitignore for generated big fixtures
const giPath = join(root, 'tests', 'fixtures', '.gitignore');
if (!existsSync(giPath)) {
  write(
    giPath,
    '# generated bulk fixtures (deterministic; regenerate with npm run fixtures:generate)\nhuge-*.md\noversize.json\nhuge-*.bmp\n',
  );
}

console.log('fixtures generated under', join(root, 'tests', 'fixtures'));
