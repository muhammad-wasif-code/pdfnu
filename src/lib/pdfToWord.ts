/**
 * PDF → Word blocks. Pages that draw a ruled grid (forms, boxed layouts) are rebuilt as real Word
 * tables with their boxes; ordinary pages stay flowing text with headings, lists, bold and italic.
 * Text above or below a table on the same page is kept as paragraphs.
 */
import type { DocxBlock } from './docxWrite';
import { type MdLine, toBlocks } from './markdown';
import { itemsFromTextContent, type TItem } from './pdfToTable';
import { pageGraphics, colorsForItems } from './pdfGraphics';
import { pageGrid } from './pdfGrid';

function fontStyle(f: any): { b: boolean; i: boolean } {
  const name = String(f?.name ?? f?.loadedName ?? '');
  return { b: !!f?.bold || !!f?.black || /bold|black|heavy|semibold|demi/i.test(name), i: !!f?.italic || /italic|oblique/i.test(name) };
}

/** Group a page's items into text lines (for the paragraph flow), top-down. */
function linesFromItems(items: TItem[], pageW: number, pageIdx: number): MdLine[] {
  const sorted = items.filter((i) => i.str.trim()).sort((a, b) => a.y - b.y || a.x0 - b.x0);
  const lines: MdLine[] = [];
  let cur: (MdLine & { runs: { text: string; b: boolean; i: boolean }[] }) | null = null;
  for (const it of sorted) {
    const st = { b: !!it.bold, i: !!it.italic };
    if (!cur || Math.abs(it.y - cur.y) > Math.max(it.size, cur.size) * 0.5) {
      if (cur) lines.push(cur);
      cur = { text: it.str, size: it.size, y: it.y, x: it.x0, page: pageIdx, x1: it.x1, pageW, runs: [{ text: it.str, ...st }] };
    } else {
      const sep = it.x0 - (cur.x1 ?? it.x0) > it.size * 0.25 ? ' ' : '';
      cur.text += sep + it.str;
      cur.size = Math.max(cur.size, it.size);
      cur.x1 = Math.max(cur.x1 ?? it.x1, it.x1);
      const last = cur.runs[cur.runs.length - 1];
      if (last && last.b === st.b && last.i === st.i) last.text += sep + it.str; else cur.runs.push({ text: sep + it.str, ...st });
    }
  }
  if (cur) lines.push(cur);
  return lines.map((l) => ({ ...l, text: l.text.replace(/\s+/g, ' ').trim() })).filter((l) => l.text);
}

export interface PdfToWordResult { blocks: DocxBlock[]; tables: number; headings: number; size: { w: number; h: number }; }

/**
 * Convert a pdf.js document to Word blocks. `pdfjs` is the loaded module (for OPS).
 */
export async function pdfToWordBlocks(doc: any, pdfjs: any, onPage?: (n: number, of: number) => void): Promise<PdfToWordResult> {
  const blocks: DocxBlock[] = [];
  let tables = 0;
  let size = { w: 595.28, h: 841.89 };
  for (let n = 1; n <= doc.numPages; n++) {
    onPage?.(n, doc.numPages);
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    if (n === 1) size = { w: vp.width, h: vp.height };
    let ops: any = { fnArray: [], argsArray: [] };
    try { ops = await page.getOperatorList(); } catch { /* graphics optional */ }
    const gfx = pageGraphics(ops, pdfjs.OPS as any, vp);
    const style = (fn: string) => { try { return page.commonObjs.has(fn) ? fontStyle(page.commonObjs.get(fn)) : { b: false, i: false }; } catch { return { b: false, i: false }; } };
    const tc = await page.getTextContent();
    const list = (tc.items as any[]).filter((it) => typeof it.str === 'string');
    const items = itemsFromTextContent(tc, vp, style, colorsForItems(list, gfx.textColors));

    if (n > 1) blocks.push({ type: 'page' });

    const grid = pageGrid(items, gfx, { w: vp.width, h: vp.height });
    if (grid && grid.cells.some((c) => c.text)) {
      // text above / below the table stays as flowing paragraphs
      const above = items.filter((it) => it.y < grid.y0 - 1);
      const below = items.filter((it) => it.y > grid.y1 + 1);
      if (above.length) blocks.push(...toBlocks(linesFromItems(above, vp.width, n - 1)).filter((b) => b.type !== 'page'));
      blocks.push({ type: 'table', ...grid });
      if (below.length) blocks.push(...toBlocks(linesFromItems(below, vp.width, n - 1)).filter((b) => b.type !== 'page'));
      tables++;
    } else {
      blocks.push(...toBlocks(linesFromItems(items, vp.width, n - 1)).filter((b) => b.type !== 'page'));
    }
    page.cleanup();
  }
  const headings = blocks.filter((b) => b.type === 'h').length;
  return { blocks, tables, headings, size };
}
