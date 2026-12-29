"""Tamil RAG worker - ingestion + retrieval service.

The Next.js app owns the chat loop and streaming; this service owns everything
that is heavy or Python-shaped: parsing, crawling, embedding, hybrid search.
"""
import asyncio
import logging
import time

from fastapi import BackgroundTasks, FastAPI, File, HTTPException, UploadFile, Form
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from .config import settings
from . import db
from . import embeddings
from . import retrieval
from . import websearch
from . import speech
from .ingest import store, connectors, crawl
from .ingest.files import parse_file, SUPPORTED

logging.basicConfig(
    level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
)
log = logging.getLogger("worker")

app = FastAPI(title="Tamil RAG Worker", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.on_event("startup")
async def _startup():
    # Pull the embedding weights in the background so no search has to wait on
    # a 67MB download — or, when the model host is unreachable, on its retries.
    embeddings.warm_local_model()

    for attempt in range(30):
        try:
            await db.fetchval("SELECT 1")
            log.info("database ready")
            return
        except Exception as e:
            log.warning("waiting for database (%s/30): %s", attempt + 1, e)
            await asyncio.sleep(2)
    log.error("database never became ready")


@app.on_event("shutdown")
async def _shutdown():
    await db.close_pool()


# ─── Models ─────────────────────────────────────────────────────────────────

class SearchRequest(BaseModel):
    query: str
    top_k: int | None = None
    source_ids: list[str] | None = None
    expand: bool = True
    rerank: bool | None = None


class WebSearchRequest(BaseModel):
    query: str
    k: int = 6
    fetch_content: bool = True


class TextIngestRequest(BaseModel):
    title: str
    text: str
    uri: str | None = None
    meta: dict = Field(default_factory=dict)


class BatchFile(BaseModel):
    path: str
    content: str


class BatchIngestRequest(BaseModel):
    """A whole project indexed as one source, one document per file."""
    name: str
    files: list[BatchFile]
    source_id: str | None = None   # reuse to re-index an existing workspace
    meta: dict = Field(default_factory=dict)


class CrawlRequest(BaseModel):
    url: str
    max_pages: int | None = None
    max_depth: int | None = None
    same_origin: bool = True


class ConnectorRequest(BaseModel):
    name: str
    kind: str  # postgres | mysql | rest
    config: dict
    limit: int = 5000
    save: bool = True


# ─── Health / stats ─────────────────────────────────────────────────────────

@app.get("/health")
async def health():
    out = {
        "status": "ok",
        "db": False,
        "search_provider": settings.web_search_provider,
        "embeddings": embeddings.local_status(),
    }
    try:
        await db.fetchval("SELECT 1")
        out["db"] = True
    except Exception as e:
        out["status"] = "degraded"
        out["error"] = str(e)
    # A reachable database with no vector search is still a degraded service:
    # answers come back, they are just retrieved on keywords alone.
    if out["embeddings"].get("state") == "unavailable" and out["status"] == "ok":
        out["status"] = "degraded"
    return out


@app.get("/stats")
async def stats():
    row = await db.fetchrow(
        """
        SELECT
          (SELECT count(*) FROM sources)   AS sources,
          (SELECT count(*) FROM documents) AS documents,
          (SELECT count(*) FROM chunks)    AS chunks,
          (SELECT count(*) FROM embedding_cache) AS cached_embeddings,
          (SELECT coalesce(sum(n_tokens),0) FROM chunks) AS tokens
        """
    )
    by_kind = await db.fetch(
        "SELECT kind, count(*) AS n FROM sources GROUP BY kind ORDER BY n DESC"
    )
    return {**dict(row), "by_kind": [dict(r) for r in by_kind]}


# ─── Retrieval ──────────────────────────────────────────────────────────────

@app.post("/search")
async def search(req: SearchRequest):
    if not req.query.strip():
        raise HTTPException(400, "query is required")
    t0 = time.perf_counter()
    result = await retrieval.search(
        req.query,
        top_k=req.top_k,
        source_ids=req.source_ids,
        expand=req.expand,
        rerank=req.rerank,
    )
    try:
        await db.execute(
            "INSERT INTO query_log (query, route, n_results, total_ms) VALUES ($1,$2,$3,$4)",
            req.query,
            "knowledge",
            len(result["results"]),
            int((time.perf_counter() - t0) * 1000),
        )
    except Exception:
        pass
    return result


@app.post("/extract")
async def extract_ep(file: UploadFile = File(...)):
    """Parse a document to text without indexing it.

    Attaching a PDF to one question is not the same as adding it to the
    knowledge base: the user wants it read now, not stored and retrieved later.
    Indexing it would pollute search results for every future question.
    """
    data = await file.read()
    size_mb = len(data) / (1024 * 1024)
    if size_mb > settings.max_upload_mb:
        raise HTTPException(
            413, f"file is {size_mb:.1f}MB, limit is {settings.max_upload_mb}MB"
        )

    name = file.filename or "attachment"
    ext = "." + name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext not in SUPPORTED:
        raise HTTPException(
            415,
            f"cannot read {ext or 'this file type'}. Supported: "
            + ", ".join(sorted(SUPPORTED)),
        )

    try:
        text = parse_file(name, data)
    except Exception as e:
        raise HTTPException(422, str(e))

    if not text.strip():
        raise HTTPException(
            422,
            f"no text could be extracted from {name} — if it is a scanned image "
            f"PDF, attach it as an image instead.",
        )

    return {
        "name": name,
        "text": text,
        "chars": len(text),
        "bytes": len(data),
    }


@app.post("/transcribe")
async def transcribe_ep(
    file: UploadFile = File(...),
    language: str | None = Form(None),
    hint: str | None = Form(None),
):
    """Voice search: audio in, query text out."""
    data = await file.read()
    try:
        return await speech.transcribe(
            data,
            filename=file.filename or "audio.webm",
            language=language,
            hint=hint,
        )
    except speech.SpeechError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        log.exception("transcription failed")
        raise HTTPException(502, f"transcription failed: {e}")


@app.post("/websearch")
async def web_search_ep(req: WebSearchRequest):
    if not req.query.strip():
        raise HTTPException(400, "query is required")
    try:
        results = await websearch.web_search(req.query, req.k, req.fetch_content)
    except websearch.WebSearchError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        log.exception("web search failed")
        raise HTTPException(502, f"web search failed: {e}")
    return {"results": results, "provider": settings.web_search_provider}


# ─── Ingestion ──────────────────────────────────────────────────────────────

@app.post("/ingest/file")
async def ingest_file(file: UploadFile = File(...), title: str | None = Form(None)):
    data = await file.read()
    size_mb = len(data) / (1024 * 1024)
    if size_mb > settings.max_upload_mb:
        raise HTTPException(413, f"file is {size_mb:.1f}MB, limit is {settings.max_upload_mb}MB")

    name = file.filename or "upload"
    ext = "." + name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext not in SUPPORTED:
        raise HTTPException(
            415, f"unsupported file type {ext}. Supported: {', '.join(sorted(SUPPORTED))}"
        )

    source_id = await store.create_source(
        "file", title or name, uri=name, meta={"filename": name, "size_bytes": len(data)}
    )
    try:
        text = parse_file(name, data)
        if not text.strip():
            raise ValueError("no extractable text found (is this a scanned image PDF?)")
        result = await store.ingest_document(
            source_id, title=title or name, text=text, uri=name, meta={"filename": name}
        )
        await store.refresh_source_counts(source_id)
        await store.set_source_status(source_id, "ready")
        return {"source_id": source_id, **result}
    except Exception as e:
        await store.set_source_status(source_id, "error", str(e))
        raise HTTPException(422, str(e))


@app.post("/ingest/text")
async def ingest_text(req: TextIngestRequest):
    source_id = await store.create_source("manual", req.title, uri=req.uri, meta=req.meta)
    try:
        result = await store.ingest_document(
            source_id, title=req.title, text=req.text, uri=req.uri, meta=req.meta
        )
        await store.refresh_source_counts(source_id)
        await store.set_source_status(source_id, "ready")
        return {"source_id": source_id, **result}
    except Exception as e:
        await store.set_source_status(source_id, "error", str(e))
        raise HTTPException(422, str(e))


@app.post("/ingest/batch")
async def ingest_batch(req: BatchIngestRequest):
    """Index many files under a single source (a codebase, a folder, a project).

    Re-indexing the same workspace is cheap: unchanged files hash identically
    and are skipped before they ever reach the embedding API.
    """
    if not req.files:
        raise HTTPException(400, "files is required")

    source_id = req.source_id
    if source_id:
        exists = await db.fetchval("SELECT 1 FROM sources WHERE id = $1", source_id)
        if not exists:
            raise HTTPException(404, "source_id not found")
        await store.set_source_status(source_id, "processing")
    else:
        source_id = await store.create_source(
            "file", req.name, uri=req.meta.get("root"), meta={**req.meta, "batch": True}
        )

    indexed = skipped = failed = 0
    errors: list[str] = []

    try:
        for f in req.files:
            try:
                res = await store.ingest_document(
                    source_id,
                    title=f.path,
                    text=f.content,
                    uri=f.path,
                    meta={"path": f.path, "project": req.name},
                )
                if res.get("chunks"):
                    indexed += 1
                else:
                    skipped += 1
            except Exception as e:
                failed += 1
                if len(errors) < 5:
                    errors.append(f"{f.path}: {e}")

        await store.refresh_source_counts(source_id)
        await store.set_source_status(source_id, "ready")
    except Exception as e:
        await store.set_source_status(source_id, "error", str(e))
        raise HTTPException(500, str(e))

    return {
        "source_id": source_id,
        "indexed": indexed,
        "skipped": skipped,
        "failed": failed,
        "errors": errors,
    }


async def _run_crawl(source_id: str, req: CrawlRequest):
    try:
        res = await crawl.crawl_site(
            source_id,
            req.url,
            max_pages=req.max_pages,
            max_depth=req.max_depth,
            same_origin=req.same_origin,
        )
        await db.execute(
            "UPDATE sources SET meta = meta || $2::jsonb WHERE id = $1", source_id, res
        )
        await store.set_source_status(source_id, "ready")
    except Exception as e:
        log.exception("crawl failed")
        await store.set_source_status(source_id, "error", str(e))


@app.post("/ingest/crawl")
async def ingest_crawl(req: CrawlRequest, background: BackgroundTasks):
    if not req.url.startswith("http"):
        raise HTTPException(400, "url must start with http(s)")
    source_id = await store.create_source(
        "web", req.url, uri=req.url, meta={"max_pages": req.max_pages or settings.crawl_max_pages}
    )
    # Crawls run for minutes; return immediately and let the UI poll /sources.
    background.add_task(_run_crawl, source_id, req)
    return {"source_id": source_id, "status": "processing"}


async def _run_connector(source_id: str, req: ConnectorRequest):
    try:
        cfg = {**req.config, "name": req.name}
        res = await connectors.run_connector(source_id, req.kind, cfg, req.limit)
        await db.execute(
            "UPDATE sources SET meta = meta || $2::jsonb WHERE id = $1", source_id, res
        )
        await store.set_source_status(source_id, "ready")
    except Exception as e:
        log.exception("connector failed")
        await store.set_source_status(source_id, "error", str(e))


@app.post("/ingest/connector")
async def ingest_connector(req: ConnectorRequest, background: BackgroundTasks):
    if req.kind not in ("postgres", "mysql", "rest"):
        raise HTTPException(400, "kind must be postgres, mysql or rest")

    if req.save:
        await db.execute(
            "INSERT INTO connectors (name, kind, config) VALUES ($1,$2,$3)",
            req.name,
            req.kind,
            req.config,
        )

    source_id = await store.create_source(
        "connector", req.name, uri=req.config.get("url") or req.config.get("dsn"),
        meta={"kind": req.kind},
    )
    background.add_task(_run_connector, source_id, req)
    return {"source_id": source_id, "status": "processing"}


# ─── Source management ──────────────────────────────────────────────────────

@app.get("/sources")
async def list_sources(limit: int = 100, offset: int = 0):
    rows = await db.fetch(
        """
        SELECT id, kind, title, uri, status, error, n_documents, n_chunks,
               meta, created_at, updated_at
        FROM sources ORDER BY created_at DESC LIMIT $1 OFFSET $2
        """,
        limit,
        offset,
    )
    return {"sources": [dict(r) | {"id": str(r["id"])} for r in rows]}


@app.get("/sources/{source_id}/documents")
async def source_documents(source_id: str, limit: int = 200):
    rows = await db.fetch(
        """
        SELECT id, title, uri, n_chunks, created_at FROM documents
        WHERE source_id = $1 ORDER BY created_at LIMIT $2
        """,
        source_id,
        limit,
    )
    return {"documents": [dict(r) | {"id": str(r["id"])} for r in rows]}


@app.delete("/sources/{source_id}")
async def delete_source(source_id: str):
    # documents/chunks cascade from the FK
    res = await db.execute("DELETE FROM sources WHERE id = $1", source_id)
    # asyncpg returns a status tag like "DELETE 1"
    if res.rsplit(" ", 1)[-1] == "0":
        raise HTTPException(404, "source not found")
    return {"deleted": source_id}


@app.get("/chunks/{chunk_id}")
async def get_chunk(chunk_id: int):
    """Full passage behind a citation, with its neighbours for context."""
    row = await db.fetchrow(
        """
        SELECT c.id, c.content, c.context, c.ord, c.document_id,
               d.title AS doc_title, d.uri AS doc_uri
        FROM chunks c JOIN documents d ON d.id = c.document_id
        WHERE c.id = $1
        """,
        chunk_id,
    )
    if not row:
        raise HTTPException(404, "chunk not found")
    neighbours = await db.fetch(
        """
        SELECT id, ord, content FROM chunks
        WHERE document_id = $1 AND ord BETWEEN $2 AND $3 ORDER BY ord
        """,
        row["document_id"],
        max(0, row["ord"] - 1),
        row["ord"] + 1,
    )
    return {
        "chunk": dict(row) | {"document_id": str(row["document_id"])},
        "neighbours": [dict(n) for n in neighbours],
    }
