/** Build a minimal, valid .docx (Office Open XML) from structural blocks. jszip is lazy-loaded. */
import type { Block } from './markdown';
import type { GridTable, GCell } from './pdfGrid';

/** A reconstructed ruled table (from pdfGrid) placed between paragraphs. */
export type TableBlock = { type: 'table' } & GridTable;
export type DocxBlock = Block | TableBlock;

export interface DocxOptions {
  /** Page size in PDF points (1/72 in). Defaults to A4. */
  pageWidth?: number;
  pageHeight?: number;
  /** Start a new Word page wherever the PDF had one. */
  pageBreaks?: boolean;
  title?: string;
}

// Characters that are not allowed in XML 1.0 (control chars, lone surrogates, U+FFFE/FFFF).
const BAD_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

export const xmlEscape = (s: string) =>
  s.replace(BAD_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const run = (text: string, rtl: boolean, b = false, i = false) => {
  const pr = (b ? '<w:b/><w:bCs/>' : '') + (i ? '<w:i/><w:iCs/>' : '') + (rtl ? '<w:rtl/>' : '');
  return `<w:r>${pr ? `<w:rPr>${pr}</w:rPr>` : ''}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r>`;
};

function paragraph(b: Exclude<Block, { type: 'page' }>, pageBreakBefore: boolean): string {
  const rtl = RTL.test(b.text);
  const props: string[] = [];
  if (b.type === 'h') props.push(`<w:pStyle w:val="Heading${b.level}"/>`);
  if (b.type === 'li') {
    props.push('<w:pStyle w:val="ListParagraph"/>');
    if (b.marker === null) props.push('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>');
    else props.push('<w:ind w:left="720" w:hanging="360"/>');
  }
  if (pageBreakBefore) props.push('<w:pageBreakBefore/>');
  if (rtl) props.push('<w:bidi/>');
  if ('center' in b && b.center) props.push('<w:jc w:val="center"/>');
  const marker = b.type === 'li' && b.marker !== null ? run(b.marker, rtl) + '<w:r><w:tab/></w:r>' : '';
  const styled = 'runs' in b && b.runs?.length ? b.runs : null;
  const runs = marker + (styled
    ? styled.map((r) => run(r.text, rtl, r.b && b.type !== 'h', r.i)).join('')
    : b.text.split('\t').map((t, i) => (i ? '<w:r><w:tab/></w:r>' : '') + (t ? run(t, rtl) : '')).join(''));
  return `<w:p>${props.length ? `<w:pPr>${props.join('')}</w:pPr>` : ''}${runs}</w:p>`;
}

const pt2tw = (p: number) => Math.max(1, Math.round(p * 20));

/** One reconstructed table → a Word <w:tbl>. Borders, column spans, row spans and shading are kept. */
function tableXml(t: TableBlock, pageBreakBefore: boolean): string {
  const C = t.colW.length, R = t.rowH.length;
  let colW = t.colW.slice();
  // Right-to-left: mirror the columns and swap left/right borders.
  let cells = t.cells;
  if (t.rtl) {
    colW = colW.slice().reverse();
    cells = t.cells.map((c) => ({ ...c, c: C - c.c - c.cs, border: { ...c.border, l: c.border.r, r: c.border.l } }));
  }
  const totalTw = colW.reduce((s, w) => s + pt2tw(w), 0);
  // owner[r][c] = index into cells for the cell covering that base slot
  const owner: number[][] = Array.from({ length: R }, () => new Array(C).fill(-1));
  cells.forEach((cell, i) => { for (let r = 0; r < cell.rs; r++) for (let c = 0; c < cell.cs; c++) { const rr = cell.r + r, cc = cell.c + c; if (owner[rr]?.[cc] !== undefined) owner[rr][cc] = i; } });

  // Borders are drawn at table level (every cell edge), which renders in Word and every viewer;
  // merged cells (gridSpan / vMerge) automatically hide their own internal lines, so the boxes match.
  const side = (name: string) => `<w:${name} w:val="single" w:sz="4" w:space="0" w:color="auto"/>`;
  const tblBorders = `<w:tblBorders>${side('top')}${side('left')}${side('bottom')}${side('right')}${side('insideH')}${side('insideV')}</w:tblBorders>`;

  const cellPara = (cell: GCell): string => {
    const jc = cell.align === 'center' ? '<w:jc w:val="center"/>' : cell.align === 'right' ? '<w:jc w:val="right"/>' : '';
    const sz = Math.max(11, Math.min(32, Math.round(cell.size * 1.9)));
    const mkRun = (text: string, b: boolean, i: boolean) =>
      `<w:r><w:rPr>${b ? '<w:b/><w:bCs/>' : ''}${i ? '<w:i/><w:iCs/>' : ''}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r>`;
    const runs = cell.runs?.length ? cell.runs.map((r) => mkRun(r.text, r.b, r.i)).join('') : cell.text ? mkRun(cell.text, cell.bold, false) : '';
    return `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>${jc}</w:pPr>${runs}</w:p>`;
  };

  const rows: string[] = [];
  for (let r = 0; r < R; r++) {
    const tr: string[] = [];
    let c = 0;
    while (c < C) {
      const oi = owner[r][c];
      if (oi < 0) { // no cell covers this slot (stray geometry): emit a blank 1×1 cell
        tr.push(`<w:tc><w:tcPr><w:tcW w:w="${pt2tw(colW[c])}" w:type="dxa"/></w:tcPr><w:p/></w:tc>`);
        c += 1; continue;
      }
      const cell = cells[oi];
      const widthTw = colW.slice(c, c + cell.cs).reduce((s, w) => s + pt2tw(w), 0);
      const span = cell.cs > 1 ? `<w:gridSpan w:val="${cell.cs}"/>` : '';
      const isStartRow = cell.r === r;
      const vMerge = cell.rs > 1 ? (isStartRow ? '<w:vMerge w:val="restart"/>' : '<w:vMerge w:val="continue"/>') : '';
      const shd = cell.fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${cell.fill}"/>` : '';
      const pr = `<w:tcPr><w:tcW w:w="${widthTw}" w:type="dxa"/>${span}${vMerge}${shd}<w:vAlign w:val="center"/></w:tcPr>`;
      const content = isStartRow ? cellPara(cell) : '<w:p/>';
      tr.push(`<w:tc>${pr}${content}</w:tc>`);
      c += cell.cs;
    }
    rows.push(`<w:tr><w:trPr><w:trHeight w:val="${pt2tw(t.rowH[r])}" w:hRule="atLeast"/></w:trPr>${tr.join('')}</w:tr>`);
  }
  const grid = colW.map((w) => `<w:gridCol w:w="${pt2tw(w)}"/>`).join('');
  const bidi = t.rtl ? '<w:bidiVisual/>' : '';
  const brk = pageBreakBefore ? '<w:p><w:pPr><w:pageBreakBefore/></w:pPr></w:p>' : '';
  return `${brk}<w:tbl><w:tblPr><w:tblW w:w="${totalTw}" w:type="dxa"/><w:tblLayout w:type="fixed"/>${tblBorders}${bidi}<w:tblCellMar><w:top w:w="20" w:type="dxa"/><w:left w:w="48" w:type="dxa"/><w:bottom w:w="20" w:type="dxa"/><w:right w:w="48" w:type="dxa"/></w:tblCellMar><w:tblLook w:val="0000"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${rows.join('')}</w:tbl><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:p>`;
}

export function documentXml(blocks: DocxBlock[], opts: DocxOptions = {}): string {
  const w = Math.round((opts.pageWidth ?? 595.28) * 20);
  const h = Math.round((opts.pageHeight ?? 841.89) * 20);
  const body: string[] = [];
  let breakNext = false;
  for (const b of blocks) {
    if (b.type === 'page') { if (opts.pageBreaks && body.length) breakNext = true; continue; }
    if (b.type === 'table') { body.push(tableXml(b, breakNext)); breakNext = false; continue; }
    body.push(paragraph(b, breakNext));
    breakNext = false;
  }
  if (!body.length) body.push('<w:p/>');
  const orient = w > h ? ' w:orient="landscape"' : '';
  // Reconstructed forms use almost the whole page, so give them tight margins (like the PDF);
  // ordinary text documents keep a comfortable 0.8" margin.
  const m = blocks.some((b) => b.type === 'table') ? 360 : 1134;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body.join('')}<w:sectPr><w:pgSz w:w="${w}" w:h="${h}"${orient}/><w:pgMar w:top="${m}" w:right="${m}" w:bottom="${m}" w:left="${m}" w:header="283" w:footer="283" w:gutter="0"/></w:sectPr></w:body></w:document>`;
}

const heading = (n: number, size: number, before: number) =>
  `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="${before}" w:after="80"/><w:outlineLvl w:val="${n - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`;

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Arial"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${heading(1, 36, 360)}${heading(2, 30, 280)}${heading(3, 26, 240)}${heading(4, 24, 200)}<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="34"/><w:qFormat/><w:pPr><w:spacing w:after="60"/><w:ind w:left="720"/><w:contextualSpacing/></w:pPr></w:style></w:styles>`;

const NUMBERING = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`;

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`;

const DOC_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/></Relationships>`;

const core = (title: string) => {
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlEscape(title)}</dc:title><dc:creator>PDFSherpa</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`;
};

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export async function blocksToDocx(blocks: DocxBlock[], opts: DocxOptions = {}): Promise<Uint8Array> {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const parts: [string, string][] = [
    ['[Content_Types].xml', CONTENT_TYPES], ['_rels/.rels', ROOT_RELS], ['word/_rels/document.xml.rels', DOC_RELS],
    ['word/document.xml', documentXml(blocks, opts)], ['word/styles.xml', STYLES], ['word/numbering.xml', NUMBERING], ['docProps/core.xml', core(opts.title ?? '')],
  ];
  for (const [name, xml] of parts) zip.file(name, xml, { createFolders: false });
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', mimeType: DOCX_MIME });
}
