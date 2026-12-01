/**
 * Computed, page-specific facts for keyword landing pages: size budgets, pixel maths and print sizes.
 * Pure arithmetic from each page's preset, so every number is exact (or labelled as a rule of thumb).
 */
import type { Landing } from '../data/landings';

export interface Facts {
  heading: string;
  intro: string;
  head: [string, string];
  rows: [string, string][];
  note?: string;
}

const fmtKb = (kb: number) => (kb >= 1024 ? `${+(kb / 1024).toFixed(1)}MB` : `${Math.round(kb)}KB`);
const num = (n: number) => n.toLocaleString('en-US');
const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

/** What a single PDF page typically needs (rough, for 150 DPI A4/Letter pages). */
function pageFits(kb: number) {
  if (kb >= 250) return 'a colour scan or photo at good quality';
  if (kb >= 100) return 'a grayscale scan, or a colour scan at lower quality';
  if (kb >= 30) return 'a black-and-white scan, or a typed page with a small photo';
  if (kb >= 8) return 'typed text only; scans will be hard to read';
  return 'too little for a scan; typed text only';
}

/** JPEG photos at good quality take roughly 1.5–2 bits per pixel. */
function photoDims(kb: number, rw: number, rh: number) {
  const px = (kb * 1024 * 8) / 1.75;
  const k = Math.sqrt(px / (rw * rh));
  return `${Math.round(rw * k / 10) * 10}×${Math.round(rh * k / 10) * 10}`;
}

export function factsFor(l: Landing): Facts | null {
  if (l.tool === 'compress-pdf') {
    const kb = Number(l.target);
    return {
      heading: `How far ${l.name} goes`,
      intro: `${l.name} is ${num(kb * 1024)} bytes. The more pages your PDF has, the less of that each page gets:`,
      head: ['Pages in the PDF', 'Each page gets about… and that fits'],
      rows: [1, 2, 5, 10].map((p) => [`${p} page${p > 1 ? 's' : ''}`, `${fmtKb(kb / p)}: ${pageFits(kb / p)}`]),
      note: 'A rough guide for A4 or Letter pages at normal scan resolution. Typed pages need only a few KB each, so they fit easily at any of these sizes.',
    };
  }
  if (l.tool === 'compress-image') {
    const kb = Number(l.target);
    return {
      heading: `What fits in ${l.name}`,
      intro: `${l.name} is ${num(kb * 1024)} bytes. As a rule of thumb, a good-quality JPG photo uses about 1.5–2 bits per pixel, so the largest photo that still looks good is about:`,
      head: ['Shape', 'Largest typical size in pixels'],
      rows: [
        ['Square (1:1)', photoDims(kb, 1, 1)],
        ['Portrait photo (3:4)', photoDims(kb, 3, 4)],
        ['Landscape photo (4:3)', photoDims(kb, 4, 3)],
        ['Signature strip (5:2)', photoDims(kb * 2, 5, 2)],
      ],
      note: 'Signatures are mostly white paper, so they compress about twice as well as photos. Noisy or very detailed photos need more bytes; plain backgrounds need fewer.',
    };
  }
  if (l.tool === 'resize-image') {
    const { w, h } = l.size;
    const g = gcd(w, h);
    const inch = (px: number, dpi: number) => `${+(px / dpi).toFixed(2)} in`;
    const mm = (px: number, dpi: number) => `${Math.round((px / dpi) * 25.4)} mm`;
    return {
      heading: `${l.name} in numbers`,
      intro: `The same image measured in different ways:`,
      head: ['Measure', 'Value'],
      rows: [
        ['Pixels', `${num(w)} × ${num(h)} (${num(w * h)} pixels, ${+((w * h) / 1e6).toFixed(2)} MP)`],
        ['Aspect ratio', `${w / g}:${h / g}${w === h ? ' (square)' : ''}`],
        ['Printed at 300 DPI', `${inch(w, 300)} × ${inch(h, 300)} (${mm(w, 300)} × ${mm(h, 300)})`],
        ['Printed at 150 DPI', `${inch(w, 150)} × ${inch(h, 150)} (${mm(w, 150)} × ${mm(h, 150)})`],
        ['Uncompressed size', `${fmtKb((w * h * 3) / 1024)} (as a JPG, usually 5–15% of that)`],
      ],
      note: 'DPI only matters for printing. On screen, an image is shown by its pixel size.',
    };
  }
  return null;
}
