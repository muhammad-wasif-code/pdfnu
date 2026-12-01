"""
Exact layout: one PDF page → one Word page, every element at its PDF coordinates, and every empty
box, table cell and form field turned into an area you can click and type into.
"""
from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Optional

import fitz


def _area(r) -> float:
    return max(0.0, r.width) * max(0.0, r.height) if not r.is_empty else 0.0

from docxkit import ASCENT, LINE, TW, Builder, half_pt, hex_color, run_xml

# The glyphs that are actually drawn (not a PDF's hidden "ActualText" replacements, which would drop
# rows of leader dots), with ligatures split into normal letters so Word's spell check is happy.
TEXT_FLAGS = fitz.TEXT_PRESERVE_WHITESPACE | fitz.TEXT_MEDIABOX_CLIP | fitz.TEXT_IGNORE_ACTUALTEXT
RTL = re.compile("[֐-ࣿיִ-﷿ﹰ-﻿]")
TICKS = set("✓✔✗✘●•■◆★☑☒")


@dataclass
class PageStats:
    shapes: int = 0
    text_boxes: int = 0
    fields: int = 0
    checkboxes: int = 0
    images: int = 0
    replaced: dict = field(default_factory=dict)


# ----------------------------------------------------------------------------------------------
# fonts
# ----------------------------------------------------------------------------------------------
_METRIC: dict = {}


def _metric(base: str, bold: bool, italic: bool) -> fitz.Font:
    codes = {"times": ("tiro", "tibo", "tiit", "tibi"), "arial": ("helv", "hebo", "heit", "hebi"), "courier": ("cour", "cobo", "coit", "cobi")}[base]
    code = codes[(1 if bold else 0) + (2 if italic else 0)]
    if code not in _METRIC:
        _METRIC[code] = fitz.Font(code)
    return _METRIC[code]


SAFE = {"Times New Roman": "times", "Arial": "arial", "Courier New": "courier"}
NAMED = [("timesnewroman", "Times New Roman"), ("times", "Times New Roman"), ("arialmt", "Arial"), ("arialnarrow", None),
         ("arialblack", None), ("arial", "Arial"), ("helvetica", "Arial"), ("couriernew", "Courier New"), ("courier", "Courier New")]
ORIGINAL = [("calibri", "Calibri"), ("cambria", "Cambria"), ("verdana", "Verdana"), ("tahoma", "Tahoma"), ("georgia", "Georgia"),
            ("garamond", "Garamond"), ("bookantiqua", "Book Antiqua"), ("palatino", "Palatino Linotype"), ("century", "Century Gothic"),
            ("gillsans", "Gill Sans MT"), ("trebuchet", "Trebuchet MS"), ("segoeui", "Segoe UI"), ("consolas", "Consolas"), ("aptos", "Aptos")]


@dataclass
class Style:
    fam: str
    bold: bool
    italic: bool
    metric: Optional[fitz.Font]


_STYLES: dict = {}


def style_of(span: dict, fonts: str, replaced: dict) -> Style:
    name, flags = span.get("font", ""), span.get("flags", 0)
    key = (name, flags, fonts)
    if key in _STYLES:
        st = _STYLES[key]
        if fonts == "safe" and st.fam != _orig_family(name):
            replaced[_orig_family(name)] = st.fam
        return st
    base = (name or "").split("+", 1)[-1]
    low = re.sub(r"[^a-z]", "", base.lower())
    bold = bool(flags & 16) or bool(re.search(r"bold|black|heavy|semibold|demi", base, re.I))
    italic = bool(flags & 2) or bool(re.search(r"italic|oblique", base, re.I))
    fam = None
    for k, v in NAMED:
        if k in low:
            fam = v
            break
    if fam is None and fonts == "original":
        fam = next((v for k, v in ORIGINAL if k in low), None) or _orig_family(name)
        st = Style(fam, bold, italic, _metric(SAFE[fam], bold, italic) if fam in SAFE else None)
    else:
        if fam is None:  # not a font every app has: use the safe one of the same style
            fam = "Courier New" if flags & 8 or "mono" in low else ("Times New Roman" if flags & 4 and "sans" not in low else "Arial")
        st = Style(fam, bold, italic, _metric(SAFE[fam], bold, italic))
    _STYLES[key] = st
    if fonts == "safe" and st.fam != _orig_family(name):
        replaced[_orig_family(name)] = st.fam
    return st


def _orig_family(name: str) -> str:
    base = (name or "").split("+", 1)[-1]
    fam = re.split(r"[-,]", base)[0]
    fam = re.sub(r"(PSMT|PS|MT)$", "", fam)
    return re.sub(r"(?<=[a-z])(?=[A-Z])", " ", fam).strip() or "font"


# ----------------------------------------------------------------------------------------------
# text pieces
# ----------------------------------------------------------------------------------------------
class GlyphIndex:
    """Drops a glyph drawn again a hair away (fake bold)."""

    def __init__(self):
        self.cells: dict = {}

    def seen(self, c, x, y, size) -> bool:
        tol = max(0.3, size * 0.12)
        cx, cy = int(x), int(y)
        for gx in (cx - 1, cx, cx + 1):
            for gy in (cy - 1, cy, cy + 1):
                for pc, px, py in self.cells.get((gx, gy), ()):
                    if pc == c and abs(px - x) < tol and abs(py - y) < tol:
                        return True
        self.cells.setdefault((cx, cy), []).append((c, x, y))
        return False


def line_pieces(line: dict, glyphs: GlyphIndex, hidden) -> list:
    """Split a text line where the PDF leaves a wide gap, jumps back, or changes baseline."""
    chars = []
    for s in line["spans"]:
        size = s["size"] or 10
        for ch in s.get("chars", []):
            c = ch["c"]
            if not c or c == "�":
                continue
            o = ch["origin"]
            if not c.isspace() and glyphs.seen(c, o[0], o[1], size):
                continue
            bb = ch["bbox"]
            if c not in TICKS and hidden((bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2):
                continue
            chars.append((c, fitz.Rect(bb), o, s))
    pieces, cur, ws, prev = [], [], [], None
    for item in chars:
        c, r, o, s = item
        size = s["size"] or 10
        if c.isspace():
            if cur:
                ws.append(item)
            continue
        if prev is not None:
            gap = r.x0 - prev[1].x1
            if gap > size * 0.75 or r.x0 < prev[1].x0 - size * 0.2 or abs(o[1] - prev[2][1]) > max(size, prev[3]["size"] or 10) * 0.3:
                pieces.append(cur)
                cur = []
            else:
                cur.extend(ws)
        ws = []
        cur.append(item)
        prev = item
    if cur:
        pieces.append(cur)
    return pieces


def piece_xml(b: Builder, piece: list, fonts: str, stats: PageStats) -> str:
    """One text box for a piece: safe font, font size shrunk if needed so it is never wider than in the PDF,
    and character spacing so it is exactly as wide (in apps that honour spacing)."""
    styles = [style_of(s, fonts, stats.replaced) for _c, _r, _o, s in piece]
    pdf_w = piece[-1][1].x1 - piece[0][2][0]

    def nat_width(scale):
        tot = 0.0
        for (c, _r, _o, s), st in zip(piece, styles):
            if st.metric is None:
                return None
            tot += st.metric.text_length(c, fontsize=half_pt((s["size"] or 10) * scale))
        return tot

    scale = 1.0
    nat = nat_width(1.0)
    if nat and pdf_w > 0 and nat > pdf_w * 1.005:
        scale = max(0.6, pdf_w / nat)
    # spacing: each space keeps its PDF width, letters share the rest
    items = []
    for k, ((c, r, o, s), st) in enumerate(zip(piece, styles)):
        size = half_pt((s["size"] or 10) * scale)
        nxt = piece[k + 1][2][0] if k + 1 < len(piece) else r.x1
        n = st.metric.text_length(c, fontsize=size) if st.metric else None
        items.append([c, st, size, s.get("color", 0), nxt - o[0], n])
    sp = [0] * len(items)
    if len(items) > 1 and all(it[5] is not None for it in items):
        top = max(it[2] for it in items)
        clamp = lambda v: max(-top * 0.3, min(top * 2.0, v))  # noqa: E731
        letters = [it[4] - it[5] for it in items[:-1] if not it[0].isspace()]
        avg = clamp(sum(letters) / len(letters)) if letters else 0.0
        for k, it in enumerate(items):
            sp[k] = int(round((clamp(it[4] - it[5]) if it[0].isspace() and k < len(items) - 1 else avg) * TW))
    runs, xml = [], ""
    for it, s_ in zip(items, sp):
        key = (it[1], it[2], it[3], s_)
        if runs and runs[-1][1] == key:
            runs[-1][0] += it[0]
        else:
            runs.append([it[0], key])
    for text, (st, size, col, s_) in runs:
        xml += run_xml(text, st.fam, size, st.bold, st.italic, hex_color(col), s_)
    size = max(it[2] for it in items)
    text = "".join(it[0] for it in items)
    stats.text_boxes += 1
    return b.text_box(piece[0][2][0], piece[0][2][1] - ASCENT * size, pdf_w + size * 2, LINE * size, xml, bool(RTL.search(text)))


def rotated_xml(b: Builder, line: dict, fonts: str, stats: PageStats) -> str:
    dx, dy = line["dir"]
    ang = math.degrees(math.atan2(dy, dx))
    xml, size, length = "", 0.0, 0.0
    for s in line["spans"]:
        t = "".join(ch["c"] for ch in s.get("chars", []))
        if not t:
            continue
        st = style_of(s, fonts, stats.replaced)
        sz = half_pt(s["size"] or 10)
        size = max(size, sz)
        xml += run_xml(t, st.fam, sz, st.bold, st.italic, hex_color(s.get("color", 0)))
        length += st.metric.text_length(t, fontsize=sz) if st.metric else len(t) * sz * 0.5
    r = fitz.Rect(line["bbox"])
    w, h = length + size, LINE * size
    cx, cy = (r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2
    stats.text_boxes += 1
    return b.text_box(cx - w / 2, cy - h / 2, w, h, xml, False, rot_deg=ang)


# ----------------------------------------------------------------------------------------------
# typeable areas
# ----------------------------------------------------------------------------------------------
def _contains_text(r: fitz.Rect, words) -> bool:
    for w in words:
        cx, cy = (w[0] + w[2]) / 2, (w[1] + w[3]) / 2
        if r.x0 + 0.5 < cx < r.x1 - 0.5 and r.y0 + 0.5 < cy < r.y1 - 0.5:
            return True
    return False


def _overlaps(r: fitz.Rect, taken: list, frac: float = 0.5) -> bool:
    a = _area(r) or 1
    for t in taken:
        i = r & t
        if not i.is_empty and _area(i) >= frac * min(a, _area(t) or 1):
            return True
    return False


def _box_rect(d: dict) -> Optional[fitz.Rect]:
    """A drawn single rectangle with a border (a box someone is meant to write in)."""
    items = d.get("items") or []
    if len(items) != 1 or d.get("type") not in ("s", "fs"):
        return None
    k = items[0][0]
    if k == "re":
        return fitz.Rect(items[0][1])
    if k == "qu":
        q = items[0][1]
        if abs(q.ul.y - q.ur.y) < 0.05 and abs(q.ul.x - q.ll.x) < 0.05:
            return q.rect
    return None


def is_checkbox_size(r: fitz.Rect) -> bool:
    return 6 <= r.width <= 18 and 6 <= r.height <= 18 and 0.7 <= r.width / r.height <= 1.4


# ----------------------------------------------------------------------------------------------
# page
# ----------------------------------------------------------------------------------------------
def render_page(src: fitz.Document, page: fitz.Page, b: Builder, opts, stats: PageStats, text_page: Optional[fitz.Page] = None) -> list:
    """`text_page`: the same page with its form fields removed, so printed text (e.g. leader dots under a
    field) is kept and field values appear only inside their typeable boxes."""
    tp = text_page or page
    out: list = []
    W, H = page.rect.width, page.rect.height
    words = tp.get_text("words", flags=TEXT_FLAGS)
    taken: list = []      # areas already made typeable
    covers: list = []     # page text hidden under these is not shown (field values come from the field itself)

    # 1. form fields: typeable boxes and clickable checkboxes, pre-filled with their values
    field_xml: list = []
    if opts.fields:
        for wdg in page.widgets() or []:
            r = fitz.Rect(wdg.rect) & page.rect
            if r.is_empty or r.width < 4 or r.height < 4:
                continue
            border = hex_color(wdg.border_color) if wdg.border_color and (wdg.border_width or 0) > 0 else None
            fill = hex_color(wdg.fill_color) if wdg.fill_color else None
            t = wdg.field_type_string
            if t in ("CheckBox", "RadioButton"):
                field_xml.append(b.checkbox(r, wdg.field_value not in (None, False, "Off", "", "No"), border, wdg.border_width or 0.75))
                stats.checkboxes += 1
            elif t in ("Text", "ComboBox", "ListBox"):
                val = str(wdg.field_value or "") if t == "Text" else ""
                field_xml.append(b.field_box(r, val, wdg.text_fontsize or 10, border, wdg.border_width or 0.75, None if fill == "FFFFFF" else fill))
                stats.fields += 1
            else:
                continue
            taken.append(r)
            if t in ("CheckBox", "RadioButton") and wdg.fill_color:
                covers.append(r)  # an opaque checkbox hides the printed text under it, as in the PDF

    def hidden(x, y):
        return any(c.x0 <= x <= c.x1 and c.y0 <= y <= c.y1 for c in covers)

    # 2. pictures
    if opts.images:
        seen = set()
        for info in page.get_image_info(xrefs=True):
            r = fitz.Rect(info["bbox"]) & page.rect
            if r.is_empty or r.width < 1 or r.height < 1:
                continue
            key = (info.get("xref"), round(r.x0), round(r.y0))
            if key in seen:
                continue
            seen.add(key)
            data = image_bytes(src, info["xref"]) if info.get("xref") else page.get_pixmap(clip=r, dpi=200, annots=False).tobytes("png")
            if data:
                out.append(b.picture(r.x0, r.y0, r.width, r.height, data))
                stats.images += 1

    # 3. drawings; empty boxes become typeable (square ones become checkboxes)
    for d in page.get_drawings():
        r = fitz.Rect(d["rect"])
        if d.get("type") == "f" and r.width >= W * 0.97 and r.height >= H * 0.97 and hex_color(d.get("fill")) in ("FFFFFF", None):
            continue
        box = _box_rect(d) if opts.fields else None
        if box is not None and box.width >= 6 and box.height >= 6 and _area(box) < W * H * 0.3 \
                and not _contains_text(box, words) and not _overlaps(box, taken):
            border, bw = hex_color(d.get("color")), d.get("width") or 0.75
            fill = hex_color(d.get("fill")) if d.get("type") == "fs" else None
            fill = None if fill == "FFFFFF" else fill
            if is_checkbox_size(box):
                out.append(b.checkbox(box, False, border, bw))
                stats.checkboxes += 1
            else:
                out.append(b.field_box(box, "", min(10.0, box.height * 0.7), border, bw, fill))
                stats.fields += 1
            taken.append(box)
            continue
        x = b.path_shape(d)
        if x:
            out.append(x)
            stats.shapes += 1

    # 4. empty table cells (grids drawn with lines) become typeable too
    if opts.fields:
        try:
            tabs = page.find_tables(strategy="lines").tables
        except Exception:
            tabs = []
        for tab in tabs:
            for cell in tab.cells:
                if not cell:
                    continue
                r = fitz.Rect(cell)
                if r.width < 8 or r.height < 7 or _area(r) > W * H * 0.25:
                    continue
                inner = fitz.Rect(r.x0 + 1, r.y0 + 1, r.x1 - 1, r.y1 - 1)
                if _overlaps(inner, taken):
                    continue
                if _contains_text(r, words):
                    # a labelled box ("11. Date of Issue:"): the room to the right of the label is typeable
                    inside = [w for w in words if r.x0 < (w[0] + w[2]) / 2 < r.x1 and r.y0 < (w[1] + w[3]) / 2 < r.y1]
                    right = max(w[2] for w in inside)
                    top, bottom = min(w[1] for w in inside), max(w[3] for w in inside)
                    free = fitz.Rect(right + 4, r.y0 + 1, r.x1 - 1, r.y1 - 1)
                    if free.width >= 30 and bottom - top < r.height * 0.9 and not _overlaps(free, taken) and not _contains_text(free, words):
                        out.append(b.field_box(free, "", min(10.0, r.height * 0.7)))
                        stats.fields += 1
                        taken.append(free)
                    continue
                if is_checkbox_size(r):
                    out.append(b.checkbox(inner, False))
                    stats.checkboxes += 1
                else:
                    out.append(b.field_box(inner, "", min(10.0, r.height * 0.7)))
                    stats.fields += 1
                taken.append(inner)

    # rows of leader dots / underscores ("Permanent Address ........"): type on them, like on paper
    if opts.fields:
        for w in words:
            txt = w[4]
            if len(txt) >= 6 and all(ch in "._…‥·" for ch in txt) and w[2] - w[0] >= 30:
                size = max(8.0, min(11.0, (w[3] - w[1]) * 0.8))
                r = fitz.Rect(w[0], w[3] - size * 1.45, w[2], w[3] + size * 0.15)
                if not _overlaps(r, taken):
                    out.append(b.field_box(r, "", size, valign="b"))
                    stats.fields += 1
                    taken.append(r)

    out.extend(field_xml)  # fields sit above the drawings

    # 5. text, on top
    raw = tp.get_text("rawdict", flags=TEXT_FLAGS)
    glyphs = GlyphIndex()
    for blk in raw["blocks"]:
        if blk.get("type") != 0:
            continue
        for line in blk["lines"]:
            if not any(ch["c"].strip() for s in line["spans"] for ch in s.get("chars", [])):
                continue
            if abs(line["dir"][1]) > 0.02:
                out.append(rotated_xml(b, line, opts.fonts, stats))
                continue
            for piece in line_pieces(line, glyphs, hidden):
                # trim spaces at the ends
                while piece and piece[-1][0].isspace():
                    piece.pop()
                if piece and any(c.strip() for c, *_x in piece):
                    out.append(piece_xml(b, piece, opts.fonts, stats))
    return out


def image_bytes(doc: fitz.Document, xref: int) -> Optional[bytes]:
    try:
        info = doc.extract_image(xref)
    except Exception:
        info = None
    try:
        if info and not info.get("smask") and info.get("ext") in ("jpeg", "jpg", "png") and "CMYK" not in str(info.get("cs-name", "")):
            return info["image"]
        pix = fitz.Pixmap(doc, xref)
        if info and info.get("smask"):
            pix = fitz.Pixmap(pix, fitz.Pixmap(doc, info["smask"]))
        if pix.colorspace and pix.colorspace.n >= 4:
            pix = fitz.Pixmap(fitz.csRGB, pix)
        return pix.tobytes("png")
    except Exception:
        return None
