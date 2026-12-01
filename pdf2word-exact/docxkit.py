"""
Word (.docx) building blocks for exact-layout pages: shapes, text boxes, typeable fields,
clickable checkboxes and pictures, all anchored to the page at exact coordinates.

The page content is produced as XML strings and inserted into the document in one go at the end
(no per-element XML parsing), which keeps 40+ page documents fast and light on memory.
"""
from __future__ import annotations

import io
import re
import zipfile
from typing import Optional

import fitz
from docx import Document
from docx.oxml.ns import qn

EMU = 12700  # per point
TW = 20      # twips per point
# box top = baseline - ASCENT * size; exact line height = LINE * size (calibrated against Word / Office renderers)
ASCENT = 0.85
LINE = 1.20

URI_WPS = "http://schemas.microsoft.com/office/word/2010/wordprocessingShape"
URI_PIC = "http://schemas.openxmlformats.org/drawingml/2006/picture"
NS_URIS = {
    "w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "wp": "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "pic": "http://schemas.openxmlformats.org/drawingml/2006/picture",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "wps": URI_WPS,
    "w14": "http://schemas.microsoft.com/office/word/2010/wordml",
    "mc": "http://schemas.openxmlformats.org/markup-compatibility/2006",
}
BAD_XML = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]")


def esc(s: str) -> str:
    s = BAD_XML.sub("", s)
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


def emu(v: float) -> int:
    return int(round(v * EMU))


def half_pt(size: float) -> float:
    """Word stores font sizes in half points. Round down (a hair of tolerance) so text never gets wider than the PDF."""
    return max(1.0, int(size * 2 + 0.1) / 2)


def hex_color(c) -> Optional[str]:
    """PyMuPDF colour (int sRGB or 1/3/4 floats) -> 'RRGGBB'."""
    if c is None:
        return None
    if isinstance(c, int):
        return f"{c & 0xFFFFFF:06X}"
    c = list(c)
    if not c:
        return None
    if len(c) == 1:
        v = round(max(0, min(1, c[0])) * 255)
        return f"{v:02X}" * 3
    if len(c) == 4:
        cc, m, y, k = c
        c = [(1 - cc) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)]
    r, g, b = (round(max(0, min(1, x)) * 255) for x in c[:3])
    return f"{r:02X}{g:02X}{b:02X}"


def run_xml(text: str, fam: str, size: float, bold=False, italic=False, color: Optional[str] = None, spacing_tw: int = 0) -> str:
    hp = max(2, int(round(size * 2)))
    f = esc(fam)
    rpr = f'<w:rFonts w:ascii="{f}" w:hAnsi="{f}" w:cs="{f}" w:eastAsia="{f}"/>'
    if bold:
        rpr += "<w:b/><w:bCs/>"
    if italic:
        rpr += "<w:i/><w:iCs/>"
    if color and color != "000000":
        rpr += f'<w:color w:val="{color}"/>'
    if spacing_tw:
        rpr += f'<w:spacing w:val="{spacing_tw}"/>'
    rpr += f'<w:kern w:val="0"/><w:sz w:val="{hp}"/><w:szCs w:val="{hp}"/>'
    return f'<w:r><w:rPr>{rpr}</w:rPr><w:t xml:space="preserve">{esc(text)}</w:t></w:r>'


def _para(runs: str, line_tw: Optional[int], align: str = "left", rtl: bool = False) -> str:
    spacing = f'<w:spacing w:before="0" w:after="0" w:line="{line_tw}" w:lineRule="exact"/>' if line_tw else '<w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>'
    return (f'<w:p><w:pPr>{"<w:bidi/>" if rtl else ""}<w:snapToGrid w:val="0"/>{spacing}'
            f'<w:ind w:left="0" w:right="0" w:firstLine="0"/><w:jc w:val="{align}"/></w:pPr>{runs}</w:p>')


class Builder:
    """Collects one page's anchored objects as XML."""

    def __init__(self, document):
        self.document = document
        self.nid = 0
        self.z = 251658240

    def anchor(self, x, y, w, h, graphic: str, uri: str, name: str, behind: bool = False) -> str:
        self.nid += 1
        self.z += 1
        cx, cy = max(1, emu(w)), max(1, emu(h))
        g = graphic.replace("{cx}", str(cx)).replace("{cy}", str(cy)).replace("{id}", str(self.nid))
        return (f'<w:r><w:rPr><w:noProof/></w:rPr><w:drawing>'
                f'<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="{self.z}" '
                f'behindDoc="{1 if behind else 0}" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/>'
                f'<wp:positionH relativeFrom="page"><wp:posOffset>{emu(x)}</wp:posOffset></wp:positionH>'
                f'<wp:positionV relativeFrom="page"><wp:posOffset>{emu(y)}</wp:posOffset></wp:positionV>'
                f'<wp:extent cx="{cx}" cy="{cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>'
                f'<wp:docPr id="{self.nid}" name="{name} {self.nid}"/><wp:cNvGraphicFramePr/>'
                f'<a:graphic><a:graphicData uri="{uri}">{g}</a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>')

    # ---- vector paths -----------------------------------------------------------------------
    @staticmethod
    def _line_xml(stroke: Optional[str], width: float, alpha=None, dashes=None, cap: int = 0) -> str:
        if not stroke:
            return "<a:ln><a:noFill/></a:ln>"
        a = f'<a:alpha val="{int(alpha * 100000)}"/>' if alpha is not None and alpha < 0.999 else ""
        lw = max(width, 0.4)
        dash = ""
        if dashes:
            nums = [float(n) for n in re.findall(r"[\d.]+", str(dashes).split("]")[0])]
            if nums and any(n > 0 for n in nums):
                dash = '<a:prstDash val="sysDot"/>' if nums[0] <= lw * 1.6 else '<a:prstDash val="dash"/>'
        capv = {1: "rnd", 2: "sq"}.get(cap, "flat")
        return f'<a:ln w="{emu(lw)}" cap="{capv}"><a:solidFill><a:srgbClr val="{stroke}">{a}</a:srgbClr></a:solidFill>{dash}</a:ln>'

    @staticmethod
    def _fill_xml(fill: Optional[str], alpha=None) -> str:
        if not fill:
            return "<a:noFill/>"
        a = f'<a:alpha val="{int(alpha * 100000)}"/>' if alpha is not None and alpha < 0.999 else ""
        return f'<a:solidFill><a:srgbClr val="{fill}">{a}</a:srgbClr></a:solidFill>'

    def path_shape(self, d: dict) -> Optional[str]:
        items = d.get("items") or []
        if not items:
            return None
        fill = hex_color(d.get("fill")) if d.get("type") in ("f", "fs") else None
        stroke = hex_color(d.get("color")) if d.get("type") in ("s", "fs") else None
        if not fill and not stroke:
            return None
        width = d.get("width") or 0
        r = fitz.Rect(d["rect"])
        fill_alpha, stroke_alpha = d.get("fill_opacity"), d.get("stroke_opacity")
        # Rules drawn as hairline-thin filled rectangles: Word-style renderers may drop them; draw real lines.
        if fill and not stroke and len(items) == 1 and items[0][0] in ("re", "qu") and min(r.width, r.height) < 1.5:
            if r.width >= r.height:
                cy = (r.y0 + r.y1) / 2
                items = [("l", fitz.Point(r.x0, cy), fitz.Point(r.x1, cy))]
            else:
                cx = (r.x0 + r.x1) / 2
                items = [("l", fitz.Point(cx, r.y0), fitz.Point(cx, r.y1))]
            stroke, width, stroke_alpha, fill = fill, max(min(r.width, r.height), 0.5), fill_alpha, None
            r = fitz.Rect(items[0][1], items[0][2])
        pad = (max(width, 0.4) / 2) if stroke else 0
        x0, y0 = r.x0 - pad, r.y0 - pad
        w, h = max(r.width + 2 * pad, 0.01), max(r.height + 2 * pad, 0.01)
        simple_rect = len(items) == 1 and items[0][0] == "re" and not stroke
        geom = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' if simple_rect else self._cust_geom(items, x0, y0, w, h, bool(d.get("closePath")), fill is not None)
        cap = d.get("lineCap")
        cap = (cap[0] if isinstance(cap, (tuple, list)) and cap else cap) or 0
        g = ('<wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
             f'{geom}{self._fill_xml(fill, fill_alpha)}{self._line_xml(stroke, width, stroke_alpha, d.get("dashes"), int(cap))}</wps:spPr>'
             '<wps:bodyPr rot="0" vert="horz" wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t" anchorCtr="0"><a:noAutofit/></wps:bodyPr></wps:wsp>')
        return self.anchor(x0, y0, w, h, g, URI_WPS, "Line" if not fill else "Box")

    @staticmethod
    def _cust_geom(items, x0, y0, w, h, close, filled) -> str:
        W, H = max(1, emu(w)), max(1, emu(h))

        def pt(p):
            return f'<a:pt x="{max(0, min(W, emu(p.x - x0)))}" y="{max(0, min(H, emu(p.y - y0)))}"/>'

        out, cur = [], None
        for it in items:
            k = it[0]
            if k == "l":
                p1, p2 = it[1], it[2]
                if cur is None or abs(cur.x - p1.x) > 0.01 or abs(cur.y - p1.y) > 0.01:
                    out.append(f"<a:moveTo>{pt(p1)}</a:moveTo>")
                out.append(f"<a:lnTo>{pt(p2)}</a:lnTo>")
                cur = p2
            elif k == "c":
                p1, p2, p3, p4 = it[1], it[2], it[3], it[4]
                if cur is None or abs(cur.x - p1.x) > 0.01 or abs(cur.y - p1.y) > 0.01:
                    out.append(f"<a:moveTo>{pt(p1)}</a:moveTo>")
                out.append(f"<a:cubicBezTo>{pt(p2)}{pt(p3)}{pt(p4)}</a:cubicBezTo>")
                cur = p4
            elif k == "re":
                rc = it[1]
                out.append(f"<a:moveTo>{pt(rc.tl)}</a:moveTo><a:lnTo>{pt(rc.tr)}</a:lnTo><a:lnTo>{pt(rc.br)}</a:lnTo><a:lnTo>{pt(rc.bl)}</a:lnTo><a:close/>")
                cur = None
            elif k == "qu":
                q = it[1]
                out.append(f"<a:moveTo>{pt(q.ul)}</a:moveTo><a:lnTo>{pt(q.ur)}</a:lnTo><a:lnTo>{pt(q.lr)}</a:lnTo><a:lnTo>{pt(q.ll)}</a:lnTo><a:close/>")
                cur = None
        if close and out and not out[-1].endswith("<a:close/>"):
            out.append("<a:close/>")
        fill_attr = "" if filled else ' fill="none"'
        return ('<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/>'
                f'<a:pathLst><a:path w="{W}" h="{H}"{fill_attr}>{"".join(out)}</a:path></a:pathLst></a:custGeom>')

    # ---- text ---------------------------------------------------------------------------------
    def text_box(self, x, top, w, h, runs: str, rtl=False, rot_deg: float = 0.0) -> str:
        """A borderless box holding one line, on its PDF baseline. No wrapping, so nothing is ever cut or reflowed."""
        para = _para(runs, max(2, int(round(h * TW))), "right" if rtl else "left", rtl)
        rot = f' rot="{int(round(rot_deg * 60000))}"' if abs(rot_deg) > 0.01 else ""
        g = ('<wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr>'
             f'<a:xfrm{rot}><a:off x="0" y="0"/><a:ext cx="{{cx}}" cy="{{cy}}"/></a:xfrm>'
             '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></wps:spPr>'
             f'<wps:txbx><w:txbxContent>{para}</w:txbxContent></wps:txbx>'
             '<wps:bodyPr rot="0" vert="horz" wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t" anchorCtr="0" upright="1"><a:noAutofit/></wps:bodyPr></wps:wsp>')
        return self.anchor(x, top, w, h, g.replace("{{cx}}", "{cx}").replace("{{cy}}", "{cy}"), URI_WPS, "Text")

    def field_box(self, r: fitz.Rect, value: str = "", size: float = 10, border: Optional[str] = None, border_w: float = 0.75,
                  fill: Optional[str] = None, fam: str = "Arial", valign: Optional[str] = None) -> str:
        """
        An area you can click and type into, exactly over a PDF box / table cell / form field. Its border
        (if any) is the PDF's border, so it looks the same; text you type wraps inside it.
        """
        size = half_pt(max(6.0, min(size, 12.0, r.height * 0.75 if r.height < 30 else 12.0)))
        tall = r.height > size * 2.6
        lines = value.split("\n") if value else [""]
        paras = "".join(_para(run_xml(t, fam, size) if t else
                              f'<w:r><w:rPr><w:rFonts w:ascii="{fam}" w:hAnsi="{fam}"/><w:sz w:val="{int(size * 2)}"/></w:rPr></w:r>',
                              None) for t in lines)
        inset = emu(min(2.0, r.width * 0.08))
        g = ('<wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
             f'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>{self._fill_xml(fill)}{self._line_xml(border, border_w)}</wps:spPr>'
             f'<wps:txbx><w:txbxContent>{paras}</w:txbxContent></wps:txbx>'
             f'<wps:bodyPr rot="0" vert="horz" wrap="square" lIns="{inset}" tIns="0" rIns="{inset}" bIns="0" anchor="{valign or ("t" if tall else "ctr")}" anchorCtr="0" upright="1"><a:noAutofit/></wps:bodyPr></wps:wsp>')
        return self.anchor(r.x0, r.y0, r.width, r.height, g, URI_WPS, "Field")

    def checkbox(self, r: fitz.Rect, checked: bool = False, border: Optional[str] = None, border_w: float = 0.75) -> str:
        """A real Word checkbox (click to tick) inside the PDF's box: empty when off, ✓ when on."""
        size = half_pt(max(6.0, min(r.height * 0.85, 14.0)))
        hp = int(size * 2)
        glyph = "✓" if checked else " "
        sdt = ('<w:sdt><w:sdtPr><w14:checkbox>'
               f'<w14:checked w14:val="{1 if checked else 0}"/>'
               '<w14:checkedState w14:val="2713" w14:font="Segoe UI Symbol"/><w14:uncheckedState w14:val="2002" w14:font="Arial"/>'
               '</w14:checkbox></w:sdtPr><w:sdtContent>'
               f'<w:r><w:rPr><w:rFonts w:ascii="Segoe UI Symbol" w:hAnsi="Segoe UI Symbol" w:eastAsia="Segoe UI Symbol"/><w:sz w:val="{hp}"/></w:rPr>'
               f'<w:t xml:space="preserve">{glyph}</w:t></w:r></w:sdtContent></w:sdt>')
        para = (f'<w:p><w:pPr><w:snapToGrid w:val="0"/><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>'
                f'<w:jc w:val="center"/></w:pPr>{sdt}</w:p>')
        g = ('<wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
             f'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/>{self._line_xml(border, border_w)}</wps:spPr>'
             f'<wps:txbx><w:txbxContent>{para}</w:txbxContent></wps:txbx>'
             '<wps:bodyPr rot="0" vert="horz" wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="ctr" anchorCtr="0" upright="1"><a:noAutofit/></wps:bodyPr></wps:wsp>')
        return self.anchor(r.x0, r.y0, r.width, r.height, g, URI_WPS, "Checkbox")

    # ---- pictures -----------------------------------------------------------------------------
    def picture(self, x, y, w, h, data: bytes, behind: bool = False, alpha: Optional[float] = None) -> str:
        rid, _ = self.document.part.get_or_add_image(io.BytesIO(data))
        fade = f'<a:alphaModFix amt="{int(alpha * 100000)}"/>' if alpha is not None else ""
        g = ('<pic:pic><pic:nvPicPr><pic:cNvPr id="{id}" name="Picture {id}"/><pic:cNvPicPr/></pic:nvPicPr>'
             f'<pic:blipFill><a:blip r:embed="{rid}">{fade}</a:blip><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
             '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>')
        return self.anchor(x, y, w, h, g, URI_PIC, "Picture", behind=behind)


# ---------------------------------------------------------------------------------------------
# package
# ---------------------------------------------------------------------------------------------
def section_xml(width_pt: float, height_pt: float, margin_tw: int = 0) -> str:
    w, h = int(round(width_pt * TW)), int(round(height_pt * TW))
    orient = ' w:orient="landscape"' if w > h else ""
    m = margin_tw
    return (f'<w:sectPr><w:pgSz w:w="{w}" w:h="{h}"{orient}/>'
            f'<w:pgMar w:top="{m}" w:right="{m}" w:bottom="{m}" w:left="{m}" w:header="0" w:footer="0" w:gutter="0"/>'
            '<w:cols w:space="720"/><w:docGrid w:linePitch="360"/></w:sectPr>')


def page_paragraph(runs: list, sect: str) -> str:
    """One paragraph per page holds all of that page's anchored objects; `sect` ends the page's section."""
    return ('<w:p><w:pPr><w:snapToGrid w:val="0"/><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>'
            f'<w:rPr><w:sz w:val="2"/><w:szCs w:val="2"/></w:rPr>{sect}</w:pPr>{"".join(runs)}</w:p>')


PLACEHOLDER = "@@PDF2WORD_BODY@@"


def new_document():
    """A python-docx document whose body is a single placeholder (replaced by our XML when saving)."""
    document = Document()
    body = document.element.body
    for el in list(body):
        if el.tag != qn("w:sectPr"):
            body.remove(el)
    p = body.makeelement(qn("w:p"), {})
    r = p.makeelement(qn("w:r"), {})
    t = r.makeelement(qn("w:t"), {})
    t.text = PLACEHOLDER
    r.append(t)
    p.append(r)
    body.insert(0, p)
    return document


def finish(document, body_xml: str, last_sect: str) -> bytes:
    """Save, then put our page XML in place of the placeholder and make sure all namespaces are declared."""
    out = io.BytesIO()
    document.save(out)
    zin = zipfile.ZipFile(io.BytesIO(out.getvalue()))
    res = io.BytesIO()
    with zipfile.ZipFile(res, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == "word/document.xml":
                xml = data.decode("utf-8")
                # declare namespaces on the root, and let older readers ignore Word 2010 extras (w14 checkbox)
                m = re.search(r"<w:document\b[^>]*>", xml)
                tag = m.group(0)
                new_tag = tag
                for pfx, uri in NS_URIS.items():
                    if f"xmlns:{pfx}=" not in new_tag:
                        new_tag = new_tag[:-1] + f' xmlns:{pfx}="{uri}">'
                ig = re.search(r'mc:Ignorable="([^"]*)"', new_tag)
                if ig:
                    if "w14" not in ig.group(1).split():
                        new_tag = new_tag.replace(ig.group(0), f'mc:Ignorable="{ig.group(1)} w14"')
                else:
                    new_tag = new_tag[:-1] + ' mc:Ignorable="w14">'
                xml = xml.replace(tag, new_tag, 1)
                # First swap the template's own (final) section for the last page's — before the pages go in,
                # because every page carries a section of its own — then put the pages in place of the placeholder.
                s0 = xml.rfind("<w:sectPr")
                s1 = xml.rfind("</w:body>")
                xml = xml[:s0] + last_sect + xml[s1:]
                xml = re.sub(r"<w:p>(?:(?!</w:p>).)*" + PLACEHOLDER + r".*?</w:p>", lambda _m: body_xml, xml, count=1, flags=re.S)
                data = xml.encode("utf-8")
            zout.writestr(item, data)
    return res.getvalue()
