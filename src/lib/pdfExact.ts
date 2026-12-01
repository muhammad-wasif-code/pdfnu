/**
 * Exact page layout from pdf.js's operator list: every glyph that is actually drawn (with its
 * baseline position, advance, size, font and colour), every vector path (lines, boxes, curves with
 * their fill / stroke), and every image placement. Coordinates are points, measured from the
 * page's top-left (pdf.js viewport at scale 1, so page rotation is already applied).
 *
 * Glyph positions follow pdf.js's own canvas renderer (showText), so they match what you see.
 * Working from the drawn glyphs (not the text layer) keeps text that a PDF hides behind
 * "ActualText" replacements, e.g. rows of leader dots, and the visible text of form fields.
 */

type M = [number, number, number, number, number, number];
const ID: M = [1, 0, 0, 1, 0, 0];
/** a then b (PDF row-vector convention). */
const mul = (a: M, b: M): M => [
  a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
];
const ap = (m: M, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

export interface XGlyph {
  c: string;          // the character(s) drawn (ligatures can be "fi")
  x: number; y: number; // baseline origin
  adv: number;        // advance along the baseline, including character / word spacing
  size: number;       // font size as it appears on the page
  angle: number;      // baseline direction in degrees, clockwise (0 = normal text)
  font: string;       // the PDF font name, e.g. "TimesNewRomanPS-BoldMT"
  bold: boolean; italic: boolean;
  fallback: string;   // pdf.js's generic family for the font: 'serif', 'sans-serif' or 'monospace'
  color: string;      // RRGGBB
  space: boolean;
  annot?: boolean;    // drawn as part of a form field's appearance
  seq: number;        // drawing order on the page
}
export interface XCmd { t: 'M' | 'L' | 'C' | 'Z'; p: number[]; }
export interface XPath {
  cmds: XCmd[];
  bbox: [number, number, number, number];
  fill?: { color: string; alpha: number; evenOdd: boolean };
  stroke?: { color: string; alpha: number; width: number; dash: number[]; cap: number };
  seq: number;
}
export interface XImage { id: string | null; inline: any; bbox: [number, number, number, number]; seq: number; }
/** A PDF form field (from page.getAnnotations()), in the same top-down page coordinates. */
export interface XField { kind: 'text' | 'check'; rect: [number, number, number, number]; value: string; checked: boolean; size: number; multiline: boolean; }
export interface PageLayout {
  w: number; h: number; glyphs: XGlyph[]; paths: XPath[]; images: XImage[]; fields?: XField[];
  /** Areas drawn as artwork (charts, logos, diagrams) with a picture of that area, for the Word file. */
  art?: { bbox: [number, number, number, number]; img: { bytes: Uint8Array; ext: 'png' | 'jpeg' } | null }[];
}

function hex(arg: any): string {
  if (typeof arg === 'string') return arg.replace('#', '').toUpperCase().padStart(6, '0').slice(-6);
  if (arg && arg.length >= 3) return [...arg].slice(0, 3).map((v: number) => Math.round(v > 1 ? v : v * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
  return '000000';
}

interface State {
  ctm: M; fill: string; stroke: string; fillA: number; strokeA: number; lw: number; dash: number[]; cap: number;
  clip: [number, number, number, number];
  // text state
  font: any; fontSize: number; fontDir: number; charSp: number; wordSp: number; hScale: number; leading: number; rise: number; mode: number;
  tm: M; x: number; y: number; lineX: number; lineY: number;
}

/**
 * Read a page. `ol` is page.getOperatorList(), `OPS` is pdfjs.OPS, `viewport` is page.getViewport({ scale: 1 }),
 * `fontOf(name)` returns the pdf.js font object (page.commonObjs.get(name)).
 */
export function pageLayout(ol: { fnArray: number[]; argsArray: any[] }, OPS: Record<string, number>, viewport: any, fontOf: (n: string) => any): PageLayout {
  const out: PageLayout = { w: viewport.width, h: viewport.height, glyphs: [], paths: [], images: [] };
  const vp = (x: number, y: number): [number, number] => viewport.convertToViewportPoint(x, y);
  const name: Record<number, string> = {};
  for (const [k, v] of Object.entries(OPS)) name[v] = k;

  let s: State = {
    ctm: ID, fill: '000000', stroke: '000000', fillA: 1, strokeA: 1, lw: 1, dash: [], cap: 0,
    clip: [-1e9, -1e9, 1e9, 1e9],
    font: null, fontSize: 0, fontDir: 1, charSp: 0, wordSp: 0, hScale: 1, leading: 0, rise: 0, mode: 0,
    tm: ID, x: 0, y: 0, lineX: 0, lineY: 0,
  };
  const stack: State[] = [];
  const save = () => stack.push({ ...s, dash: s.dash.slice(), clip: [...s.clip] as State['clip'] });
  const restore = () => { const p = stack.pop(); if (p) s = p; };
  let pendingClip = false;
  let seq = 0;
  let annotDepth = 0;
  const fontCache = new Map<string, any>();

  const clipTo = (pts: [number, number][]) => {
    if (!pts.length) return;
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    s.clip = [Math.max(s.clip[0], Math.min(...xs)), Math.max(s.clip[1], Math.min(...ys)), Math.min(s.clip[2], Math.max(...xs)), Math.min(s.clip[3], Math.max(...ys))];
  };
  const visible = (b: [number, number, number, number]) => b[2] >= s.clip[0] - 0.5 && b[0] <= s.clip[2] + 0.5 && b[3] >= s.clip[1] - 0.5 && b[1] <= s.clip[3] + 0.5;
  /** a point in user space (after the CTM) on the page, top-down */
  const dev = (m: M, x: number, y: number) => { const p = ap(m, x, y); return vp(p[0], p[1]); };

  const moveText = (x: number, y: number) => { s.x = s.lineX += x; s.y = s.lineY += y; };

  const showText = (glyphs: any[]) => {
    const font = s.font;
    if (!font || !s.fontSize) return;
    const fm: number[] = font.fontMatrix || [0.001, 0, 0, 0.001, 0, 0];
    const widthScale = s.fontSize * fm[0];
    const m = mul(s.tm, s.ctm);
    const invisible = s.mode === 3 || s.mode === 7;
    let x = 0;
    for (const g of glyphs) {
      if (typeof g === 'number') { x += (-1 * g * s.fontSize) / 1000; continue; }
      if (!g) continue;
      const spacing = (g.isSpace ? s.wordSp : 0) + s.charSp;
      const charW = (g.width ?? 0) * widthScale + spacing * s.fontDir;
      const tx = s.x + x * s.hScale, ty = s.y + s.rise;
      x += charW;
      const c: string = typeof g.unicode === 'string' ? g.unicode : '';
      if (invisible || !c) continue;
      const o = dev(m, tx, ty);
      const e = dev(m, tx + charW * s.hScale, ty);
      const up = dev(m, tx, ty + s.fontSize);
      const size = Math.hypot(up[0] - o[0], up[1] - o[1]);
      if (size < 0.5) continue;
      const adv = Math.hypot(e[0] - o[0], e[1] - o[1]);
      // baseline direction = the "up" vector turned 90° clockwise (y points down), so even
      // zero-width glyphs have one. Normal text: up = (0, -size) → angle 0; clockwise positive, like Word.
      const angle = (Math.atan2(up[0] - o[0], -(up[1] - o[1])) * 180) / Math.PI;
      const box: [number, number, number, number] = [Math.min(o[0], e[0]), Math.min(o[1], up[1]), Math.max(o[0], e[0]), Math.max(o[1], up[1])];
      if (!visible(box)) continue;
      out.glyphs.push({
        c, x: o[0], y: o[1], adv, size, angle: normAngle(angle),
        font: String(font.name || font.loadedName || ''), bold: !!(font.bold || font.black), italic: !!font.italic, fallback: String(font.fallbackName || ''),
        color: s.fill, space: !!g.isSpace || /^\s+$/.test(c), seq: seq++, annot: annotDepth > 0,
      });
    }
    s.x += x * s.hScale;
  };

  for (let i = 0; i < ol.fnArray.length; i++) {
    const fn = name[ol.fnArray[i]];
    const a = ol.argsArray[i];
    switch (fn) {
      case 'save': save(); break;
      case 'restore': restore(); break;
      case 'transform': s.ctm = mul(a as M, s.ctm); break;
      case 'paintFormXObjectBegin': {
        save();
        const mtx = a?.[0];
        if (Array.isArray(mtx) || ArrayBuffer.isView(mtx)) s.ctm = mul(Array.from(mtx as number[]) as M, s.ctm);
        const bb = a?.[1];
        if (bb && bb.length === 4) clipTo([dev(s.ctm, bb[0], bb[1]), dev(s.ctm, bb[2], bb[3]), dev(s.ctm, bb[0], bb[3]), dev(s.ctm, bb[2], bb[1])]);
        break;
      }
      case 'paintFormXObjectEnd': restore(); break;
      case 'beginAnnotation': {
        save();
        annotDepth++;
        const rect = a?.[1], t = a?.[2], mtx = a?.[3];
        if (rect && rect.length === 4) clipTo([dev(s.ctm, rect[0], rect[1]), dev(s.ctm, rect[2], rect[3])]);
        if (t) s.ctm = mul(Array.from(t) as M, s.ctm);
        if (mtx) s.ctm = mul(Array.from(mtx) as M, s.ctm);
        break;
      }
      case 'endAnnotation': restore(); annotDepth = Math.max(0, annotDepth - 1); break;
      case 'clip': case 'eoClip': pendingClip = true; break;
      case 'setFillRGBColor': s.fill = hex(a?.[0] ?? a); break;
      case 'setStrokeRGBColor': s.stroke = hex(a?.[0] ?? a); break;
      case 'setFillGray': s.fill = hex([a[0], a[0], a[0]]); break;
      case 'setStrokeGray': s.stroke = hex([a[0], a[0], a[0]]); break;
      case 'setLineWidth': s.lw = a?.[0] ?? 1; break;
      case 'setLineCap': s.cap = a?.[0] ?? 0; break;
      case 'setDash': s.dash = Array.isArray(a?.[0]) ? a[0].slice() : []; break;
      case 'setGState': {
        for (const [k, v] of (a?.[0] ?? []) as [string, any][]) {
          if (k === 'ca') s.fillA = v; else if (k === 'CA') s.strokeA = v; else if (k === 'LW') s.lw = v;
          else if (k === 'LC') s.cap = v; else if (k === 'D' && Array.isArray(v)) s.dash = (v[0] ?? []).slice();
          else if (k === 'Font' && Array.isArray(v)) { s.font = fontCache.get(v[0]) ?? safeFont(fontOf, v[0], fontCache); setSize(v[1]); }
        }
        break;
      }
      // text
      case 'beginText': s.tm = ID; s.x = s.lineX = 0; s.y = s.lineY = 0; break;
      case 'setFont': {
        s.font = fontCache.get(a[0]) ?? safeFont(fontOf, a[0], fontCache);
        setSize(a[1]);
        break;
      }
      case 'setTextMatrix': {
        const mtx = Array.isArray(a?.[0]) || ArrayBuffer.isView(a?.[0]) ? Array.from(a[0] as number[]) : a;
        s.tm = mtx as M; s.x = s.lineX = 0; s.y = s.lineY = 0;
        break;
      }
      case 'moveText': moveText(a[0], a[1]); break;
      case 'setLeadingMoveText': s.leading = a[1]; moveText(a[0], a[1]); break;
      case 'nextLine': moveText(0, s.leading); break;
      case 'setLeading': s.leading = -a[0]; break;
      case 'setCharSpacing': s.charSp = a[0]; break;
      case 'setWordSpacing': s.wordSp = a[0]; break;
      case 'setHScale': s.hScale = a[0] / 100; break;
      case 'setTextRise': s.rise = a[0]; break;
      case 'setTextRenderingMode': s.mode = a[0]; break;
      case 'showText': case 'showSpacedText': showText(a[0] ?? []); break;
      case 'nextLineShowText': moveText(0, s.leading); showText(a[0] ?? []); break;
      case 'nextLineSetSpacingShowText': s.wordSp = a[0]; s.charSp = a[1]; moveText(0, s.leading); showText(a[2] ?? []); break;
      // images: drawn in the unit square of the CTM
      case 'paintImageXObject': case 'paintImageXObjectRepeat': case 'paintInlineImageXObject': {
        const corners = [dev(s.ctm, 0, 0), dev(s.ctm, 1, 0), dev(s.ctm, 0, 1), dev(s.ctm, 1, 1)];
        const xs = corners.map((p) => p[0]), ys = corners.map((p) => p[1]);
        const bbox: [number, number, number, number] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
        if (!visible(bbox)) break;
        out.images.push({ id: typeof a?.[0] === 'string' ? a[0] : null, inline: typeof a?.[0] === 'string' ? null : a?.[0], bbox, seq: seq++ });
        break;
      }
      case 'constructPath': {
        const paint = name[a?.[0]];
        const data = a?.[1]?.[0];
        if (!data || typeof data.length !== 'number') { pendingClip = false; break; }
        const cmds: XCmd[] = [];
        const all: [number, number][] = [];
        let cur: [number, number] | null = null;
        const P = (x: number, y: number) => { const p = dev(s.ctm, x, y); all.push(p); return p; };
        for (let k = 0; k < data.length;) {
          const op = data[k++];
          if (op === 0) { const p = P(data[k], data[k + 1]); cmds.push({ t: 'M', p: [p[0], p[1]] }); cur = [data[k], data[k + 1]]; k += 2; }
          else if (op === 1) { const p = P(data[k], data[k + 1]); cmds.push({ t: 'L', p: [p[0], p[1]] }); cur = [data[k], data[k + 1]]; k += 2; }
          else if (op === 2) { const p1 = P(data[k], data[k + 1]), p2 = P(data[k + 2], data[k + 3]), p3 = P(data[k + 4], data[k + 5]); cmds.push({ t: 'C', p: [...p1, ...p2, ...p3] }); cur = [data[k + 4], data[k + 5]]; k += 6; }
          else if (op === 3) {
            // quadratic → cubic
            const q0 = cur ?? [data[k], data[k + 1]];
            const c1x = q0[0] + (2 / 3) * (data[k] - q0[0]), c1y = q0[1] + (2 / 3) * (data[k + 1] - q0[1]);
            const c2x = data[k + 2] + (2 / 3) * (data[k] - data[k + 2]), c2y = data[k + 3] + (2 / 3) * (data[k + 1] - data[k + 3]);
            const p1 = P(c1x, c1y), p2 = P(c2x, c2y), p3 = P(data[k + 2], data[k + 3]);
            cmds.push({ t: 'C', p: [...p1, ...p2, ...p3] }); cur = [data[k + 2], data[k + 3]]; k += 4;
          } else if (op === 4) { if (cmds.length && cmds[cmds.length - 1].t !== 'Z') cmds.push({ t: 'Z', p: [] }); }
          else break;
        }
        if (pendingClip) { pendingClip = false; clipTo(all); }
        if (!paint || paint === 'endPath' || !cmds.length) break;
        const fills = /fill/i.test(paint);
        const strokes = /stroke/i.test(paint);
        const closes = /^close/i.test(paint);
        if (closes && cmds[cmds.length - 1].t !== 'Z') cmds.push({ t: 'Z', p: [] });
        const xs = all.map((p) => p[0]), ys = all.map((p) => p[1]);
        const bbox: [number, number, number, number] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
        if (!visible(bbox)) break;
        const scale = Math.sqrt(Math.abs(s.ctm[0] * s.ctm[3] - s.ctm[1] * s.ctm[2])) || 1;
        out.paths.push({
          cmds, bbox, seq: seq++,
          fill: fills ? { color: s.fill, alpha: s.fillA, evenOdd: /eo/i.test(paint) } : undefined,
          stroke: strokes ? { color: s.stroke, alpha: s.strokeA, width: Math.max(0, s.lw * scale), dash: s.dash.map((d) => d * scale), cap: s.cap } : undefined,
        });
        break;
      }
    }
  }
  return out;

  function setSize(size: number) {
    if (size < 0) { s.fontDir = -1; s.fontSize = -size; } else { s.fontDir = 1; s.fontSize = size; }
  }
}

function safeFont(fontOf: (n: string) => any, n: string, cache: Map<string, any>) {
  let f: any = null;
  try { f = fontOf(n); } catch { f = null; }
  cache.set(n, f);
  return f;
}

function normAngle(a: number) {
  let v = a % 360;
  if (v > 180) v -= 360;
  if (v <= -180) v += 360;
  return Math.abs(v) < 0.5 ? 0 : v;
}

/**
 * Text that a later, opaque filled rectangle covers is hidden in the PDF (e.g. a form's white
 * checkbox drawn over a letter, or a white-out). Drop it so Word doesn't show it on top.
 */
export function dropHiddenGlyphs(p: PageLayout): void {
  const covers = p.paths.filter((x) => x.fill && x.fill.alpha >= 0.99 && isRect(x)).map((x) => ({ b: x.bbox, seq: x.seq }));
  if (!covers.length) return;
  p.glyphs = p.glyphs.filter((g) => {
    if (g.space) return true;
    const cx = g.x + g.adv / 2, cy = g.y - g.size * 0.35;
    return !covers.some((c) => c.seq > g.seq && cx >= c.b[0] && cx <= c.b[2] && cy >= c.b[1] && cy <= c.b[3]);
  });
}

/** One closed axis-aligned rectangle. */
export function isRect(x: XPath): boolean {
  const pts = x.cmds.filter((c) => c.t !== 'Z');
  if (pts.length < 4 || pts.length > 5 || pts.some((c) => c.t === 'C') || pts[0].t !== 'M' || pts.slice(1).some((c) => c.t !== 'L')) return false;
  const P = pts.map((c) => c.p);
  for (let i = 1; i < P.length; i++) if (Math.abs(P[i][0] - P[i - 1][0]) > 0.05 && Math.abs(P[i][1] - P[i - 1][1]) > 0.05) return false;
  return true;
}
