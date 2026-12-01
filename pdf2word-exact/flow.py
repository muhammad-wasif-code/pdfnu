"""
Editable Text mode: the document rebuilt as normal Word content that re-flows when you type —
headings, paragraphs (with bold / italic / colour), bullet lists, real Word tables and pictures.
"""
from __future__ import annotations

import io
import re
from collections import Counter

import fitz
from docx.enum.text import WD_BREAK
from docx.oxml import parse_xml
from docx.oxml.ns import nsdecls
from docx.shared import Pt, RGBColor

from docxkit import esc
from exact import TEXT_FLAGS, image_bytes, style_of

BULLET = re.compile(r"^\s*([•●▪◦‣∙·○■□➢►\-–*])\s+")


def _inside(r: fitz.Rect, boxes) -> bool:
    c = fitz.Point((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2)
    return any(b.contains(c) for b in boxes)


def setup(document, page: fitz.Page):
    s = document.sections[0]
    s.page_width, s.page_height = Pt(page.rect.width), Pt(page.rect.height)
    for side in ("left_margin", "right_margin", "top_margin", "bottom_margin"):
        setattr(s, side, Pt(54))
    st = document.styles["Normal"]
    st.font.name = "Arial"
    st.font.size = Pt(10.5)
    st.paragraph_format.space_after = Pt(4)


def body_size(page: fitz.Page) -> float:
    c: Counter = Counter()
    for b in page.get_text("dict", flags=TEXT_FLAGS)["blocks"]:
        for l in b.get("lines", []):
            for s in l["spans"]:
                c[round(s["size"])] += len(s["text"].strip())
    return float(c.most_common(1)[0][0]) if c else 10.0


def add_page(document, src: fitz.Document, page: fitz.Page, opts, stats, ocr_lines=None, first=False):
    if not first:
        document.add_paragraph().add_run().add_break(WD_BREAK.PAGE)
    content_w = page.rect.width - 108
    if ocr_lines is not None:  # a scanned page: OCR lines grouped into paragraphs by their spacing
        para, last = None, None
        for ln in sorted(ocr_lines, key=lambda l: (round(l.y0 / 4), l.x0)):
            h = ln.y1 - ln.y0
            if para is None or last is None or ln.y0 - last.y1 > h * 0.8 or abs(ln.x0 - last.x0) > h * 3:
                para = document.add_paragraph()
                para.add_run(ln.text).font.size = Pt(max(8, min(20, round(h / 1.15))))
            else:
                para.add_run(" " + ln.text)
            last = ln
        stats.text_boxes += len(ocr_lines)
        return

    body = body_size(page)
    try:
        tables = page.find_tables(strategy="lines").tables
    except Exception:
        tables = []
    tboxes = [fitz.Rect(t.bbox) for t in tables]
    items = []
    for t in tables:
        items.append((t.bbox[1], t.bbox[0], "table", t))
    d = page.get_text("dict", flags=TEXT_FLAGS, sort=True)
    for blk in d["blocks"]:
        r = fitz.Rect(blk["bbox"])
        if _inside(r, tboxes):
            continue
        if blk.get("type") == 0:
            items.append((r.y0, r.x0, "text", blk))
    if opts.images:
        for info in page.get_image_info(xrefs=True):
            r = fitz.Rect(info["bbox"]) & page.rect
            if r.width > 8 and r.height > 8 and not _inside(r, tboxes):
                items.append((r.y0, r.x0, "image", (info, r)))
    items.sort(key=lambda t: (round(t[0] / 3), t[1]))

    for _y, _x, kind, obj in items:
        if kind == "text":
            _text_block(document, obj, body, opts, stats)
        elif kind == "table":
            _table(document, obj, content_w, opts, stats)
        else:
            info, r = obj
            data = image_bytes(src, info["xref"]) if info.get("xref") else page.get_pixmap(clip=r, dpi=200).tobytes("png")
            if data:
                try:
                    document.add_picture(io.BytesIO(data), width=Pt(min(r.width, content_w)))
                    stats.images += 1
                except Exception:
                    pass


def _text_block(document, blk, body: float, opts, stats):
    lines = [l for l in blk["lines"] if "".join(s["text"] for s in l["spans"]).strip()]
    if not lines:
        return
    sizes = [s["size"] for l in lines for s in l["spans"] if s["text"].strip()]
    size = max(sizes) if sizes else body
    text_all = " ".join("".join(s["text"] for s in l["spans"]).strip() for l in lines)
    heading = size >= body * 1.25 and len(text_all) < 150
    paras: list = []
    cur: list = []
    for l in lines:
        t = "".join(s["text"] for s in l["spans"])
        if BULLET.match(t) and cur:
            paras.append(cur)
            cur = []
        cur.append(l)
    if cur:
        paras.append(cur)
    for pl in paras:
        first = "".join(s["text"] for s in pl[0]["spans"])
        bullet = bool(BULLET.match(first))
        if heading:
            level = 1 if size >= body * 1.8 else 2 if size >= body * 1.45 else 3
            p = document.add_heading(level=level)
        else:
            p = document.add_paragraph(style="List Bullet" if bullet else None)
        for li, l in enumerate(pl):
            for si, s in enumerate(l["spans"]):
                t = s["text"]
                if li == 0 and si == 0 and bullet:
                    t = BULLET.sub("", t)
                if not t:
                    continue
                if li > 0 and si == 0:
                    prev = p.runs[-1].text if p.runs else ""
                    if prev.endswith("-") and re.match(r"[a-z]", t.lstrip()):
                        p.runs[-1].text = prev[:-1]   # mend a word split at the end of a line
                        t = t.lstrip()
                    elif not prev.endswith(" "):
                        t = " " + t.lstrip()
                st = style_of(s, opts.fonts, {})
                run = p.add_run(t)
                run.bold, run.italic = st.bold or None, st.italic or None
                if not heading:
                    run.font.name = st.fam
                    if abs(s["size"] - body) >= 1:
                        run.font.size = Pt(round(s["size"] * 2) / 2)
                col = s.get("color", 0)
                if col and not heading:
                    run.font.color.rgb = RGBColor((col >> 16) & 255, (col >> 8) & 255, col & 255)
        stats.text_boxes += 1


def _table(document, tab, content_w: float, opts, stats):
    rows = tab.extract()
    if not rows:
        return
    ncols = max(len(r) for r in rows)
    if ncols > 12:
        # a form grid (dozens of tiny boxes), not a data table: keep its text as lines, not a giant table
        for row in rows:
            cells = [re.sub(r"\s*\n\s*", " ", str(c)).strip() for c in row if c]
            if cells:
                document.add_paragraph("\t".join(cells))
        stats.text_boxes += 1
        return
    xs = sorted({round(c[0], 1) for c in tab.cells if c} | {round(c[2], 1) for c in tab.cells if c})
    widths = [b - a for a, b in zip(xs, xs[1:])] if len(xs) == ncols + 1 else [(tab.bbox[2] - tab.bbox[0]) / ncols] * ncols
    k = min(1.0, content_w / max(1, sum(widths)))
    tw = [max(1, int(round(w * k * 20))) for w in widths]
    # The table is written as XML in one go: python-docx's cell() rescans the whole table on every call,
    # which takes minutes on big form grids. Cells the PDF merged (None) widen the cell on their left.
    trs = []
    for row in rows:
        cells, ci = [], 0
        while ci < ncols:
            val = row[ci] if ci < len(row) else ""
            span = 1
            while ci + span < ncols and (row[ci + span] if ci + span < len(row) else "") is None:
                span += 1
            w = sum(tw[ci:ci + span])
            text = esc(re.sub(r"\s*\n\s*", " ", str(val or "")).strip())
            run = f'<w:r><w:t xml:space="preserve">{text}</w:t></w:r>' if text else ""
            gs = f'<w:gridSpan w:val="{span}"/>' if span > 1 else ""
            cells.append(f'<w:tc><w:tcPr><w:tcW w:w="{w}" w:type="dxa"/>{gs}</w:tcPr>'
                         f'<w:p><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr>{run}</w:p></w:tc>')
            ci += span
        trs.append("<w:tr>" + "".join(cells) + "</w:tr>")
    grid = "".join(f'<w:gridCol w:w="{w}"/>' for w in tw)
    tbl = (f'<w:tbl {nsdecls("w")}><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/><w:tblLayout w:type="fixed"/>'
           f'<w:tblLook w:val="04A0"/></w:tblPr><w:tblGrid>{grid}</w:tblGrid>{"".join(trs)}</w:tbl>')
    spacer = document.add_paragraph()
    spacer._p.addprevious(parse_xml(tbl))
    stats.fields += 1
