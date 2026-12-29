"""Shared write path for every ingestion route.

Files, crawled pages and connector rows all converge here: chunk, embed,
upsert. Keeping one writer means dedupe, batching and counters behave
identically no matter where the text came from.
"""
import hashlib
import logging

import numpy as np

from ..chunking import chunk_auto, embed_payload
from ..embeddings import EmbeddingsUnavailable, embed_texts
from .. import db

log = logging.getLogger("ingest")


def content_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "ignore")).hexdigest()


async def set_source_status(source_id: str, status: str, error: str | None = None):
    await db.execute(
        "UPDATE sources SET status = $2, error = $3 WHERE id = $1",
        source_id,
        status,
        error,
    )


async def refresh_source_counts(source_id: str):
    await db.execute(
        """
        UPDATE sources s SET
            n_documents = (SELECT count(*) FROM documents d WHERE d.source_id = s.id),
            n_chunks    = (SELECT count(*) FROM chunks   c WHERE c.source_id = s.id)
        WHERE s.id = $1
        """,
        source_id,
    )


async def ingest_document(
    source_id: str,
    title: str,
    text: str,
    uri: str | None = None,
    meta: dict | None = None,
) -> dict:
    """Chunk + embed + store one document. Returns a small summary dict."""
    meta = meta or {}
    text = (text or "").strip()
    if not text:
        return {"title": title, "uri": uri, "chunks": 0, "skipped": "empty"}

    chash = content_hash(text)

    existing = await db.fetchrow(
        "SELECT id FROM documents WHERE source_id = $1 AND content_hash = $2",
        source_id,
        chash,
    )
    if existing:
        return {"title": title, "uri": uri, "chunks": 0, "skipped": "duplicate"}

    chunks = chunk_auto(text, title=title, path=uri, base_meta=meta)
    if not chunks:
        return {"title": title, "uri": uri, "chunks": 0, "skipped": "no-chunks"}

    # A chunk with no vector is still a first-class chunk: `embedding` is
    # nullable and `tsv` is generated from the text, so it stays findable by
    # full-text and trigram search. Refusing the whole ingest because the
    # embedding model is missing would lose the document entirely, which is
    # strictly worse than indexing it without a vector. Re-index once the
    # model is back to fill them in.
    try:
        vectors = await embed_texts([embed_payload(c) for c in chunks])
    except EmbeddingsUnavailable as e:
        log.warning(
            "embedding unavailable, storing %d chunks of %r without vectors: %s",
            len(chunks),
            title[:60],
            e,
        )
        vectors = [None] * len(chunks)

    pool = await db.get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            doc_id = await conn.fetchval(
                """
                INSERT INTO documents (source_id, title, uri, content_hash, n_chunks, meta)
                VALUES ($1, $2, $3, $4, $5, $6)
                ON CONFLICT (source_id, content_hash) DO UPDATE SET title = EXCLUDED.title
                RETURNING id
                """,
                source_id,
                title[:500],
                uri,
                chash,
                len(chunks),
                meta,
            )
            await conn.executemany(
                """
                INSERT INTO chunks
                    (document_id, source_id, ord, content, context, n_tokens, embedding, meta)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                """,
                [
                    (
                        doc_id,
                        source_id,
                        i,
                        c.content,
                        c.context,
                        c.n_tokens,
                        None if v is None else np.array(v, dtype=np.float32),
                        c.meta,
                    )
                    for i, (c, v) in enumerate(zip(chunks, vectors))
                ],
            )

    log.info("ingested %s (%d chunks)", title[:60], len(chunks))
    return {"title": title, "uri": uri, "chunks": len(chunks), "document_id": str(doc_id)}


async def create_source(kind: str, title: str, uri: str | None = None, meta: dict | None = None) -> str:
    return str(
        await db.fetchval(
            """
            INSERT INTO sources (kind, title, uri, status, meta)
            VALUES ($1, $2, $3, 'processing', $4)
            RETURNING id
            """,
            kind,
            title[:500],
            uri,
            meta or {},
        )
    )
