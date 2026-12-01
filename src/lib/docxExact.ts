/**
 * Exact-layout .docx from page layouts (pdfExact.ts). Every PDF page becomes one Word page of the
 * same size with zero margins, and nothing is reflowed:
 *   - vector paths → Word shapes at their exact place (boxes, rules, checkboxes, curves);
 *   - text → a real Word paragraph per line, locked to the PDF position (a frame), so the line can be
 *     clicked and edited as normal text in Word, Google Docs, LibreOffice and Pages;
 *   - images → pictures at their exact boxes, behind the text.
 * Character spacing keeps each line the width it has in the PDF. A line is split only where the PDF
 * itself leaves a wide gap (a new column or a separate form field).
 */
import { widthTable } from './fontMetrics';
import { typeableAreas, fieldGlyph, type TypeArea } from './formFields';
import type { PageLayout, XGlyph, XPath } from './pdfExact';
import { isRect } from './pdfExact';
import { DOCX_MIME, xmlEscape } from './docxWrite';

const EMU = 12700; // per point
const TW = 20;     // twips per point
/** box top = baseline - ASCENT × size; line height = LINE × size (calibrated against a real Office renderer) */
const ASCENT = 0.85;
const LINE = 1.2;
const URI_WPS = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';
const URI_PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/; // Hebrew, Arabic (incl. Urdu) and their presentation forms

export interface ExactOptions {
  /** tune character spacing so text widths match the PDF */
  fit?: boolean;
  /** 'never' = one paragraph per line (the default). 'auto' / 'always' split a line into words. */
  words?: 'auto' | 'always' | 'never';
  /**
   * 'safe' (default): only fonts every app and computer has (Times New Roman, Arial, Courier New,
   * Georgia, Verdana, Tahoma, Trebuchet MS), so nothing is swapped and nothing overlaps anywhere.
   * 'original': keep the PDF's fonts (Calibri, Cambria…), best when the file is opened in Microsoft Word.
   */
  fonts?: 'safe' | 'original';
  /** make form fields, empty boxes, empty cells, label space and leader dots typeable (default true) */
  fields?: boolean;
  title?: string;
}
export type ImageResolver = (page: number, img: PageLayout['images'][number]) => Promise<{ bytes: Uint8Array; ext: 'png' | 'jpeg' } | null>;

// ---------------------------------------------------------------------------------------------
// fonts
// ---------------------------------------------------------------------------------------------
/**
 * PDF font name → a Word font whose exact widths we know (fontMetrics.ts), so every piece of text
 * can be given precisely its PDF width and nothing overlaps. A font we have no widths for is
 * replaced by Times New Roman, Arial or Courier New, matching its style (serif, sans, mono).
 */
const FONT_NAMES: [string, string][] = [
  ['timesnewroman', 'Times New Roman'], ['times', 'Times New Roman'], ['arialnarrow', 'Arial Narrow'],
  ['arialmt', 'Arial'], ['arial', 'Arial'], ['helvetica', 'Arial'], ['couriernew', 'Courier New'], ['courier', 'Courier New'],
  ['calibrilight', 'Calibri Light'], ['calibri', 'Calibri'], ['cambria', 'Cambria'], ['candara', 'Candara'],
  ['consolas', 'Consolas'], ['constantia', 'Constantia'], ['corbel', 'Corbel'], ['verdana', 'Verdana'], ['tahoma', 'Tahoma'],
  ['georgia', 'Georgia'], ['trebuchet', 'Trebuchet MS'], ['palatino', 'Palatino Linotype'], ['bookantiqua', 'Book Antiqua'],
  ['bookman', 'Bookman Old Style'], ['centurygothic', 'Century Gothic'], ['centuryschoolbook', 'Century Schoolbook'],
  ['garamond', 'Garamond'], ['gillsans', 'Gill Sans MT'], ['aptos', 'Aptos'], ['franklingothic', 'Franklin Gothic Book'],
  ['lucidaconsole', 'Lucida Console'], ['lucidasans', 'Lucida Sans'], ['rockwell', 'Rockwell'],
];
const SYMBOL_FONTS: [string, string][] = [['symbol', 'Symbol'], ['wingdings', 'Wingdings'], ['zapfdingbats', 'Segoe UI Symbol'], ['dingbats', 'Segoe UI Symbol']];
interface Style { fam: string; bold: boolean; italic: boolean; widths: Map<number, number> | null; }
const styleCache = new Map<string, Style>();
/** Fonts that Windows, macOS, Word, Pages, Google Docs and LibreOffice all have. */
const SAFE = new Set(['Times New Roman', 'Arial', 'Courier New', 'Georgia', 'Verdana', 'Tahoma', 'Trebuchet MS']);
const SERIF_FAMILIES = new Set(['Cambria', 'Constantia', 'Palatino Linotype', 'Book Antiqua', 'Bookman Old Style', 'Century Schoolbook', 'Garamond', 'Rockwell']);
const MONO_FAMILIES = new Set(['Consolas', 'Lucida Console']);
let fontMode: 'safe' | 'original' = 'safe';
/** Fonts swapped for a safe one: original → used. */
const substitutions = new Map<string, string>();

function styleOf(g: XGlyph): Style {
  const key = `${fontMode}|${g.font}|${g.bold}|${g.italic}|${g.fallback}`;
  let st = styleCache.get(key);
  if (st) return st;
  const base = g.font.split('+').pop() ?? '';
  const low = base.toLowerCase().replace(/[^a-z]/g, '');
  const bold = g.bold || /bold|black|heavy|semibold|demi/i.test(base);
  const italic = g.italic || /italic|oblique/i.test(base);
  const sym = SYMBOL_FONTS.find(([k]) => low.includes(k));
  let fam: string;
  if (sym) fam = sym[1];
  else {
    // check longer names first ("arialnarrow" before "arial"); "Arial Black" etc. are not in the list
    const hit = /arialblack|arialrounded/.test(low) ? undefined : FONT_NAMES.find(([k]) => low.includes(k));
    fam = hit ? hit[1]
      : g.fallback === 'monospace' || /mono|courier|consol/i.test(base) ? 'Courier New'
      : g.fallback === 'serif' || (/serif|roman|times|garamond|georgia|minion|book/i.test(base) && !/sans/i.test(base)) ? 'Times New Roman'
      : 'Arial';
  }
  if (!sym && fontMode === 'safe' && !SAFE.has(fam)) {
    const safe = MONO_FAMILIES.has(fam) ? 'Courier New' : SERIF_FAMILIES.has(fam) ? 'Times New Roman' : 'Arial';
    substitutions.set(fam, safe);
    fam = safe;
  }
  st = { fam, bold, italic, widths: sym ? null : widthTable(fam, bold, italic) };
  styleCache.set(key, st);
  return st;
}

/** Natural width of `c` in the Word font, or null if we can't know it (a character outside our tables). */
function natural(c: string, st: Style, size: number): number | null {
  if (!st.widths) return null;
  let w = 0;
  for (const ch of c) {
    const gw = st.widths.get(ch.codePointAt(0)!);
    if (gw === undefined) return null;
    w += (gw / 1000) * size;
  }
  return w;
}

// ---------------------------------------------------------------------------------------------
// text: pieces that each sit at one place
// ---------------------------------------------------------------------------------------------
interface Ch { c: string; x: number; y: number; adv: number; size: number; g: XGlyph; }
type Seg = Ch[];

class GlyphIndex {
  private cells = new Map<string, [string, number, number][]>();
  /** true if the same glyph was already drawn a hair away (fake bold) */
  seen(c: string, x: number, y: number, size: number): boolean {
    const tol = Math.max(0.3, size * 0.12);
    const cx = Math.floor(x), cy = Math.floor(y);
    for (let gx = cx - 1; gx <= cx + 1; gx++) for (let gy = cy - 1; gy <= cy + 1; gy++) {
      for (const [pc, px, py] of this.cells.get(`${gx},${gy}`) ?? []) if (pc === c && Math.abs(px - x) < tol && Math.abs(py - y) < tol) return true;
    }
    const k = `${cx},${cy}`;
    (this.cells.get(k) ?? this.cells.set(k, []).get(k)!).push([c, x, y]);
    return false;
  }
}

function segments(glyphs: XGlyph[]): { flat: Seg[]; rotated: XGlyph[][] } {
  const flat: Seg[] = [];
  const rotated: XGlyph[][] = [];
  const index = new GlyphIndex();
  let cur: Ch[] = [], ws: Ch[] = [], prev: Ch | null = null;
  let rot: XGlyph[] = [];
  const flush = () => { if (cur.length) flat.push(cur); cur = []; ws = []; prev = null; };
  const flushRot = () => { if (rot.length) rotated.push(rot); rot = []; };
  for (const g of glyphs) {
    if (g.angle !== 0) {
      const last = rot[rot.length - 1];
      if (last && (last.angle !== g.angle || Math.hypot(g.x - last.x, g.y - last.y) > (last.adv + g.size * 0.75) * 1.05)) flushRot();
      if (!g.space || rot.length) rot.push(g);
      continue;
    }
    flushRot();
    if (g.space) { if (cur.length) ws.push({ c: ' ', x: g.x, y: g.y, adv: g.adv, size: g.size, g }); continue; }
    if (index.seen(g.c, g.x, g.y, g.size)) continue;
    const ch: Ch = { c: g.c, x: g.x, y: g.y, adv: g.adv, size: g.size, g };
    if (prev) {
      const p: Ch = prev;
      const size = Math.max(g.size, p.size);
      const gap = g.x - (p.x + p.adv);
      const newBaseline = Math.abs(g.y - p.y) > size * 0.3;
      const back = g.x < p.x - size * 0.2;
      if (gap > size * 0.75 || back || newBaseline) flush();
      else if (ws.length) cur.push(...ws);
      else if (gap > size * 0.18) cur.push({ c: ' ', x: p.x + p.adv, y: p.y, adv: gap, size: p.size, g: p.g }); // a word gap with no space glyph
      ws = [];
    }
    cur.push(ch);
    prev = ch;
  }
  flush();
  flushRot();
  return { flat, rotated };
}

interface Run { text: string; st: Style; size: number; color: string; sp: number; }

/** Word stores font sizes in half points. Round down (with a hair of tolerance), so text is never wider than the PDF. */
const halfPt = (size: number) => Math.max(1, Math.floor(size * 2 + 0.1) / 2);

/** Styled runs; with `fit`, each space keeps its PDF width and letters share the rest. */
function runsOf(seg: Seg, fit: boolean, scale = 1): Run[] {
  const items = seg.map((ch, k) => {
    const st = styleOf(ch.g);
    const next = k + 1 < seg.length ? seg[k + 1].x : ch.x + ch.adv;
    return { ch, st, pdf: next - ch.x, nat: fit ? natural(ch.c, st, halfPt(ch.size * scale)) : null };
  });
  const sp = new Array(items.length).fill(0);
  if (fit && items.length > 1 && items.every((it) => it.nat !== null)) {
    const size = Math.max(...items.map((it) => halfPt(it.ch.size * scale)));
    const clamp = (v: number) => Math.max(-size * 0.3, Math.min(size * 2, v));
    const letters = items.slice(0, -1).filter((it) => it.ch.c.trim()).map((it) => it.pdf - it.nat!);
    const avg = letters.length ? clamp(letters.reduce((a, b) => a + b, 0) / letters.length) : 0;
    items.forEach((it, k) => { sp[k] = Math.round((!it.ch.c.trim() && k < items.length - 1 ? clamp(it.pdf - it.nat!) : avg) * TW); });
  }
  const runs: Run[] = [];
  items.forEach((it, k) => {
    const size = halfPt(it.ch.size * scale);
    const last = runs[runs.length - 1];
    if (last && last.st === it.st && last.size === size && last.color === it.ch.g.color && last.sp === sp[k]) last.text += it.ch.c;
    else runs.push({ text: it.ch.c, st: it.st, size, color: it.ch.g.color, sp: sp[k] });
  });
  return runs;
}

function needsWordSplit(seg: Seg, fit: boolean): boolean {
  if (!fit || seg.length < 2) return false;
  const words = seg.map((c) => c.c).join('').split(/\s+/).filter(Boolean).length;
  // characters whose width we can't know (symbols, non-Latin scripts): place word by word
  if (seg.some((c) => natural(c.c, styleOf(c.g), c.size) === null)) return words > 1;
  const runs = runsOf(seg, true);
  const drift = runs.reduce((s, r) => s + Math.abs(r.sp) * [...r.text].length, 0) / TW;
  return drift > Math.max(...seg.map((c) => c.size)) * 0.25;
}

/** One piece per word; a letter-spaced word (spaced headings, leader dots) is cut into short chunks. */
function splitWords(seg: Seg): Seg[] {
  const words: Seg[] = [];
  let cur: Ch[] = [];
  for (const ch of seg) {
    if (!ch.c.trim()) { if (cur.length) words.push(cur); cur = []; } else cur.push(ch);
  }
  if (cur.length) words.push(cur);
  const out: Seg[] = [];
  for (const w of words) {
    const nat = w.map((ch) => natural(ch.c, styleOf(ch.g), ch.size));
    if (w.length < 2 || nat.some((n) => n === null)) { out.push(w); continue; }
    const limit = Math.max(0.6, Math.max(...w.map((c) => c.size)) * 0.12);
    let chunk: Ch[] = [], acc = 0;
    w.forEach((ch, k) => {
      const next = k + 1 < w.length ? w[k + 1].x : ch.x + ch.adv;
      chunk.push(ch);
      acc += next - ch.x - nat[k]!;
      if (Math.abs(acc) > limit) { out.push(chunk); chunk = []; acc = 0; }
    });
    if (chunk.length) out.push(chunk);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// DrawingML
// ---------------------------------------------------------------------------------------------
const emu = (v: number) => Math.round(v * EMU);

class Builder {
  nid = 0;
  z = 251658240;
  media: { name: string; bytes: Uint8Array; rid: string }[] = [];
  private mediaByHash = new Map<string, string>();

  anchor(x: number, y: number, w: number, h: number, graphic: (cx: number, cy: number, id: number) => string, uri: string, name: string, behind = false): string {
    this.nid++; this.z++;
    const cx = Math.max(1, emu(w)), cy = Math.max(1, emu(h));
    return `<w:r><w:rPr><w:noProof/></w:rPr><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${this.z}" behindDoc="${behind ? 1 : 0}" locked="0" layoutInCell="1" allowOverlap="1">` +
      `<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${emu(x)}</wp:posOffset></wp:positionH>` +
      `<wp:positionV relativeFrom="page"><wp:posOffset>${emu(y)}</wp:posOffset></wp:positionV>` +
      `<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>` +
      `<wp:docPr id="${this.nid}" name="${name} ${this.nid}"/><wp:cNvGraphicFramePr/>` +
      `<a:graphic><a:graphicData uri="${uri}">${graphic(cx, cy, this.nid)}</a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`;
  }

  path(p: XPath, pageW: number, pageH: number): string | null {
    let fill = p.fill && p.fill.alpha > 0.01 ? p.fill : undefined;
    let stroke = p.stroke && p.stroke.alpha > 0.01 ? { ...p.stroke } : undefined;
    if (!fill && !stroke) return null;
    let cmds = p.cmds;
    let [bx0, by0, bx1, by1] = p.bbox;
    const rect = isRect(p);
    if (fill && !stroke && rect && bx1 - bx0 >= pageW * 0.97 && by1 - by0 >= pageH * 0.97 && fill.color === 'FFFFFF') return null; // page background
    // Rules drawn as hairline-thin filled rectangles: PDF viewers always paint at least a pixel,
    // Word-style renderers may drop them. Draw them as real lines of the same thickness.
    if (fill && !stroke && rect && Math.min(bx1 - bx0, by1 - by0) < 1.5) {
      const horizontal = bx1 - bx0 >= by1 - by0;
      const t = Math.max(Math.min(bx1 - bx0, by1 - by0), 0.5);
      cmds = horizontal
        ? [{ t: 'M', p: [bx0, (by0 + by1) / 2] }, { t: 'L', p: [bx1, (by0 + by1) / 2] }]
        : [{ t: 'M', p: [(bx0 + bx1) / 2, by0] }, { t: 'L', p: [(bx0 + bx1) / 2, by1] }];
      stroke = { color: fill.color, alpha: fill.alpha, width: t, dash: [], cap: 0 };
      fill = undefined;
      if (horizontal) by0 = by1 = (by0 + by1) / 2; else bx0 = bx1 = (bx0 + bx1) / 2;
    }
    const lw = stroke ? Math.max(stroke.width, 0.4) : 0;
    const pad = stroke ? lw / 2 : 0;
    const x0 = bx0 - pad, y0 = by0 - pad, w = Math.max(bx1 - bx0 + 2 * pad, 0.01), h = Math.max(by1 - by0 + 2 * pad, 0.01);
    const alpha = (a: number) => (a < 0.999 ? `<a:alpha val="${Math.round(a * 100000)}"/>` : '');
    const fillXml = fill ? `<a:solidFill><a:srgbClr val="${fill.color}">${alpha(fill.alpha)}</a:srgbClr></a:solidFill>` : '<a:noFill/>';
    let lnXml = '<a:ln><a:noFill/></a:ln>';
    if (stroke) {
      const cap = stroke.cap === 1 ? 'rnd' : stroke.cap === 2 ? 'sq' : 'flat';
      const dash = stroke.dash.length && stroke.dash.some((d) => d > 0)
        ? `<a:prstDash val="${stroke.dash[0] <= lw * 1.6 ? 'sysDot' : 'dash'}"/>` : '';
      lnXml = `<a:ln w="${emu(lw)}" cap="${cap}"><a:solidFill><a:srgbClr val="${stroke.color}">${alpha(stroke.alpha)}</a:srgbClr></a:solidFill>${dash}</a:ln>`;
    }
    const filledRect = fill && !stroke && rect;
    const geom = (W: number, H: number) => {
      if (filledRect) return '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>';
      const pt = (x: number, y: number) => `<a:pt x="${Math.max(0, Math.min(W, emu(x - x0)))}" y="${Math.max(0, Math.min(H, emu(y - y0)))}"/>`;
      // Word drops the whole shape if a path closes twice in a row or draws before its first move.
      let d = '', prev = '';
      for (const c of cmds) {
        if (c.t !== 'M' && (prev === '' || (c.t === 'Z' && prev === 'Z'))) continue;
        if (c.t === 'M') d += `<a:moveTo>${pt(c.p[0], c.p[1])}</a:moveTo>`;
        else if (c.t === 'L') d += `<a:lnTo>${pt(c.p[0], c.p[1])}</a:lnTo>`;
        else if (c.t === 'C') d += `<a:cubicBezTo>${pt(c.p[0], c.p[1])}${pt(c.p[2], c.p[3])}${pt(c.p[4], c.p[5])}</a:cubicBezTo>`;
        else d += '<a:close/>';
        prev = c.t;
      }
      return `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst><a:path w="${W}" h="${H}"${fill ? '' : ' fill="none"'}>${d}</a:path></a:pathLst></a:custGeom>`;
    };
    return this.anchor(x0, y0, w, h, (cx, cy) =>
      `<wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>${geom(cx, cy)}${fillXml}${lnXml}</wps:spPr>` +
      '<wps:bodyPr rot="0" vert="horz" wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t" anchorCtr="0"><a:noAutofit/></wps:bodyPr></wps:wsp>',
    URI_WPS, fill ? 'Box' : 'Line', true);
  }

  /** One editable line, pinned to the page. Real paragraph text, not a drawing, so other apps show it. */
  frame(x: number, top: number, w: number, h: number, runs: string, rtl: boolean): string {
    const tw = (v: number) => Math.max(0, Math.round(v * TW));
    return `<w:p><w:pPr><w:framePr w:w="${Math.max(1, tw(w))}" w:h="${Math.max(1, tw(h))}" w:hRule="exact" w:x="${tw(x)}" w:y="${tw(top)}" w:hAnchor="page" w:vAnchor="page" w:anchorLock="1" w:wrap="none" w:hSpace="0" w:vSpace="0"/>` +
      `${rtl ? '<w:bidi/>' : ''}<w:snapToGrid w:val="0"/><w:wordWrap w:val="off"/><w:spacing w:before="0" w:after="0" w:line="${Math.max(2, tw(h))}" w:lineRule="exact"/>` +
      `<w:ind w:left="0" w:right="0" w:firstLine="0"/><w:jc w:val="${rtl ? 'right' : 'left'}"/></w:pPr>${runs}</w:p>`;
  }

  textBox(x: number, top: number, w: number, h: number, runs: string, rtl: boolean, rot = 0, vert: 'horz' | 'vert' | 'vert270' = 'horz'): string {
    const line = Math.max(2, Math.round((vert === 'horz' ? h : w) * TW));
    const para = `<w:p><w:pPr>${rtl ? '<w:bidi/>' : ''}<w:snapToGrid w:val="0"/><w:spacing w:before="0" w:after="0" w:line="${line}" w:lineRule="exact"/>` +
      `<w:ind w:left="0" w:right="0" w:firstLine="0"/><w:jc w:val="${rtl ? 'right' : 'left'}"/></w:pPr>${runs}</w:p>`;
    const r = Math.abs(rot) > 0.01 ? ` rot="${Math.round(rot * 60000)}"` : '';
    return this.anchor(x, top, w, h, (cx, cy) =>
      `<wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm${r}><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></wps:spPr>' +
      `<wps:txbx><w:txbxContent>${para}</w:txbxContent></wps:txbx>` +
      `<wps:bodyPr rot="0" vert="${vert}" wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t" anchorCtr="0" upright="1"><a:noAutofit/></wps:bodyPr></wps:wsp>`,
    URI_WPS, 'Text');
  }

  /** An area to click and type into: transparent, over a PDF box / cell / field / dotted line. Typed text wraps inside it. */
  field(a: TypeArea): string {
    const [x0, y0, x1, y1] = a.rect;
    const hp = Math.max(12, Math.min(22, Math.floor(a.size * 2)));
    const run = a.value
      ? `<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="${hp}"/><w:szCs w:val="${hp}"/></w:rPr><w:t xml:space="preserve">${xmlEscape(a.value)}</w:t></w:r>`
      : '';
    const para = `<w:p><w:pPr><w:snapToGrid w:val="0"/><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="${hp}"/><w:szCs w:val="${hp}"/></w:rPr></w:pPr>${run}</w:p>`;
    const ins = Math.round(Math.min(2, (x1 - x0) * 0.08) * EMU);
    return this.anchor(x0, y0, x1 - x0, y1 - y0, (cx, cy) =>
      `<wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></wps:spPr>' +
      `<wps:txbx><w:txbxContent>${para}</w:txbxContent></wps:txbx>` +
      `<wps:bodyPr rot="0" vert="horz" wrap="square" lIns="${ins}" tIns="0" rIns="${ins}" bIns="0" anchor="${a.align}" anchorCtr="0" upright="1"><a:noAutofit/></wps:bodyPr></wps:wsp>`,
    URI_WPS, 'Field');
  }

  /** A real Word checkbox (click to tick) inside the PDF's box: empty when off, ✓ when on. */
  checkbox(a: TypeArea): string {
    const [x0, y0, x1, y1] = a.rect;
    const hp = Math.max(12, Math.min(28, Math.floor((y1 - y0) * 0.85 * 2)));
    const sdt = '<w:sdt><w:sdtPr><w14:checkbox>' +
      `<w14:checked w14:val="${a.checked ? 1 : 0}"/>` +
      '<w14:checkedState w14:val="2713" w14:font="Segoe UI Symbol"/><w14:uncheckedState w14:val="2002" w14:font="Arial"/>' +
      '</w14:checkbox></w:sdtPr><w:sdtContent>' +
      `<w:r><w:rPr><w:rFonts w:ascii="Segoe UI Symbol" w:hAnsi="Segoe UI Symbol" w:eastAsia="Segoe UI Symbol"/><w:sz w:val="${hp}"/></w:rPr>` +
      `<w:t xml:space="preserve">${a.checked ? '\u2713' : '\u2002'}</w:t></w:r></w:sdtContent></w:sdt>`;
    const para = `<w:p><w:pPr><w:snapToGrid w:val="0"/><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr>${sdt}</w:p>`;
    return this.anchor(x0, y0, x1 - x0, y1 - y0, (cx, cy) =>
      `<wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></wps:spPr>' +
      `<wps:txbx><w:txbxContent>${para}</w:txbxContent></wps:txbx>` +
      '<wps:bodyPr rot="0" vert="horz" wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="ctr" anchorCtr="0" upright="1"><a:noAutofit/></wps:bodyPr></wps:wsp>',
    URI_WPS, 'Checkbox');
  }

  picture(x: number, y: number, w: number, h: number, bytes: Uint8Array, ext: 'png' | 'jpeg'): string {
    const key = `${bytes.length}:${bytes[0]}:${bytes[bytes.length >> 1]}:${bytes[bytes.length - 1]}`;
    let rid = this.mediaByHash.get(key);
    if (!rid) {
      rid = `rIdImg${this.media.length + 1}`;
      this.media.push({ name: `image${this.media.length + 1}.${ext === 'jpeg' ? 'jpeg' : 'png'}`, bytes, rid });
      this.mediaByHash.set(key, rid);
    }
    const r = rid;
    return this.anchor(x, y, w, h, (cx, cy, id) =>
      `<pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="Picture ${id}"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="${r}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>`,
    URI_PIC, 'Picture', true);
  }
}

function runXml(r: Run): string {
  const hp = Math.max(2, Math.round(r.size * 2)); // already a half-point value (halfPt)
  const f = xmlEscape(r.st.fam);
  let pr = `<w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:cs="${f}" w:eastAsia="${f}"/>`;
  if (r.st.bold) pr += '<w:b/><w:bCs/>';
  if (r.st.italic) pr += '<w:i/><w:iCs/>';
  if (r.color && r.color !== '000000') pr += `<w:color w:val="${r.color}"/>`;
  if (r.sp) pr += `<w:spacing w:val="${r.sp}"/>`;
  pr += `<w:kern w:val="0"/><w:sz w:val="${hp}"/><w:szCs w:val="${hp}"/>`;
  return `<w:r><w:rPr>${pr}</w:rPr><w:t xml:space="preserve">${xmlEscape(r.text)}</w:t></w:r>`;
}

/**
 * How much to shrink a piece's font so it is never wider than in the PDF. Character spacing alone
 * isn't enough: some apps (Google Docs, Quick Look, Pages) ignore it, and then wider text would run
 * into the next words. Font size is honoured everywhere.
 */
function fitScale(seg: Seg): number {
  let nat = 0;
  for (const ch of seg) {
    const n = natural(ch.c, styleOf(ch.g), halfPt(ch.size));
    if (n === null) return 1;
    nat += n;
  }
  const last = seg[seg.length - 1];
  const pdfW = last.x + last.adv - seg[0].x;
  return nat > pdfW * 1.005 && pdfW > 0 ? Math.max(0.6, pdfW / nat) : 1;
}

function segBox(b: Builder, seg: Seg, fit: boolean): string {
  const scale = fit ? fitScale(seg) : 1;
  const runs = runsOf(seg, fit, scale);
  const size = Math.max(...runs.map((r) => r.size));
  const last = seg[seg.length - 1];
  const text = seg.map((c) => c.c).join('');
  const rtl = RTL.test(text);
  // Room after the text, so rounding never pushes the last letters out of the frame (Word hides them).
  // Right-to-left text is right-aligned, so its room goes on the left.
  const slack = size * 2;
  const w = last.x + last.adv - seg[0].x;
  return b.frame(rtl ? seg[0].x - slack : seg[0].x, seg[0].y - ASCENT * size, w + slack, LINE * size, runs.map(runXml).join(''), rtl);
}

/**
 * Turned text. Text at exactly 90° / 270° uses Word's vertical text direction in an upright box,
 * which every app draws correctly; other angles turn the box itself.
 */
function rotatedBox(b: Builder, gl: XGlyph[], fonts: Set<string>): string {
  const seg: Seg = gl.map((g) => ({ c: g.c, x: g.x, y: g.y, adv: g.adv, size: g.size, g }));
  const runs = runsOf(seg, false).map((r) => ({ ...r, sp: 0 }));
  runs.forEach((r) => fonts.add(r.st.fam));
  const xml = runs.map(runXml).join('');
  const size = Math.max(...gl.map((g) => g.size));
  const angle = gl[0].angle;
  const length = gl.reduce((s, g) => s + g.adv, 0) + size; // a little room at the end
  const lineH = LINE * size;
  const { x, y } = gl[0];
  if (Math.abs(angle - 90) < 1) {
    // reads top to bottom, letter tops face right: the line's top edge is on the right
    return b.textBox(x + ASCENT * size - lineH, y, lineH, length, xml, false, 0, 'vert');
  }
  if (Math.abs(angle + 90) < 1) {
    // reads bottom to top, letter tops face left: the line's top edge is on the left
    return b.textBox(x - ASCENT * size, y - length, lineH, length, xml, false, 0, 'vert270');
  }
  const a = (angle * Math.PI) / 180;
  const dir = [Math.cos(a), Math.sin(a)], up = [Math.sin(a), -Math.cos(a)];
  const off = (ASCENT - LINE / 2) * size;
  const cx = x + dir[0] * (length / 2) + up[0] * off, cy = y + dir[1] * (length / 2) + up[1] * off;
  return b.textBox(cx - length / 2, cy - lineH / 2, length, lineH, xml, false, angle);
}

// ---------------------------------------------------------------------------------------------
// package
// ---------------------------------------------------------------------------------------------
const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" ' +
  'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" ' +
  'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="w14"';

const sectPr = (p: PageLayout) => {
  const w = Math.round(p.w * TW), h = Math.round(p.h * TW);
  return `<w:sectPr><w:pgSz w:w="${w}" w:h="${h}"${w > h ? ' w:orient="landscape"' : ''}/>` +
    '<w:pgMar w:top="0" w:right="0" w:bottom="0" w:left="0" w:header="0" w:footer="0" w:gutter="0"/><w:cols w:space="720"/><w:docGrid w:linePitch="360"/></w:sectPr>';
};

export interface ExactReport { pages: number; shapes: number; textBoxes: number; images: number; fields: number; checkboxes: number; fonts: string[]; /** original font → the font used instead */ replaced: [string, string][]; }

/** Page layouts → .docx bytes. `onPage` reports progress. */
export async function layoutsToDocx(pages: PageLayout[], resolveImage: ImageResolver | null, opts: ExactOptions = {}, onPage?: (n: number, of: number) => void): Promise<{ bytes: Uint8Array; report: ExactReport }> {
  const fit = opts.fit !== false;
  const mode = opts.words ?? 'never';
  if (fontMode !== (opts.fonts ?? 'safe')) { fontMode = opts.fonts ?? 'safe'; styleCache.clear(); }
  substitutions.clear();
  const b = new Builder();
  const report: ExactReport = { pages: pages.length, shapes: 0, textBoxes: 0, images: 0, fields: 0, checkboxes: 0, fonts: [], replaced: [] };
  const fonts = new Set<string>();
  const body: string[] = [];
  for (let pi = 0; pi < pages.length; pi++) {
    onPage?.(pi + 1, pages.length);
    const p = pages[pi];
    const drawings: string[] = [];
    const lines: string[] = [];
    // boxes and pictures sit behind the text, in drawing order
    const graphics: ({ k: 'p'; v: XPath } | { k: 'i'; v: PageLayout['images'][number] })[] = [
      ...p.paths.map((v) => ({ k: 'p' as const, v })), ...p.images.map((v) => ({ k: 'i' as const, v })),
    ].sort((x, y) => x.v.seq - y.v.seq);
    for (const gr of graphics) {
      if (gr.k === 'p') { const x = b.path(gr.v, p.w, p.h); if (x) { drawings.push(x); report.shapes++; } }
      else if (resolveImage) {
        const [x0, y0, x1, y1] = gr.v.bbox;
        if (x1 - x0 < 1 || y1 - y0 < 1) continue;
        const img = await resolveImage(pi, gr.v);
        if (img) { drawings.push(b.picture(x0, y0, x1 - x0, y1 - y0, img.bytes, img.ext)); report.images++; }
      }
    }
    if (opts.fields !== false) {
      // typeable areas sit in front (transparent), so a click on a box puts the cursor in it
      for (const a of typeableAreas(p)) {
        if (a.kind === 'check') { drawings.push(b.checkbox(a)); report.checkboxes++; }
        else { drawings.push(b.field(a)); report.fields++; }
      }
    }
    // a field's value is typed into its box, so the PDF's drawing of it isn't repeated
    const glyphs = opts.fields !== false && p.fields?.length ? p.glyphs.filter((g) => !fieldGlyph(g, p)) : p.glyphs;
    const { flat, rotated } = segments(glyphs);
    for (const seg of flat) {
      if (!seg.some((c) => c.c.trim())) continue;
      // trim spaces at the ends
      let s0 = 0, s1 = seg.length;
      while (s0 < s1 && !seg[s0].c.trim()) s0++;
      while (s1 > s0 && !seg[s1 - 1].c.trim()) s1--;
      const piece = seg.slice(s0, s1);
      const pieces = mode === 'always' || (mode === 'auto' && needsWordSplit(piece, fit)) ? splitWords(piece) : [piece];
      for (const pc of pieces) { lines.push(segBox(b, pc, fit)); report.textBoxes++; pc.forEach((c) => fonts.add(styleOf(c.g).fam)); }
    }
    for (const gl of rotated) { if (gl.some((g) => g.c.trim())) { drawings.push(rotatedBox(b, gl, fonts)); report.textBoxes++; } }
    const last = pi === pages.length - 1;
    body.push(...lines);
    body.push(`<w:p><w:pPr><w:snapToGrid w:val="0"/><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/><w:szCs w:val="2"/></w:rPr>${last ? '' : sectPr(p)}</w:pPr>${drawings.join('')}</w:p>`);
    // let the page go: big documents stay light on memory
    p.glyphs = []; p.paths = []; p.images = [];
  }
  report.fonts = [...fonts].sort();
  report.replaced = [...substitutions];
  const lastPage = pages[pages.length - 1] ?? { w: 595.28, h: 841.89, glyphs: [], paths: [], images: [] };
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${NS}><w:body>${body.join('')}${sectPr(lastPage)}</w:body></w:document>`;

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
    b.media.map((m) => `<Relationship Id="${m.rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${m.name}"/>`).join('') +
    '</Relationships>');
  zip.file('word/document.xml', documentXml);
  zip.file('word/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman" w:eastAsia="Times New Roman"/><w:sz w:val="20"/><w:szCs w:val="20"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault>' +
    '<w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style></w:styles>');
  zip.file('word/settings.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:defaultTabStop w:val="720"/><w:characterSpacingControl w:val="doNotCompress"/><w:compat><w:useFELayout/>' +
    '<w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="14"/>' +
    '<w:compatSetting w:name="enableOpenTypeFeatures" w:uri="http://schemas.microsoft.com/office/word" w:val="1"/></w:compat></w:settings>');
  zip.file('docProps/core.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    `<dc:title>${xmlEscape(opts.title ?? '')}</dc:title><dc:creator>PDFSherpa</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`);
  for (const m of b.media) zip.file(`word/media/${m.name}`, m.bytes);
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', mimeType: DOCX_MIME });
  return { bytes, report };
}
