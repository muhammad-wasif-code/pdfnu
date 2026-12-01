import type { XField } from './pdfExact';

/** The page's form fields (pdf.js widget annotations) in top-down page points, with what they show. */
export async function pageFields(page: any, viewport: any): Promise<XField[]> {
  let ann: any[] = [];
  try { ann = await page.getAnnotations({ intent: 'display' }); } catch { return []; }
  const out: XField[] = [];
  for (const a of ann) {
    if (a.subtype !== 'Widget' || a.hidden || !a.rect) continue;
    const check = a.fieldType === 'Btn' && (a.checkBox || a.radioButton);
    if (!check && a.fieldType !== 'Tx' && a.fieldType !== 'Ch') continue;
    const r = viewport.convertToViewportRectangle(a.rect);
    const rect: [number, number, number, number] = [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
    const v = a.fieldValue;
    let value = '';
    if (a.fieldType === 'Tx') value = typeof v === 'string' ? v : '';
    else if (a.fieldType === 'Ch') {
      // show the option's display text (the stored value can be an internal code)
      const vals = (Array.isArray(v) ? v : [v]).filter((x) => x != null && x !== '');
      const opts: any[] = a.options ?? [];
      value = vals.map((x) => opts.find((o) => o.exportValue === x)?.displayValue ?? '').filter(Boolean).join(', ');
    }
    const checked = check && (a.radioButton ? v != null && v === a.buttonValue : !!v && v !== 'Off');
    out.push({ kind: check ? 'check' : 'text', rect, value, checked, size: a.defaultAppearanceData?.fontSize || 10, multiline: !!a.multiLine });
  }
  return out;
}
