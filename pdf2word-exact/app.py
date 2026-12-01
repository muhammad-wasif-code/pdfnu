"""
PDF → Word converter (Streamlit).

Run:  streamlit run app.py
"""
from __future__ import annotations

import hashlib
import time

import fitz
import streamlit as st

import ocr as ocrmod
from converter import Options, convert_pdf_to_docx, parse_pages
from preview import docx_to_pdf, overlay, preview_engine, render_pages, similarity

st.set_page_config(page_title="PDF → Word", page_icon="📄", layout="wide")
st.title("PDF → Word")
st.caption("Keeps the design: boxes, lines, tables and text in their places, with fields you can type into. "
           "Text PDFs and scanned PDFs (OCR). Built for long documents too.")

# ---------------------------------------------------------------------------------------------
with st.sidebar:
    st.header("Options")
    mode_label = st.radio("Output", ["Exact layout (best for forms)", "Editable text (flowing paragraphs)"])
    mode = "exact" if mode_label.startswith("Exact") else "flow"

    ocr_label = st.radio("Text recognition (OCR)", ["Auto detect", "Force no OCR", "Force OCR"],
                         help="Auto: pages that are pictures (scans, photos) are read with OCR; text pages are used as they are.")
    ocr_mode = {"Auto detect": "auto", "Force no OCR": "off", "Force OCR": "force"}[ocr_label]

    engines = ocrmod.available_engines()
    engine, lang = "auto", "eng"
    if ocr_mode != "off":
        if engines:
            names = list(engines.values())
            pick = st.selectbox("OCR engine", names, help="Tesseract is fast (a few seconds a page). EasyOCR is slower on a CPU.")
            engine = [k for k, v in engines.items() if v == pick][0]
            if engine == "tesseract":
                langs = ocrmod.tesseract_languages() or ["eng"]
                lang = st.selectbox("Language", langs, index=langs.index("eng") if "eng" in langs else 0)
            else:
                lang = {"English": "eng", "Urdu": "urd", "Hindi": "hin", "Arabic": "ara"}[st.selectbox("Language", ["English", "Urdu", "Hindi", "Arabic"])]
        else:
            st.warning("No OCR engine installed, so scanned pages can't be read. Install Tesseract "
                       "(macOS `brew install tesseract`, Windows: UB-Mannheim installer, Linux `apt install tesseract-ocr`) "
                       "or `pip install easyocr`.")

    st.divider()
    fields = st.checkbox("Make boxes, cells and form fields typeable", value=True,
                         help="Empty boxes, table cells and form fields become areas you can click and type into; small squares become checkboxes you can tick.")
    fonts_label = st.radio("Fonts", ["Safe for every app", "Original (Microsoft Word only)"],
                           help="Safe: Times New Roman / Arial / Courier New, which every computer and app has, so words never overlap. "
                                "Original: the PDF's fonts (e.g. Calibri) — other apps may swap them.")
    scan_bg = st.checkbox("Scanned pages: keep the scan faintly behind", value=False)
    page_spec = st.text_input("Pages (blank = all)", placeholder="e.g. 1-5, 8")

uploaded = st.file_uploader("Upload a PDF", type=["pdf"])
if not uploaded:
    st.info("Upload a PDF to start. Forms, letters, statements, reports — 1 page or 100+.")
    st.stop()

pdf_bytes = uploaded.getvalue()
digest = hashlib.sha1(pdf_bytes).hexdigest()
if st.session_state.get("digest") != digest:
    for k in ("docx", "report", "opt_key", "word_pdf"):
        st.session_state.pop(k, None)
    st.session_state["digest"] = digest

probe = fitz.open(stream=pdf_bytes, filetype="pdf")
password = ""
if probe.needs_pass:
    password = st.text_input("This PDF needs its password to open", type="password")
    if not password or not probe.authenticate(password):
        st.warning("Enter the password that opens this PDF.")
        st.stop()
page_count = probe.page_count
scanned = sum(1 for i in range(min(page_count, 5)) if ocrmod.is_scanned(probe[i]))
probe.close()
pages = parse_pages(page_spec, page_count) if page_spec.strip() else list(range(page_count))
st.write(f"**{uploaded.name}** — {page_count} page(s)" + (f", converting {len(pages)}" if len(pages) != page_count else "")
         + (" · looks scanned" if scanned and ocr_mode == "auto" else ""))
if scanned and ocr_mode != "off" and not engines:
    st.error("This PDF looks scanned, but no OCR engine is installed (see the sidebar).")

opts = Options(mode=mode, ocr=ocr_mode, engine=engine, lang=lang, fields=fields,
               fonts="original" if fonts_label.startswith("Original") else "safe", scan_background=scan_bg, pages=pages)
opt_key = (opts.mode, opts.ocr, opts.engine, opts.lang, opts.fields, opts.fonts, opts.scan_background, tuple(pages))

if st.button("Convert to Word", type="primary"):
    bar = st.progress(0.0, text="Starting…")
    t0 = time.time()

    def on_progress(i: int, n: int, label: str):
        el = time.time() - t0
        eta = f" · about {int(el / i * (n - i))} s left" if 0 < i < n else ""
        bar.progress(min(1.0, i / max(1, n)), text=f"{label}{eta}")

    try:
        docx_bytes, report = convert_pdf_to_docx(pdf_bytes, opts, password=password, progress=on_progress)
    except Exception as e:  # noqa: BLE001
        bar.empty()
        st.error(f"Conversion failed: {e}")
        st.stop()
    bar.progress(1.0, text=f"Done in {report.seconds} s")
    st.session_state.update(docx=docx_bytes, report=report, opt_key=opt_key)
    st.session_state.pop("word_pdf", None)

if "docx" not in st.session_state:
    st.stop()
if st.session_state.get("opt_key") != opt_key:
    st.info("Options changed — click Convert to Word again.")

report = st.session_state["report"]
docx_bytes = st.session_state["docx"]
c = st.columns(6)
c[0].metric("Pages", report.pages)
c[1].metric("Time", f"{report.seconds} s")
c[2].metric("Per page", f"{report.seconds / max(1, report.pages):.1f} s")
c[3].metric("OCR pages", report.ocr_pages)
c[4].metric("Typeable fields", report.fields)
c[5].metric("Checkboxes", report.checkboxes)
if report.replaced:
    st.caption("Fonts replaced so the file looks the same in every app: " +
               ", ".join(f"{a} → {b}" for a, b in sorted(report.replaced.items())))
name = uploaded.name.rsplit(".", 1)[0] + ".docx"
st.download_button("⬇️ Download Word file", docx_bytes, file_name=name,
                   mime="application/vnd.openxmlformats-officedocument.wordprocessingml.document", type="primary")

# ---------------------------------------------------------------------------------------------
st.divider()
st.subheader("Check it: PDF vs Word, side by side")
engine_name = preview_engine()
if not engine_name:
    st.caption("To preview the Word file here, install LibreOffice, or on Mac/Windows with Microsoft Word `pip install docx2pdf`.")
    st.stop()
if "word_pdf" not in st.session_state:
    if not st.button(f"Render the Word file with {engine_name}"):
        st.stop()
    with st.spinner(f"Opening the file in {engine_name}… (long documents take a while)"):
        st.session_state["word_pdf"] = docx_to_pdf(docx_bytes, timeout=900)
word_pdf = st.session_state.get("word_pdf")
if not word_pdf:
    st.error(f"{engine_name} could not render the file.")
    st.stop()
wdoc = fitz.open(stream=word_pdf, filetype="pdf")
wpages = wdoc.page_count
wdoc.close()
(st.success if wpages == len(pages) else st.warning)(f"Pages: PDF {len(pages)}, Word {wpages}.")
n = st.slider("Page", 1, min(len(pages), wpages), 1) if min(len(pages), wpages) > 1 else 1
left = render_pages(pdf_bytes, 100, [pages[n - 1]], password)[0]
right = render_pages(word_pdf, 100, [n - 1])[0]
st.metric("Visual match", f"{similarity(left, right):.1f} %", help="Share of the page's ink that lines up (2 px tolerance).")
a, b = st.columns(2)
a.image(left, caption=f"PDF — page {pages[n - 1] + 1}", use_container_width=True)
b.image(right, caption=f"Word — page {n}", use_container_width=True)
with st.expander("Difference overlay (red = only in PDF, blue = only in Word)"):
    st.image(overlay(left, right), use_container_width=True)
