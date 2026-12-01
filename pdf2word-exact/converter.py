"""
PDF → Word (.docx).

Exact layout (default): one Word page per PDF page, same size, every line / box / picture / word at
its PDF coordinates, in fonts every app has (no overlapping words), and every empty box, table cell
and form field turned into an area you can click and type into (checkboxes you can tick).

Editable text: the content rebuilt as flowing paragraphs, headings, lists and real Word tables.

Scanned pages are read with OCR (Tesseract or EasyOCR), automatically or on request.
Pages are processed one at a time, so long documents (40+ pages) stay fast and light.
"""
from __future__ import annotations

import io
import time
from dataclasses import dataclass, field
from typing import Callable, Iterable, Optional

import fitz
from docx import Document

import docxkit
import exact
import flow
import ocr as ocrmod


@dataclass
class Options:
    mode: str = "exact"            # "exact" | "flow"
    ocr: str = "auto"              # "auto" (scanned pages only) | "off" | "force"
    engine: str = "auto"           # "auto" | "tesseract" | "easyocr"
    lang: str = "eng"              # Tesseract language code(s), e.g. "eng", "eng+urd"
    fonts: str = "safe"            # "safe" (fonts every app has, nothing overlaps) | "original" (best only in Word)
    fields: bool = True            # make empty boxes / cells / form fields typeable, checkboxes tickable
    images: bool = True
    scan_background: bool = False  # scanned pages: keep the scan faintly behind the rebuilt page
    pages: Optional[list] = None   # 0-based page numbers (None = all)


@dataclass
class Report:
    pages: int = 0
    seconds: float = 0.0
    ocr_pages: int = 0
    shapes: int = 0
    text_boxes: int = 0
    fields: int = 0
    checkboxes: int = 0
    images: int = 0
    replaced: dict = field(default_factory=dict)
    notes: list = field(default_factory=list)


def convert_pdf_to_docx(pdf_bytes: bytes, options: Optional[Options] = None, password: str = "",
                        progress: Optional[Callable[[int, int, str], None]] = None) -> tuple:
    opt = options or Options()
    t0 = time.time()
    src = fitz.open(stream=pdf_bytes, filetype="pdf")
    if src.needs_pass and not src.authenticate(password):
        raise ValueError("This PDF needs a password to open.")
    pages = [p for p in (opt.pages if opt.pages else range(src.page_count)) if 0 <= p < src.page_count]
    rep = Report()
    engine: Optional[ocrmod.Ocr] = None
    # A copy without form fields, to read the page's own printed text (fields become typeable boxes).
    plain = None
    if opt.mode == "exact" and opt.fields and any(src[p].first_widget for p in pages):
        plain = fitz.open(stream=pdf_bytes, filetype="pdf")
        if plain.needs_pass:
            plain.authenticate(password)

    def get_engine():
        nonlocal engine
        if engine is None:
            engine = ocrmod.Ocr(opt.engine, opt.lang)
        return engine

    def needs_ocr(page) -> bool:
        return opt.ocr == "force" or (opt.ocr == "auto" and ocrmod.is_scanned(page))

    if opt.mode == "flow":
        document = Document()
        for idx, pno in enumerate(pages):
            page = src[pno]
            if progress:
                progress(idx, len(pages), f"Page {idx + 1} of {len(pages)}")
            if idx == 0:
                flow.setup(document, page)
            lines = None
            if needs_ocr(page):
                img, scale, _pix = ocrmod.page_image(page)
                lines = get_engine().lines(img, scale)
                rep.ocr_pages += 1
                del img
            flow.add_page(document, src, page, opt, rep, lines, first=idx == 0)
            rep.pages += 1
        out = io.BytesIO()
        document.save(out)
        data = out.getvalue()
    else:
        document = docxkit.new_document()
        b = docxkit.Builder(document)
        parts: list = []
        for idx, pno in enumerate(pages):
            page = src[pno]
            if progress:
                progress(idx, len(pages), f"Page {idx + 1} of {len(pages)}")
            stats = exact.PageStats()
            if needs_ocr(page):
                runs = _scanned_page(page, b, opt, get_engine(), stats)
                rep.ocr_pages += 1
            else:
                tp = None
                if plain is not None and page.first_widget:
                    tp = plain[pno]
                    for w in list(tp.widgets()):
                        tp.delete_widget(w)
                runs = exact.render_page(src, page, b, opt, stats, tp)
            last = idx == len(pages) - 1
            parts.append(docxkit.page_paragraph(runs, "" if last else docxkit.section_xml(page.rect.width, page.rect.height)))
            for k in ("shapes", "text_boxes", "fields", "checkboxes", "images"):
                setattr(rep, k, getattr(rep, k) + getattr(stats, k))
            rep.replaced.update(stats.replaced)
            rep.pages += 1
        lp = src[pages[-1]] if pages else src[0]
        data = docxkit.finish(document, "".join(parts), docxkit.section_xml(lp.rect.width, lp.rect.height))
    src.close()
    if plain is not None:
        plain.close()
    rep.seconds = round(time.time() - t0, 1)
    if progress:
        progress(len(pages), len(pages), "Done")
    return data, rep


def _scanned_page(page: fitz.Page, b: docxkit.Builder, opt: Options, eng: ocrmod.Ocr, stats: exact.PageStats) -> list:
    """
    A scan rebuilt as an editable page: OCR text on its lines, the form's ruled lines found in the
    image, and the empty boxes those lines form turned into typeable areas / checkboxes.
    """
    runs: list = []
    img, scale, _pix = ocrmod.page_image(page)
    if opt.scan_background:
        bg = page.get_pixmap(dpi=150, annots=False).tobytes("png")
        runs.append(b.picture(0, 0, page.rect.width, page.rect.height, bg, behind=True, alpha=0.35))
        stats.images += 1
    lines = eng.lines(img, scale)
    rules = ocrmod.find_rules(img, scale, [(l.x0, l.y0, l.x1, l.y1) for l in lines])
    del img
    for (x0, y0, x1, y1, t) in rules:
        d = {"items": [("l", fitz.Point(x0, y0), fitz.Point(x1, y1))], "rect": fitz.Rect(min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)),
             "type": "s", "color": (0, 0, 0), "width": t}
        x = b.path_shape(d)
        if x:
            runs.append(x)
            stats.shapes += 1
    # boxes formed by the lines → typeable areas (same table finder as for real PDFs, on a page drawn from the lines)
    if opt.fields and rules:
        tmp = fitz.open()
        tp = tmp.new_page(width=page.rect.width, height=page.rect.height)
        sh = tp.new_shape()
        for (x0, y0, x1, y1, t) in rules:
            sh.draw_line((x0, y0), (x1, y1))
        sh.finish(width=0.8, color=(0, 0, 0))
        sh.commit()
        # PyMuPDF's table finder ignores grids that contain no text at all: put an invisible marker on
        # each line (on the line, not inside a box, so emptiness is still judged from the OCR text alone).
        for (x0, y0, x1, y1, t) in rules:
            tp.insert_text(((x0 + x1) / 2, (y0 + y1) / 2), ".", fontsize=1, render_mode=3)
        words = [(l.x0, l.y0, l.x1, l.y1) for l in lines]
        taken: list = []
        try:
            tables = tp.find_tables(strategy="lines").tables
        except Exception:
            tables = []
        for tab in tables:
            for cell in tab.cells:
                if not cell:
                    continue
                r = fitz.Rect(cell)
                if r.width < 8 or r.height < 7 or exact._area(r) > page.rect.width * page.rect.height * 0.25:
                    continue
                inner = fitz.Rect(r.x0 + 1, r.y0 + 1, r.x1 - 1, r.y1 - 1)
                if exact._contains_text(r, words) or exact._overlaps(inner, taken):
                    continue
                if exact.is_checkbox_size(r):
                    runs.append(b.checkbox(inner, False))
                    stats.checkboxes += 1
                else:
                    runs.append(b.field_box(inner, "", min(10.0, r.height * 0.7)))
                    stats.fields += 1
                taken.append(inner)
        tmp.close()
    metric = exact._metric("arial", False, False)
    for ln in lines:
        h = max(4.0, ln.y1 - ln.y0)
        size = docxkit.half_pt(max(6.0, min(36.0, h * 0.95)))
        w_pdf = ln.x1 - ln.x0
        nat = metric.text_length(ln.text, fontsize=size)
        if nat > w_pdf * 1.005 and w_pdf > 0:
            size = docxkit.half_pt(max(5.0, size * w_pdf / nat))
            nat = metric.text_length(ln.text, fontsize=size)
        gaps = max(1, len(ln.text) - 1)
        sp = int(round(max(-size * 0.3, min(size, (w_pdf - nat) / gaps)) * docxkit.TW))
        base = ln.y1 - size * 0.2
        xml = docxkit.run_xml(ln.text, "Arial", size, spacing_tw=sp)
        runs.append(b.text_box(ln.x0, base - docxkit.ASCENT * size, w_pdf + size * 2, docxkit.LINE * size, xml, bool(exact.RTL.search(ln.text))))
        stats.text_boxes += 1
    return runs


def parse_pages(spec: str, count: int) -> list:
    """'1-3,5' -> [0,1,2,4]."""
    pages: list = []
    for part in spec.replace(" ", "").split(","):
        if not part:
            continue
        if "-" in part:
            a, b_ = part.split("-", 1)
            a = int(a) if a else 1
            b_ = int(b_) if b_ else count
            pages.extend(range(a - 1, min(b_, count)))
        else:
            n = int(part)
            if 1 <= n <= count:
                pages.append(n - 1)
    return sorted(set(pages))


__all__: Iterable[str] = ["Options", "Report", "convert_pdf_to_docx", "parse_pages"]
