import { useState } from 'preact/hooks';
import Dropzone from '../components/ui/Dropzone';
import ProgressBar from '../components/ui/ProgressBar';
import ResultCard from '../components/ui/ResultCard';
import OptionChips from '../components/ui/OptionChips';
import { ErrorBox, FileRow, PrivacyNote } from '../components/ui/Notice';
import { formatBytes, stripExt } from '../lib/format';
import { friendlyError } from '../lib/errors';
import { downloadBlob } from '../lib/download';
import type { OcrLang } from '../lib/ocr';
import type { Block } from '../lib/markdown';
import type { DocxBlock } from '../lib/docxWrite';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const OCR_DPI = 250;
const LANGS: { value: OcrLang; label: string }[] = [
  { value: 'eng', label: 'English' }, { value: 'urd', label: 'اردو Urdu' }, { value: 'hin', label: 'हिन्दी Hindi' },
];

/** OCR text of one page → paragraphs (Tesseract separates paragraphs with blank lines). */
function ocrBlocks(text: string): Block[] {
  return text.split(/\n\s*\n/).map((p) => p.replace(/\s*\n\s*/g, ' ').trim()).filter(Boolean).map((t) => ({ type: 'p', text: t }));
}

/** Pictures of page areas (top-down page points), drawn by pdf.js at about 220 dpi. */
async function cropAreas(page: any, areas: [number, number, number, number][], maxPixels: number) {
  const base = page.getViewport({ scale: 1 });
  let scale = 220 / 72;
  if (base.width * base.height * scale * scale > maxPixels) scale = Math.sqrt(maxPixels / (base.width * base.height));
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(vp.width)); canvas.height = Math.max(1, Math.floor(vp.height));
  const ctx = canvas.getContext('2d', { alpha: false })!;
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  try { await page.render({ canvasContext: ctx, viewport: vp, canvas } as any).promise; } catch { canvas.width = canvas.height = 0; return areas.map((bbox) => ({ bbox, img: null })); }
  const out = [];
  for (const bbox of areas) {
    const x = Math.floor(bbox[0] * scale), y = Math.floor(bbox[1] * scale);
    const w = Math.max(1, Math.ceil((bbox[2] - bbox[0]) * scale)), h = Math.max(1, Math.ceil((bbox[3] - bbox[1]) * scale));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d')!.drawImage(canvas, x, y, w, h, 0, 0, w, h);
    const blob: Blob | null = await new Promise((res) => c.toBlob(res, 'image/png'));
    out.push({ bbox, img: blob ? { bytes: new Uint8Array(await blob.arrayBuffer()), ext: 'png' as const } : null });
    c.width = c.height = 0;
  }
  canvas.width = canvas.height = 0;
  return out;
}

export default function PdfToWord() {
  const [file, setFile] = useState<File | null>(null);
  const [lang, setLang] = useState<OcrLang>('eng');
  const [phase, setPhase] = useState<'edit' | 'working' | 'done' | 'empty'>('edit');
  const [progress, setProgress] = useState({ label: '', value: 0 });
  const [out, setOut] = useState<{ blob: Blob; pages: number; headings: number; ocr: boolean; tables?: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const build = async (blocks: DocxBlock[], pages: number, size: { w: number; h: number }, ocr: boolean) => {
    const { blocksToDocx } = await import('../lib/docxWrite');
    setProgress({ label: 'Building Word file…', value: 0.97 });
    const bytes = await blocksToDocx(blocks, { pageWidth: size.w, pageHeight: size.h, pageBreaks: true, title: stripExt(file!.name) });
    setOut({ blob: new Blob([bytes as BlobPart], { type: DOCX }), pages, headings: blocks.filter((b) => b.type === 'h').length, ocr });
    setPhase('done');
  };

  /**
   * The Word file follows the PDF's layout with normal Word parts only: paragraphs with the PDF's
   * indents, spacing and tab stops, real tables for boxes and grids, inline pictures. Nothing is
   * pinned to a position (no frames or floating shapes), so the file stays small and scrolls smoothly.
   */
  const convert = async () => {
    if (!file) return;
    setError(null); setPhase('working');
    try {
      const [{ readPdf }, { openPdf, loadPdfJs, MAX_CANVAS_PIXELS }, { pageLayout, dropHiddenGlyphs }, { layoutsToFlowDocx, artRegions }, { imageBytes }] = await Promise.all([
        import('../lib/pdfFile'), import('../lib/pdfjs'), import('../lib/pdfExact'), import('../lib/flowDocx'), import('../lib/pdfImage')
      ]);
      const pdfjs = await loadPdfJs();
      const pdf = await readPdf(file);
      const doc = await openPdf(pdf.bytes.slice());
      try {
        const layouts: import('../lib/pdfExact').PageLayout[] = [];
        const pictures = new Map<object, { bytes: Uint8Array; ext: 'png' | 'jpeg' }>();
        let glyphs = 0;
        for (let n = 1; n <= doc.numPages; n++) {
          setProgress({ label: `Reading page ${n} of ${doc.numPages}…`, value: (n / doc.numPages) * 0.85 });
          const page = await doc.getPage(n);
          const vp = page.getViewport({ scale: 1 });
          let ol: any = { fnArray: [], argsArray: [] };
          try { ol = await page.getOperatorList(); } catch { /* an unreadable page stays blank */ }
          const L = pageLayout(ol, pdfjs.OPS as any, vp, (name) => page.commonObjs.get(name));
          dropHiddenGlyphs(L);
          // charts, logos and diagrams go into Word as pictures of exactly that area
          const areas = artRegions(L);
          if (areas.length) L.art = await cropAreas(page, areas, MAX_CANVAS_PIXELS);
          glyphs += L.glyphs.length;
          // pictures are read now, while the page's objects are still loaded
          for (const im of L.images) {
            let obj: any = im.inline;
            if (!obj && im.id) {
              const store = im.id.startsWith('g_') ? page.commonObjs : page.objs;
              obj = await new Promise<any>((res) => { try { store.get(im.id!, res); } catch { res(null); } });
            }
            const bytes = obj ? await imageBytes(obj) : null;
            if (bytes) pictures.set(im, { bytes, ext: bytes[0] === 0x89 ? 'png' : 'jpeg' });
          }
          layouts.push(L);
          page.cleanup();
        }
        if (!glyphs && !pictures.size) { setPhase('empty'); return; } // a scan with no pictures: offer OCR
        setProgress({ label: 'Building Word file…', value: 0.9 });
        const { bytes, report } = await layoutsToFlowDocx(layouts, async (_p, im) => pictures.get(im) ?? null, { title: stripExt(file.name) },
          (n, of) => setProgress({ label: `Building page ${n} of ${of}…`, value: 0.9 + (n / of) * 0.08 }));
        setOut({ blob: new Blob([bytes as BlobPart], { type: DOCX }), pages: doc.numPages, headings: 0, ocr: false, tables: report.tables });
        setPhase('done');
      } finally { await doc.destroy(); }
    } catch (e) { setError(friendlyError(e).message); setPhase('edit'); }
  };

  /** Scanned PDF: recognise the text first (English, Urdu or Hindi). */
  const convertOcr = async () => {
    if (!file) return;
    setError(null); setPhase('working');
    let ocr: Awaited<ReturnType<typeof import('../lib/ocr').createOcr>> | null = null;
    try {
      const [{ readPdf }, { openPdf }, { renderPage }, { createOcr }] = await Promise.all([import('../lib/pdfFile'), import('../lib/pdfjs'), import('../lib/render'), import('../lib/ocr')]);
      setProgress({ label: 'Loading text recognition (first time only, a few MB)…', value: 0 });
      let stage = '';
      ocr = await createOcr(lang, (status, p) => {
        if (/loading|initializ/i.test(status)) setProgress({ label: 'Loading text recognition (first time only, a few MB)…', value: p });
        else if (/recogniz/i.test(status)) setProgress({ label: stage, value: p });
      });
      const pdf = await readPdf(file);
      const doc = await openPdf(pdf.bytes.slice());
      try {
        const vp = (await doc.getPage(1)).getViewport({ scale: 1 });
        const blocks: Block[] = [];
        for (let n = 1; n <= doc.numPages; n++) {
          stage = `Reading page ${n} of ${doc.numPages}…`;
          setProgress({ label: stage, value: 0 });
          const c = await renderPage(doc, n, OCR_DPI);
          const r = await ocr.recognize(c);
          c.width = c.height = 0;
          if (n > 1) blocks.push({ type: 'page' });
          blocks.push(...ocrBlocks(r.text));
        }
        if (!blocks.some((b) => b.type !== 'page')) { setError('No text could be recognised. Check the language, or try a sharper scan.'); setPhase('empty'); return; }
        await build(blocks, doc.numPages, { w: vp.width, h: vp.height }, true);
      } finally { await doc.destroy(); }
    } catch (e) { setError(friendlyError(e).message); setPhase('empty'); }
    finally { await ocr?.terminate(); }
  };

  const reset = () => { setFile(null); setOut(null); setPhase('edit'); setError(null); };

  if (phase === 'done' && out && file) {
    return (
      <div class="card p-4 sm:p-6">
        <ResultCard title="Your Word document is ready!" stats={[['Pages', String(out.pages)], out.tables != null ? ['Tables', String(out.tables)] : [out.ocr ? 'Source' : 'Headings', out.ocr ? 'OCR' : String(out.headings)], ['Size', formatBytes(out.blob.size)]]}
          highlight={out.tables != null
            ? 'Laid out like the PDF with normal Word paragraphs and tables, so you can click anywhere to edit and type into the boxes, and it scrolls smoothly.'
            : out.ocr ? 'The text was recognised from the scan, so check names and numbers before you use it.' : 'Text, headings, bold and italic are fully editable. Open the file in Word, Google Docs, Pages or LibreOffice.'}
          onDownload={() => downloadBlob(out.blob, `${stripExt(file.name)}.docx`, DOCX)} downloadLabel="Download .docx" onReset={reset} resetLabel="Convert another PDF" />
      </div>
    );
  }

  return (
    <div class="card space-y-5 p-4 sm:p-6">
      {!file ? <Dropzone accept="application/pdf,.pdf" title="Drag & drop your PDF here" buttonLabel="Select PDF" onFiles={(f) => { setError(null); setFile(f[0]); }} />
        : <FileRow name={file.name} size={formatBytes(file.size)} onRemove={phase === 'working' ? undefined : reset} />}
      {error && <ErrorBox onRetry={reset}>{error}</ErrorBox>}
      {file && phase === 'empty' && (
        <div class="space-y-4">
          <p class="rounded-control border border-amber-200 bg-amber-50 p-3 text-sm leading-6 text-amber-900 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-100">
            This PDF has no text layer. It’s probably a scan or photo. PDFSherpa can read the text with OCR first. Choose the language of the document.
          </p>
          <OptionChips<OcrLang> label="Language of the text" value={lang} onChange={(v) => v && setLang(v)} options={LANGS} />
          <button type="button" class="btn-primary min-h-12 w-full text-[15px]" onClick={convertOcr}>Recognise text and convert</button>
        </div>
      )}
      {file && (phase === 'edit' || phase === 'working') && (
        <>
          <p class="rounded-control bg-surface p-3 text-xs leading-5 text-muted dark:bg-white/5 dark:text-gray-400">
            Same pages, headings, boxes, tables and pictures as the PDF, built from normal Word paragraphs and tables, so every word and box is editable in Word, Google Docs, Pages or LibreOffice.
          </p>
          {phase === 'working' ? <ProgressBar label={progress.label || 'Reading PDF…'} value={progress.value} />
            : <button type="button" class="btn-primary min-h-12 w-full text-[15px]" onClick={convert}>Convert to Word</button>}
        </>
      )}
      <PrivacyNote />
    </div>
  );
}
