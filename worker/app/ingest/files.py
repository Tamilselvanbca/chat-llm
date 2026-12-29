"""File parsers: PDF, DOCX, PPTX, XLSX, CSV, HTML, Markdown, plain text.

Everything is normalised to markdown-ish text so the chunker's heading logic
works uniformly across formats.
"""
import csv
import io
import logging
import os

from charset_normalizer import from_bytes

log = logging.getLogger("ingest.files")

SUPPORTED = {
    ".pdf", ".docx", ".pptx", ".xlsx", ".xlsm",
    ".csv", ".tsv", ".html", ".htm", ".md", ".markdown",
    ".txt", ".json", ".log", ".rst", ".py", ".js", ".ts", ".sql", ".yaml", ".yml",
}


def _decode(data: bytes) -> str:
    try:
        best = from_bytes(data).best()
        if best:
            return str(best)
    except Exception:
        pass
    return data.decode("utf-8", errors="replace")


def _pdf(data: bytes) -> str:
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(data))
    parts = []
    for i, page in enumerate(reader.pages, 1):
        try:
            text = page.extract_text() or ""
        except Exception:
            text = ""
        if text.strip():
            # Page markers double as headings, so chunks keep their page number.
            parts.append(f"## Page {i}\n\n{text.strip()}")
    return "\n\n".join(parts)


def _docx(data: bytes) -> str:
    import docx

    doc = docx.Document(io.BytesIO(data))
    parts = []
    for p in doc.paragraphs:
        text = p.text.strip()
        if not text:
            continue
        style = (p.style.name or "").lower()
        if style.startswith("heading"):
            level = "".join(ch for ch in style if ch.isdigit()) or "2"
            parts.append(f"{'#' * min(int(level), 6)} {text}")
        else:
            parts.append(text)

    for t_i, table in enumerate(doc.tables, 1):
        rows = [
            " | ".join(cell.text.strip().replace("\n", " ") for cell in row.cells)
            for row in table.rows
        ]
        if rows:
            parts.append(f"## Table {t_i}\n\n" + "\n".join(rows))
    return "\n\n".join(parts)


def _pptx(data: bytes) -> str:
    from pptx import Presentation

    prs = Presentation(io.BytesIO(data))
    parts = []
    for i, slide in enumerate(prs.slides, 1):
        texts = []
        for shape in slide.shapes:
            if shape.has_text_frame and shape.text_frame.text.strip():
                texts.append(shape.text_frame.text.strip())
        if texts:
            parts.append(f"## Slide {i}\n\n" + "\n\n".join(texts))
    return "\n\n".join(parts)


def _xlsx(data: bytes) -> str:
    from openpyxl import load_workbook

    wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    parts = []
    for ws in wb.worksheets:
        rows = []
        for row in ws.iter_rows(values_only=True):
            cells = ["" if c is None else str(c) for c in row]
            if any(c.strip() for c in cells):
                rows.append(" | ".join(cells))
        if rows:
            parts.append(f"## Sheet: {ws.title}\n\n" + "\n".join(rows[:5000]))
    wb.close()
    return "\n\n".join(parts)


def _csv_like(data: bytes, delimiter: str) -> str:
    text = _decode(data)
    reader = csv.reader(io.StringIO(text), delimiter=delimiter)
    rows = list(reader)
    if not rows:
        return ""
    header, body = rows[0], rows[1:]
    # Row-per-record with column names keeps each chunk self-describing.
    lines = []
    for r in body[:20000]:
        pairs = [f"{h}: {v}" for h, v in zip(header, r) if str(v).strip()]
        if pairs:
            lines.append("; ".join(pairs))
    return "\n\n".join(lines)


def _html(data: bytes) -> str:
    import trafilatura

    text = trafilatura.extract(
        _decode(data), include_comments=False, include_tables=True
    )
    if text:
        return text
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(_decode(data), "lxml")
    for tag in soup(["script", "style", "nav", "footer"]):
        tag.decompose()
    return soup.get_text("\n", strip=True)


def parse_file(filename: str, data: bytes) -> str:
    ext = os.path.splitext(filename)[1].lower()
    try:
        if ext == ".pdf":
            return _pdf(data)
        if ext == ".docx":
            return _docx(data)
        if ext == ".pptx":
            return _pptx(data)
        if ext in (".xlsx", ".xlsm"):
            return _xlsx(data)
        if ext == ".csv":
            return _csv_like(data, ",")
        if ext == ".tsv":
            return _csv_like(data, "\t")
        if ext in (".html", ".htm"):
            return _html(data)
        return _decode(data)
    except Exception as e:
        log.exception("parse failed for %s", filename)
        raise ValueError(f"could not parse {filename}: {e}") from e
