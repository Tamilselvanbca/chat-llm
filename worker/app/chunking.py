"""Structure-aware, token-bounded chunking.

Naive fixed-width splitting destroys retrieval quality: it cuts sentences in
half and strips the heading that gave a paragraph its meaning. This splitter

  1. splits on the strongest available boundary (markdown heading > blank line
     > sentence > hard wrap), recursing only when a piece is still too big;
  2. carries a heading breadcrumb into each chunk's `context` field, which is
     both embedded and indexed, so "what does it say about pricing?" can match
     a paragraph that never repeats the word "pricing";
  3. overlaps consecutive chunks so a fact spanning a boundary stays findable.
"""
import re
from dataclasses import dataclass, field

import tiktoken

from .config import settings

_enc = tiktoken.get_encoding("cl100k_base")

HEADING_RE = re.compile(r"^(#{1,6})\s+(.*)$", re.MULTILINE)
SENT_RE = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9])")


def count_tokens(text: str) -> int:
    return len(_enc.encode(text, disallowed_special=()))


@dataclass
class Chunk:
    content: str
    context: str = ""
    n_tokens: int = 0
    meta: dict = field(default_factory=dict)


def _split_oversized(text: str, max_tokens: int) -> list[str]:
    """Last-resort split of a blob with no usable boundaries."""
    ids = _enc.encode(text, disallowed_special=())
    return [
        _enc.decode(ids[i : i + max_tokens]) for i in range(0, len(ids), max_tokens)
    ]


def _segments(text: str) -> list[tuple[str, str]]:
    """Split into (breadcrumb, body) pairs on markdown headings."""
    matches = list(HEADING_RE.finditer(text))
    if not matches:
        return [("", text)]

    out: list[tuple[str, str]] = []
    stack: list[tuple[int, str]] = []

    preamble = text[: matches[0].start()].strip()
    if preamble:
        out.append(("", preamble))

    for i, m in enumerate(matches):
        level, title = len(m.group(1)), m.group(2).strip()
        while stack and stack[-1][0] >= level:
            stack.pop()
        stack.append((level, title))
        crumb = " > ".join(t for _, t in stack)

        end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
        body = text[m.end() : end].strip()
        if body:
            out.append((crumb, body))
    return out


def _pack(units: list[str], max_tokens: int, overlap: int) -> list[str]:
    """Greedily pack units into chunks, carrying `overlap` tokens across."""
    chunks: list[str] = []
    cur: list[str] = []
    cur_tokens = 0

    for unit in units:
        ut = count_tokens(unit)
        if ut > max_tokens:
            if cur:
                chunks.append("\n\n".join(cur))
                cur, cur_tokens = [], 0
            chunks.extend(_split_oversized(unit, max_tokens))
            continue

        if cur_tokens + ut > max_tokens and cur:
            chunks.append("\n\n".join(cur))
            # rebuild tail for overlap
            tail: list[str] = []
            tail_tokens = 0
            for prev in reversed(cur):
                pt = count_tokens(prev)
                if tail_tokens + pt > overlap:
                    break
                tail.insert(0, prev)
                tail_tokens += pt
            cur, cur_tokens = tail, tail_tokens

        cur.append(unit)
        cur_tokens += ut

    if cur:
        chunks.append("\n\n".join(cur))
    return chunks


def chunk_text(
    text: str,
    title: str = "",
    max_tokens: int | None = None,
    overlap: int | None = None,
    base_meta: dict | None = None,
) -> list[Chunk]:
    max_tokens = max_tokens or settings.chunk_tokens
    overlap = overlap or settings.chunk_overlap
    base_meta = base_meta or {}

    text = re.sub(r"\n{3,}", "\n\n", (text or "").strip())
    if not text:
        return []

    out: list[Chunk] = []
    for crumb, body in _segments(text):
        paras = [p.strip() for p in body.split("\n\n") if p.strip()]

        # Break paragraphs that alone exceed the budget into sentences first.
        units: list[str] = []
        for p in paras:
            if count_tokens(p) > max_tokens:
                units.extend(s.strip() for s in SENT_RE.split(p) if s.strip())
            else:
                units.append(p)

        context = " > ".join(x for x in (title, crumb) if x)
        for piece in _pack(units, max_tokens, overlap):
            out.append(
                Chunk(
                    content=piece,
                    context=context,
                    n_tokens=count_tokens(piece),
                    meta={**base_meta, "heading": crumb} if crumb else dict(base_meta),
                )
            )
    return out


# ─── Code ───────────────────────────────────────────────────────────────────

# Top-level definition starts, across the languages people actually index.
DEF_RE = re.compile(
    r"^(?:"
    r"\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+\w+"      # js/ts
    r"|\s*(?:export\s+)?(?:abstract\s+)?class\s+\w+"                    # js/ts/py/java
    r"|\s*(?:export\s+)?(?:const|let|var)\s+\w+\s*=\s*(?:async\s*)?\("  # js/ts arrow fn
    r"|\s*(?:public|private|protected|static|\s)*[\w<>\[\]]+\s+\w+\s*\([^;]*\)\s*\{"  # java/c#
    r"|\s*def\s+\w+"                                                    # python
    r"|\s*(?:pub\s+)?fn\s+\w+"                                          # rust
    r"|\s*func\s+\w+"                                                   # go
    r"|\s*(?:CREATE|ALTER)\s+(?:TABLE|VIEW|FUNCTION|PROCEDURE)"         # sql
    r"|\s*(?:export\s+)?(?:interface|type|enum|struct)\s+\w+"           # ts/go/rust
    r")",
    re.MULTILINE | re.IGNORECASE,
)


def chunk_code(
    text: str,
    path: str,
    max_tokens: int | None = None,
    base_meta: dict | None = None,
) -> list[Chunk]:
    """Split source files on definition boundaries rather than prose rules.

    Code has no headings and no sentences, so the prose splitter cuts functions
    in half. Splitting at `def`/`function`/`class` keeps each chunk a unit
    someone could actually read, and the file path becomes the breadcrumb - so
    "where do we validate the API key?" can match on the path as well as the
    body.
    """
    max_tokens = max_tokens or max(settings.chunk_tokens, 700)
    base_meta = base_meta or {}
    text = (text or "").rstrip()
    if not text.strip():
        return []

    starts = [m.start() for m in DEF_RE.finditer(text)]
    # Everything before the first definition (imports, constants) is its own unit.
    bounds = sorted({0, *starts, len(text)})
    blocks = [text[a:b] for a, b in zip(bounds, bounds[1:]) if text[a:b].strip()]
    if not blocks:
        blocks = [text]

    # Merge tiny neighbouring definitions so one-line helpers aren't their own
    # chunk, then hard-split anything still over budget.
    packed: list[str] = []
    cur = ""
    for block in blocks:
        if cur and count_tokens(cur) + count_tokens(block) > max_tokens:
            packed.append(cur)
            cur = block
        else:
            cur = f"{cur}{block}" if cur else block
    if cur:
        packed.append(cur)

    out: list[Chunk] = []
    for piece in packed:
        for part in (
            [piece] if count_tokens(piece) <= max_tokens
            else _split_oversized(piece, max_tokens)
        ):
            if part.strip():
                out.append(
                    Chunk(
                        content=part,
                        context=path,
                        n_tokens=count_tokens(part),
                        meta={**base_meta, "path": path, "kind": "code"},
                    )
                )
    return out


CODE_EXT = {
    ".py", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".go", ".rs", ".java",
    ".kt", ".cs", ".rb", ".php", ".swift", ".c", ".h", ".cpp", ".hpp", ".cc",
    ".sql", ".sh", ".bash", ".ps1", ".vue", ".svelte", ".scala", ".ex", ".exs",
}


def chunk_auto(
    text: str, title: str, path: str | None = None, base_meta: dict | None = None
) -> list[Chunk]:
    """Pick the splitter that matches the content."""
    ext = ("." + path.rsplit(".", 1)[-1].lower()) if path and "." in path else ""
    if ext in CODE_EXT:
        return chunk_code(text, path or title, base_meta=base_meta)
    return chunk_text(text, title=title, base_meta=base_meta)


def embed_payload(chunk: Chunk) -> str:
    """What actually gets embedded: breadcrumb + body."""
    return f"{chunk.context}\n\n{chunk.content}".strip() if chunk.context else chunk.content
