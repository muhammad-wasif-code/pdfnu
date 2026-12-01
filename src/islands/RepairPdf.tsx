import { useState } from 'preact/hooks';
import Dropzone from '../components/ui/Dropzone';
import ProgressBar from '../components/ui/ProgressBar';
import ResultCard from '../components/ui/ResultCard';
import { ErrorBox, FileRow, PrivacyNote } from '../components/ui/Notice';
import { formatBytes } from '../lib/format';
import { friendlyError, UserError } from '../lib/errors';
import { downloadBlob } from '../lib/download';
import type { RecoverResult } from '../lib/pdfRecover';

type Kind = 'healthy' | 'repaired' | 'partial';
interface Result { kind: Kind; bytes: Uint8Array; pages: number; expected: number | null; damaged: number[]; method: string; issues: string[]; }
interface Failure { issues: string[]; objects: number; }

/**
 * How many pages pdf.js can open and parse, and how many of those actually draw something (a blank page is not a
 * recovered page). Damaged input is expected here, so this never throws (except for passwords).
 */
async function probe(bytes: Uint8Array): Promise<{ pages: number; total: number; withContent: number }> {
  const { openPdf, loadPdfJs } = await import('../lib/pdfjs');
  const { OPS } = await loadPdfJs();
  const structural = new Set<number>([OPS.save, OPS.restore, OPS.transform, OPS.dependency, OPS.setGState]);
  let doc: any;
  try { doc = await openPdf(bytes.slice()); } catch (e: any) {
    if (e?.name === 'PasswordException') throw new UserError('This PDF needs a password to open. Unlock it first with Unlock PDF (you need its password).', 'encrypted');
    return { pages: 0, total: 0, withContent: 0 };
  }
  let ok = 0, withContent = 0;
  for (let n = 1; n <= doc.numPages; n++) {
    try {
      const p = await doc.getPage(n);
      const ops = await p.getOperatorList();
      ok++;
      if (ops.fnArray.some((f: number) => !structural.has(f)) || (await p.getAnnotations()).length) withContent++;
      p.cleanup();
    } catch {}
  }
  const total = doc.numPages;
  await doc.destroy();
  return { pages: ok, total, withContent };
}

/** Make sure every other tool (pdf-lib) can open the result too. */
async function loadsInPdfLib(bytes: Uint8Array) {
  try { const { pdfOp } = await import('../lib/pdfWorker'); return (await pdfOp('inspect', [bytes.slice().buffer])).pageCount > 0; } catch { return false; }
}

export default function RepairPdf() {
  const [file, setFile] = useState<File | null>(null);
  const [phase, setPhase] = useState<'edit' | 'working' | 'done' | 'failed'>('edit');
  const [step, setStep] = useState('');
  const [res, setRes] = useState<Result | null>(null);
  const [fail, setFail] = useState<Failure | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (f: File) => {
    setError(null); setFile(f); setFail(null); setPhase('working');
    try {
      setStep('Reading the file…');
      let input: Uint8Array;
      try { input = new Uint8Array(await f.arrayBuffer()); } catch { throw new UserError(`“${f.name}” is too large for your device’s memory.`, 'memory'); }
      // Only reject what is clearly not a PDF. Broken structure is what this tool is for, so nothing has to parse here.
      const { sniffPdf } = await import('../lib/pdfRecover');
      const kind = sniffPdf(input);
      if (kind === 'empty') throw new UserError(`“${f.name}” is empty (0 bytes). Download or export it again.`, 'corrupt');
      if (kind === 'not-pdf') throw new UserError(`“${f.name}” isn’t a PDF: it contains no PDF data at all, so there is nothing to repair.`, 'type');

      setStep('Checking which pages open…');
      const before = await probe(input);

      // 1. Byte-level recovery: rebuild xref, trailer, EOF and page tree from the objects themselves
      setStep('Scanning the file and rebuilding its structure…');
      const { pdfOp } = await import('../lib/pdfWorker');
      let rec: RecoverResult | null = null;
      try { rec = await pdfOp('recover', [input.slice().buffer]); } catch (e) { console.error(e); }
      const expected = rec?.pagesExpected ?? (before.total || null);
      type Cand = { bytes: Uint8Array; pages: number; method: string; engine: boolean };
      const cands: Cand[] = [];
      if (rec?.status === 'ok' && rec.bytes) {
        setStep('Checking the repaired file…');
        const v = await probe(rec.bytes);
        if (v.withContent > 0 && (await loadsInPdfLib(rec.bytes))) cands.push({ bytes: rec.bytes, pages: v.pages, method: 'Rebuilt the file structure from the objects still in the file (content copied losslessly)', engine: true });
      }

      // 2. Ghostscript as a second opinion when pages are still missing (also handles protected files that open without a password)
      const best0 = cands[0];
      const worthGs = rec?.status !== 'none' || (rec?.objectsFound ?? 0) > 0;
      if (worthGs && (!best0 || (expected !== null && best0.pages < expected) || rec?.status === 'encrypted')) {
        setStep('Trying deep recovery with Ghostscript…');
        try {
          const { runGhostscriptArgs, repairArgs } = await import('../lib/ghostscript');
          const out = await runGhostscriptArgs(input, repairArgs());
          const v = await probe(out);
          // Ghostscript writes a blank page even when it found nothing, so require real content
          if (v.withContent > 0 && (await loadsInPdfLib(out))) cands.push({ bytes: out, pages: v.pages, method: 'Recovered pages by re-reading the file with Ghostscript', engine: false });
        } catch (e) { console.warn('Ghostscript recovery failed', e); }
      }

      const best = cands.sort((a, b) => b.pages - a.pages || Number(b.engine) - Number(a.engine))[0];
      if (!best) {
        setFail({ issues: rec?.issues ?? [], objects: rec?.objectsFound ?? 0 });
        setPhase('failed');
        return;
      }
      const damaged = best.engine ? rec!.damagedPages : [];
      const exp = expected !== null ? Math.max(expected, best.pages) : null;
      const k: Kind = (exp !== null && best.pages < exp) || damaged.length ? 'partial'
        : rec?.healthy && before.pages === best.pages ? 'healthy' : 'repaired';
      setRes({ kind: k, bytes: best.bytes, pages: best.pages, expected: exp, damaged, method: best.method, issues: rec?.issues ?? [] });
      setPhase('done');
    } catch (e) { setError(friendlyError(e).message); setPhase('edit'); }
  };

  const reset = () => { setFile(null); setRes(null); setFail(null); setPhase('edit'); setError(null); };

  if (phase === 'done' && res && file) {
    const title = res.kind === 'healthy' ? 'No damage found: PDF rebuilt' : res.kind === 'partial' ? 'PDF partly recovered' : 'PDF repaired';
    const pagesStat = res.expected !== null && res.expected !== res.pages ? `${res.pages} of ${res.expected}` : String(res.pages);
    const warnings: string[] = [];
    if (res.expected !== null && res.pages < res.expected) warnings.push(`${res.expected - res.pages} page${res.expected - res.pages > 1 ? 's are' : ' is'} missing from the file and couldn’t be recovered. The original file is probably cut off: download it again if you can.`);
    if (res.damaged.length) warnings.push(`Page${res.damaged.length > 1 ? 's' : ''} ${res.damaged.join(', ')} ${res.damaged.length > 1 ? 'were' : 'was'} damaged: whatever could still be read was kept, but some content may be missing.`);
    const highlight = res.kind === 'healthy'
      ? 'Your PDF already opened fine. We rewrote its structure cleanly anyway.'
      : `${res.method}. Open it to check every page looks right.`;
    return (
      <div class="card p-4 sm:p-6">
        <ResultCard title={title} stats={[['Pages recovered', pagesStat], ['Before', formatBytes(file.size)], ['After', formatBytes(res.bytes.length)]]}
          highlight={highlight} warnings={warnings}
          onDownload={() => downloadBlob(res.bytes, file.name.replace(/(\.pdf)?$/i, '.pdf'))} downloadLabel={`Download ${file.name.length > 30 ? 'repaired PDF' : file.name}`} onReset={reset} resetLabel="Repair another PDF">
          {res.issues.length > 0 && res.kind !== 'healthy' && (
            <div class="mt-3 text-sm text-emerald-900 dark:text-emerald-100">
              <p class="font-semibold">What was wrong and fixed</p>
              <ul class="mt-1 list-disc space-y-0.5 pl-5">{res.issues.filter((i) => !/pages? could not be found/.test(i)).map((i) => <li key={i}>{i}</li>)}</ul>
            </div>
          )}
        </ResultCard>
      </div>
    );
  }

  if (phase === 'failed' && file && fail) {
    return (
      <div class="card space-y-4 p-4 sm:p-6">
        <FileRow name={file.name} size={formatBytes(file.size)} />
        <div role="alert" class="rounded-card border border-red-200 bg-red-50 p-4 text-sm text-red-900 dark:border-red-400/20 dark:bg-red-400/10 dark:text-red-200">
          <p class="font-semibold">This PDF can’t be recovered</p>
          <p class="mt-1">
            {fail.objects > 0
              ? `We found ${fail.objects} piece${fail.objects > 1 ? 's' : ''} of PDF data, but none of the pages survived. The part of the file holding the pages is missing or overwritten.`
              : 'The file starts like a PDF, but none of its contents survived.'}{' '}
            If you have the original (an email attachment, a website, the program that made it), download or export it again.
          </p>
          {fail.issues.length > 0 && <ul class="mt-2 list-disc space-y-0.5 pl-5">{fail.issues.map((i) => <li key={i}>{i}</li>)}</ul>}
        </div>
        <button type="button" class="btn-secondary min-h-12 w-full" onClick={reset}>Try another file</button>
        <PrivacyNote />
      </div>
    );
  }

  return (
    <div class="card space-y-5 p-4 sm:p-6">
      {!file || phase === 'edit' ? <Dropzone accept="application/pdf,.pdf" title="Drag & drop the damaged PDF" buttonLabel="Select PDF" hint="For PDFs that won’t open, show errors or have missing pages" onFiles={(f) => run(f[0])} />
        : <FileRow name={file.name} size={formatBytes(file.size)} />}
      {error && <ErrorBox>{error}</ErrorBox>}
      {phase === 'working' && <ProgressBar label={step || 'Working…'} value={null} detail="Repair runs on your device. Large files can take a minute." />}
      <PrivacyNote />
    </div>
  );
}
