/**
 * PDF → Word as clean, flowing content (no frames, no floating text boxes, no absolute positioning):
 *   - every boxed area of the page (a group of connected ruling lines) → one Word table with the PDF's
 *     column widths, row heights, merged cells and borders exactly where the PDF draws them;
 *   - text outside tables → normal paragraphs with the PDF's font, size, bold / italic, colour, left
 *     indent, centring and vertical spacing; pieces on one line keep their places with tab stops;
 *     wrapped prose is joined back into one paragraph;
 *   - small square boxes → ☐ characters in the text; pictures → inline pictures in reading order;
 *   - one Word page per PDF page.
 * The result is small and scrolls smoothly in Word, and table cells are natural places to type.
 */
import type { PageLayout, XGlyph, XPath } from './pdfExact';
import { isRect } from './pdfExact';
import { pageGrid, type GridTable } from './pdfGrid';
import type { GLine, GRect, PageGraphics } from './pdfGraphics';
import type { TItem } from './pdfToTable';
import { DOCX_MIME, xmlEscape } from './docxWrite';

const TW = 20; // twips per point
const EMU = 12700;
const RTL = /[֐-ࣿיִ-﷿ﹰ-﻿]/;
type R = [number, number, number, number];

export type FlowImage = { bytes: Uint8Array; ext: 'png' | 'jpeg' };
export type FlowImageResolver = (page: number, img: PageLayout['images'][number]) => Promise<FlowImage | null>;
export interface FlowReport { pages: number; tables: number; paragraphs: number; images: number; }

// ---------------------------------------------------------------------------------------------
// fonts
// ---------------------------------------------------------------------------------------------
const FAMILIES: [string, string][] = [
  ['timesnewroman', 'Times New Roman'], ['times', 'Times New Roman'], ['arialnarrow', 'Arial Narrow'], ['arialblack', 'Arial Black'],
  ['arial', 'Arial'], ['helvetica', 'Arial'], ['couriernew', 'Courier New'], ['courier', 'Courier New'], ['calibrilight', 'Calibri Light'],
  ['calibri', 'Calibri'], ['cambria', 'Cambria'], ['candara', 'Candara'], ['consolas', 'Consolas'], ['constantia', 'Constantia'],
  ['corbel', 'Corbel'], ['verdana', 'Verdana'], ['tahoma', 'Tahoma'], ['georgia', 'Georgia'], ['trebuchet', 'Trebuchet MS'],
  ['palatino', 'Palatino Linotype'], ['bookantiqua', 'Book Antiqua'], ['garamond', 'Garamond'], ['centurygothic', 'Century Gothic'],
  ['gillsans', 'Gill Sans MT'], ['segoeui', 'Segoe UI'], ['aptos', 'Aptos'], ['symbol', 'Symbol'], ['wingdings', 'Wingdings'],
];
const famCache = new Map<string, string>();
function family(g: XGlyph): string {
  const key = `${g.font}|${g.fallback}`;
  let f = famCache.get(key);
  if (f) return f;
  const low = (g.font.split('+').pop() ?? '').toLowerCase().replace(/[^a-z]/g, '');
  f = FAMILIES.find(([k]) => low.includes(k))?.[1]
    ?? (g.fallback === 'monospace' ? 'Courier New' : g.fallback === 'serif' || /serif|roman|times/.test(low) ? 'Times New Roman' : 'Arial');
  famCache.set(key, f);
  return f;
}
const isBold = (g: XGlyph) => g.bold || /bold|black|heavy|semibold|demi/i.test(g.font);
const isItalic = (g: XGlyph) => g.italic || /italic|oblique/i.test(g.font);
const halfPt = (s: number) => Math.max(2, Math.round(s * 2));

// ---------------------------------------------------------------------------------------------
// text rows and pieces
// ---------------------------------------------------------------------------------------------
interface Run { text: string; fam: string; b: boolean; i: boolean; hp: number; color: string; }
interface Piece { x0: number; x1: number; y: number; size: number; runs: Run[]; text: string; }
interface Row { y: number; size: number; pieces: Piece[]; }

function dedupe(glyphs: XGlyph[]): XGlyph[] {
  const cells = new Map<string, XGlyph[]>();
  const out: XGlyph[] = [];
  for (const g of glyphs) {
    if (g.space) { out.push(g); continue; }
    const tol = Math.max(0.3, g.size * 0.12), cx = Math.floor(g.x), cy = Math.floor(g.y);
    let dup = false;
    for (let a = cx - 1; a <= cx + 1 && !dup; a++) for (let b = cy - 1; b <= cy + 1 && !dup; b++) {
      for (const h of cells.get(`${a},${b}`) ?? []) if (h.c === g.c && Math.abs(h.x - g.x) < tol && Math.abs(h.y - g.y) < tol) { dup = true; break; }
    }
    if (dup) continue;
    const k = `${cx},${cy}`;
    (cells.get(k) ?? cells.set(k, []).get(k)!).push(g);
    out.push(g);
  }
  return out;
}

/** Glyphs → rows (same baseline) → pieces (split where the PDF leaves a wide gap). */
function rowsOf(glyphs: XGlyph[]): Row[] {
  const gl = glyphs.filter((g) => g.angle === 0).sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: { y: number; size: number; gs: XGlyph[] }[] = [];
  for (const g of gl) {
    const r = rows[rows.length - 1];
    if (r && Math.abs(g.y - r.y) <= Math.max(1, Math.min(r.size, g.size) * 0.3)) { r.gs.push(g); r.size = Math.max(r.size, g.size); }
    else rows.push({ y: g.y, size: g.size, gs: [g] });
  }
  const out = rows.map((r) => {
    const gs = r.gs.sort((a, b) => a.x - b.x);
    const pieces: Piece[] = [];
    let cur: XGlyph[] = [];
    const flush = () => {
      while (cur.length && cur[cur.length - 1].space) cur.pop();
      while (cur.length && cur[0].space) cur.shift();
      if (cur.length) pieces.push(makePiece(cur));
      cur = [];
    };
    let prev: XGlyph | null = null;
    for (const g of gs) {
      if (prev && !g.space) {
        const gap = g.x - (prev.x + prev.adv);
        if (gap > Math.max(g.size, prev.size) * 1.2) flush();
        else if (!prev.space && gap > Math.max(g.size, prev.size) * 0.18) cur.push({ ...prev, c: ' ', x: prev.x + prev.adv, adv: gap, space: true });
      }
      cur.push(g);
      if (!g.space) prev = g;
    }
    flush();
    return { y: r.y, size: r.size, pieces };
  }).filter((r) => r.pieces.length);
  return mergeNearRows(out);
}

/**
 * Text set slightly off one baseline (a note beside a heading, a label beside a box) would become two
 * Word lines and push everything below down. Rows whose text overlaps vertically and whose pieces
 * don't collide sideways are one line: their pieces are kept side by side (tab stops).
 */
function mergeNearRows(rows: Row[]): Row[] {
  const out: Row[] = [];
  for (const r of rows) {
    const p = out[out.length - 1];
    const close = p && r.y - p.y < Math.min(p.size, r.size) * 0.75;
    const clash = close && r.pieces.some((a) => p.pieces.some((b) => a.x0 < b.x1 + 4 && a.x1 > b.x0 - 4));
    if (!close || clash) { out.push(r); continue; }
    const pc = p.pieces.reduce((n, x) => n + x.text.length, 0), rc = r.pieces.reduce((n, x) => n + x.text.length, 0);
    out[out.length - 1] = { y: rc > pc ? r.y : p.y, size: Math.max(p.size, r.size), pieces: [...p.pieces, ...r.pieces].sort((a, b) => a.x0 - b.x0) };
  }
  return out;
}

function makePiece(gs: XGlyph[]): Piece {
  const runs: Run[] = [];
  for (const g of gs) {
    const ch = g.space ? ' ' : g.c;
    const run: Run = { text: ch, fam: family(g), b: isBold(g), i: isItalic(g), hp: halfPt(g.size), color: g.color };
    const last = runs[runs.length - 1];
    if (last && last.fam === run.fam && last.b === run.b && last.i === run.i && last.hp === run.hp && last.color === run.color) last.text += ch;
    else runs.push(run);
  }
  for (const r of runs) r.text = r.text.replace(/\s+/g, ' ');
  const last = gs[gs.length - 1];
  return { x0: gs[0].x, x1: last.x + last.adv, y: gs[0].y, size: Math.max(...gs.map((g) => g.size)), runs, text: runs.map((r) => r.text).join('') };
}

// ---------------------------------------------------------------------------------------------
// ruling lines → table regions
// ---------------------------------------------------------------------------------------------
function linesOf(paths: XPath[]): { h: GLine[]; v: GLine[] } {
  const h: GLine[] = [], v: GLine[] = [];
  const push = (x0: number, y0: number, x1: number, y1: number, color: string, w: number) => {
    if (Math.abs(y1 - y0) < 0.6 && Math.abs(x1 - x0) > 2) h.push({ x0: Math.min(x0, x1), x1: Math.max(x0, x1), y0: (y0 + y1) / 2, y1: (y0 + y1) / 2, color, w });
    else if (Math.abs(x1 - x0) < 0.6 && Math.abs(y1 - y0) > 2) v.push({ x0: (x0 + x1) / 2, x1: (x0 + x1) / 2, y0: Math.min(y0, y1), y1: Math.max(y0, y1), color, w });
  };
  for (const p of paths) {
    const [bx0, by0, bx1, by1] = p.bbox;
    if (p.fill && !p.stroke && isRect(p) && Math.min(bx1 - bx0, by1 - by0) < 1.5) {
      if (bx1 - bx0 >= by1 - by0) push(bx0, (by0 + by1) / 2, bx1, (by0 + by1) / 2, p.fill.color, by1 - by0);
      else push((bx0 + bx1) / 2, by0, (bx0 + bx1) / 2, by1, p.fill.color, bx1 - bx0);
      continue;
    }
    if (!p.stroke || p.stroke.color === 'FFFFFF') continue;
    let start: number[] | null = null, cur: number[] | null = null;
    for (const c of p.cmds) {
      if (c.t === 'M') { start = cur = c.p; continue; }
      if (c.t === 'L' && cur) { push(cur[0], cur[1], c.p[0], c.p[1], p.stroke.color, p.stroke.width); cur = c.p; continue; }
      if (c.t === 'Z' && cur && start) { push(cur[0], cur[1], start[0], start[1], p.stroke.color, p.stroke.width); cur = start; continue; }
      if (c.t === 'C') cur = [c.p[4], c.p[5]];
    }
  }
  return { h, v };
}

const isWhite = (c: string) => /^(F[A-F]){3}$/i.test(c);

/**
 * Areas of a page drawn as artwork: charts, logos, icons, diagrams. Word can't hold PDF vector drawings
 * in normal text flow, so each area goes into the Word file as a picture of exactly that area (with
 * its labels), while the rest of the page stays editable text and tables.
 * Drawings touching each other form one area; an area is artwork when it has curves or slanted lines,
 * or many filled shapes with no text in them (bars of a chart). A plain box around text is not artwork.
 */
export function artRegions(p: PageLayout): R[] {
  const pageArea = p.w * p.h;
  const text = p.glyphs.filter((g) => !g.space && g.c.trim());
  const textIn = (b: R) => text.filter((g) => { const cx = g.x + g.adv / 2, cy = g.y - g.size * 0.3; return cx > b[0] && cx < b[2] && cy > b[1] && cy < b[3]; }).length;
  const cand = p.paths.filter((x) => {
    const [a, b, c, d] = x.bbox;
    if ((c - a) * (d - b) > pageArea * 0.5) return false; // page backgrounds and page frames
    if (x.fill && !x.stroke && isWhite(x.fill.color)) return false;
    return c - a > 0.3 || d - b > 0.3;
  });
  const curvy = (x: XPath) => x.cmds.some((c) => c.t === 'C') || x.cmds.some((c, i) => {
    if (c.t !== 'L' || i === 0) return false;
    const q = x.cmds[i - 1].p; if (!q || q.length < 2) return false;
    const dx = Math.abs(c.p[0] - q[q.length - 2]), dy = Math.abs(c.p[1] - q[q.length - 1]);
    return dx > 1 && dy > 1;
  });
  // group drawings that touch (sweep over x keeps this fast on charts with thousands of shapes)
  const idx = cand.map((_, i) => i).sort((i, j) => cand[i].bbox[0] - cand[j].bbox[0]);
  const parent = cand.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const pad = 3;
  for (let a = 0; a < idx.length; a++) {
    const A = cand[idx[a]].bbox;
    for (let b = a + 1; b < idx.length; b++) {
      const B = cand[idx[b]].bbox;
      if (B[0] > A[2] + pad) break;
      if (B[1] <= A[3] + pad && A[1] <= B[3] + pad) parent[find(idx[a])] = find(idx[b]);
    }
  }
  const groups = new Map<number, XPath[]>();
  cand.forEach((x, i) => { const k = find(i); (groups.get(k) ?? groups.set(k, []).get(k)!).push(x); });
  let out: R[] = [];
  for (const g of groups.values()) {
    const box: R = [Math.min(...g.map((x) => x.bbox[0])), Math.min(...g.map((x) => x.bbox[1])), Math.max(...g.map((x) => x.bbox[2])), Math.max(...g.map((x) => x.bbox[3]))];
    const w = box[2] - box[0], h = box[3] - box[1];
    if (w < 6 || h < 6) continue;
    const curves = g.filter(curvy).length;
    // filled shapes thinner than 2pt are drawn rules (table lines), not chart bars
    const emptyFills = g.filter((x) => x.fill && isRect(x) && Math.min(x.bbox[2] - x.bbox[0], x.bbox[3] - x.bbox[1]) >= 2 && !textIn(x.bbox)).length;
    if (!(curves > 0 || emptyFills >= 6)) continue;
    const words = textIn(box);
    if (g.length <= 3 && words >= 20) continue; // a rounded box around a paragraph: keep the text editable
    if (curves === 0 && words > emptyFills * 3) continue; // a table with shaded rows, not a chart
    out.push(box);
  }
  // a short box right beside a picture (a note next to a badge) can't sit beside it in normal text
  // flow without pushing the page longer, so it joins the picture
  // a frame drawn around a chart (with its title, axis labels and legend inside) is part of it
  out = out.map((b) => {
    const area = (b[2] - b[0]) * (b[3] - b[1]);
    let best: R = b;
    for (const x of p.paths) {
      const f = x.bbox, fa = (f[2] - f[0]) * (f[3] - f[1]);
      if (fa > pageArea * 0.9 || fa > area * 2.5) continue;
      if (f[0] <= b[0] + 1 && f[1] <= b[1] + 1 && f[2] >= b[2] - 1 && f[3] >= b[3] - 1 && fa > (best[2] - best[0]) * (best[3] - best[1])) best = f;
    }
    return best;
  });
  const raw = out.slice();
  out = out.map((b) => {
    const h = b[3] - b[1];
    if (h > 120) return b;
    let r = b;
    for (const x of cand) {
      const [a0, a1, a2, a3] = x.bbox;
      const ov = Math.min(a3, r[3]) - Math.max(a1, r[1]);
      const gap = Math.max(a0 - r[2], r[0] - a2);
      if (a3 - a1 <= h * 1.6 && ov >= 0.5 * (a3 - a1) && gap >= -1 && gap < 40) r = [Math.min(r[0], a0), Math.min(r[1], a1), Math.max(r[2], a2), Math.max(r[3], a3)];
    }
    return r;
  });
  // take in the labels around a chart (axis values, legend, title) and merge areas that now overlap
  out = out.map((b, bi) => {
    // labels beside the drawing (axis values) up to 45pt away; above or below only 8pt, except at its
    // left and right edges where the top axis value sits
    const near = text.filter((g) => {
      const cx = g.x + g.adv / 2, cy = g.y - g.size * 0.3;
      if (cx < b[0] - 45 || cx > b[2] + 45) return false;
      if (raw.some((o, oi) => oi !== bi && cx > o[0] && cx < o[2] && cy > o[1] && cy < o[3])) return false; // another drawing's label
      const edge = cx < b[0] + 40 || cx > b[2] - 40;
      return cy > b[1] - (edge ? 26 : 8) && cy < b[3] + 8;
    });
    return [Math.min(b[0], ...near.map((g) => g.x)), Math.min(b[1], ...near.map((g) => g.y - g.size)), Math.max(b[2], ...near.map((g) => g.x + g.adv)), Math.max(b[3], ...near.map((g) => g.y + g.size * 0.25))] as R;
  });
  for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) {
    const A = out[i], B = out[j];
    if (A[0] < B[2] && B[0] < A[2] && A[1] < B[3] && B[1] < A[3]) {
      out[i] = [Math.min(A[0], B[0]), Math.min(A[1], B[1]), Math.max(A[2], B[2]), Math.max(A[3], B[3])];
      out.splice(j, 1); j = i;
    }
  }
  return out.map((b) => [Math.max(0, b[0] - 1), Math.max(0, b[1] - 1), Math.min(p.w, b[2] + 1), Math.min(p.h, b[3] + 1)] as R);
}

/** Groups of ruling lines that touch each other: each group with enough lines is one table. */
function regions(h: GLine[], v: GLine[]): { box: R; h: GLine[]; v: GLine[] }[] {
  const all = [...h.map((l) => ({ l, hz: true })), ...v.map((l) => ({ l, hz: false }))];
  const parent = all.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const tol = 2.5;
  const touch = (a: GLine, b: GLine) => a.x0 <= b.x1 + tol && b.x0 <= a.x1 + tol && a.y0 <= b.y1 + tol && b.y0 <= a.y1 + tol;
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
    if (all[i].hz === all[j].hz && all[i].hz) continue; // horizontal lines join only through verticals
    if (touch(all[i].l, all[j].l)) parent[find(i)] = find(j);
  }
  const groups = new Map<number, { h: GLine[]; v: GLine[] }>();
  all.forEach((a, i) => {
    const k = find(i);
    const g = groups.get(k) ?? groups.set(k, { h: [], v: [] }).get(k)!;
    (a.hz ? g.h : g.v).push(a.l);
  });
  const out: { box: R; h: GLine[]; v: GLine[] }[] = [];
  for (const g of groups.values()) {
    if (g.h.length < 2 || g.v.length < 2) continue;
    const ls = [...g.h, ...g.v];
    out.push({ box: [Math.min(...ls.map((l) => l.x0)), Math.min(...ls.map((l) => l.y0)), Math.max(...ls.map((l) => l.x1)), Math.max(...ls.map((l) => l.y1))], h: g.h, v: g.v });
  }
  // boxes side by side (overlapping in height) become one table, so they stay side by side
  out.sort((a, b) => a.box[1] - b.box[1]);
  for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) {
    const A = out[i], B = out[j];
    const ov = Math.min(A.box[3], B.box[3]) - Math.max(A.box[1], B.box[1]);
    if (ov > 0.4 * Math.min(A.box[3] - A.box[1], B.box[3] - B.box[1])) {
      A.h.push(...B.h); A.v.push(...B.v);
      A.box = [Math.min(A.box[0], B.box[0]), Math.min(A.box[1], B.box[1]), Math.max(A.box[2], B.box[2]), Math.max(A.box[3], B.box[3])];
      out.splice(j, 1); j = i;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// XML
// ---------------------------------------------------------------------------------------------
function runXml(r: Run): string {
  const f = xmlEscape(r.fam);
  let pr = `<w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:cs="${f}"/>`;
  if (r.b) pr += '<w:b/>';
  if (r.i) pr += '<w:i/>';
  if (r.color && r.color !== '000000') pr += `<w:color w:val="${r.color}"/>`;
  pr += `<w:sz w:val="${r.hp}"/><w:szCs w:val="${r.hp}"/>`;
  return `<w:r><w:rPr>${pr}</w:rPr><w:t xml:space="preserve">${xmlEscape(r.text)}</w:t></w:r>`;
}

interface Ctx { ml: number; mt: number; mb: number; contentW: number; pageW: number; pageBreak: boolean; images: FlowImage[]; }

function paraXml(ctx: Ctx, opts: { indent?: number; before?: number; align?: 'center' | 'right'; tabs?: number[]; rtl?: boolean; line?: number; keepNext?: boolean }, content: string): string {
  // Word drops "space before" on the first paragraph of a page, so the gap at the top of a new page
  // is an exact-height spacer line instead
  if (ctx.pageBreak && (opts.before ?? 0) > 1.5) return spacerXml(ctx, opts.before!) + paraXml(ctx, { ...opts, before: 0 }, content);
  let pPr = '';
  if (ctx.pageBreak) { pPr += '<w:pageBreakBefore/>'; ctx.pageBreak = false; }
  if (opts.keepNext) pPr += '<w:keepNext/>';
  if (opts.tabs?.length) pPr += `<w:tabs>${opts.tabs.map((t) => `<w:tab w:val="left" w:pos="${Math.round(t * TW)}"/>`).join('')}</w:tabs>`;
  if (opts.rtl) pPr += '<w:bidi/>';
  const before = Math.max(0, Math.round((opts.before ?? 0) * TW));
  pPr += `<w:spacing w:before="${before}" w:after="0"${opts.line ? ` w:line="${opts.line}" w:lineRule="auto"` : ''}/>`;
  const ind = Math.max(0, Math.round((opts.indent ?? 0) * TW));
  if (ind && !opts.align) pPr += `<w:ind w:left="${ind}"/>`;
  if (opts.align) pPr += `<w:jc w:val="${opts.align}"/>`;
  return `<w:p><w:pPr>${pPr}</w:pPr>${content}</w:p>`;
}

/**
 * The paragraph of an empty cell. Word gives an empty paragraph a full line, so in thin rows (box
 * edges, double lines) it would push the row taller than in the PDF: those get a hairline paragraph.
 * Cells tall enough to write in keep a normal-size line, so typed text is a normal size.
 */
function emptyPara(h: number): string {
  if (h < 11) return '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/><w:szCs w:val="2"/></w:rPr></w:pPr></w:p>';
  const hp = Math.max(12, Math.min(22, Math.floor((h / 1.25) * 2)));
  return `<w:p><w:pPr><w:spacing w:before="0" w:after="0"/><w:rPr><w:sz w:val="${hp}"/><w:szCs w:val="${hp}"/></w:rPr></w:pPr></w:p>`;
}

/** One text row inside a cell: indent to where it starts; other pieces of the row keep their places with tab stops. */
function cellPara(row: Row, left: number, right: number): string {
  const first = row.pieces[0];
  const last = row.pieces[row.pieces.length - 1];
  const w = right - left;
  let jc = '', ind = 0;
  if (row.pieces.length === 1 && Math.abs((first.x0 + first.x1) / 2 - (left + right) / 2) < w * 0.04 && first.x0 - left > 6) jc = '<w:jc w:val="center"/>';
  else if (row.pieces.length === 1 && right - last.x1 < 3 && first.x0 - left > 12) jc = '<w:jc w:val="right"/>';
  else ind = Math.max(0, first.x0 - left);
  const tabs = row.pieces.slice(1).map((pc) => `<w:tab w:val="left" w:pos="${Math.round((pc.x0 - left) * TW)}"/>`).join('');
  const content = row.pieces.map((pc, j) => (j ? '<w:r><w:tab/></w:r>' : '') + pc.runs.map(runXml).join('')).join('');
  return `<w:p><w:pPr>${tabs ? `<w:tabs>${tabs}</w:tabs>` : ''}<w:spacing w:before="0" w:after="0"/>${ind > 1 ? `<w:ind w:left="${Math.round(ind * TW)}"/>` : ''}${jc}</w:pPr>${content}</w:p>`;
}

/** An empty paragraph exactly `gap` points tall (keeps the PDF's vertical spacing before a table). */
function spacerXml(ctx: Ctx, gap: number): string {
  const brk = ctx.pageBreak ? '<w:pageBreakBefore/>' : '';
  ctx.pageBreak = false;
  return `<w:p><w:pPr>${brk}<w:spacing w:before="0" w:after="0" w:line="${Math.max(20, Math.round(Math.max(1, gap) * TW))}" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/></w:rPr></w:pPr></w:p>`;
}

function tableXml(ctx: Ctx, t: GridTable, gap: number, glyphs: XGlyph[]): string {
  const C = t.colW.length, R = t.rowH.length;
  const owner: number[][] = Array.from({ length: R }, () => new Array(C).fill(-1));
  t.cells.forEach((cell, i) => { for (let r = 0; r < cell.rs; r++) for (let c = 0; c < cell.cs; c++) if (owner[cell.r + r]) owner[cell.r + r][cell.c + c] = i; });
  const tw = t.colW.map((w) => Math.max(1, Math.round(w * TW)));
  const xs = [t.x0];
  for (const w of t.colW) xs.push(xs[xs.length - 1] + w);
  const ys = [t.y0];
  for (const h of t.rowH) ys.push(ys[ys.length - 1] + h);
  const PAD = 2; // cell margin (pt), = 40 twips below
  const side = (name: string, on?: boolean) => `<w:${name} w:val="${on ? 'single' : 'nil'}" w:sz="4" w:space="0" w:color="auto"/>`;
  const rows: string[] = [];
  for (let r = 0; r < R; r++) {
    const tcs: string[] = [];
    for (let c = 0; c < C;) {
      const oi = owner[r][c];
      if (oi < 0) { tcs.push(`<w:tc><w:tcPr><w:tcW w:w="${tw[c]}" w:type="dxa"/><w:tcBorders>${side('top')}${side('left')}${side('bottom')}${side('right')}</w:tcBorders></w:tcPr>${emptyPara(t.rowH[r])}</w:tc>`); c++; continue; }
      const cell = t.cells[oi];
      const w = tw.slice(c, c + cell.cs).reduce((a, b) => a + b, 0);
      const span = cell.cs > 1 ? `<w:gridSpan w:val="${cell.cs}"/>` : '';
      const start = cell.r === r;
      const vm = cell.rs > 1 ? `<w:vMerge${start ? ' w:val="restart"' : ''}/>` : '';
      const b = cell.border;
      const borders = `<w:tcBorders>${side('top', b.t)}${side('left', b.l)}${side('bottom', b.b)}${side('right', b.r)}</w:tcBorders>`;
      const shd = cell.fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${cell.fill}"/>` : '';
      let content = emptyPara(start ? ys[cell.r + cell.rs] - ys[cell.r] : t.rowH[r]);
      if (start) {
        const cx0 = xs[cell.c], cx1 = xs[cell.c + cell.cs], cy0 = ys[cell.r], cy1 = ys[cell.r + cell.rs];
        const inCell = glyphs.filter((g) => { const gx = g.x + g.adv / 2, gy = g.y - g.size * 0.3; return gx > cx0 && gx < cx1 && gy > cy0 && gy < cy1; });
        const rows = rowsOf(inCell);
        if (rows.length) {
          // Word's natural line (about 1.17 × the font size) can be taller than the PDF's row, which
          // would make the row, and everything below it, taller: those lines get the PDF's own pitch
          const pitch = (cy1 - cy0 - 0.5) / rows.length;
          content = rows.map((row) => {
            const xml = cellPara(row, cx0 + PAD, cx1 - PAD);
            if (pitch >= row.size * 1.17) return xml;
            const line = Math.round(Math.max(row.size * 0.95, pitch) * TW);
            return xml.replace('<w:spacing w:before="0" w:after="0"/>', `<w:spacing w:before="0" w:after="0" w:line="${line}" w:lineRule="exact"/>`);
          }).join('');
        }
      }
      tcs.push(`<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${span}${vm}${borders}${shd}<w:vAlign w:val="center"/></w:tcPr>${content}</w:tc>`);
      c += cell.cs;
    }
    rows.push(`<w:tr><w:trPr><w:trHeight w:val="${Math.max(1, Math.round(t.rowH[r] * TW) - 10)}" w:hRule="atLeast"/><w:cantSplit/></w:trPr>${tcs.join('')}</w:tr>`);
  }
  const ind = Math.round((t.x0 - ctx.ml) * TW);
  const spacer = gap > 1.5 || ctx.pageBreak ? spacerXml(ctx, gap) : '';
  return spacer +
    `<w:tbl><w:tblPr><w:tblW w:w="${tw.reduce((a, b) => a + b, 0)}" w:type="dxa"/><w:tblInd w:w="${ind}" w:type="dxa"/><w:tblLayout w:type="fixed"/>` +
    '<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="40" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="40" w:type="dxa"/></w:tblCellMar>' +
    `<w:tblLook w:val="0000"/></w:tblPr><w:tblGrid>${tw.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${rows.join('')}</w:tbl>`;
}

// ---------------------------------------------------------------------------------------------
// page
// ---------------------------------------------------------------------------------------------
type Pic = { top: number; bottom: number; x: number; w: number; h: number; img: FlowImage };
type Item = { kind: 'row'; top: number; row: Row } | { kind: 'table'; top: number; t: GridTable; bottom: number; glyphs: XGlyph[] }
  | { kind: 'image'; top: number; bottom: number; pics: Pic[] }
  | { kind: 'side'; top: number; bottom: number; pics: Pic[]; rows: Row[]; picsLeft: boolean };

const picRun = (ctx: Ctx, it: Pic): string => {
  const id = ctx.images.push(it.img);
  const cx = Math.round(it.w * EMU), cy = Math.round(it.h * EMU);
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="Picture ${id}"/>` +
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>' +
    `<pic:nvPicPr><pic:cNvPr id="${id}" name="Picture ${id}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
};

/** Pictures in one band: one line of inline pictures, each at its x (tab stops), starting at `left`. */
function picsContent(ctx: Ctx, pics: Pic[], left: number): { content: string; tabs: number[]; indent: number } {
  const ps = pics.slice().sort((a, b) => a.x - b.x);
  return {
    indent: ps[0].x - left,
    tabs: ps.slice(1).map((q) => q.x - left),
    content: ps.map((q, j) => (j ? '<w:r><w:tab/></w:r>' : '') + picRun(ctx, q)).join(''),
  };
}

/** Pictures of a band grouped into columns (pictures stacked above each other share a column). */
function picColumns(pics: Pic[]): Pic[][] {
  const cols: Pic[][] = [];
  for (const q of pics.slice().sort((a, b) => a.x - b.x)) {
    const c = cols.find((col) => col.some((z) => q.x < z.x + z.w - 2 && q.x + q.w > z.x + 2));
    if (c) c.push(q); else cols.push([q]);
  }
  for (const c of cols) c.sort((a, b) => a.top - b.top);
  return cols;
}

/** A band with stacked pictures: a borderless table, one cell per column, pictures stacked in it. */
function picTableXml(ctx: Ctx, pics: Pic[], top: number, gap: number): string {
  const cols = picColumns(pics);
  const edges = cols.map((c) => [Math.min(...c.map((q) => q.x)), Math.max(...c.map((q) => q.x + q.w))]);
  const left = Math.max(ctx.ml - 30, edges[0][0]);
  const bounds = [left, ...edges.slice(1).map((e, i) => (edges[i][1] + e[0]) / 2), edges[edges.length - 1][1] + 2];
  const tw = cols.map((_, k) => Math.max(1, Math.round((bounds[k + 1] - bounds[k]) * TW)));
  const cells = cols.map((col, k) => {
    let prev = top;
    const paras = col.map((q) => {
      const xml = `<w:p><w:pPr><w:spacing w:before="${Math.max(0, Math.round((q.top - prev) * TW))}" w:after="0"/>${q.x - bounds[k] > 1 ? `<w:ind w:left="${Math.round((q.x - bounds[k]) * TW)}"/>` : ''}</w:pPr>${picRun(ctx, q)}</w:p>`;
      prev = q.bottom;
      return xml;
    }).join('');
    return `<w:tc><w:tcPr><w:tcW w:w="${tw[k]}" w:type="dxa"/></w:tcPr>${paras}</w:tc>`;
  }).join('');
  return spacerXml(ctx, gap) + borderlessTbl(ctx, tw, left) + `<w:tr><w:trPr><w:cantSplit/></w:trPr>${cells}</w:tr></w:tbl>`;
}

function borderlessTbl(ctx: Ctx, tw: number[], left: number): string {
  const none = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((b) => `<w:${b} w:val="nil"/>`).join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="${tw.reduce((a, b) => a + b, 0)}" w:type="dxa"/><w:tblInd w:w="${Math.round((left - ctx.ml) * TW)}" w:type="dxa"/><w:tblBorders>${none}</w:tblBorders><w:tblLayout w:type="fixed"/>` +
    `<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="0" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar></w:tblPr>` +
    `<w:tblGrid>${tw.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>`;
}

/**
 * Pictures with text beside them (a logo next to a heading, a photo next to a paragraph): a borderless
 * two-column table, pictures in one cell and the text in the other, so both stay side by side as in the PDF.
 */
function sideXml(ctx: Ctx, it: Extract<Item, { kind: 'side' }>, gap: number): string {
  const px0 = Math.min(...it.pics.map((q) => q.x)), px1 = Math.max(...it.pics.map((q) => q.x + q.w));
  const tx0 = Math.min(...it.rows.map((r) => r.pieces[0].x0)), tx1 = Math.max(...it.rows.map((r) => r.pieces[r.pieces.length - 1].x1));
  const left = Math.max(ctx.ml - 30, Math.min(px0, tx0));
  const right = Math.max(px1, tx1) + 2;
  const mid = it.picsLeft ? (px1 + tx0) / 2 : (tx1 + px0) / 2;
  const cols = it.picsLeft ? [[left, mid], [mid, right]] : [[left, mid], [mid, right]];
  const tw = cols.map(([a, b]) => Math.max(1, Math.round((b - a) * TW)));
  const picCell = (a: number) => {
    const pc = picsContent(ctx, it.pics, a);
    const tabs = pc.tabs.length ? `<w:tabs>${pc.tabs.map((x) => `<w:tab w:val="left" w:pos="${Math.round(x * TW)}"/>`).join('')}</w:tabs>` : '';
    const before = Math.min(...it.pics.map((q) => q.top)) - it.top;
    return `<w:p><w:pPr>${tabs}<w:spacing w:before="${Math.max(0, Math.round(before * TW))}" w:after="0"/>${pc.indent > 1 ? `<w:ind w:left="${Math.round(pc.indent * TW)}"/>` : ''}</w:pPr>${pc.content}</w:p>`;
  };
  const textCell = (a: number, b: number) => {
    let prev = it.top;
    return it.rows.map((r) => {
      const top = r.y - r.size * 0.9;
      const xml = cellPara(r, a, b).replace('<w:spacing w:before="0"', `<w:spacing w:before="${Math.max(0, Math.round((top - prev) * TW))}"`);
      prev = r.y + r.size * 0.3;
      return xml;
    }).join('');
  };
  const cell = (k: number) => {
    const [a, b] = cols[k];
    const isPic = (k === 0) === it.picsLeft;
    return `<w:tc><w:tcPr><w:tcW w:w="${tw[k]}" w:type="dxa"/></w:tcPr>${isPic ? picCell(a) : textCell(a, b)}</w:tc>`;
  };
  return spacerXml(ctx, gap) + borderlessTbl(ctx, tw, left) + `<w:tr><w:trPr><w:cantSplit/></w:trPr>${cell(0)}${cell(1)}</w:tr></w:tbl>`;
}

async function pageXml(p: PageLayout, pi: number, ctx: Ctx, resolve: FlowImageResolver | null, rep: FlowReport): Promise<string> {
  // artwork areas become pictures: their text and drawings are in the picture
  const art = p.art ?? artRegions(p).map((bbox) => ({ bbox, img: null }));
  const inside = (b: R, x: number, y: number) => x >= b[0] - 0.5 && x <= b[2] + 0.5 && y >= b[1] - 0.5 && y <= b[3] + 0.5;
  const inArt = (x: number, y: number) => art.some((a) => inside(a.bbox, x, y));
  p = { ...p,
    glyphs: p.glyphs.filter((g) => !inArt(g.x + g.adv / 2, g.y - g.size * 0.3)),
    // drawings inside a picture area, and the frame drawn just around it, are in the picture
    paths: p.paths.filter((x) => !art.some((a) => x.bbox[0] >= a.bbox[0] - 15 && x.bbox[1] >= a.bbox[1] - 15 && x.bbox[2] <= a.bbox[2] + 15 && x.bbox[3] <= a.bbox[3] + 15)),
    images: p.images.filter((im) => !(inArt(im.bbox[0] + 1, im.bbox[1] + 1) && inArt(im.bbox[2] - 1, im.bbox[3] - 1))),
  };
  let glyphs = dedupe(p.glyphs);
  // small empty squares (tick boxes) → ☐ in the text, not table columns
  const squares = p.paths.filter((x) => {
    if (!x.stroke || !isRect(x)) return false;
    const [a, b, c, d] = x.bbox, w = c - a, h = d - b;
    return w >= 6 && w <= 18 && h >= 6 && h <= 18 && w / h > 0.7 && w / h < 1.4 &&
      !glyphs.some((g) => !g.space && g.x + g.adv / 2 > a + 0.5 && g.x + g.adv / 2 < c - 0.5 && g.y - g.size * 0.3 > b && g.y - g.size * 0.3 < d);
  });
  const sqSet = new Set(squares);
  const seenSq: R[] = [];
  for (const s of squares) {
    const [a, b, c, d] = s.bbox;
    if (seenSq.some((q) => Math.abs(q[0] - a) < 2 && Math.abs(q[1] - b) < 2)) continue; // the same box drawn twice
    seenSq.push(s.bbox);
    const size = (d - b) * 1.15;
    // sit on the baseline of the text next to the box, so it stays in that line
    const near = glyphs.filter((g) => !g.space && g.y > b && g.y < d + (d - b) * 0.6 && Math.abs(g.x - c) < 40);
    const base = near.length ? near.sort((p1, p2) => Math.abs(p1.x - c) - Math.abs(p2.x - c))[0].y : d - (d - b) * 0.12;
    glyphs.push({ c: '☐', x: a - 0.5, y: base, adv: c - a + 1, size, angle: 0, font: 'Segoe UI Symbol', bold: false, italic: false, fallback: 'sans-serif', color: '000000', space: false, seq: s.seq });
  }
  const { h, v } = linesOf(p.paths.filter((x) => !sqSet.has(x)));
  // coloured boxes (title bars, cards, shaded rows) become shaded table cells: their edges join the
  // rules so the boxes form tables, and their colour is the cell shading
  const fills: GRect[] = p.paths.filter((x) => {
    if (!x.fill || !isRect(x) || isWhite(x.fill.color)) return false;
    const [a, b, c, d] = x.bbox;
    return c - a >= 4 && d - b >= 4 && (c - a) * (d - b) < p.w * p.h * 0.5;
  }).map((x) => ({ x0: x.bbox[0], y0: x.bbox[1], x1: x.bbox[2], y1: x.bbox[3], color: x.fill!.color }));
  for (const f of fills) {
    h.push({ x0: f.x0, x1: f.x1, y0: f.y0, y1: f.y0, color: f.color, w: -1 }, { x0: f.x0, x1: f.x1, y0: f.y1, y1: f.y1, color: f.color, w: -1 });
    v.push({ x0: f.x0, x1: f.x0, y0: f.y0, y1: f.y1, color: f.color, w: -1 }, { x0: f.x1, x1: f.x1, y0: f.y0, y1: f.y1, color: f.color, w: -1 });
  }
  const regs = regions(h, v);

  const items: Item[] = [];
  const inTable: boolean[] = new Array(glyphs.length).fill(false);
  for (const rg of regs) {
    const [x0, y0, x1, y1] = rg.box;
    const idx: number[] = [];
    glyphs.forEach((g, i) => {
      if (inTable[i]) return;
      const cx = g.x + g.adv / 2, cy = g.y - g.size * 0.3;
      if (cx >= x0 - 1 && cx <= x1 + 1 && cy >= y0 - 1 && cy <= y1 + 1) idx.push(i);
    });
    const tItems: TItem[] = idx.filter((i) => !glyphs[i].space).map((i) => {
      const g = glyphs[i];
      return { x0: g.x, x1: g.x + g.adv, y: g.y, size: g.size, str: g.c, bold: isBold(g), italic: isItalic(g) };
    });
    const rfills = fills.filter((f) => f.x0 >= x0 - 1 && f.x1 <= x1 + 1 && f.y0 >= y0 - 1 && f.y1 <= y1 + 1);
    const gfx: PageGraphics = { fills: rfills, hlines: rg.h.filter((l) => l.w >= 0), vlines: rg.v.filter((l) => l.w >= 0), images: [], textColors: [] };
    let t = pageGrid(tItems, gfx, { w: p.w, h: p.h });
    // one coloured box on its own (a title bar, a note): a one-cell table
    if (!t && rfills.length === 1) {
      const f = rfills[0];
      t = { cells: [{ r: 0, c: 0, rs: 1, cs: 1, text: '', bold: false, size: 10, border: {}, fill: f.color }] as GridTable['cells'], colW: [f.x1 - f.x0], rowH: [f.y1 - f.y0], y0: f.y0, y1: f.y1, x0: f.x0, rtl: false };
    }
    if (!t) continue;
    idx.forEach((i) => (inTable[i] = true));
    items.push({ kind: 'table', top: t.y0, t, bottom: t.y1, glyphs: idx.map((i) => glyphs[i]) });
    rep.tables++;
  }
  for (const row of rowsOf(glyphs.filter((_, i) => !inTable[i]))) items.push({ kind: 'row', top: row.y - row.size * 0.9, row });
  if (resolve) {
    const pics: Pic[] = [];
    for (const a of art) {
      if (!a.img) continue;
      const [x0, y0, x1, y1] = a.bbox;
      const k = Math.min(1, (p.w - ctx.ml - Math.max(x0, ctx.ml - 30)) / (x1 - x0), (p.h - ctx.mb - Math.max(y0, ctx.mt) - 4) / (y1 - y0));
      pics.push({ top: y0, bottom: y0 + (y1 - y0) * k, x: Math.max(x0, ctx.ml - 30), w: (x1 - x0) * k, h: (y1 - y0) * k, img: a.img });
    }
    for (const im of p.images) {
      const [x0, y0, x1, y1] = im.bbox;
      if (x1 - x0 < 4 || y1 - y0 < 4 || (x1 - x0 > p.w * 0.95 && y1 - y0 > p.h * 0.95)) continue;
      // text written over a picture makes it a background: Word can only do that with a floating
      // picture, so the text is kept and the background left out
      const over = glyphs.some((g) => {
        if (g.space || !g.c.trim()) return false;
        const cx = g.x + g.adv / 2, cy = g.y - g.size * 0.3;
        return cx > x0 + 2 && cx < x1 - 2 && cy > y0 + 2 && cy < y1 - 2;
      });
      if (over) continue;
      // mostly off the page (tiled or bleeding artwork): not visible, so left out
      const vis = Math.max(0, Math.min(x1, p.w) - Math.max(x0, 0)) * Math.max(0, Math.min(y1, p.h) - Math.max(y0, 0));
      if (vis < 0.5 * (x1 - x0) * (y1 - y0)) continue;
      // the same picture drawn again at the same spot (common in exported slides) is kept once
      if (pics.some((q) => Math.abs(q.x - x0) < 1 && Math.abs(q.top - y0) < 1 && Math.abs(q.w - (x1 - x0)) < 1)) continue;
      const img = await resolve(pi, im);
      if (!img) continue;
      // a picture that spills past the margins is shrunk to fit (an inline picture can't go outside them)
      const cx0 = Math.max(x0, ctx.ml - 30), cy0 = Math.max(y0, ctx.mt);
      const k = Math.min(1, (p.w - ctx.ml - cx0) / (x1 - x0), (p.h - ctx.mb - Math.max(y0, ctx.mt) - 4) / (y1 - y0));
      pics.push({ top: cy0, bottom: cy0 + (y1 - y0) * k, x: cx0, w: (x1 - x0) * k, h: (y1 - y0) * k, img });
    }
    // pictures that share a band (side by side) go on one line
    pics.sort((a, b) => a.top - b.top);
    const bands: Pic[][] = [];
    for (const q of pics) {
      const b = bands[bands.length - 1];
      if (b && q.top < Math.max(...b.map((z) => z.bottom)) - 2) b.push(q); else bands.push([q]);
    }
    for (const band of bands) {
      const top = Math.min(...band.map((q) => q.top)), bottom = Math.max(...band.map((q) => q.bottom));
      const px0 = Math.min(...band.map((q) => q.x)), px1 = Math.max(...band.map((q) => q.x + q.w));
      const inBand = (y0: number, y1: number) => y1 > top + 1 && y0 < bottom - 1;
      const rows = items.filter((it): it is Extract<Item, { kind: 'row' }> => it.kind === 'row' && inBand(it.top, it.row.y + it.row.size * 0.3));
      const blocked = items.some((it) => it.kind === 'table' && inBand(it.top, it.bottom));
      const sideOf = (r: Row) => r.pieces[r.pieces.length - 1].x1 <= px0 + 1 ? 'L' : r.pieces[0].x0 >= px1 - 1 ? 'R' : 'X';
      const sides = new Set(rows.map((r) => sideOf(r.row)));
      const stacked = picColumns(band).some((c) => c.length > 1);
      if (rows.length && !blocked && !stacked && sides.size === 1 && !sides.has('X')) {
        for (const r of rows) items.splice(items.indexOf(r), 1);
        const rs = rows.map((r) => r.row).sort((a, b) => a.y - b.y);
        items.push({ kind: 'side', top: Math.min(top, rows[0].top), bottom: Math.max(bottom, ...rs.map((r) => r.y + r.size * 0.3)), pics: band, rows: rs, picsLeft: sides.has('R') });
      } else items.push({ kind: 'image', top, bottom, pics: band });
    }
  }
  items.sort((a, b) => a.top - b.top);


  const out: string[] = [];
  let bottom = ctx.mt;
  for (let k = 0; k < items.length; k++) {
    const it = items[k];
    if (it.kind === 'table') {
      out.push(tableXml(ctx, it.t, it.top - bottom, it.glyphs));
      out.push(spacerXml(ctx, 1)); // Word needs a paragraph after a table
      bottom = it.bottom + 1;
      rep.paragraphs++;
      continue;
    }
    if (it.kind === 'image' && picColumns(it.pics).some((c) => c.length > 1)) {
      out.push(picTableXml(ctx, it.pics, it.top, it.top - bottom));
      out.push(spacerXml(ctx, 1));
      bottom = it.bottom + 1;
      rep.images += it.pics.length;
      continue;
    }
    if (it.kind === 'image') {
      const pc = picsContent(ctx, it.pics, ctx.ml);
      out.push(paraXml(ctx, { indent: pc.indent, before: it.top - bottom, tabs: pc.tabs }, pc.content));
      bottom = it.bottom;
      rep.images += it.pics.length;
      continue;
    }
    if (it.kind === 'side') {
      out.push(sideXml(ctx, it, it.top - bottom));
      out.push(spacerXml(ctx, 1));
      bottom = it.bottom + 1;
      rep.images += it.pics.length;
      rep.paragraphs += it.rows.length;
      continue;
    }
    // a text row; join wrapped prose rows into one paragraph
    const row = it.row;
    const first = row.pieces[0];
    const single = row.pieces.length === 1;
    const centered = single && Math.abs((first.x0 + first.x1) / 2 - ctx.pageW / 2) < ctx.pageW * 0.03 && first.x1 - first.x0 < ctx.contentW * 0.75;
    let runs = first.runs.slice();
    let lastRow = row;
    let lines = 1;
    if (single && !centered) {
      while (k + 1 < items.length && items[k + 1].kind === 'row') {
        const nx = (items[k + 1] as { row: Row }).row;
        const n0 = nx.pieces[0];
        const pitch = nx.y - lastRow.y;
        const prevPiece = lastRow.pieces[0];
        const wide = prevPiece.x1 - prevPiece.x0 > ctx.contentW * 0.72;
        // rows of leader dots / blanks to fill in are form lines, not wrapped prose
        const leader = (t: string) => /[.…_]{5,}\s*$/.test(t) || /^[\s.…_]+$/.test(t);
        if (leader(prevPiece.text) || leader(n0.text)) break;
        if (nx.pieces.length !== 1 || !wide || Math.abs(n0.x0 - first.x0) > 3 || pitch > nx.size * 1.7 || pitch <= 0 || Math.abs(nx.size - row.size) > 0.6) break;
        const tail = runs[runs.length - 1];
        if (/[A-Za-z]-$/.test(tail.text) && /^[a-z]/.test(n0.text)) tail.text = tail.text.slice(0, -1);
        else tail.text += ' ';
        runs = runs.concat(n0.runs);
        lastRow = nx;
        lines++;
        k++;
      }
    }
    // pieces on one line keep their places with tab stops
    const tabs: number[] = [];
    let content = runs.map(runXml).join('');
    if (!single) {
      content = row.pieces.map((pc, j) => {
        if (j > 0) tabs.push(pc.x0 - ctx.ml);
        return (j > 0 ? '<w:r><w:tab/></w:r>' : '') + pc.runs.map(runXml).join('');
      }).join('');
    }
    const lineMult = lines > 1 ? Math.round(((lastRow.y - row.y) / (lines - 1)) / (row.size * 1.15) * 240) : undefined;
    out.push(paraXml(ctx, {
      indent: centered ? 0 : first.x0 - ctx.ml, before: it.top - bottom, align: centered ? 'center' : undefined,
      tabs, rtl: RTL.test(first.text), line: lineMult && lineMult > 200 && lineMult < 400 ? lineMult : undefined,
    }, content));
    bottom = lastRow.y + lastRow.size * 0.3;
    rep.paragraphs++;
  }
  if (!out.length) out.push(paraXml(ctx, {}, ''));
  return out.join('');
}

// ---------------------------------------------------------------------------------------------
// package
// ---------------------------------------------------------------------------------------------
/**
 * Word's largest page is 22 inches (1584pt). A bigger page (slides exported at 1920×1080, posters)
 * would be cut down by Word and its text would wrap onto extra lines, so it is scaled to fit.
 * Scales the layout in place: picture objects stay the same, so image lookups still match.
 */
const WORD_MAX = 1584;
function fitWordPage(p: PageLayout): void {
  const f = Math.min(1, WORD_MAX / p.w, WORD_MAX / p.h);
  if (f >= 1) return;
  const r4 = (b: R): R => [b[0] * f, b[1] * f, b[2] * f, b[3] * f];
  p.w *= f; p.h *= f;
  for (const g of p.glyphs) { g.x *= f; g.y *= f; g.adv *= f; g.size *= f; }
  for (const x of p.paths) {
    x.bbox = r4(x.bbox);
    for (const c of x.cmds) c.p = c.p.map((v) => v * f);
    if (x.stroke) x.stroke.width *= f;
  }
  for (const im of p.images) im.bbox = r4(im.bbox);
  for (const fl of p.fields ?? []) fl.rect = r4(fl.rect);
  for (const a of p.art ?? []) a.bbox = r4(a.bbox);
}

export async function layoutsToFlowDocx(pages: PageLayout[], resolve: FlowImageResolver | null, opts: { title?: string } = {},
  onPage?: (n: number, of: number) => void): Promise<{ bytes: Uint8Array; report: FlowReport }> {
  const rep: FlowReport = { pages: pages.length, tables: 0, paragraphs: 0, images: 0 };
  for (const p of pages) fitWordPage(p);
  const first = pages[0] ?? { w: 595.28, h: 841.89, glyphs: [], paths: [], images: [] };
  // margins from where content starts and ends on any page (between 0.25" and 1"), so nothing on a
  // later page sits outside them and gets pushed down or onto an extra page
  let minX = 72, minY = 72, minB = 72;
  for (const pg of pages) {
    const small = pg.paths.filter((x) => (x.bbox[2] - x.bbox[0]) * (x.bbox[3] - x.bbox[1]) < pg.w * pg.h * 0.5);
    for (const g of pg.glyphs) if (!g.space && g.c.trim()) { minX = Math.min(minX, g.x); minY = Math.min(minY, g.y - g.size); minB = Math.min(minB, pg.h - (g.y + g.size * 0.3)); }
    for (const x of small) { minX = Math.min(minX, x.bbox[0]); minY = Math.min(minY, x.bbox[1]); minB = Math.min(minB, pg.h - x.bbox[3]); }
  }
  const ml = Math.max(18, minX - 2);
  const mt = Math.max(18, minY - 4);
  const mb = Math.max(14, Math.min(mt, minB - 4));
  const ctx: Ctx = { ml, mt, mb: 0, contentW: first.w - 2 * ml, pageW: first.w, pageBreak: false, images: [] };
  const body: string[] = [];
  const m = Math.round(ml * TW), t = Math.round(mt * TW);
  ctx.mb = mb;
  // a Word section per run of same-size pages, so a landscape page stays landscape
  const sectOf = (pg: PageLayout) => {
    const w = Math.round(pg.w * TW), h = Math.round(pg.h * TW);
    return `<w:sectPr><w:pgSz w:w="${w}" w:h="${h}"${w > h ? ' w:orient="landscape"' : ''}/>` +
      `<w:pgMar w:top="${t}" w:right="${m}" w:bottom="${Math.round(mb * TW)}" w:left="${m}" w:header="0" w:footer="0" w:gutter="0"/><w:cols w:space="720"/></w:sectPr>`;
  };
  const same = (a: PageLayout, b: PageLayout) => Math.abs(a.w - b.w) < 1 && Math.abs(a.h - b.h) < 1;
  let newSection = false;
  for (let i = 0; i < pages.length; i++) {
    onPage?.(i + 1, pages.length);
    const pg = pages[i];
    ctx.pageBreak = i > 0 && !newSection; // a new section already starts a new page
    ctx.pageW = pg.w; ctx.contentW = pg.w - 2 * ml;
    body.push(await pageXml(pg, i, ctx, resolve, rep));
    newSection = i + 1 < pages.length && !same(pg, pages[i + 1]);
    if (newSection) body.push(`<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/></w:rPr>${sectOf(pg)}</w:pPr></w:p>`);
    pg.glyphs = []; pg.paths = []; pg.images = [];
  }
  const sect = sectOf(pages[pages.length - 1] ?? first);
  const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${NS}><w:body>${body.join('')}${sect}</w:body></w:document>`;

  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
    '<Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>');
  zip.file('word/_rels/document.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '<Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
    ctx.images.map((m, i) => `<Relationship Id="rIdImg${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${i + 1}.${m.ext}"/>`).join('') +
    '</Relationships>');
  zip.file('word/document.xml', documentXml);
  zip.file('word/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman" w:eastAsia="Times New Roman"/><w:sz w:val="20"/><w:szCs w:val="20"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault>' +
    '<w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
    '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style></w:styles>');
  zip.file('word/settings.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:defaultTabStop w:val="720"/><w:characterSpacingControl w:val="doNotCompress"/><w:compat>' +
    '<w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>');
  zip.file('docProps/core.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    `<dc:title>${xmlEscape(opts.title ?? '')}</dc:title><dc:creator>PDFSherpa</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`);
  ctx.images.forEach((m, i) => zip.file(`word/media/image${i + 1}.${m.ext}`, m.bytes));
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', mimeType: DOCX_MIME });
  return { bytes, report: rep };
}
