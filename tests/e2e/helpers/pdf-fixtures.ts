export function asciiPdf(objects: string[]): string {
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const size = objects.length + 1;
  return `${pdf}xref\n0 ${size}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

const toUnicode = [
  '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
  '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
  '/CMapName /Test-Identity-UCS def /CMapType 2 def',
  '1 begincodespacerange <0000> <FFFF> endcodespacerange',
  '4 beginbfchar <4E2D> <4E2D> <6587> <6587> <67E5> <67E5> <627E> <627E> endbfchar',
  'endcmap CMapName currentdict /CMap defineresource pop end end',
].join('\n');

function stream(content: string): string {
  return '<< /Length ' + content.length + ' >>\nstream\n' + content + 'endstream';
}

export function textPdf({
  pageCount = 2,
  scan = false,
  rotate = false,
  outline = false,
} = {}): string {
  const outlineRoot = 7 + 2 * pageCount;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R' + (outline ? ` /Outlines ${outlineRoot} 0 R` : '') + ' >>',
    '<< /Type /Pages /Kids [' +
      Array.from({ length: pageCount }, (_, index) => 7 + 2 * index + ' 0 R').join(' ') +
      '] /Count ' +
      pageCount +
      ' >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [5 0 R] /ToUnicode 6 0 R >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 >>',
    stream(toUnicode + '\n'),
  ];
  for (let page = 1; page <= pageCount; page++) {
    const content = scan
      ? 'q 200 0 0 300 50 150 cm BI /W 2 /H 2 /BPC 8 /CS /G /F /AHx ID 7f007fff> EI Q\n'
      : [
          'BT /F1 18 Tf 32 550 Td (Common page ' + page + ') Tj',
          '0 -40 Td (Separate) Tj 78 0 Td (runs) Tj',
          pageCount === 2 || page === pageCount ? '/F2 18 Tf -78 -40 Td <4E2D658767E5627E> Tj' : '',
          'ET BT /F1 18 Tf 32 40 Td (Bottom marker) Tj ET\n',
        ].join('\n');
    const rotation = rotate ? '/Rotate 90 ' : '';
    objects.push(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 600] ' +
        rotation +
        '/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ' +
        (objects.length + 2) +
        ' 0 R >>',
      stream(content),
    );
  }
  if (outline) {
    objects.push(
      `<< /Type /Outlines /First ${outlineRoot + 1} 0 R /Last ${outlineRoot + pageCount} 0 R /Count ${pageCount} >>`,
    );
    for (let index = 0; index < pageCount; index++) {
      const prev = index > 0 ? ` /Prev ${outlineRoot + index} 0 R` : '';
      const next = index < pageCount - 1 ? ` /Next ${outlineRoot + index + 2} 0 R` : '';
      objects.push(
        `<< /Title (Section ${index + 1}) /Parent ${outlineRoot} 0 R /Dest [${7 + 2 * index} 0 R /Fit]${prev}${next} >>`,
      );
    }
  }
  return asciiPdf(objects);
}
