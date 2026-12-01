"""
Side-by-side preview helpers: render PDF pages, turn the .docx back into a PDF with a real word
processor (LibreOffice, or Microsoft Word through docx2pdf), and score how closely they match.
"""
from __future__ import annotations

import os
import platform
import shutil
import subprocess
import tempfile
from typing import Optional

import fitz
import numpy as np
from PIL import Image


def render_pages(pdf_bytes: bytes, dpi: int = 100, pages: Optional[list[int]] = None, password: str = "") -> list[Image.Image]:
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    if doc.needs_pass:
        doc.authenticate(password)
    out = []
    for i in (pages if pages is not None else range(doc.page_count)):
        if 0 <= i < doc.page_count:
            pix = doc[i].get_pixmap(dpi=dpi)
            out.append(Image.frombytes("RGB", (pix.width, pix.height), pix.samples))
    doc.close()
    return out


def find_soffice() -> Optional[str]:
    for name in ("soffice", "libreoffice"):
        p = shutil.which(name)
        if p:
            return p
    for p in ("/Applications/LibreOffice.app/Contents/MacOS/soffice",
              r"C:\Program Files\LibreOffice\program\soffice.exe",
              r"C:\Program Files (x86)\LibreOffice\program\soffice.exe"):
        if os.path.exists(p):
            return p
    return None


def preview_engine() -> Optional[str]:
    if find_soffice():
        return "LibreOffice"
    if platform.system() in ("Darwin", "Windows"):
        try:
            import docx2pdf  # noqa: F401
            return "Microsoft Word"
        except ImportError:
            return None
    return None


def docx_to_pdf(docx_bytes: bytes, timeout: int = 240) -> Optional[bytes]:
    """Render the Word file to PDF with a real word processor. None if none is available."""
    tmp = tempfile.mkdtemp(prefix="p2w-")
    src = os.path.join(tmp, "converted.docx")
    with open(src, "wb") as f:
        f.write(docx_bytes)
    out = os.path.join(tmp, "converted.pdf")
    soffice = find_soffice()
    try:
        if soffice:
            subprocess.run([soffice, "--headless", "--convert-to", "pdf", "--outdir", tmp, src],
                           check=True, timeout=timeout, capture_output=True)
        elif platform.system() in ("Darwin", "Windows"):
            from docx2pdf import convert  # uses Microsoft Word
            convert(src, out)
        else:
            return None
        if os.path.exists(out):
            with open(out, "rb") as f:
                return f.read()
    except Exception:
        return None
    finally:
        pass
    return None


def _ink(img: Image.Image, size) -> np.ndarray:
    g = np.asarray(img.convert("L").resize(size, Image.BILINEAR), dtype=np.uint8)
    return g < 160


def _dilate(m: np.ndarray, r: int) -> np.ndarray:
    out = m.copy()
    for dy in range(-r, r + 1):
        for dx in range(-r, r + 1):
            if dx == 0 and dy == 0:
                continue
            out |= np.roll(np.roll(m, dy, axis=0), dx, axis=1)
    return out


def similarity(a: Image.Image, b: Image.Image, tolerance_px: int = 2) -> float:
    """How much of the ink matches (F1 of ink pixels, allowing a small positional tolerance), 0-100."""
    size = a.size
    ia, ib = _ink(a, size), _ink(b, size)
    if not ia.any() and not ib.any():
        return 100.0
    da, db = _dilate(ia, tolerance_px), _dilate(ib, tolerance_px)
    precision = (ib & da).sum() / max(1, ib.sum())
    recall = (ia & db).sum() / max(1, ia.sum())
    if precision + recall == 0:
        return 0.0
    return float(200 * precision * recall / (precision + recall))


def overlay(a: Image.Image, b: Image.Image) -> Image.Image:
    """PDF ink in red, Word ink in blue; where they agree it turns dark."""
    size = a.size
    ia, ib = _ink(a, size), _ink(b, size)
    rgb = np.full((size[1], size[0], 3), 255, dtype=np.uint8)
    rgb[ia & ~ib] = (230, 60, 60)
    rgb[ib & ~ia] = (60, 110, 230)
    rgb[ia & ib] = (40, 40, 40)
    return Image.fromarray(rgb)
