import zlib from 'node:zlib';

// ============================================================================
// Lightweight Legacy OpenXML (.docx & .xlsx) Helpers (Retained for compat tests)
// New code should use apps/server/src/office-engine.ts instead.
// ============================================================================

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries: Array<{ name: string; content: string | Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const compressed = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function renderDocxInlineRuns(
  text: string,
  opts: { font?: string; sizeHalfPt?: number; bold?: boolean; color?: string } = {}
): string {
  const font = opts.font || '仿宋';
  const sz = opts.sizeHalfPt ?? 22;
  const baseBold = Boolean(opts.bold);
  const colorXml = opts.color ? `<w:color w:val="${opts.color}"/>` : '';
  const raw = String(text ?? '');
  if (!raw) return '';

  const tokenRe = /\*\*(.+?)\*\*|`([^`]+)`/g;
  const runs: string[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  const pushRun = (chunk: string, isBold: boolean, isCode = false) => {
    if (!chunk) return;
    const rFont = isCode ? 'Consolas' : font;
    const boldXml = isBold ? '<w:b/>' : '';
    const shadeXml = isCode ? '<w:shd w:val="clear" w:color="auto" w:fill="F2EFE9"/>' : '';
    runs.push(
      `<w:r><w:rPr>${boldXml}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/><w:rFonts w:ascii="${rFont}" w:hAnsi="${rFont}" w:eastAsia="${font}"/>${colorXml}${shadeXml}</w:rPr><w:t xml:space="preserve">${escapeXml(chunk)}</w:t></w:r>`
    );
  };

  while ((match = tokenRe.exec(raw)) !== null) {
    if (match.index > cursor) {
      pushRun(raw.slice(cursor, match.index), baseBold, false);
    }
    if (match[1] !== undefined) {
      pushRun(match[1], true, false);
    } else if (match[2] !== undefined) {
      pushRun(match[2], baseBold, true);
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < raw.length) {
    pushRun(raw.slice(cursor), baseBold, false);
  }
  return runs.join('');
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim();
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let buf = '';
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (ch === '\\' && stripped[i + 1] === '|') {
      buf += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  return /^\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?$/.test(trimmed);
}

function buildDocxTableXml(headers: string[], rows: string[][]): string {
  const colCount = Math.max(1, headers.length, ...rows.map((r) => r.length));
  const printableWidthDxa = 9026;
  const colWidthDxa = Math.max(600, Math.floor(printableWidthDxa / colCount));
  const gridXml = Array.from({ length: colCount }, () => `<w:gridCol w:w="${colWidthDxa}"/>`).join('');

  const buildCell = (cellText: string, isHeader: boolean, isZebra: boolean): string => {
    const fill = isHeader ? 'F2EFE9' : isZebra ? 'FAF9F6' : '';
    const shdXml = fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : '';
    const runs = renderDocxInlineRuns(cellText, {
      font: isHeader ? '微软雅黑' : '仿宋',
      sizeHalfPt: 20,
      bold: isHeader
    });
    const jcXml = isHeader ? '<w:jc w:val="center"/>' : '';
    return `<w:tc><w:tcPr><w:tcW w:w="${colWidthDxa}" w:type="dxa"/>${shdXml}<w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr>${jcXml}<w:spacing w:before="40" w:after="40" w:line="260" w:lineRule="auto"/></w:pPr>${runs}</w:p></w:tc>`;
  };

  const normalizeRow = (r: string[]): string[] =>
    Array.from({ length: colCount }, (_, idx) => (r[idx] ?? '').replace(/<br\s*\/?>/gi, ' / '));

  const headerCellsXml = normalizeRow(headers)
    .map((c) => buildCell(c, true, false))
    .join('');
  const headerTrXml = `<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>${headerCellsXml}</w:tr>`;
  const bodyTrsXml = rows
    .map((row, rIdx) => {
      const cellsXml = normalizeRow(row)
        .map((c) => buildCell(c, false, rIdx % 2 === 1))
        .join('');
      return `<w:tr><w:trPr><w:cantSplit/></w:trPr>${cellsXml}</w:tr>`;
    })
    .join('');

  return `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblLayout w:type="autofit"/><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="BFBAB0"/><w:left w:val="single" w:sz="4" w:space="0" w:color="BFBAB0"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="BFBAB0"/><w:right w:val="single" w:sz="4" w:space="0" w:color="BFBAB0"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="D8D3C9"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="D8D3C9"/></w:tblBorders><w:tblCellMar><w:top w:w="70" w:type="dxa"/><w:left w:w="110" w:type="dxa"/><w:bottom w:w="70" w:type="dxa"/><w:right w:w="110" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${gridXml}</w:tblGrid>${headerTrXml}${bodyTrsXml}</w:tbl><w:p><w:pPr><w:spacing w:after="60"/></w:pPr></w:p>`;
}

export function buildDocxBuffer(title: string, markdownBody: string): Buffer {
  const lines = markdownBody.replace(/\r\n/g, '\n').split('\n');
  const blocks: string[] = [];

  if (title.trim()) {
    blocks.push(
      `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="240"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="36"/><w:szCs w:val="36"/><w:rFonts w:ascii="微软雅黑" w:hAnsi="微软雅黑" w:eastAsia="微软雅黑"/></w:rPr><w:t>${escapeXml(title.trim())}</w:t></w:r></w:p>`
    );
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trimEnd();
    const trimmed = line.trim();
    if (!trimmed) {
      blocks.push('<w:p><w:pPr><w:spacing w:after="40"/></w:pPr></w:p>');
      continue;
    }

    if (trimmed.includes('|') && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1]!)) {
      const headers = splitMarkdownTableRow(trimmed);
      if (headers.length >= 2) {
        const tableRows: string[][] = [];
        let j = i + 2;
        while (j < lines.length) {
          const rowLine = lines[j]!.trim();
          if (!rowLine || !rowLine.includes('|') || /^#{1,6}\s+/.test(rowLine)) break;
          if (isMarkdownTableSeparator(rowLine)) {
            j += 1;
            continue;
          }
          tableRows.push(splitMarkdownTableRow(rowLine));
          j += 1;
        }
        blocks.push(buildDocxTableXml(headers, tableRows));
        i = j - 1;
        continue;
      }
    }

    if (/^([-*_]){3,}$/.test(trimmed)) {
      blocks.push(
        '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="D0CBBF"/></w:pBdr><w:spacing w:before="80" w:after="120"/></w:pPr></w:p>'
      );
      continue;
    }

    const hMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      const level = hMatch[1]!.length;
      const sz = level === 1 ? 30 : level === 2 ? 26 : level === 3 ? 24 : 22;
      const before = level === 1 ? 220 : level === 2 ? 180 : 140;
      const runs = renderDocxInlineRuns(hMatch[2]!.trim(), {
        font: '微软雅黑',
        sizeHalfPt: sz,
        bold: true
      });
      blocks.push(
        `<w:p><w:pPr><w:keepNext/><w:spacing w:before="${before}" w:after="100"/></w:pPr>${runs}</w:p>`
      );
      continue;
    }

    const quoteMatch = /^>\s?(.*)$/.exec(trimmed);
    if (quoteMatch) {
      const runs = renderDocxInlineRuns(quoteMatch[1]!.trim(), {
        font: '仿宋',
        sizeHalfPt: 21,
        color: '4A4A4A'
      });
      blocks.push(
        `<w:p><w:pPr><w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="C5BFA8"/></w:pBdr><w:ind w:left="280"/><w:spacing w:line="300" w:lineRule="auto" w:after="80"/></w:pPr>${runs}</w:p>`
      );
      continue;
    }

    const bulletMatch = /^[-*•]\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      const runs = renderDocxInlineRuns(`• ${bulletMatch[1]!.trim()}`, {
        font: '仿宋',
        sizeHalfPt: 22
      });
      blocks.push(
        `<w:p><w:pPr><w:ind w:left="420" w:hanging="200"/><w:spacing w:line="320" w:lineRule="auto" w:after="60"/></w:pPr>${runs}</w:p>`
      );
      continue;
    }

    const numMatch = /^(\d+[.、)])\s+(.+)$/.exec(trimmed);
    if (numMatch) {
      const runs = renderDocxInlineRuns(`${numMatch[1]} ${numMatch[2]!.trim()}`, {
        font: '仿宋',
        sizeHalfPt: 22
      });
      blocks.push(
        `<w:p><w:pPr><w:ind w:left="460" w:hanging="260"/><w:spacing w:line="320" w:lineRule="auto" w:after="60"/></w:pPr>${runs}</w:p>`
      );
      continue;
    }

    const runs = renderDocxInlineRuns(line, { font: '仿宋', sizeHalfPt: 22 });
    blocks.push(
      `<w:p><w:pPr><w:spacing w:line="320" w:lineRule="auto" w:after="80"/></w:pPr>${runs}</w:p>`
    );
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${blocks.join('\n    ')}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  return buildZipBuffer([
    { name: '[Content_Types].xml', content: contentTypes },
    { name: '_rels/.rels', content: rootRels },
    { name: 'word/document.xml', content: documentXml }
  ]);
}

function colIndexToLetter(idx: number): string {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function buildXlsxBuffer(sheetName: string, headers: string[], rows: Array<Array<string | number>>): Buffer {
  const safeSheet = (sheetName || 'Sheet1').replace(/[\\/?*[\]:]/g, '').slice(0, 28) || 'Sheet1';
  const allRows: Array<Array<string | number>> = [headers, ...rows];

  const rowXmls = allRows.map((cells, rIdx) => {
    const rNum = rIdx + 1;
    const cellXmls = cells.map((val, cIdx) => {
      const ref = `${colIndexToLetter(cIdx)}${rNum}`;
      const numVal = typeof val === 'number' ? val : Number(val);
      if (rIdx > 0 && val !== '' && Number.isFinite(numVal) && /^-?\d+(\.\d+)?$/.test(String(val).trim())) {
        return `<c r="${ref}"><v>${numVal}</v></c>`;
      }
      return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(String(val ?? ''))}</t></is></c>`;
    });
    return `<row r="${rNum}">${cellXmls.join('')}</row>`;
  });

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${rowXmls.join('')}</sheetData>
</worksheet>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="${escapeXml(safeSheet)}" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;

  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`;

  return buildZipBuffer([
    { name: '[Content_Types].xml', content: contentTypes },
    { name: '_rels/.rels', content: rootRels },
    { name: 'xl/workbook.xml', content: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', content: wbRels },
    { name: 'xl/worksheets/sheet1.xml', content: sheetXml }
  ]);
}
