# PDF → Word (Python + Streamlit)

Turns a PDF into an editable Word `.docx` that keeps the design: one Word page per PDF page, boxes,
lines, tables, checkboxes, pictures and text in their places, and **every empty box, table cell and
form field turned into an area you can click and type into** (small squares become checkboxes you can
tick). Works on text PDFs and on scanned PDFs (OCR), and on long documents (40+ pages).

## Features

| | |
|---|---|
| **Exact layout** (forms) | Same page size and count; lines, frames and boxes as Word shapes at their exact positions; text on its exact baseline; pictures in place. |
| **Typeable fields** | PDF form fields → typeable boxes (pre-filled with their values) and Word checkboxes. Empty drawn boxes and empty table cells → typeable boxes with the PDF's own border. |
| **No overlapping or cut-off text** | Text uses fonts every computer and app has (Times New Roman, Arial, Courier New). If a replacement font is wider, that piece is set a hair smaller so it fits exactly; nothing is cut off. Lines are never split into word fragments, ligatures (ﬁ, ﬂ) become normal letters — no spell-check noise. |
| **Editable text** | The content as flowing paragraphs: headings, bold / italic, bullet lists, real Word tables (merged cells kept), pictures. |
| **Scanned PDFs** | Auto-detected (or forced). Tesseract or EasyOCR reads the text with positions; the form's ruled lines are found in the image and redrawn, and the boxes they form become typeable. |
| **Long documents** | Page-by-page; a 44-page document converts in about 15 s using about 170 MB. Progress bar with time left. |

## Install

Python 3.9+.

```bash
cd pdf2word-exact
python3 -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
```

### OCR (only needed for scanned PDFs) — install one

* **Tesseract** (recommended: fast, ~2–3 s per page)
  * macOS: `brew install tesseract` (more languages: `brew install tesseract-lang`)
  * Windows: install from https://github.com/UB-Mannheim/tesseract/wiki and add it to PATH
  * Linux: `sudo apt install tesseract-ocr` (+ e.g. `tesseract-ocr-urd`)
* **EasyOCR** (no extra program, but large and ~25 s per page on a CPU): `pip install easyocr "opencv-python-headless<4.11"`.
  Its model (~100 MB) downloads on first use.

### Side-by-side preview (optional)

LibreOffice (any OS) is found automatically. With Microsoft Word on Mac/Windows, `docx2pdf` (in the
requirements) drives Word; on a Mac, allow Terminal to control Word the first time.

## Run

```bash
streamlit run app.py
```

Open http://localhost:8501 → upload a PDF → choose options → **Convert to Word** → **Download**.
Then **Render the Word file** to compare PDF and Word page by page with a match score.

Options: Output (Exact layout / Editable text) · OCR (Auto detect / Force no OCR / Force OCR) · OCR engine and
language · typeable fields on/off · Fonts (Safe for every app / Original for Word only) · keep the scan faintly
behind scanned pages · page range.

## Command line (batches)

```bash
python convert.py form.pdf                         # → form.docx (exact layout, typeable fields)
python convert.py report.pdf --mode flow           # editable text
python convert.py scan.pdf --ocr force --engine tesseract --lang eng
python convert.py long.pdf --pages 1-10
```

## Measured (sample passport "Form B", rendered by Microsoft Word and compared with the PDF)

* Text PDF, exact layout: page 1 99.3 %, page 2 96.9 % of the ink within 2 px (page 2 uses Calibri,
  shown in Arial for safety); 65 typeable areas + 14 checkboxes; 1.1 s.
* Same form scanned (picture-only PDF), EasyOCR: text read correctly, 174 form lines rebuilt, 64 typeable areas.
* 44-page mixed document: 14.6 s (exact), 12.4 s (editable text), peak memory ~170 MB.

## Limits

* Scanned pages: rows of leader dots aren't recognised by OCR; very faint or handwritten text may be missed.
  OCR text is set in Arial (the original typeface of a scan can't be known).
* Exact layout keeps text line by line (so the page can't break), which suits forms; for heavy rewriting use Editable text.
* A PDF that needs a password to open asks for it — you need to know it.
