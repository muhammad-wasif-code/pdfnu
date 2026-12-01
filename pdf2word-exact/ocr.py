"""
Scanned pages: detect them, read the text with Tesseract or EasyOCR (with word positions), and find
the form's ruled lines in the image so the page can be rebuilt as editable text + real lines.
"""
from __future__ import annotations

import shutil
from dataclasses import dataclass
from typing import Optional

import fitz
import numpy as np


def _area(r) -> float:
    return max(0.0, r.width) * max(0.0, r.height) if not r.is_empty else 0.0

OCR_DPI = 300


@dataclass
class OcrLine:
    x0: float
    y0: float
    x1: float
    y1: float
    text: str
    conf: float


def available_engines() -> dict:
    eng = {}
    try:
        import pytesseract  # noqa: F401
        if shutil.which("tesseract"):
            eng["tesseract"] = "Tesseract"
    except ImportError:
        pass
    try:
        import easyocr  # noqa: F401
        eng["easyocr"] = "EasyOCR"
    except ImportError:
        pass
    return eng


def tesseract_languages() -> list:
    try:
        import pytesseract
        return sorted(l for l in pytesseract.get_languages(config="") if l != "osd")
    except Exception:
        return []


def is_scanned(page: fitz.Page) -> bool:
    """Little or no real text, and pictures covering most of the page."""
    text = page.get_text("text").strip()
    if len(text) > 40:
        return False
    area = _area(page.rect) or 1
    covered = sum(_area((fitz.Rect(i["bbox"]) & page.rect)) for i in page.get_image_info())
    return covered / area > 0.5 or (not text and covered > 0)


def page_image(page: fitz.Page, dpi: int = OCR_DPI) -> tuple:
    pix = page.get_pixmap(dpi=dpi, colorspace=fitz.csGRAY, annots=False)
    img = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width)
    return img, dpi / 72.0, pix


class Ocr:
    """One engine instance for the whole document (EasyOCR's model loads once)."""

    def __init__(self, engine: str = "auto", lang: str = "eng"):
        eng = available_engines()
        if engine == "auto":
            engine = "tesseract" if "tesseract" in eng else ("easyocr" if "easyocr" in eng else "")
        if engine not in eng:
            raise RuntimeError(
                "No OCR engine found. Install Tesseract (macOS: `brew install tesseract`, Windows: the UB-Mannheim installer, "
                "Linux: `apt install tesseract-ocr`) or `pip install easyocr`.")
        self.engine, self.lang = engine, lang
        self._reader = None

    def lines(self, img: np.ndarray, scale: float) -> list:
        return self._tesseract(img, scale) if self.engine == "tesseract" else self._easyocr(img, scale)

    def _tesseract(self, img: np.ndarray, scale: float) -> list:
        import pytesseract
        from PIL import Image
        d = pytesseract.image_to_data(Image.fromarray(img), lang=self.lang, config="--psm 3", output_type=pytesseract.Output.DICT)
        groups: dict = {}
        for i, word in enumerate(d["text"]):
            word = (word or "").strip()
            conf = float(d["conf"][i]) if str(d["conf"][i]) not in ("-1", "") else -1
            if not word or conf < 0:
                continue
            key = (d["block_num"][i], d["par_num"][i], d["line_num"][i])
            groups.setdefault(key, []).append((d["left"][i], d["top"][i], d["width"][i], d["height"][i], word, conf))
        out = []
        for ws in groups.values():
            ws.sort(key=lambda w: w[0])
            hts = sorted(w[3] for w in ws)
            h = hts[len(hts) // 2] or 10
            # split the line where the scan has a wide gap, so each part keeps its place
            cur = [ws[0]]
            for w in ws[1:]:
                p = cur[-1]
                if w[0] - (p[0] + p[2]) > h * 2.2:
                    out.append(_merge(cur, scale))
                    cur = []
                cur.append(w)
            out.append(_merge(cur, scale))
        return out

    def _easyocr(self, img: np.ndarray, scale: float) -> list:
        import easyocr
        if self._reader is None:
            langs = {"eng": "en", "urd": "ur", "hin": "hi", "ara": "ar"}.get(self.lang, "en")
            self._reader = easyocr.Reader([langs] if langs == "en" else [langs, "en"], gpu=False, verbose=False)
        out = []
        for pts, text, conf in self._reader.readtext(img, paragraph=False):
            xs, ys = [p[0] for p in pts], [p[1] for p in pts]
            out.append(OcrLine(min(xs) / scale, min(ys) / scale, max(xs) / scale, max(ys) / scale, text.strip(), float(conf) * 100))
        return [l for l in out if l.text]


def _merge(ws: list, scale: float) -> OcrLine:
    x0 = min(w[0] for w in ws); y0 = min(w[1] for w in ws)
    x1 = max(w[0] + w[2] for w in ws); y1 = max(w[1] + w[3] for w in ws)
    return OcrLine(x0 / scale, y0 / scale, x1 / scale, y1 / scale, " ".join(w[4] for w in ws), sum(w[5] for w in ws) / len(ws))


def find_rules(img: np.ndarray, scale: float, text_boxes: list = ()) -> list:
    """
    Thin dark runs in the scan, at least as long as a small box edge (about 10 pt), → horizontal /
    vertical line segments in points: (x0, y0, x1, y1, thickness). Runs inside recognised text are
    letters, not lines, and are skipped.
    """
    dark = img < 140
    for (x0, y0, x1, y1) in text_boxes:  # blank out the text so letter strokes can't look like lines
        dark[max(0, int(y0 * scale) + 1):int(y1 * scale) - 1, max(0, int(x0 * scale) + 1):int(x1 * scale) - 1] = False
    out = []
    for horizontal in (True, False):
        m = dark if horizontal else dark.T
        min_len = int(10 * scale)
        runs: dict = {}
        for i in range(m.shape[0]):
            row = m[i]
            if row.sum() < min_len:
                continue
            edges = np.flatnonzero(np.diff(np.concatenate(([0], row.view(np.int8), [0]))))
            for s, e in zip(edges[::2], edges[1::2]):
                if e - s >= min_len:
                    runs.setdefault(i, []).append((int(s), int(e)))
        # join runs on neighbouring rows into one line with a thickness
        used: set = set()
        for i in sorted(runs):
            for (s, e) in runs[i]:
                if (i, s) in used:
                    continue
                j = i
                s0, e0 = s, e
                while j + 1 in runs:
                    nxt = [(a, b) for (a, b) in runs[j + 1] if a < e0 and b > s0 and (j + 1, a) not in used]
                    if not nxt:
                        break
                    a, b2 = nxt[0]
                    used.add((j + 1, a))
                    s0, e0 = min(s0, a), max(e0, b2)
                    j += 1
                thick = j - i + 1
                if thick > max(6, scale * 2.5):
                    continue  # a filled block, not a rule
                mid = (i + j) / 2 / scale
                if horizontal:
                    out.append((s0 / scale, mid, e0 / scale, mid, max(0.5, thick / scale)))
                else:
                    out.append((mid, s0 / scale, mid, e0 / scale, max(0.5, thick / scale)))
    return out
