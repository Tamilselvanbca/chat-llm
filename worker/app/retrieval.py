"""Hybrid retrieval pipeline.

    query
      ├─ expand ──► N query variants (paraphrase), issued in parallel
      ├─ ANN     ──► pgvector HNSW cosine top-K         ─┐
      ├─ BM25    ──► Postgres ts_rank_cd top-K           ├─► RRF fusion
      └─ trigram ──► fuzzy fallback for typos/rare terms ─┘
                                  │
                           MMR diversity
                                  │
                        LLM cross-encoder rerank
                                  │
                              top-N chunks

Vector-only search misses exact identifiers (error codes, SKUs, names);
keyword-only search misses paraphrase. Fusing the ranks rather than the
scores avoids having to calibrate two incomparable score scales.
"""
import asyncio
import json
import logging
import time

import numpy as np

from .config import settings
from . import db
from .embeddings import EmbeddingsUnavailable, embed_query, embed_texts
from . import llm

log = logging.getLogger("retrieval")


# ─── Candidate generation ───────────────────────────────────────────────────

async def _vector_search(vec, k: int, source_ids: list[str] | None):
    filt = "AND c.source_id = ANY($3::uuid[])" if source_ids else ""
    sql = f"""
        SELECT c.id, c.content, c.context, c.ord, c.document_id, c.source_id, c.meta,
               d.title AS doc_title, d.uri AS doc_uri, s.kind AS source_kind,
               s.title AS source_title,
               1 - (c.embedding <=> $1) AS score
        FROM chunks c
        JOIN documents d ON d.id = c.document_id
        JOIN sources   s ON s.id = c.source_id
        WHERE c.embedding IS NOT NULL {filt}
        ORDER BY c.embedding <=> $1
        LIMIT $2
    """
    args = [np.array(vec, dtype=np.float32), k]
    if source_ids:
        args.append(source_ids)
    return await db.fetch(sql, *args)


async def _fts_search(query: str, k: int, source_ids: list[str] | None):
    filt = "AND c.source_id = ANY($3::uuid[])" if source_ids else ""
    sql = f"""
        WITH q AS (SELECT websearch_to_tsquery('english', $1) AS tsq)
        SELECT c.id, c.content, c.context, c.ord, c.document_id, c.source_id, c.meta,
               d.title AS doc_title, d.uri AS doc_uri, s.kind AS source_kind,
               s.title AS source_title,
               ts_rank_cd(c.tsv, q.tsq, 32) AS score
        FROM chunks c
        CROSS JOIN q
        JOIN documents d ON d.id = c.document_id
        JOIN sources   s ON s.id = c.source_id
        WHERE c.tsv @@ q.tsq {filt}
        ORDER BY score DESC
        LIMIT $2
    """
    args = [query, k]
    if source_ids:
        args.append(source_ids)
    try:
        return await db.fetch(sql, *args)
    except Exception:
        return []


async def _trgm_search(query: str, k: int, source_ids: list[str] | None):
    """Fuzzy fallback: catches misspellings and rare tokens FTS stems away."""
    filt = "AND c.source_id = ANY($3::uuid[])" if source_ids else ""
    sql = f"""
        SELECT c.id, c.content, c.context, c.ord, c.document_id, c.source_id, c.meta,
               d.title AS doc_title, d.uri AS doc_uri, s.kind AS source_kind,
               s.title AS source_title,
               similarity(c.content, $1) AS score
        FROM chunks c
        JOIN documents d ON d.id = c.document_id
        JOIN sources   s ON s.id = c.source_id
        WHERE similarity(c.content, $1) > 0.1 {filt}
        ORDER BY score DESC
        LIMIT $2
    """
    args = [query, k]
    if source_ids:
        args.append(source_ids)
    try:
        return await db.fetch(sql, *args)
    except Exception:
        return []


# ─── Fusion ─────────────────────────────────────────────────────────────────

def reciprocal_rank_fusion(
    ranked_lists: list[list[dict]], k: int = 60, weights: list[float] | None = None
) -> list[dict]:
    weights = weights or [1.0] * len(ranked_lists)
    scores: dict[int, float] = {}
    best: dict[int, dict] = {}

    for lst, w in zip(ranked_lists, weights):
        for rank, row in enumerate(lst):
            cid = row["id"]
            scores[cid] = scores.get(cid, 0.0) + w / (k + rank + 1)
            if cid not in best:
                best[cid] = row

    fused = []
    for cid, score in sorted(scores.items(), key=lambda kv: kv[1], reverse=True):
        row = dict(best[cid])
        row["fused_score"] = score
        fused.append(row)
    return fused


def mmr(
    candidates: list[dict],
    query_vec,
    vectors: dict[int, list[float]],
    k: int,
    lam: float,
) -> list[dict]:
    """Maximal Marginal Relevance - trade a little relevance for less redundancy.

    Without it the top-k is often the same paragraph repeated across near
    duplicate documents, which wastes the context window.
    """
    if not candidates:
        return []
    qv = np.asarray(query_vec, dtype=np.float32)
    qn = float(np.linalg.norm(qv)) or 1.0

    def sim_to_query(cid: int) -> float:
        v = vectors.get(cid)
        if v is None:
            return 0.0
        av = np.asarray(v, dtype=np.float32)
        return float(np.dot(av, qv) / ((float(np.linalg.norm(av)) or 1.0) * qn))

    def sim(a: int, b: int) -> float:
        va, vb = vectors.get(a), vectors.get(b)
        if va is None or vb is None:
            return 0.0
        av = np.asarray(va, dtype=np.float32)
        bv = np.asarray(vb, dtype=np.float32)
        denom = (float(np.linalg.norm(av)) or 1.0) * (float(np.linalg.norm(bv)) or 1.0)
        return float(np.dot(av, bv) / denom)

    selected: list[dict] = []
    pool = candidates[:]
    while pool and len(selected) < k:
        best_row, best_score = None, -1e9
        for row in pool:
            rel = sim_to_query(row["id"])
            div = max((sim(row["id"], s["id"]) for s in selected), default=0.0)
            score = lam * rel - (1 - lam) * div
            if score > best_score:
                best_row, best_score = row, score
        selected.append(best_row)
        pool.remove(best_row)
    return selected


# ─── Query expansion & reranking (LLM-assisted) ─────────────────────────────

async def expand_query(query: str, n: int = 2) -> list[str]:
    """Generate paraphrases so retrieval is not hostage to the user's wording."""
    try:
        resp = await llm.chat(
            deployment=settings.fast_model,
            messages=[
                {
                    "role": "system",
                    "content": (
                        "Rewrite the user's search query into "
                        f"{n} alternative phrasings that would match relevant "
                        "documents. Vary vocabulary and specificity. "
                        'Reply as JSON: {"queries": ["...", "..."]}'
                    ),
                },
                {"role": "user", "content": query},
            ],
            temperature=0.3,
            # Reasoning models spend part of this budget thinking, so a tight
            # cap returns an empty message rather than a short one.
            max_tokens=2000,
            response_format={"type": "json_object"},
        )
        data = json.loads(resp.choices[0].message.content or "{}")
        return [q for q in data.get("queries", []) if isinstance(q, str)][:n]
    except Exception:
        return []


async def llm_rerank(query: str, rows: list[dict], top_k: int) -> list[dict]:
    """Score each candidate 0-10 for actual usefulness to the question.

    Embedding similarity answers "is this about the same topic?"; reranking
    answers "does this contain the answer?" - which is what we need.
    """
    if not rows:
        return []
    try:
        listing = "\n\n".join(
            f"[{i}] {(r.get('context') or '')}\n{r['content'][:1200]}"
            for i, r in enumerate(rows)
        )
        resp = await llm.chat(
            deployment=settings.rerank_model_deployment,
            messages=[
                {
                    "role": "system",
                    "content": (
                        "You rank passages by how well they answer a question. "
                        "Score each 0-10 (10 = directly answers it, 0 = irrelevant). "
                        'Reply as JSON: {"scores": [{"i": 0, "s": 8}]} '
                        "covering every passage index."
                    ),
                },
                {
                    "role": "user",
                    "content": f"Question: {query}\n\nPassages:\n{listing}",
                },
            ],
            temperature=0,
            max_tokens=4000,
            response_format={"type": "json_object"},
        )
        data = json.loads(resp.choices[0].message.content or "{}")
        scores = {int(d["i"]): float(d["s"]) for d in data.get("scores", [])}
        for i, r in enumerate(rows):
            r["rerank_score"] = scores.get(i, 0.0)
        ranked = sorted(rows, key=lambda r: r.get("rerank_score", 0.0), reverse=True)
        keep = [r for r in ranked if r.get("rerank_score", 0) >= 3][:top_k]
        if keep:
            return keep
        # Nothing cleared the bar. If even the best candidate is irrelevant,
        # return nothing: handing back the least-bad passages invites the model
        # to answer from material that does not contain the answer, which is
        # exactly how a grounded system starts inventing things.
        best = ranked[0].get("rerank_score", 0.0) if ranked else 0.0
        return [] if best < 2 else ranked[:top_k]
    except Exception:
        return rows[:top_k]


# ─── Public entry point ─────────────────────────────────────────────────────

async def expand_context(rows: list[dict], window: int = 1) -> dict[int, str]:
    """Widen each winning chunk to include its immediate neighbours.

    Chunk boundaries fall wherever the token budget ran out, which routinely
    severs a fact from its qualifier — "...costs 4,800 USD" in one chunk,
    "per seat, minimum 25 seats" in the next. Retrieval scores the chunk, but
    the model should read the passage. Neighbours are stitched back in at
    answer time only, so the index stays small and precise.
    """
    if not rows:
        return {}

    wanted: list[tuple[str, int, int]] = [
        (str(r["document_id"]), r["ord"] - window, r["ord"] + window)
        for r in rows
        if r.get("ord") is not None
    ]
    if not wanted:
        return {}

    try:
        neighbours = await db.fetch(
            """
            SELECT c.document_id, c.ord, c.content
            FROM chunks c
            JOIN unnest($1::uuid[], $2::int[], $3::int[]) AS w(doc, lo, hi)
              ON c.document_id = w.doc AND c.ord BETWEEN w.lo AND w.hi
            ORDER BY c.document_id, c.ord
            """,
            [w[0] for w in wanted],
            [w[1] for w in wanted],
            [w[2] for w in wanted],
        )
    except Exception:
        return {}

    by_doc: dict[str, dict[int, str]] = {}
    for n in neighbours:
        by_doc.setdefault(str(n["document_id"]), {})[n["ord"]] = n["content"]

    out: dict[int, str] = {}
    for r in rows:
        doc = by_doc.get(str(r["document_id"]), {})
        ordinals = sorted(o for o in doc if abs(o - r["ord"]) <= window)
        if not ordinals:
            out[r["id"]] = r["content"]
            continue
        # Mark the passage that actually matched, so the model can weight it.
        parts = []
        for o in ordinals:
            text = doc[o]
            parts.append(f">>> {text}" if o == r["ord"] else text)
        out[r["id"]] = "\n\n".join(parts)
    return out


_corpus_size: tuple[float, int] = (0.0, 0)


async def corpus_size(ttl: float = 30.0) -> int:
    """Roughly how many chunks are indexed, cached briefly.

    Used to decide whether the LLM-assisted stages are worth their latency:
    on a small corpus the candidate pool is already the whole corpus, so
    expanding and reranking buys nothing but two round trips.
    """
    global _corpus_size
    now = time.monotonic()
    ts, val = _corpus_size
    if now - ts < ttl:
        return val
    try:
        val = int(await db.fetchval("SELECT count(*) FROM chunks") or 0)
    except Exception:
        val = 0
    _corpus_size = (now, val)
    return val


async def search(
    query: str,
    top_k: int | None = None,
    source_ids: list[str] | None = None,
    expand: bool = True,
    rerank: bool | None = None,
) -> dict:
    t0 = time.perf_counter()
    top_k = top_k or settings.retrieve_final_k
    rerank = settings.rerank_enabled if rerank is None else rerank

    # None means "every source"; an empty list means "none of them". Collapsing
    # the two is how a client asking to search one unindexed workspace ends up
    # reading a different project's code and answering confidently about it.
    if source_ids is not None and len(source_ids) == 0:
        return {"results": [], "variants": [], "took_ms": 0, "scope": "empty"}

    # Both LLM stages cost a full round trip each. They earn that on a large
    # corpus where the right passage can hide behind vocabulary mismatch; on a
    # small one they just add seconds to time-to-first-token.
    n_chunks = await corpus_size()
    if n_chunks <= max(top_k * 6, 60):
        expand = False
    if not settings.query_expansion_enabled:
        expand = False

    variants_task = asyncio.create_task(expand_query(query)) if expand else None

    # Hybrid retrieval is three signals, and only one of them needs a vector.
    # When the embedding backend is unavailable the honest answer is degraded
    # results, not no results: drop the vector leg and let full-text and
    # trigram carry the query. Anything else turns one missing model file into
    # a dead search box.
    qvec: list[float] | None = None
    degraded: str | None = None
    try:
        qvec = await embed_query(query)
    except EmbeddingsUnavailable as e:
        degraded = str(e)
        log.warning("vector search disabled for this query: %s", e)

    tasks = [
        _fts_search(query, settings.retrieve_fts_k, source_ids),
        _trgm_search(query, 15, source_ids),
    ]
    if qvec is not None:
        tasks.insert(0, _vector_search(qvec, settings.retrieve_vector_k, source_ids))

    variants: list[str] = []
    if variants_task:
        variants = await variants_task
        if variants:
            if qvec is not None:
                try:
                    vvecs = await embed_texts(variants, is_query=True)
                except EmbeddingsUnavailable:
                    vvecs = []
                for vv in vvecs:
                    tasks.append(_vector_search(vv, 20, source_ids))
            for v in variants:
                tasks.append(_fts_search(v, 20, source_ids))

    results = await asyncio.gather(*tasks, return_exceptions=True)
    ranked_lists = [
        [dict(r) for r in res] for res in results if not isinstance(res, Exception)
    ]
    if not ranked_lists:
        return {"results": [], "variants": variants, "took_ms": 0}

    # Primary signals outweigh the expansion variants. Without the vector leg
    # the list is one shorter and starts at FTS, so the head shifts with it.
    head = [1.0, 0.9, 0.5] if qvec is not None else [0.9, 0.5]
    weights = head + [0.6] * max(0, len(ranked_lists) - len(head))
    fused = reciprocal_rank_fusion(
        ranked_lists, settings.rrf_k, weights[: len(ranked_lists)]
    )

    pool = fused[: max(top_k * 4, 24)]

    if pool and qvec is not None:
        vec_rows = await db.fetch(
            "SELECT id, embedding FROM chunks WHERE id = ANY($1::bigint[])",
            [r["id"] for r in pool],
        )
        vectors = {
            r["id"]: list(r["embedding"])
            for r in vec_rows
            if r["embedding"] is not None
        }
        pool = mmr(
            pool,
            qvec,
            vectors,
            k=min(len(pool), top_k * 3),
            lam=settings.mmr_lambda,
        )

    # Reranking reorders; with nothing to reorder it is a wasted round trip.
    should_rerank = rerank and len(pool) > top_k
    final = await llm_rerank(query, pool, top_k) if should_rerank else pool[:top_k]

    expanded = await expand_context(final)

    out = []
    for r in final:
        out.append(
            {
                "chunk_id": r["id"],
                "document_id": str(r["document_id"]),
                "source_id": str(r["source_id"]),
                "title": r.get("doc_title"),
                "uri": r.get("doc_uri"),
                "source_kind": r.get("source_kind"),
                "source_title": r.get("source_title"),
                "context": r.get("context") or "",
                "content": r["content"],
                # The same passage plus its neighbours — what the answering
                # model reads, so a fact split across a chunk boundary survives.
                "expanded": expanded.get(r["id"], r["content"]),
                "score": round(
                    float(r.get("rerank_score", r.get("fused_score", 0.0))), 4
                ),
                "meta": r.get("meta") or {},
            }
        )

    resp = {
        "results": out,
        "variants": variants,
        "took_ms": int((time.perf_counter() - t0) * 1000),
    }
    # Say so out loud. A caller comparing result quality needs to know the
    # search ran on two legs instead of three.
    if degraded:
        resp["degraded"] = "lexical-only"
        resp["degraded_reason"] = degraded
    return resp
