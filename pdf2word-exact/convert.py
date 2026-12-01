"""
Command line:
  python convert.py input.pdf [output.docx] [--mode exact|flow] [--ocr auto|off|force] [--engine auto|tesseract|easyocr]
                    [--lang eng] [--fonts safe|original] [--no-fields] [--scan-background] [--pages 1-5] [--password X]
"""
from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

import fitz

from converter import Options, convert_pdf_to_docx, parse_pages


def main() -> int:
    ap = argparse.ArgumentParser(description="PDF to Word that keeps the design, with typeable fields.")
    ap.add_argument("pdf")
    ap.add_argument("docx", nargs="?")
    ap.add_argument("--mode", choices=["exact", "flow"], default="exact")
    ap.add_argument("--ocr", choices=["auto", "off", "force"], default="auto")
    ap.add_argument("--engine", choices=["auto", "tesseract", "easyocr"], default="auto")
    ap.add_argument("--lang", default="eng")
    ap.add_argument("--fonts", choices=["safe", "original"], default="safe")
    ap.add_argument("--no-fields", action="store_true", help="don't turn boxes / cells / form fields into typeable areas")
    ap.add_argument("--scan-background", action="store_true")
    ap.add_argument("--pages", default="")
    ap.add_argument("--password", default="")
    a = ap.parse_args()

    src = Path(a.pdf)
    out = Path(a.docx) if a.docx else src.with_suffix(".docx")
    data = src.read_bytes()
    doc = fitz.open(stream=data, filetype="pdf")
    if doc.needs_pass:
        doc.authenticate(a.password)
    count = doc.page_count
    doc.close()
    opts = Options(mode=a.mode, ocr=a.ocr, engine=a.engine, lang=a.lang, fonts=a.fonts, fields=not a.no_fields,
                   scan_background=a.scan_background, pages=parse_pages(a.pages, count) if a.pages else None)
    t0 = time.time()

    def prog(i, n, label):
        if i < n:
            el = time.time() - t0
            eta = f", ~{int(el / i * (n - i))}s left" if i else ""
            print(f"\r  {label}{eta}      ", end="", flush=True)

    docx, rep = convert_pdf_to_docx(data, opts, password=a.password, progress=prog)
    out.write_bytes(docx)
    print(f"\r{out}  {len(docx) // 1024} KB | {rep.pages} pages in {rep.seconds}s | OCR pages {rep.ocr_pages} | "
          f"typeable fields {rep.fields} | checkboxes {rep.checkboxes}" + " " * 10)
    if rep.replaced:
        print("  fonts replaced:", ", ".join(f"{k} → {v}" for k, v in rep.replaced.items()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
