/**
 * Byte-level PDF recovery. Unlike pdf-lib / pdf.js this never needs the file to parse: it scans the raw bytes for
 * `N G obj … endobj` blocks (and objects inside object streams), salvages truncated streams, finds the document
 * catalog and the pages even when the cross-reference table, trailer, `%%EOF` marker or page tree are missing or
 * wrong, and writes a fresh, standards-conforming PDF with a new page tree, xref table and trailer.
 *
 * Content is copied as-is wherever it is intact (lossless). Only streams that are cut off or fail to decompress are
 * re-encoded from the part that could still be read. Runs in the pdf worker (no DOM).
 */
import pako from 'pako';

/* ---------------- Values ---------------- */

export type PdfVal =
  | { t: 'num'; s: string }
  | { t: 'name'; s: string }
  | { t: 'str'; raw: Uint8Array }
  | { t: 'kw'; s: 'true' | 'false' | 'null' }
  | { t: 'ref'; n: number; g: number }
  | { t: 'arr'; a: PdfVal[] }
  | { t: 'dict'; d: Map<string, PdfVal> };

interface Obj {
  n: number; g: number; val: PdfVal; offset: number;
  stream?: Uint8Array;
  /** stream was cut off, failed to decompress, or the object had no proper end */
  damaged?: boolean;
  truncated?: boolean;
  inObjStm?: boolean;
}

const NULL: PdfVal = { t: 'kw', s: 'null' };
const WS = new Uint8Array(256); for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = 1;
const DL = new Uint8Array(256); for (const c of '()<>[]{}/%') DL[c.charCodeAt(0)] = 1;
const enc = (s: string) => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 255; return u; };
const latin1 = (b: Uint8Array, s = 0, e = b.length) => { let o = ''; for (let i = s; i < e; i += 8192) o += String.fromCharCode.apply(null, b.subarray(i, Math.min(e, i + 8192)) as unknown as number[]); return o; };

/** Tolerant tokenizer/parser over a byte range. Never throws; returns null where it can't make sense of the bytes. */
class Parser {
  constructor(public b: Uint8Array, public p: number, public end: number) {}
  ws() {
    const b = this.b;
    for (;;) {
      while (this.p < this.end && WS[b[this.p]]) this.p++;
      if (this.p < this.end && b[this.p] === 37) { while (this.p < this.end && b[this.p] !== 10 && b[this.p] !== 13) this.p++; } else return;
    }
  }
  word(): string { let q = this.p; while (q < this.end && !WS[this.b[q]] && !DL[this.b[q]]) q++; return latin1(this.b, this.p, q); }
  private num(): string | null {
    const w = this.word();
    return /^[+-]?(\d+\.?\d*|\.\d+)$/.test(w) ? w : null;
  }
  value(depth = 0): PdfVal | null {
    this.ws();
    const b = this.b;
    if (this.p >= this.end || depth > 200) return null;
    const c = b[this.p];
    if (c === 47) { // /Name
      this.p++; const w = this.word(); this.p += w.length; return { t: 'name', s: w };
    }
    if (c === 40) { // (literal string)
      let i = this.p + 1, lvl = 1;
      while (i < this.end) {
        const ch = b[i];
        if (ch === 92) i++;
        else if (ch === 40) lvl++;
        else if (ch === 41 && --lvl === 0) break;
        i++;
      }
      if (i >= this.end) { // unterminated: keep what's there and close it
        const raw = new Uint8Array(this.end - this.p + lvl);
        raw.set(b.subarray(this.p, this.end)); raw.fill(41, this.end - this.p);
        this.p = this.end; return { t: 'str', raw };
      }
      const raw = b.slice(this.p, i + 1); this.p = i + 1; return { t: 'str', raw };
    }
    if (c === 60) {
      if (b[this.p + 1] === 60) { // << dict >>
        this.p += 2;
        const d = new Map<string, PdfVal>();
        for (;;) {
          this.ws();
          if (this.p >= this.end) break;
          if (b[this.p] === 62 && b[this.p + 1] === 62) { this.p += 2; break; }
          if (b[this.p] !== 47) {
            const w = this.word();
            if (w === 'endobj' || w === 'stream' || w === 'endstream' || w === 'obj') break;
            const junk = this.value(depth + 1); // skip a stray value
            if (!junk) { if (b[this.p] === 62 || b[this.p] === 93 || b[this.p] === 41) this.p++; else if (w) this.p += w.length; else this.p++; }
            continue;
          }
          this.p++; const key = this.word(); this.p += key.length;
          const v = this.value(depth + 1);
          if (!v) { const w = this.word(); if (w === 'endobj' || w === 'stream' || w === 'endstream' || w === 'obj') break; continue; }
          d.set(key, v);
        }
        return { t: 'dict', d };
      }
      let i = this.p + 1; while (i < this.end && b[i] !== 62) i++;
      const raw = b.slice(this.p, Math.min(i + 1, this.end)); this.p = Math.min(i + 1, this.end);
      if (raw[raw.length - 1] !== 62) { const r2 = new Uint8Array(raw.length + 1); r2.set(raw); r2[raw.length] = 62; return { t: 'str', raw: r2 }; }
      return { t: 'str', raw };
    }
    if (c === 91) { // [ array ]
      this.p++;
      const a: PdfVal[] = [];
      for (;;) {
        this.ws();
        if (this.p >= this.end) break;
        if (b[this.p] === 93) { this.p++; break; }
        const v = this.value(depth + 1);
        if (!v) { const w = this.word(); if (w === 'endobj' || w === 'stream' || w === 'obj') break; this.p += Math.max(1, w.length); continue; }
        a.push(v);
      }
      return { t: 'arr', a };
    }
    const n = this.num();
    if (n !== null) {
      this.p += n.length;
      if (/^\d+$/.test(n)) { // maybe "n g R"
        const save = this.p;
        this.ws();
        const g = this.num();
        if (g !== null && /^\d+$/.test(g)) {
          this.p += g.length; this.ws();
          if (b[this.p] === 82 && (this.p + 1 >= this.end || WS[b[this.p + 1]] || DL[b[this.p + 1]])) { this.p++; return { t: 'ref', n: +n, g: +g }; }
        }
        this.p = save;
      }
      return { t: 'num', s: n };
    }
    const w = this.word();
    if (w === 'true' || w === 'false' || w === 'null') { this.p += w.length; return { t: 'kw', s: w }; }
    return null;
  }
}

/* ---------------- Helpers ---------------- */

const dictOf = (v: PdfVal | undefined | null) => (v && v.t === 'dict' ? v.d : null);
const nameOf = (v: PdfVal | undefined) => (v && v.t === 'name' ? v.s : null);
const numOf = (v: PdfVal | undefined) => (v && v.t === 'num' ? Number(v.s) : null);
const indexOf = (b: Uint8Array, needle: Uint8Array, from: number, to = b.length) => {
  const f = needle[0], L = needle.length;
  outer: for (let i = Math.max(0, from); i <= to - L; i++) {
    if (b[i] !== f) continue;
    for (let j = 1; j < L; j++) if (b[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
};
const ENDSTREAM = enc('endstream');
const ENDOBJ = enc('endobj');

/** Inflate as much as possible. Returns the bytes and whether the stream ended cleanly. */
export function inflatePartial(data: Uint8Array): { out: Uint8Array; complete: boolean } {
  const tryRaw = (raw: boolean) => {
    const inf: any = new (pako as any).Inflate(raw ? { raw: true } : {});
    const chunks: Uint8Array[] = [];
    inf.onData = (c: Uint8Array) => chunks.push(c);
    inf.push(data, true);
    if (inf.err && inf.strm?.output && inf.strm.next_out) chunks.push(inf.strm.output.slice(0, inf.strm.next_out));
    const len = chunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(len); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
    return { out, complete: !inf.err && inf.ended !== false };
  };
  try {
    const z = tryRaw(false);
    if (z.complete || z.out.length) return z;
    // some writers emit raw deflate without a zlib header
    const r = tryRaw(true);
    return r.out.length > z.out.length ? r : z;
  } catch { return { out: new Uint8Array(0), complete: false }; }
}

const filterOf = (d: Map<string, PdfVal>): string[] => {
  const f = d.get('Filter');
  if (!f) return [];
  if (f.t === 'name') return [f.s];
  if (f.t === 'arr') return f.a.map((x) => (x.t === 'name' ? x.s : '?'));
  return ['?'];
};

/* ---------------- Sniffing ---------------- */

export type Sniff = 'pdf' | 'headerless' | 'empty' | 'not-pdf';

/** Is this plausibly a PDF (even a badly damaged one)? Only a file with no PDF structure at all is rejected. */
export function sniffPdf(b: Uint8Array): Sniff {
  if (b.length < 8) return b.length && /%PDF/.test(latin1(b)) ? 'pdf' : 'empty';
  const head = latin1(b, 0, Math.min(b.length, 65536));
  if (head.includes('%PDF-')) return 'pdf';
  // header lost: accept only if there are real PDF objects with PDF dictionaries in them
  const sample = b.length > 4_000_000 ? head + latin1(b, b.length - 1_000_000) : latin1(b);
  const objs = sample.match(/(?<![0-9])\d{1,10}[ \t\r\n\f\0]+\d{1,5}[ \t\r\n\f\0]+obj(?=[\s\0()<>\[\]{}/%]|$)/g)?.length ?? 0;
  if (objs >= 1 && /\/Type\s*\/(Page|Pages|Catalog|XObject|Font)\b/.test(sample)) return 'headerless';
  return 'not-pdf';
}

/* ---------------- Recovery ---------------- */

export interface RecoverResult {
  status: 'ok' | 'encrypted' | 'none';
  bytes?: Uint8Array;
  /** pages the document says it has (from the page tree), if that is still readable */
  pagesExpected: number | null;
  pagesRecovered: number;
  /** 1-based page numbers (in the output) whose content was partly or fully lost */
  damagedPages: number[];
  objectsFound: number;
  missingObjects: number;
  /** what was wrong with the input, in plain words */
  issues: string[];
  /** no structural damage was detected at all */
  healthy: boolean;
}

const HDR = /(?<![0-9])(\d{1,10})[ \t\r\n\f\0]+(\d{1,5})[ \t\r\n\f\0]+obj(?=[\s\0()<>\[\]{}/%]|$)/g;

export function recoverPdf(input: ArrayBuffer | Uint8Array): RecoverResult {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  const text = latin1(b);
  const issues: string[] = [];
  const objs = new Map<number, Obj>();
  let unreadable = 0, missingEnd = 0, truncatedStreams = 0;

  /* --- 1. File-level checks (diagnostics only; recovery never depends on them) --- */
  const hdrAt = text.indexOf('%PDF-');
  const version = hdrAt >= 0 ? (/^%PDF-(\d\.\d)/.exec(text.slice(hdrAt, hdrAt + 12))?.[1] ?? '1.7') : '1.7';
  if (hdrAt < 0) issues.push('The PDF header was missing.');
  else if (hdrAt > 0) issues.push('There was junk data before the PDF header.');
  const tail = text.slice(Math.max(0, text.length - 2048));
  const hasEof = /%%EOF[\s\0]*$/.test(tail) || tail.includes('%%EOF');
  if (!hasEof) issues.push('The end-of-file marker (%%EOF) was missing: the file looks cut off.');

  /* --- 2. Scan every "N G obj" block --- */
  const next = new RegExp(HDR.source, 'g');
  const nextHeader = (from: number) => { next.lastIndex = from; const m = next.exec(text); return m ? m.index : b.length; };
  const re = new RegExp(HDR.source, 'g');
  const lengthRefs: { o: Obj; ref: { n: number; g: number }; dataStart: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const start = m.index, n = +m[1], g = +m[2];
    const hdrEnd = re.lastIndex;
    const limit = nextHeader(hdrEnd);
    const P = new Parser(b, hdrEnd, limit);
    const val = P.value();
    const o: Obj = { n, g, val: val ?? NULL, offset: start };
    if (!val) { o.damaged = true; unreadable++; }
    P.ws();
    let endPos = P.p;
    if (val?.t === 'dict' && P.word() === 'stream') {
      let ds = P.p + 6;
      if (b[ds] === 13 && b[ds + 1] === 10) ds += 2; else if (b[ds] === 10 || b[ds] === 13) ds++;
      else while (ds < b.length && (b[ds] === 32 || b[ds] === 9)) { ds++; if (b[ds] === 10) { ds++; break; } }
      let de = -1;
      const L = val.d.get('Length');
      const okAt = (e: number) => {
        if (e < ds || e > b.length) return false;
        let q = e; while (q < b.length && WS[b[q]] && q - e < 4) q++;
        return indexOf(b, ENDSTREAM, q, Math.min(b.length, q + 9)) === q;
      };
      if (L?.t === 'num' && okAt(ds + Math.floor(+L.s))) de = ds + Math.floor(+L.s);
      let after: number;
      if (de < 0) {
        const es = indexOf(b, ENDSTREAM, ds);
        const nh = nextHeader(ds);
        if (es < 0 || nh < es) { // endstream missing: the stream was cut off
          de = es < 0 && nh === b.length ? b.length : nh;
          const eo = indexOf(b, ENDOBJ, Math.max(ds, de - 64), de); // a lone "endobj" just before the next object
          if (eo >= 0) de = eo;
          while (de > ds && WS[b[de - 1]]) de--;
          o.truncated = o.damaged = true; truncatedStreams++;
          after = de;
        } else {
          de = es;
          if (b[de - 1] === 10) de--;
          if (b[de - 1] === 13) de--;
          after = es + 9;
        }
        if (L?.t === 'ref' && !o.truncated) lengthRefs.push({ o, ref: L, dataStart: ds });
      } else {
        let q = de; while (WS[b[q]]) q++;
        after = q + 9;
      }
      o.stream = b.subarray(ds, de);
      endPos = after;
      const P2 = new Parser(b, endPos, limit); P2.ws(); endPos = P2.p;
    }
    const P3 = new Parser(b, endPos, Math.max(endPos, limit)); P3.ws();
    if (P3.word() === 'endobj') endPos = P3.p + 6; else if (!o.truncated) missingEnd++;
    // later definitions win (incremental updates), unless the later copy is unreadable
    const prev = objs.get(n);
    if (!prev || !(o.damaged && !prev.damaged && !o.stream)) objs.set(n, o);
    re.lastIndex = Math.max(endPos, hdrEnd);
  }

  // indirect /Length: if it points at the right place, trust it over the endstream search (binary data may contain "endstream")
  for (const { o, ref, dataStart } of lengthRefs) {
    const lv = objs.get(ref.n);
    const L = lv ? numOf(lv.val) : null;
    if (L === null || L < 0 || dataStart + L > b.length) continue;
    let q = dataStart + L; while (q < b.length && WS[b[q]] && q - dataStart - L < 4) q++;
    if (indexOf(b, ENDSTREAM, q, Math.min(b.length, q + 9)) === q) o.stream = b.subarray(dataStart, dataStart + L);
  }

  /* --- 3. Trailer + encryption --- */
  const trailers: { d: Map<string, PdfVal>; at: number }[] = [];
  for (const t of text.matchAll(/trailer[\s\0]*<</g)) {
    const P = new Parser(b, t.index! + 7, b.length); const v = P.value();
    if (v?.t === 'dict') trailers.push({ d: v.d, at: t.index! });
  }
  for (const o of objs.values()) { const d = dictOf(o.val); if (d && nameOf(d.get('Type')) === 'XRef') trailers.push({ d, at: o.offset }); }
  trailers.sort((x, y) => x.at - y.at);
  if (!trailers.length) issues.push('The trailer (the part that says where the document starts) was missing.');
  const encrypted = trailers.some((t) => t.d.has('Encrypt'));

  // startxref / xref sanity, for an honest report
  const sx = [...text.matchAll(/startxref[\s\0]+(\d+)/g)].pop();
  if (!sx) issues.push('The cross-reference table pointer (startxref) was missing.');
  else {
    const off = +sx[1];
    const at = off < b.length ? text.slice(off, off + 32) : '';
    if (/^[\s\0]*xref/.test(at)) {
      // check a sample of the classic table's offsets
      let bad = 0, checked = 0;
      const tbl = text.slice(off, off + Math.min(200_000, b.length - off));
      for (const e of tbl.matchAll(/(\d{10}) (\d{5}) n/g)) {
        const pos = +e[1];
        if (++checked > 400) break;
        if (!/^\d+[ \t\r\n\f\0]+\d+[ \t\r\n\f\0]+obj/.test(text.slice(pos, pos + 24))) bad++;
      }
      if (bad) issues.push(`The cross-reference table had ${bad} wrong offset${bad > 1 ? 's' : ''}.`);
    } else if (!/^[\s\0]*\d+[ \t\r\n\f\0]+\d+[ \t\r\n\f\0]+obj/.test(at)) issues.push('The cross-reference table was missing or pointed to the wrong place.');
  }

  if (encrypted) {
    return { status: 'encrypted', pagesExpected: null, pagesRecovered: 0, damagedPages: [], objectsFound: objs.size, missingObjects: 0, issues, healthy: false };
  }

  /* --- 4. Objects inside object streams --- */
  for (const os of [...objs.values()]) {
    const d = dictOf(os.val);
    if (!d || nameOf(d.get('Type')) !== 'ObjStm' || !os.stream) continue;
    const f = filterOf(d);
    let data: Uint8Array;
    if (!f.length) data = os.stream;
    else if (f.length === 1 && f[0] === 'FlateDecode') data = inflatePartial(os.stream).out;
    else continue;
    const N = numOf(d.get('N')) ?? 0, first = numOf(d.get('First')) ?? 0;
    const hp = new Parser(data, 0, Math.min(first, data.length));
    const pairs: [number, number][] = [];
    for (let i = 0; i < N; i++) {
      const a = hp.value(), c = hp.value();
      if (a?.t !== 'num' || c?.t !== 'num') break;
      pairs.push([+a.s, +c.s]);
    }
    pairs.forEach(([num, off], i) => {
      const s = first + off; if (s >= data.length) return;
      const e = i + 1 < pairs.length ? first + pairs[i + 1][1] : data.length;
      const v = new Parser(data, s, Math.min(e, data.length)).value();
      if (!v) return;
      const prev = objs.get(num);
      // a direct definition written after this object stream is a newer revision
      if (prev && !prev.inObjStm && prev.offset > os.offset && !prev.damaged) return;
      if (prev && prev.inObjStm && prev.offset > os.offset) return;
      objs.set(num, { n: num, g: 0, val: v, offset: os.offset, inObjStm: true });
    });
  }

  const get = (v: PdfVal | undefined | null): Obj | undefined => (v && v.t === 'ref' ? objs.get(v.n) : undefined);
  const resolve = (v: PdfVal | undefined | null, depth = 0): PdfVal | undefined => {
    if (!v) return undefined;
    if (v.t === 'ref') { const o = objs.get(v.n); return o && depth < 16 ? resolve(o.val, depth + 1) : undefined; }
    return v;
  };

  /* --- 5. Catalog --- */
  let catalogRef: number | null = null;
  for (let i = trailers.length - 1; i >= 0 && catalogRef === null; i--) {
    const r = trailers[i].d.get('Root'); const o = get(r);
    const d = dictOf(o?.val);
    if (o && d && (nameOf(d.get('Type')) === 'Catalog' || d.has('Pages'))) catalogRef = o.n;
  }
  if (catalogRef === null) {
    let best: Obj | undefined;
    for (const o of objs.values()) { const d = dictOf(o.val); if (d && nameOf(d.get('Type')) === 'Catalog' && (!best || o.offset >= best.offset)) best = o; }
    if (best) { catalogRef = best.n; if (trailers.length) issues.push('The trailer pointed to a missing document catalog.'); }
  }
  let info: number | null = null;
  for (let i = trailers.length - 1; i >= 0; i--) {
    const o = get(trailers[i].d.get('Info'));
    if (o && dictOf(o.val)) { info = o.n; break; }
  }
  const idVal = [...trailers].reverse().map((t) => t.d.get('ID')).find((v) => v?.t === 'arr');

  /* --- 6. Pages --- */
  const typeOf = (d: Map<string, PdfVal>) => nameOf(d.get('Type'));
  const isPage = (d: Map<string, PdfVal>) => typeOf(d) === 'Page' || (!typeOf(d) && !d.has('Kids') && (d.has('Contents') || d.has('MediaBox')) && d.has('Parent'));
  const isPages = (d: Map<string, PdfVal>) => typeOf(d) === 'Pages' || (!typeOf(d) && d.has('Kids'));
  const INH = ['Resources', 'MediaBox', 'CropBox', 'Rotate'] as const;
  type Inh = Partial<Record<(typeof INH)[number], PdfVal>>;

  interface PageRef { n: number; inh: Inh; }
  const reached: PageRef[] = [];
  const seen = new Set<number>();
  let treeBroken = false;
  const walk = (ref: PdfVal | undefined, inh: Inh, depth: number, into: PageRef[]) => {
    const o = get(ref);
    if (!o || seen.has(o.n) || depth > 64) { treeBroken = true; return; }
    const d = dictOf(o.val);
    if (!d) { treeBroken = true; return; }
    seen.add(o.n);
    if (isPage(d)) { into.push({ n: o.n, inh }); return; }
    if (!isPages(d)) { treeBroken = true; return; }
    const mine: Inh = { ...inh }; for (const k of INH) if (d.has(k)) mine[k] = d.get(k)!;
    const kids = resolve(d.get('Kids'));
    if (kids?.t !== 'arr') { treeBroken = true; return; }
    for (const k of kids.a) walk(k, mine, depth + 1, into);
  };
  const catalog = catalogRef !== null ? dictOf(objs.get(catalogRef)!.val) : null;
  const rootPagesRef = catalog?.get('Pages');
  const rootPages = dictOf(get(rootPagesRef)?.val);
  let pagesExpected: number | null = rootPages ? numOf(resolve(rootPages.get('Count'))) : null;
  if (rootPagesRef) walk(rootPagesRef, {}, 0, reached); else treeBroken = true;

  const allPages: Obj[] = [];
  const pagesNodes: Obj[] = [];
  for (const o of objs.values()) {
    const d = dictOf(o.val); if (!d) continue;
    if (isPage(d)) allPages.push(o); else if (isPages(d)) pagesNodes.push(o);
  }
  if (pagesExpected === null && pagesNodes.length) {
    const counts = pagesNodes.map((o) => numOf(resolve(dictOf(o.val)!.get('Count')))).filter((c): c is number => c !== null && c > 0 && c < 1e6);
    if (counts.length) pagesExpected = Math.max(...counts);
  }
  if (pagesExpected !== null && (pagesExpected < 0 || pagesExpected > 1e6)) pagesExpected = null;
  if (pagesExpected !== null && reached.length !== pagesExpected) treeBroken = true;

  let final = reached;
  if (treeBroken) {
    const lost = rootPages ? 'The page tree was damaged and has been rebuilt.' : 'The page list (page tree) was missing and has been rebuilt from the pages found.';
    if (allPages.length || reached.length) issues.push(lost);
    const off = (n: number) => objs.get(n)!.offset;
    // pages that are still in the file but no longer reachable: walk surviving sub-trees first so their order is kept
    const segs: PageRef[][] = [];
    const orphanRoots = pagesNodes.filter((o) => !seen.has(o.n) && o.n !== get(rootPagesRef)?.n).sort((x, y) => x.offset - y.offset);
    for (const pn of orphanRoots) {
      if (seen.has(pn.n)) continue;
      // inherited attributes from whatever ancestors survive
      const inh: Inh = {};
      for (let p = get(dictOf(pn.val)!.get('Parent')), i = 0; p && i < 32; p = get(dictOf(p.val)?.get('Parent')), i++) {
        const d = dictOf(p.val); if (!d) break;
        for (const k of INH) if (!inh[k] && d.has(k)) inh[k] = d.get(k)!;
      }
      const seg: PageRef[] = [];
      walk({ t: 'ref', n: pn.n, g: pn.g }, inh, 0, seg);
      if (seg.length) segs.push(seg);
    }
    for (const p of allPages) {
      if (seen.has(p.n)) continue;
      seen.add(p.n);
      const inh: Inh = {};
      for (let q = get(dictOf(p.val)!.get('Parent')), i = 0; q && i < 32; q = get(dictOf(q.val)?.get('Parent')), i++) {
        const d = dictOf(q.val); if (!d) break;
        for (const k of INH) if (!inh[k] && d.has(k)) inh[k] = d.get(k)!;
      }
      segs.push([{ n: p.n, inh }]);
    }
    final = reached.slice();
    segs.sort((x, y) => off(x[0].n) - off(y[0].n));
    for (const seg of segs) {
      const so = off(seg[0].n);
      let i = final.findIndex((p) => off(p.n) > so);
      if (i < 0) i = final.length;
      final.splice(i, 0, ...seg);
    }
  }
  if (pagesExpected !== null && final.length > pagesExpected && !rootPages) pagesExpected = final.length;

  if (!final.length) {
    issues.push(objs.size ? 'None of the pages survived: the page objects are missing or overwritten.' : 'No PDF objects could be found in the file.');
    return { status: 'none', pagesExpected, pagesRecovered: 0, damagedPages: [], objectsFound: objs.size, missingObjects: 0, issues, healthy: false };
  }

  /* --- 7. Salvage streams that are cut off or don't decompress --- */
  const contentRefs = new Set<number>();
  for (const p of final) {
    const c = dictOf(objs.get(p.n)!.val)!.get('Contents');
    if (c?.t === 'ref') contentRefs.add(c.n);
    else if (c?.t === 'arr') for (const x of c.a) if (x.t === 'ref') contentRefs.add(x.n);
  }
  let repairedStreams = 0;
  for (const o of objs.values()) {
    if (!o.stream || o.inObjStm) continue;
    const d = dictOf(o.val)!;
    const f = filterOf(d);
    if (f.length !== 1 || f[0] !== 'FlateDecode') continue;
    const { out, complete } = inflatePartial(o.stream);
    if (complete) continue;
    o.damaged = true; repairedStreams++;
    const isImage = nameOf(resolve(d.get('Subtype'))) === 'Image';
    if (d.has('DecodeParms') && !isImage) continue; // predictor data can't be cut safely; leave for the viewer
    let data = out;
    if (isImage) {
      // pad a short image with blank rows so viewers can still draw the part that arrived
      const W = numOf(resolve(d.get('Width'))) ?? 0, H = numOf(resolve(d.get('Height'))) ?? 0;
      const bpc = d.get('ImageMask')?.t === 'kw' && (d.get('ImageMask') as any).s === 'true' ? 1 : numOf(resolve(d.get('BitsPerComponent'))) ?? 8;
      const cs = nameOf(resolve(d.get('ColorSpace')));
      const comps = cs === 'DeviceRGB' || cs === 'CalRGB' ? 3 : cs === 'DeviceCMYK' ? 4 : cs === 'DeviceGray' || cs === 'CalGray' || bpc === 1 ? 1 : 0;
      if (d.has('DecodeParms') || !comps || !W || !H) continue;
      const need = Math.ceil((W * comps * bpc) / 8) * H;
      if (need > data.length && need < 512e6) { const pad = new Uint8Array(need); pad.set(data); data = pad; }
    } else {
      // cut a content stream at the last complete line so no half operator is left
      let e = data.length; while (e > 0 && data[e - 1] !== 10 && data[e - 1] !== 13) e--;
      data = data.subarray(0, e || data.length);
    }
    o.stream = pako.deflate(data);
  }
  if (truncatedStreams || repairedStreams) issues.push(`${Math.max(truncatedStreams, repairedStreams)} data stream${Math.max(truncatedStreams, repairedStreams) > 1 ? 's were' : ' was'} cut off or corrupted; the readable part was kept.`);
  if (unreadable) issues.push(`${unreadable} object${unreadable > 1 ? 's were' : ' was'} unreadable and had to be dropped.`);
  if (missingEnd) issues.push(`${missingEnd} object${missingEnd > 1 ? 's were' : ' was'} missing its end marker.`);

  /* --- 8. Fix up each page --- */
  let maxN = 0; for (const n of objs.keys()) maxN = Math.max(maxN, n);
  const newRoot = ++maxN;
  const rootRef: PdfVal = { t: 'ref', n: newRoot, g: 0 };
  const boxOk = (v: PdfVal | undefined) => { const a = resolve(v); return a?.t === 'arr' && a.a.length === 4 && a.a.every((x) => resolve(x)?.t === 'num'); };
  // fallbacks when a page's own attributes and its parents are gone
  const boxes = new Map<string, number>();
  for (const p of final) {
    const mb = dictOf(objs.get(p.n)!.val)!.get('MediaBox') ?? p.inh.MediaBox;
    if (boxOk(mb)) { const k = (resolve(mb) as any).a.map((x: PdfVal) => (resolve(x) as any).s).join(' '); boxes.set(k, (boxes.get(k) ?? 0) + 1); }
  }
  const commonBox = [...boxes.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? '0 0 612 792';
  let unionRes: PdfVal | null = null;
  const unionResources = (): PdfVal => {
    if (unionRes) return unionRes;
    const cats = new Map<string, Map<string, PdfVal>>();
    const add = (r: PdfVal | undefined) => {
      const rd = dictOf(resolve(r)); if (!rd) return;
      for (const [cat, v] of rd) { const cd = dictOf(resolve(v)); if (!cd) continue; const tgt = cats.get(cat) ?? new Map(); for (const [k, x] of cd) if (!tgt.has(k)) tgt.set(k, x); cats.set(cat, tgt); }
    };
    for (const o of [...allPages, ...pagesNodes]) add(dictOf(o.val)!.get('Resources'));
    for (const p of final) add(p.inh.Resources);
    const d = new Map<string, PdfVal>(); for (const [k, v] of cats) d.set(k, { t: 'dict', d: v });
    return (unionRes = { t: 'dict', d });
  };

  const damagedPages: number[] = [];
  let guessed = 0, blank = 0;
  final.forEach((p, i) => {
    const o = objs.get(p.n)!;
    const d = new Map(dictOf(o.val)!);
    d.set('Type', { t: 'name', s: 'Page' });
    d.set('Parent', rootRef);
    if (!d.has('Resources') || !dictOf(resolve(d.get('Resources')))) {
      if (p.inh.Resources && dictOf(resolve(p.inh.Resources))) d.set('Resources', p.inh.Resources);
      else { d.set('Resources', unionResources()); guessed++; }
    }
    if (!boxOk(d.get('MediaBox'))) d.set('MediaBox', boxOk(p.inh.MediaBox) ? p.inh.MediaBox! : { t: 'arr', a: commonBox.split(' ').map((s) => ({ t: 'num', s })) });
    if (!d.has('CropBox') && p.inh.CropBox && boxOk(p.inh.CropBox)) d.set('CropBox', p.inh.CropBox);
    if (!d.has('Rotate') && p.inh.Rotate) d.set('Rotate', p.inh.Rotate);
    // contents: keep only streams that exist
    let bad = false;
    const c = d.get('Contents');
    const live = (x: PdfVal) => { const t = get(x); return !!t?.stream; };
    if (c?.t === 'ref') { if (!live(c)) { d.delete('Contents'); bad = true; } else if (objs.get(c.n)!.damaged) bad = true; }
    else if (c?.t === 'arr') {
      const kept = c.a.filter((x) => x.t === 'ref' && live(x));
      if (kept.length !== c.a.length) bad = true;
      if (kept.some((x) => objs.get((x as any).n)!.damaged)) bad = true;
      if (kept.length) d.set('Contents', { t: 'arr', a: kept }); else d.delete('Contents');
    } else if (c) { d.delete('Contents'); bad = true; }
    if (!d.has('Contents') && c) blank++;
    if (bad) damagedPages.push(i + 1);
    o.val = { t: 'dict', d };
  });
  if (guessed) issues.push(`${guessed} page${guessed > 1 ? 's' : ''} had lost their fonts/images list; it was rebuilt from the rest of the document.`);
  if (blank) issues.push(`${blank} page${blank > 1 ? 's' : ''} had no readable content left.`);

  /* --- 9. Write a fresh file --- */
  const keepPages = new Set(final.map((p) => p.n));
  const drop = (o: Obj) => {
    const d = dictOf(o.val);
    if (o.n === 0) return true;
    if (d) {
      const t = typeOf(d);
      if (t === 'XRef' || t === 'ObjStm') return true;
      if (d.has('Linearized')) return true;
      if (isPages(d)) return true; // replaced by the new root
      if (isPage(d) && !keepPages.has(o.n)) return true; // deleted in a later revision
    }
    return false;
  };
  const out = [...objs.values()].filter((o) => !drop(o) && !(o.damaged && o.val === NULL));
  const alive = new Set(out.map((o) => o.n)); alive.add(newRoot);
  const gen = new Map(out.map((o) => [o.n, o.g])); gen.set(newRoot, 0);
  const missing = new Set<number>();

  const chunks: Uint8Array[] = [];
  let size = 0;
  const w = (x: string | Uint8Array) => { const u = typeof x === 'string' ? enc(x) : x; chunks.push(u); size += u.length; };
  // strings carry raw bytes, which round-trip through latin1 text
  const s = (v: PdfVal, depth = 0): string => {
    if (depth > 200) return 'null';
    switch (v.t) {
      case 'num': return v.s;
      case 'name': return '/' + v.s;
      case 'str': return latin1(v.raw);
      case 'kw': return v.s;
      case 'ref': if (alive.has(v.n)) return `${v.n} ${gen.get(v.n)} R`; missing.add(v.n); return 'null';
      case 'arr': return '[' + v.a.map((x) => s(x, depth + 1)).join(' ') + ']';
      case 'dict': { let o = '<<'; for (const [k, x] of v.d) o += '/' + k + ' ' + s(x, depth + 1); return o + '>>'; }
    }
  };

  w(`%PDF-${version}\n%\xE2\xE3\xCF\xD3\n`);
  const offsets = new Map<number, number>();
  out.sort((x, y) => x.n - y.n);
  for (const o of out) {
    if (o.n === catalogRef) continue; // written last, pointing at the new page tree
    offsets.set(o.n, size);
    if (o.stream) {
      const d = new Map(dictOf(o.val)!);
      d.set('Length', { t: 'num', s: String(o.stream.length) });
      w(`${o.n} ${o.g} obj\n${s({ t: 'dict', d })}\nstream\n`); w(o.stream); w('\nendstream\nendobj\n');
    } else w(`${o.n} ${o.g} obj\n${s(o.val)}\nendobj\n`);
  }
  offsets.set(newRoot, size);
  w(`${newRoot} 0 obj\n<</Type /Pages /Count ${final.length} /Kids [${final.map((p) => `${p.n} ${gen.get(p.n)} R`).join(' ')}]>>\nendobj\n`);
  let catN = catalogRef !== null && alive.has(catalogRef) ? catalogRef : -1;
  if (catN >= 0) {
    const co = objs.get(catN)!;
    const d = new Map(dictOf(co.val)!); d.set('Type', { t: 'name', s: 'Catalog' }); d.set('Pages', rootRef);
    // rewrite the catalog at the end, pointing at the new page tree
    offsets.set(catN, size);
    w(`${catN} ${co.g} obj\n${s({ t: 'dict', d })}\nendobj\n`);
  } else {
    catN = ++maxN; gen.set(catN, 0); alive.add(catN);
    offsets.set(catN, size);
    w(`${catN} 0 obj\n<</Type /Catalog /Pages ${newRoot} 0 R>>\nendobj\n`);
    issues.push('The document catalog was missing and has been recreated.');
  }
  const xrefAt = size;
  const top = Math.max(maxN, ...offsets.keys()) + 1;
  let x = `xref\n0 ${top}\n0000000000 65535 f \n`;
  for (let i = 1; i < top; i++) {
    const off = offsets.get(i);
    x += off === undefined ? '0000000000 00001 f \n' : `${String(off).padStart(10, '0')} ${String(gen.get(i) ?? 0).padStart(5, '0')} n \n`;
  }
  w(x);
  const infoPart = info !== null && alive.has(info) ? ` /Info ${info} ${gen.get(info)} R` : '';
  const idPart = idVal ? ` /ID ${s(idVal)}` : '';
  w(`trailer\n<</Size ${top} /Root ${catN} ${gen.get(catN) ?? 0} R${infoPart}${idPart}>>\nstartxref\n${xrefAt}\n%%EOF\n`);

  const bytes = new Uint8Array(size); let o = 0; for (const c of chunks) { bytes.set(c, o); o += c.length; }
  if (missing.size) issues.push(`${missing.size} referenced object${missing.size > 1 ? 's were' : ' was'} missing from the file.`);
  if (pagesExpected !== null && final.length < pagesExpected) issues.push(`${pagesExpected - final.length} of ${pagesExpected} pages could not be found in the file.`);

  return {
    status: 'ok', bytes, pagesExpected, pagesRecovered: final.length, damagedPages, objectsFound: objs.size,
    missingObjects: missing.size, issues: [...new Set(issues)], healthy: issues.length === 0,
  };
}
