/**
 * Where on a page someone should be able to type, so the Word file can be filled in like the form:
 *   1. the PDF's own form fields (pre-filled with their values; tick boxes stay tick boxes),
 *   2. empty drawn boxes (small squares become checkboxes),
 *   3. empty cells of grids drawn with lines (name / date / ID digit boxes, table cells),
 *   4. the free space after a label inside a box ("11. Date of Issue: ______"),
 *   5. rows of leader dots or underscores ("Permanent Address ............").
 * Coordinates are page points from the top-left, like the rest of the layout.
 */
import type { PageLayout, XGlyph } from './pdfExact';
import { isRect } from './pdfExact';
import { pageGrid } from './pdfGrid';
import type { GLine, PageGraphics } from './pdfGraphics';
import type { TItem } from './pdfToTable';

type R = [number, number, number, number];
export interface TypeArea { kind: 'text' | 'check'; rect: R; value: string; checked: boolean; size: number; align: 'ctr' | 'b' | 't'; src?: string; }

const area = (r: R) => Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1]);
const isCheckSize = (r: R) => { const w = r[2] - r[0], h = r[3] - r[1]; return w >= 6 && w <= 18 && h >= 6 && h <= 18 && w / h >= 0.7 && w / h <= 1.4; };

/** Glyphs that are drawn as a form field's appearance but belong to that field (its value). */
export function fieldGlyph(g: XGlyph, p: PageLayout): boolean {
  if (!g.annot || !p.fields?.length) return false;
  const cx = g.x + g.adv / 2, cy = g.y - g.size * 0.3;
  return p.fields.some((f) => cx >= f.rect[0] - 1 && cx <= f.rect[2] + 1 && cy >= f.rect[1] - 1 && cy <= f.rect[3] + 1);
}

export function typeableAreas(p: PageLayout): TypeArea[] {
  const out: TypeArea[] = [];
  const glyphs = p.glyphs.filter((g) => !g.space && g.c.trim() && !fieldGlyph(g, p));
  const textIn = (r: R, m = 0.5) => glyphs.some((g) => {
    const cx = g.x + g.adv / 2, cy = g.y - g.size * 0.3;
    return cx > r[0] + m && cx < r[2] - m && cy > r[1] + m && cy < r[3] - m;
  });
  const taken = (r: R) => out.some((a) => {
    const i: R = [Math.max(r[0], a.rect[0]), Math.max(r[1], a.rect[1]), Math.min(r[2], a.rect[2]), Math.min(r[3], a.rect[3])];
    return area(i) >= 0.4 * Math.min(area(r), area(a.rect) || 1);
  });
  const pageArea = p.w * p.h;
  const add = (a: TypeArea) => {
    const [x0, y0, x1, y1] = a.rect;
    if (x1 - x0 < 6 || y1 - y0 < 6 || area(a.rect) > pageArea * 0.3 || taken(a.rect)) return;
    out.push(a);
  };
  const fit = (h: number) => Math.max(6, Math.min(10.5, h * 0.7));

  // 1. form fields
  for (const f of p.fields ?? []) {
    const h = f.rect[3] - f.rect[1];
    add({ src: 'field', kind: f.kind, rect: f.rect, value: f.value, checked: f.checked, size: Math.min(f.size || 10, fit(h) + 1), align: f.multiline || h > 30 ? 't' : 'ctr' });
  }

  // 2. empty drawn boxes
  for (const path of p.paths) {
    if (!path.stroke || !isRect(path)) continue;
    const r = path.bbox;
    if (textIn(r)) continue;
    add({ src: 'box', kind: isCheckSize(r) ? 'check' : 'text', rect: inset(r, 0.8), value: '', checked: false, size: fit(r[3] - r[1]), align: 'ctr' });
  }

  // 3 + 4. grids drawn with lines: empty cells, and the room after a label
  const gfx = linesOf(p);
  if (gfx.hlines.length >= 3 && gfx.vlines.length >= 2) {
    const items: TItem[] = glyphs.map((g) => ({ x0: g.x, x1: g.x + g.adv, y: g.y, size: g.size, str: g.c, bold: g.bold, italic: g.italic }));
    const grid = pageGrid(items, gfx, { w: p.w, h: p.h });
    if (grid) {
      const xs = [grid.x0];
      for (const w of grid.colW) xs.push(xs[xs.length - 1] + w);
      const ys = [grid.y0];
      for (const h of grid.rowH) ys.push(ys[ys.length - 1] + h);
      for (const c of grid.cells) {
        if (!(c.border.t && c.border.b && c.border.l && c.border.r)) continue; // only closed boxes
        const r: R = [xs[c.c], ys[c.r], xs[c.c + c.cs], ys[c.r + c.rs]];
        const h = r[3] - r[1];
        if (h < 7) continue;
        if (!textIn(r)) {
          add({ src: 'cell', kind: isCheckSize(r) ? 'check' : 'text', rect: inset(r, 1), value: '', checked: false, size: fit(h), align: h > 30 ? 't' : 'ctr' });
          continue;
        }
        // a labelled box: the space to the right of its text
        const inside = glyphs.filter((g) => { const cx = g.x + g.adv / 2, cy = g.y - g.size * 0.3; return cx > r[0] && cx < r[2] && cy > r[1] && cy < r[3]; });
        const right = Math.max(...inside.map((g) => g.x + g.adv));
        const top = Math.min(...inside.map((g) => g.y - g.size));
        const bottom = Math.max(...inside.map((g) => g.y + g.size * 0.25));
        const free: R = [right + 4, r[1] + 1, r[2] - 1, r[3] - 1];
        // only when the label sits on one line and leaves real room
        if (free[2] - free[0] >= 30 && bottom - top < h * 0.9) add({ src: 'label', kind: 'text', rect: free, value: '', checked: false, size: fit(h), align: 'ctr' });
      }
    }
  }

  // 5. leader dots / underscores
  let run: XGlyph[] = [];
  const flush = () => {
    if (run.length >= 6) {
      const a = run[0], z = run[run.length - 1];
      const size = Math.max(...run.map((g) => g.size));
      if (z.x + z.adv - a.x >= 30) {
        add({ src: 'dots', kind: 'text', rect: [a.x, a.y - size * 1.15, z.x + z.adv, a.y + size * 0.35], value: '', checked: false, size: Math.max(8, Math.min(11, size)), align: 'b' });
      }
    }
    run = [];
  };
  for (const g of p.glyphs) {
    if (g.angle !== 0) { flush(); continue; }
    const dot = /^[.…_‥·]+$/.test(g.c);
    if (!dot) { if (!(g.space && run.length)) flush(); continue; }
    const last = run[run.length - 1];
    if (last && (Math.abs(g.y - last.y) > g.size * 0.3 || g.x < last.x || g.x - (last.x + last.adv) > g.size * 1.5)) flush();
    run.push(g);
  }
  flush();
  return out;
}

const inset = (r: R, d: number): R => [r[0] + d, r[1] + d, r[2] - d, r[3] - d];

/** The page's straight rules (stroked lines and box edges, hairline filled bars) for the grid finder. */
function linesOf(p: PageLayout): PageGraphics {
  const hlines: GLine[] = [], vlines: GLine[] = [];
  const push = (x0: number, y0: number, x1: number, y1: number, color: string, w: number) => {
    if (Math.abs(y1 - y0) < 0.6 && Math.abs(x1 - x0) > 2) hlines.push({ x0: Math.min(x0, x1), x1: Math.max(x0, x1), y0: (y0 + y1) / 2, y1: (y0 + y1) / 2, color, w });
    else if (Math.abs(x1 - x0) < 0.6 && Math.abs(y1 - y0) > 2) vlines.push({ x0: (x0 + x1) / 2, x1: (x0 + x1) / 2, y0: Math.min(y0, y1), y1: Math.max(y0, y1), color, w });
  };
  for (const path of p.paths) {
    const [bx0, by0, bx1, by1] = path.bbox;
    if (path.fill && !path.stroke && isRect(path) && Math.min(bx1 - bx0, by1 - by0) < 1.5) {
      if (bx1 - bx0 >= by1 - by0) push(bx0, (by0 + by1) / 2, bx1, (by0 + by1) / 2, path.fill.color, by1 - by0);
      else push((bx0 + bx1) / 2, by0, (bx0 + bx1) / 2, by1, path.fill.color, bx1 - bx0);
      continue;
    }
    if (!path.stroke) continue;
    let start: number[] | null = null, cur: number[] | null = null;
    for (const c of path.cmds) {
      if (c.t === 'M') { start = cur = c.p; continue; }
      if (c.t === 'L' && cur) { push(cur[0], cur[1], c.p[0], c.p[1], path.stroke.color, path.stroke.width); cur = c.p; continue; }
      if (c.t === 'Z' && cur && start) { push(cur[0], cur[1], start[0], start[1], path.stroke.color, path.stroke.width); cur = start; continue; }
      if (c.t === 'C') cur = [c.p[4], c.p[5]];
    }
  }
  return { fills: [], hlines, vlines, images: [], textColors: [] };
}
