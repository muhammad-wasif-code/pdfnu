/**
 * Reconstruct a ruled table from a page's drawing lines (not from text alignment).
 *
 * Forms and boxed layouts draw a real grid: every cell has borders. We cluster the vertical and
 * horizontal rules into column/row boundaries, work out where borders are missing (those cells are
 * merged — colspan / rowspan), then drop each text item into the cell that contains it. The result
 * maps straight onto a Word table, so a passport form or an invoice keeps its boxes.
 */
import type { PageGraphics, GLine } from './pdfGraphics';
import type { TItem } from './pdfToTable';
import type { MdRun } from './markdown';

export interface GCell {
  r: number; c: number; rs: number; cs: number;
  text: string; runs?: MdRun[]; bold: boolean; size: number;
  align?: 'center' | 'right';
  border: { t?: boolean; b?: boolean; l?: boolean; r?: boolean };
  fill?: string;
}
export interface GridTable {
  cells: GCell[];
  colW: number[]; // column widths in PDF points
  rowH: number[]; // row heights in PDF points
  y0: number; y1: number; // vertical extent on the page (points, top-down)
  x0: number; // left edge of the first column
  rtl: boolean;
}

const RTL = /[֐-ࣿיִ-﷿ﹰ-﻿]/g;
const isRtl = (s: string) => (s.match(RTL)?.length ?? 0) > s.replace(/\s/g, '').length / 2;

/** Cluster near-equal coordinates (weighted by segment length) into single grid lines. */
function cluster(vals: { p: number; len: number }[], tol: number): number[] {
  if (!vals.length) return [];
  vals.sort((a, b) => a.p - b.p);
  const groups: { sum: number; w: number; max: number }[] = [];
  for (const v of vals) {
    const g = groups[groups.length - 1];
    if (g && v.p - g.max <= tol) { g.sum += v.p * v.len; g.w += v.len; g.max = v.p; }
    else groups.push({ sum: v.p * v.len, w: v.len, max: v.p });
  }
  return groups.map((g) => g.sum / g.w);
}

/** How much of [a,b] is covered by segments that lie on grid line `pos`. */
function coverage(segs: { pos: number; a: number; b: number }[], pos: number, a: number, b: number, tol: number): number {
  const span = b - a;
  if (span <= 0) return 0;
  const parts = segs.filter((s) => Math.abs(s.pos - pos) <= tol && s.b > a + 0.5 && s.a < b - 0.5)
    .map((s) => [Math.max(a, s.a), Math.min(b, s.b)] as [number, number]).sort((p, q) => p[0] - q[0]);
  let covered = 0, cur = -Infinity;
  for (const [s, e] of parts) { const lo = Math.max(s, cur); if (e > lo) { covered += e - lo; cur = Math.max(cur, e); } }
  return covered / span;
}

/**
 * Build a table from the page's rules, or return null when there is no real grid.
 * `items` are the page's text pieces (viewport/top-down coords); `page` is the page size in points.
 */
export function pageGrid(items: TItem[], gfx: PageGraphics, page: { w: number; h: number }): GridTable | null {
  const minLen = 5;
  const vsegs = gfx.vlines.filter((l) => l.y1 - l.y0 >= minLen).map((l) => ({ pos: l.x0, a: l.y0, b: l.y1, color: l.color }));
  const hsegs = gfx.hlines.filter((l) => l.x1 - l.x0 >= minLen).map((l) => ({ pos: l.y0, a: l.x0, b: l.x1, color: l.color }));
  // Some PDFs draw their boxes as filled rectangles rather than stroked lines. Use each rectangle's
  // four edges as candidate rules, and keep the coloured ones as cell shading.
  const shades: { x0: number; y0: number; x1: number; y1: number; color: string }[] = [];
  for (const f of gfx.fills) {
    const w = f.x1 - f.x0, h = f.y1 - f.y0;
    if (w < minLen || h < minLen || (w > page.w * 0.9 && h > page.h * 0.9)) continue;
    vsegs.push({ pos: f.x0, a: f.y0, b: f.y1, color: f.color }, { pos: f.x1, a: f.y0, b: f.y1, color: f.color });
    hsegs.push({ pos: f.y0, a: f.x0, b: f.x1, color: f.color }, { pos: f.y1, a: f.x0, b: f.x1, color: f.color });
    if (!/^(F[5-9A-F]){3}$/i.test(f.color)) shades.push(f);
  }
  if (vsegs.length < 2 || hsegs.length < 3) return null;

  const tol = 2.5;
  let xs = cluster(vsegs.map((s) => ({ p: s.pos, len: s.b - s.a })), tol);
  let ys = cluster(hsegs.map((s) => ({ p: s.pos, len: s.b - s.a })), tol);
  // Merge boundaries that ended up closer than a realistic cell.
  const dedupe = (a: number[]) => a.filter((v, i) => i === 0 || v - a[i - 1] > 3);
  xs = dedupe(xs); ys = dedupe(ys);
  if (xs.length < 2 || ys.length < 2) return null;

  const x0 = xs[0], x1 = xs[xs.length - 1], gy0 = ys[0], gy1 = ys[ys.length - 1];
  const gw = x1 - x0, gh = gy1 - gy0;
  // Must cover a real area and have enough cells to be a table, not a stray box or underline.
  if (gw < page.w * 0.25 || gh < 24 || (xs.length - 1) * (ys.length - 1) < 4) return null;

  const C = xs.length - 1, R = ys.length - 1;
  // A single column is stacked text, not a table — let it flow as paragraphs instead.
  if (C < 2) return null;
  const hasV = (xi: number, ri: number) => coverage(vsegs, xs[xi], ys[ri], ys[ri + 1], tol) > 0.55;
  const hasH = (yi: number, ci: number) => coverage(hsegs, ys[yi], xs[ci], xs[ci + 1], tol) > 0.55;

  // Merge base cells across missing internal borders → colspan / rowspan.
  const taken = Array.from({ length: R }, () => new Array<boolean>(C).fill(false));
  const spans: { r: number; c: number; rs: number; cs: number }[] = [];
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
    if (taken[r][c]) continue;
    let cs = 1;
    while (c + cs < C && !hasV(c + cs, r)) cs++;
    let rs = 1;
    grow: while (r + rs < R) {
      for (let k = 0; k < cs; k++) if (hasH(r + rs, c + k)) break grow;
      rs++;
    }
    for (let i = 0; i < rs; i++) for (let j = 0; j < cs; j++) taken[r + i][c + j] = true;
    spans.push({ r, c, rs, cs });
  }

  // Owner cell for any base cell (for text assignment).
  const owner = Array.from({ length: R }, () => new Array<number>(C).fill(-1));
  spans.forEach((s, i) => { for (let r = 0; r < s.rs; r++) for (let c = 0; c < s.cs; c++) owner[s.r + r][s.c + c] = i; });

  const bandX = (x: number) => { for (let j = 0; j < C; j++) if (x < xs[j + 1] + 1) return Math.max(0, j); return C - 1; };
  const bandY = (y: number) => { for (let i = 0; i < R; i++) if (y < ys[i + 1] + 1) return Math.max(0, i); return R - 1; };

  type Acc = { pieces: { x: number; y: number; it: TItem }[] };
  const accs: Acc[] = spans.map(() => ({ pieces: [] }));
  for (const it of items) {
    const my = it.y - it.size * 0.3; // use the cap, so text sitting just under a rule stays in its cell
    if (my < gy0 - 1 || it.y > gy1 + 1) continue;
    const cx = (it.x0 + it.x1) / 2;
    if (cx < x0 - 1 || cx > x1 + 1) continue;
    const r = bandY(Math.min(gy1 - 0.5, Math.max(gy0 + 0.5, it.y - it.size * 0.3)));
    const c = bandX(cx);
    const oi = owner[r]?.[c];
    if (oi === undefined || oi < 0) continue;
    accs[oi].pieces.push({ x: it.x0, y: it.y, it });
  }

  const rtl = isRtl(items.map((i) => i.str).join(' '));
  const cells: GCell[] = spans.map((s, i) => {
    const pcs = accs[i].pieces.sort((a, b) => a.y - b.y || a.x - b.x);
    // group into lines by baseline, join with spaces
    let text = '', bold = 0, tot = 0, size = 0;
    let lastY = -Infinity, lastRight = -Infinity;
    const runs: MdRun[] = [];
    for (const p of pcs) {
      const it = p.it;
      const newLine = Math.abs(it.y - lastY) > it.size * 0.6;
      const sep = text === '' ? '' : newLine ? ' ' : (it.x0 - lastRight > it.size * 0.25 && !/\s$/.test(text) ? ' ' : '');
      text += sep + it.str;
      const st = { b: !!it.bold, i: !!it.italic };
      const last = runs[runs.length - 1];
      if (last && last.b === st.b && last.i === st.i) last.text += sep + it.str; else runs.push({ text: sep + it.str, ...st });
      bold += it.bold ? it.str.length : 0; tot += it.str.length; size = Math.max(size, it.size);
      lastY = it.y; lastRight = it.x1;
    }
    text = text.replace(/\s+/g, ' ').trim();
    const border = {
      t: hasH(s.r, s.c), b: hasH(s.r + s.rs, s.c),
      l: hasV(s.c, s.r), r: hasV(s.c + s.cs, s.r),
    };
    // shading: the smallest coloured rectangle covering this cell's centre
    const cx = (xs[s.c] + xs[s.c + s.cs]) / 2, cy = (ys[s.r] + ys[s.r + s.rs]) / 2;
    let fill: string | undefined, fa = Infinity;
    for (const sh of shades) if (cx >= sh.x0 - 1 && cx <= sh.x1 + 1 && cy >= sh.y0 - 1 && cy <= sh.y1 + 1) { const a = (sh.x1 - sh.x0) * (sh.y1 - sh.y0); if (a < fa) { fa = a; fill = sh.color; } }
    return { r: s.r, c: s.c, rs: s.rs, cs: s.cs, text, runs: runs.length ? normRuns(runs) : undefined, bold: tot > 0 && bold > tot / 2, size: size || 10, border, fill };
  });

  const colW = xs.slice(1).map((x, i) => x - xs[i]);
  const rowH = ys.slice(1).map((y, i) => y - ys[i]);
  return { cells, colW, rowH, y0: gy0, y1: gy1, x0, rtl };
}

function normRuns(runs: MdRun[]): MdRun[] {
  const out: MdRun[] = [];
  for (const r of runs) {
    const t = r.text.replace(/\s+/g, ' ');
    const last = out[out.length - 1];
    if (last && last.b === r.b && last.i === r.i) last.text += t;
    else if (t) out.push({ ...r, text: t });
  }
  if (out.length) { out[0].text = out[0].text.replace(/^\s+/, ''); out[out.length - 1].text = out[out.length - 1].text.replace(/\s+$/, ''); }
  return out.filter((r) => r.text);
}
