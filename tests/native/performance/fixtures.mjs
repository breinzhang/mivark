import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { argv, stdout, versions } from 'node:process';

const [directory] = argv.slice(2);
if (!directory) throw new Error('Usage: node fixtures.mjs DIRECTORY');
mkdirSync(directory, { recursive: true });

const KiB = 1024;
const MiB = KiB * KiB;
const fixtures = [];

function write(name, content, details) {
  const bytes = Buffer.from(content);
  writeFileSync(join(directory, name), bytes);
  fixtures.push({
    name,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    ...details,
  });
}

function markdown(name, size, lines) {
  const prefix = '# Benchmark\n\n';
  const unit = 'Bench paragraph with **bold**, *italic*, and `inline code`. ';
  const contentBytes = size - prefix.length - lines * 2;
  const lineBytes = Math.floor(contentBytes / lines);
  const remainder = contentBytes % lines;
  const body = Array.from({ length: lines }, (_, index) => {
    const length = lineBytes + Number(index < remainder);
    const line = unit.repeat(Math.floor(length / unit.length));
    return line + 'x'.repeat(length - line.length) + '\n\n';
  }).join('');
  write(name, prefix + body, { nonemptyLines: lines + 1 });
}

markdown('small.md', 100 * KiB, 160);
markdown('near.md', MiB, 1200);
markdown('dense.md', MiB, 4200);

const records = 100_000;
const rows = Array.from({ length: records }, (_, id) => {
  return `{"id":${id},"enabled":${id % 2 === 0},"text":"${'x'.repeat(38)}"}`;
});
const header = '{"items":[\n';
const joinedRows = rows.join(',\n');
const tail = '\n],"padding":""}\n';
const padding = 'x'.repeat(8 * MiB - header.length - joinedRows.length - tail.length);
write('worker.json', header + joinedRows + `\n],"padding":"${padding}"}\n`, { records });

const pages = 180;
const objects = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  `<< /Type /Pages /Count ${pages} /Kids [${Array.from(
    { length: pages },
    (_, i) => `${4 + 2 * i} 0 R`,
  ).join(' ')}] >>`,
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
];
for (let i = 0; i < pages; i++) {
  const color = i % 2 ? '0.21 0.36 0.70' : '0.70 0.36 0.21';
  const stream =
    `${color} rg 0 0 612 792 re f\n` +
    `1 1 1 rg BT /F1 28 Tf 50 710 Td (Mivark PDF benchmark page ${i + 1}) Tj ET\n` +
    Array.from({ length: 60 }, (_, line) => {
      return `1 1 1 rg 50 ${650 - 10 * line} ${150 + ((i * 13 + line * 23) % 390)} 2 re f\n`;
    }).join('');
  objects.push(
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`,
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  );
}
let pdf = '%PDF-1.4\n';
const xref = ['0000000000 65535 f \n'];
objects.forEach((object, i) => {
  xref.push(`${String(pdf.length).padStart(10, '0')} 00000 n \n`);
  pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
});
const offset = pdf.length;
pdf += `xref\n0 ${xref.length}\n${xref.join('')}trailer\n<< /Size ${xref.length} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`;
write('scroll.pdf', pdf, { pages, contents: 'text and 60 vector lines per page' });

// 1600×1200 24-bit uncompressed BMP for repeat-open memory testing.
const width = 1600;
const height = 1200;
const bitmap = Buffer.alloc(54 + width * height * 3, 0x58);
bitmap.fill(0, 0, 54);
bitmap.write('BM');
bitmap.writeUInt32LE(bitmap.length, 2);
bitmap.writeUInt32LE(54, 10);
bitmap.writeUInt32LE(40, 14);
bitmap.writeUInt32LE(width, 18);
bitmap.writeUInt32LE(height, 22);
bitmap.writeUInt16LE(1, 26);
bitmap.writeUInt16LE(24, 28);
write('repeat.bmp', bitmap, { width, height });
stdout.write(JSON.stringify({ node: versions.node, fixtures }, null, 2) + '\n');
