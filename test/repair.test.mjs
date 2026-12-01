// Repair PDF: builds differently corrupted PDFs, runs src/lib/pdfRecover.ts on them, and opens every output with
// pdf-lib, pdf.js (text of each page) and Ghostscript (renders every page). Run: node test/repair.test.mjs
import { build } from 'esbuild';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const require = createRequire(import.meta.url);
mkdirSync('test/out/repair', { recursive: true });
await build({ entryPoints: ['src/lib/pdfRecover.ts'], bundle: true, format: 'esm', platform: 'node', outfile: 'test/out/pdfRecover.mjs', logLevel: 'error' });
const { recoverPdf, sniffPdf } = await import('../test/out/pdfRecover.mjs');
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
const { run: gsRun } = require('./gs-gray-try.cjs');
// Ghostscript run that returns what it printed, to compare its complaints with those about an undamaged file
const gsFactory = require('@jspawn/ghostscript-wasm');
const gsWasm = new WebAssembly.Module(readFileSync(require.resolve('@jspawn/ghostscript-wasm/gs.wasm')));
async function gsLog(u8) {
  let log = '';
  const g = await gsFactory({ noInitialRun: true, print: (t) => { log += t + '\n'; }, printErr: (t) => { log += t + '\n'; },
    instantiateWasm: (i, d) => { WebAssembly.instantiate(gsWasm, i).then((x) => d(x, gsWasm)); return {}; } });
  g.FS.writeFile('/in.pdf', u8);
  let c; try { c = g.callMain(['-sDEVICE=nullpage', '-dNOPAUSE', '-dBATCH', '/in.pdf']); } catch { c = -1; }
  const errs = [...log.matchAll(/^\t(.+)$/gm)].map((m) => m[1].trim()).filter((e) => !/circular reference to indirect object/.test(e));
  return { c, errs, repaired: /errors that were repaired/.test(log) && errs.length > 0 };
}

const L = (u8) => Buffer.from(u8).toString('latin1');
const B = (s) => new Uint8Array(Buffer.from(s, 'latin1'));
let n = 0; const ok = (m) => console.log(`✓ ${++n} ${m}`);

/* ---------- source documents ---------- */
async function makeDoc(pages = 6, objectStreams = false) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) {
    const p = doc.addPage([595, 842]);
    p.drawText(`Recovered page ${i} marker PAGE${i}END`, { x: 60, y: 760, size: 20, font });
    for (let l = 0; l < 30; l++) p.drawText(`Line ${l} of page ${i}: the quick brown fox jumps over the lazy dog.`, { x: 60, y: 720 - l * 20, size: 11, font });
    p.drawRectangle({ x: 60, y: 60, width: 200, height: 40, color: rgb(0.2, 0.4, 0.8) });
  }
  return doc.save({ useObjectStreams: objectStreams });
}

/** Hand-written PDF whose page attributes (Resources, MediaBox) are inherited from the Pages node, uncompressed. */
function inheritedDoc() {
  const objs = [];
  const add = (s) => objs.push(s);
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add('<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R] /Count 3 /MediaBox [0 0 400 300] /Resources << /Font << /F1 3 0 R >> >> >>');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (let i = 0; i < 3; i++) {
    add(`<< /Type /Page /Parent 2 0 R /Contents ${5 + i * 2} 0 R >>`);
    const c = `BT /F1 24 Tf 40 150 Td (Inherited PAGE${i + 1}END) Tj ET\n`;
    add(`<< /Length ${c.length} >>\nstream\n${c}endstream`);
  }
  let s = '%PDF-1.4\n'; const off = [];
  objs.forEach((o, i) => { off.push(s.length); s += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = s.length;
  s += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + off.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  s += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return B(s);
}

/* ---------- open the output three ways ---------- */
async function pageTexts(u8) {
  const doc = await pdfjs.getDocument({ data: u8.slice(), verbosity: 0, isEvalSupported: false }).promise;
  const out = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const tc = await (await doc.getPage(i)).getTextContent();
    out.push(tc.items.map((t) => t.str).join(' '));
  }
  await doc.destroy();
  return out;
}
async function verify(u8, name) {
  writeFileSync(`test/out/repair/${name}.pdf`, u8);
  const lib = await PDFDocument.load(u8, { updateMetadata: false }); // strict enough for every other tool
  const texts = await pageTexts(u8);
  assert.equal(lib.getPageCount(), texts.length, `${name}: pdf-lib and pdf.js agree on pages`);
  const g = await gsRun(u8, ['-sDEVICE=ppmraw', '-r20', '-dNOPAUSE', '-dBATCH', '-dQUIET', '-sOutputFile=/out.pdf', '/in.pdf']);
  assert.equal(g.c, 0, `${name}: Ghostscript renders every page without error`);
  // Ghostscript must not find anything to repair in our output ("circular reference" is a GS 9.56 false alarm it raises on untouched pdf-lib files too)
  const g2 = await gsLog(u8);
  assert.equal(g2.c, 0, `${name}: Ghostscript exit code`);
  assert.deepEqual(g2.errs, [], `${name}: Ghostscript found no structural errors`);
  return texts;
}
const pagesWith = (texts) => texts.map((t) => (/PAGE(\d+)END/.exec(t) || [])[1]).map(Number);

/* ---------- corruptions ---------- */
const good = await makeDoc(6);
const goodOS = await makeDoc(6, true);
const goodS = L(good);
const xrefAt = goodS.lastIndexOf('\nxref') + 1;

const cases = [];
const add = (name, bytes, expect) => cases.push({ name, bytes, expect });

add('healthy', good, { status: 'ok', pages: [1, 2, 3, 4, 5, 6], healthy: true });
add('no-xref-trailer-eof', B(goodS.slice(0, xrefAt)), { status: 'ok', pages: [1, 2, 3, 4, 5, 6], issue: /trailer|startxref|EOF/ });
add('wrong-xref-offsets', B(goodS.slice(0, xrefAt) + goodS.slice(xrefAt).replace(/(\d{10}) (\d{5}) n/g, (m, o, g) => `${String(+o + 37).padStart(10, '0')} ${g} n`)),
  { status: 'ok', pages: [1, 2, 3, 4, 5, 6], issue: /wrong offset/ });
add('bad-startxref', B(goodS.replace(/startxref\s+\d+/, 'startxref\n999999')), { status: 'ok', pages: [1, 2, 3, 4, 5, 6], issue: /cross-reference/ });
add('junk-before-header', B('X-Mail-Attachment: garbage\r\n\r\n' + goodS), { status: 'ok', pages: [1, 2, 3, 4, 5, 6], issue: /junk/ });
add('header-missing', B(goodS.slice(goodS.indexOf('\n', 10) + 1)), { status: 'ok', pages: [1, 2, 3, 4, 5, 6], issue: /header/ });
{ // page tree root destroyed: Pages object body overwritten
  const m = /(\d+) 0 obj\s*<<\s*\/Type \/Pages[\s\S]*?endobj/.exec(goodS);
  const broken = goodS.slice(0, m.index) + `${m[1]} 0 obj\n` + '#'.repeat(m[0].length - m[1].length - 7) + goodS.slice(m.index + m[0].length);
  add('page-tree-destroyed', B(broken), { status: 'ok', pages: [1, 2, 3, 4, 5, 6], issue: /page (tree|list)/ });
}
{ // truncated download: ~60% of the file
  add('truncated-60pct', good.slice(0, Math.floor(good.length * 0.6)), { status: 'ok', partial: true, issue: /EOF/ });
}
{ // garbage in the middle of one page's compressed content stream
  const s = goodS; const i = s.indexOf('stream', s.indexOf('/Filter /FlateDecode', s.length / 2)) + 7;
  const u = B(s); for (let k = 40; k < 240; k++) u[i + k] = (k * 73) & 255;
  add('corrupt-content-stream', u, { status: 'ok', partial: true, issue: /corrupted|cut off/ });
}
{ // object streams + xref stream (PDF 1.5 style), xref stream chopped off
  const s = L(goodOS); const cut = s.lastIndexOf('obj', s.lastIndexOf('/XRef')) - 8;
  add('objstm-xrefstream-lost', goodOS.slice(0, cut), { status: 'ok', pages: [1, 2, 3, 4, 5, 6] });
}
{ // inherited resources + media box, Pages node lost → fonts rebuilt from the document
  const s = L(inheritedDoc());
  add('inherited-attrs-intact', inheritedDoc(), { status: 'ok', pages: [1, 2, 3], healthy: true });
  const lost = s.replace(/2 0 obj\n[\s\S]*?endobj/, '2 0 obj\n(garbage)\nendobj');
  add('inherited-parent-lost', B(lost), { status: 'ok', pages: [1, 2, 3], issue: /fonts\/images list|page (tree|list)/ });
}
{ // streams missing endstream/endobj and a missing /Length
  const s = L(inheritedDoc()).replace(/\/Length \d+ /g, '').replace('endstream\nendobj\n6 0 obj', '\n6 0 obj');
  add('missing-length-and-endstream', B(s), { status: 'ok', pages: [1, 2, 3] });
}
add('existing-broken-fixture', new Uint8Array(readFileSync('test/fixtures/broken.pdf')), { status: 'ok', pages: null, count: 3 });
add('existing-truncated-fixture', new Uint8Array(readFileSync('test/fixtures/truncated.pdf')), { status: 'ok', pages: null, count: 3 });
add('header-and-junk-only', B('%PDF-1.7\n' + 'x'.repeat(3000)), { status: 'none' });
add('first-half-only-no-pages', good.slice(0, 300), { status: 'none' });

for (const c of cases) {
  writeFileSync(`test/out/repair/in-${c.name}.pdf`, c.bytes); // the damaged inputs, for trying them in the browser
  const r = recoverPdf(c.bytes);
  assert.equal(r.status, c.expect.status, `${c.name}: status ${r.status} (${r.issues.join(' | ')})`);
  if (r.status !== 'ok') { ok(`${c.name}: reported unrecoverable (${r.issues.length} issue${r.issues.length === 1 ? '' : 's'} found)`); continue; }
  const texts = await verify(r.bytes, c.name);
  const found = pagesWith(texts);
  if (c.expect.pages) assert.deepEqual(found, c.expect.pages, `${c.name}: page order and text`);
  if (c.expect.count) assert.equal(texts.length, c.expect.count, `${c.name}: page count`);
  if (c.expect.healthy) assert.equal(r.healthy, true, `${c.name}: healthy (${r.issues.join(' | ')})`);
  else assert.equal(r.healthy, false, `${c.name}: damage detected`);
  if (c.expect.issue) assert.ok(r.issues.some((i) => c.expect.issue.test(i)), `${c.name}: issue reported: ${r.issues.join(' | ')}`);
  const partial = (r.pagesExpected !== null && r.pagesRecovered < r.pagesExpected) || r.damagedPages.length > 0;
  if (c.expect.partial !== undefined) assert.equal(partial, c.expect.partial, `${c.name}: partial=${partial}`);
  if (c.expect.partial) assert.ok(texts.length >= 1 && found.some((x) => x > 0), `${c.name}: some readable pages recovered`);
  ok(`${c.name}: ${r.pagesRecovered}${r.pagesExpected !== null ? '/' + r.pagesExpected : ''} pages, readable text on ${found.filter(Boolean).length}, damaged ${JSON.stringify(r.damagedPages)} — ${r.issues.join(' | ') || 'no damage'}`);
}

// sniffing: what gets rejected up front
assert.equal(sniffPdf(good), 'pdf');
assert.equal(sniffPdf(B(goodS.slice(goodS.indexOf('\n', 10) + 1))), 'headerless');
assert.equal(sniffPdf(B('hello, this is a text file renamed to .pdf')), 'not-pdf');
assert.equal(sniffPdf(new Uint8Array(readFileSync('test/fixtures/sample.docx'))), 'not-pdf');
assert.equal(sniffPdf(new Uint8Array(readFileSync('test/fixtures/image.png'))), 'not-pdf');
assert.equal(sniffPdf(new Uint8Array(0)), 'empty');
ok('non-PDFs (renamed text, .docx, .png, empty) are rejected; headerless PDFs are accepted');

// encrypted files are handed back for decryption rather than rewritten
assert.equal(recoverPdf(new Uint8Array(readFileSync('test/fixtures/encrypted.pdf'))).status, 'encrypted');
ok('encrypted input is detected, not rewritten');
