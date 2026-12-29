"""Embeddings with a pluggable backend and a Postgres-backed dedupe cache.

Two backends:

  azure  — remote, via whichever LLM_PROVIDER is active (text-embedding-3-small,
           1536 dims). Best quality and no local CPU cost, but the model must
           exist on that endpoint. The value is still spelled "azure" so existing
           .env files keep working.
  local  — fastembed / BAAI bge-small-en-v1.5 (384 dims), ONNX on CPU. No API
           key, no network, no per-token cost; slightly weaker on nuance.

Whichever backend is active, its dimension must match the `vector(N)` column,
which is fixed when the database is first created. Switching backends means
re-creating the volume and re-indexing — see the README.

Two wins that matter for cost and latency, in both backends:
  * identical chunk text is embedded once, ever (content-addressed cache);
  * uncached texts go out in concurrent batches, not one call per chunk.
"""
import asyncio
import hashlib
import logging

import numpy as np
from openai import AsyncAzureOpenAI, AsyncOpenAI

from .config import settings
from . import db

log = logging.getLogger("embeddings")

_client: AsyncAzureOpenAI | AsyncOpenAI | None = None
_local_model = None
_local_lock = asyncio.Lock()

# Set once the local model has failed to load, so every later call fails in
# microseconds instead of re-running a download that cannot succeed. See
# _get_local_model.
_local_unavailable: str | None = None

# The in-flight warm-up, so concurrent callers await one load, not N.
_local_task: "asyncio.Task | None" = None

# fastembed pulls ~67MB of ONNX from huggingface on first use. When that host
# is unreachable, huggingface_hub burns five retries per file with a 120s read
# timeout each — around ten minutes. So the download runs once in the
# background at startup (see warm_local_model) and never on a request.
LOCAL_MODEL_LOAD_TIMEOUT = 600.0

# How long a request will wait for a warm-up still in flight before giving up
# on the vector leg. Deliberately tiny: while the weights are downloading this
# is paid by every single search, and waiting cannot make a 67MB download
# arrive. It is non-zero only to cover the case where the model is milliseconds
# from ready — a load served from the local cache takes about a second, so a
# search firing during startup is the one worth a brief pause.
LOCAL_MODEL_REQUEST_WAIT = 0.25


class EmbeddingError(RuntimeError):
    pass


class EmbeddingsUnavailable(EmbeddingError):
    """The embedding backend cannot run at all (model missing, endpoint down).

    Distinct from EmbeddingError, which covers a backend that answered but
    answered wrongly. Callers that have a lexical fallback catch this one and
    degrade; callers that genuinely need a vector let it propagate.
    """


def client() -> AsyncAzureOpenAI | AsyncOpenAI:
    """The active chat/embedding client.

    Also used by retrieval for query expansion and reranking. Which class it is
    depends on LLM_PROVIDER; both expose the same `.chat` and `.embeddings`
    surface, so callers never need to know.
    """
    global _client
    if _client is None:
        if settings.is_openai:
            if not settings.openai_api_key:
                raise EmbeddingError(
                    "OPENAI_API_KEY must be set when LLM_PROVIDER=openai (see .env)"
                )
            _client = AsyncOpenAI(
                api_key=settings.openai_api_key,
                base_url=settings.openai_base_url,
                max_retries=4,
                timeout=60.0,
            )
        else:
            _client = AsyncAzureOpenAI(
                api_key=settings.azure_openai_api_key,
                azure_endpoint=settings.azure_openai_endpoint,
                api_version=settings.azure_openai_api_version,
                max_retries=4,
                timeout=60.0,
            )
    return _client


def _hash(text: str) -> str:
    return hashlib.sha256(
        f"{settings.embedding_provider}:{text}".encode("utf-8")
    ).hexdigest()


# ─── Backends ───────────────────────────────────────────────────────────────

async def _remote_batch(texts: list[str]) -> list[list[float]]:
    """Remote embeddings, via whichever provider LLM_PROVIDER selects."""
    model = settings.embedding_model
    try:
        resp = await client().embeddings.create(model=model, input=texts)
    except Exception as e:
        msg = str(e)
        if (
            "DeploymentNotFound" in msg
            or "model_not_found" in msg
            or "404" in msg
        ):
            raise EmbeddingsUnavailable(
                f"embedding model '{model}' does not exist on "
                f"{settings.llm_endpoint}. Deploy or enable it, "
                f"or set EMBEDDING_PROVIDER=local in .env."
            ) from e
        raise
    # The API preserves input order, but sort by index to be explicit.
    return [d.embedding for d in sorted(resp.data, key=lambda d: d.index)]


async def _load_local_model():
    """Construct the fastembed model, downloading its weights if needed."""
    global _local_model, _local_unavailable

    from fastembed import TextEmbedding

    log.info("loading local embedding model %s", settings.local_embedding_model)
    try:
        _local_model = await asyncio.wait_for(
            asyncio.to_thread(
                TextEmbedding, model_name=settings.local_embedding_model
            ),
            timeout=LOCAL_MODEL_LOAD_TIMEOUT,
        )
    except (Exception, asyncio.TimeoutError) as e:
        detail = (
            f"timed out after {LOCAL_MODEL_LOAD_TIMEOUT:.0f}s"
            if isinstance(e, asyncio.TimeoutError)
            else f"{type(e).__name__}: {e}"
        )
        _local_unavailable = (
            f"local embedding model '{settings.local_embedding_model}' could not "
            f"be loaded ({detail}). Vector search is off; retrieval is running on "
            f"full-text and trigram matching alone. The weights are fetched from "
            f"huggingface on first use and cached in the fastembed_cache volume — "
            f"restart the worker once that host is reachable."
        )
        log.error("%s", _local_unavailable)
        raise EmbeddingsUnavailable(_local_unavailable) from e

    log.info("local embedding model ready")
    return _local_model


def warm_local_model() -> None:
    """Start the weights download in the background, at startup.

    Doing it lazily on the first search means one unlucky user waits out a
    67MB download — or, when the model host is unreachable, waits out the
    retries and then gets degraded results anyway. Starting it here means no
    request ever pays for it: a search either finds the model loaded or drops
    the vector leg and answers now.
    """
    global _local_task
    if settings.embedding_provider != "local":
        return
    if _local_task is None and _local_model is None and _local_unavailable is None:
        _local_task = asyncio.create_task(_load_local_model())
        # Without a done-callback the failure surfaces only when the task is
        # garbage collected, as "Task exception was never retrieved".
        _local_task.add_done_callback(
            lambda t: None if t.cancelled() else t.exception()
        )


def local_status() -> dict:
    """Whether vector search is actually available, for /health.

    "Retrieval is worse than you think" is the kind of failure that hides for
    weeks. Surfacing it next to the database check makes it a thing someone
    notices on day one.
    """
    if settings.embedding_provider != "local":
        return {"backend": settings.embedding_provider, "state": "remote"}
    if _local_unavailable is not None:
        return {
            "backend": "local",
            "state": "unavailable",
            "model": settings.local_embedding_model,
            "detail": _local_unavailable,
            "vector_search": False,
        }
    if _local_model is not None:
        return {
            "backend": "local",
            "state": "ready",
            "model": settings.local_embedding_model,
            "vector_search": True,
        }
    return {
        "backend": "local",
        "state": "loading",
        "model": settings.local_embedding_model,
        "vector_search": False,
    }


async def _get_local_model():
    """The loaded model, or EmbeddingsUnavailable if it is not ready in time.

    A failed load is remembered, so later calls fail in microseconds rather
    than re-running a download that cannot succeed. A load still in flight is
    waited on only briefly — see LOCAL_MODEL_REQUEST_WAIT.
    """
    global _local_task

    if _local_unavailable is not None:
        raise EmbeddingsUnavailable(_local_unavailable)
    if _local_model is not None:
        return _local_model

    async with _local_lock:
        if _local_unavailable is not None:
            raise EmbeddingsUnavailable(_local_unavailable)
        if _local_model is not None:
            return _local_model
        if _local_task is None:
            _local_task = asyncio.create_task(_load_local_model())

    # shield: a caller that gives up must not cancel the download for everyone.
    try:
        return await asyncio.wait_for(
            asyncio.shield(_local_task), timeout=LOCAL_MODEL_REQUEST_WAIT
        )
    except asyncio.TimeoutError:
        raise EmbeddingsUnavailable(
            f"local embedding model '{settings.local_embedding_model}' is still "
            f"loading; no vector is available yet. Whatever needed one is "
            f"proceeding without it, and picks it up once the weights land."
        ) from None


async def _local_batch(texts: list[str], is_query: bool = False) -> list[list[float]]:
    model = await _get_local_model()

    def run():
        # bge-style models want an instruction prefix on the query side only;
        # fastembed's query_embed applies the right one per model.
        gen = model.query_embed(texts) if is_query else model.embed(texts)
        return [v.tolist() for v in gen]

    return await asyncio.to_thread(run)


async def _embed_batch(texts: list[str], is_query: bool = False) -> list[list[float]]:
    if settings.embedding_provider == "local":
        return await _local_batch(texts, is_query=is_query)
    return await _remote_batch(texts)


# ─── Public API ─────────────────────────────────────────────────────────────

async def embed_texts(
    texts: list[str], use_cache: bool = True, is_query: bool = False
) -> list[list[float]]:
    """Embed a list of texts, returning vectors in the same order."""
    if not texts:
        return []

    out: list[list[float] | None] = [None] * len(texts)
    hashes = [_hash(t) for t in texts]

    if use_cache:
        rows = await db.fetch(
            "SELECT hash, embedding FROM embedding_cache WHERE hash = ANY($1::text[])",
            list(set(hashes)),
        )
        cached = {r["hash"]: list(r["embedding"]) for r in rows}
        for i, h in enumerate(hashes):
            if h in cached:
                out[i] = cached[h]

    # Collect the misses, deduped by hash so repeated text costs one call.
    todo: dict[str, str] = {}
    for i, h in enumerate(hashes):
        if out[i] is None and h not in todo:
            todo[h] = texts[i]

    if todo:
        keys = list(todo.keys())
        batches = [
            keys[i : i + settings.embed_batch_size]
            for i in range(0, len(keys), settings.embed_batch_size)
        ]
        sem = asyncio.Semaphore(settings.embed_concurrency)

        async def run(batch: list[str]):
            async with sem:
                return batch, await _embed_batch([todo[h] for h in batch], is_query)

        results = await asyncio.gather(*(run(b) for b in batches))

        fresh: dict[str, list[float]] = {}
        for batch, vecs in results:
            for h, v in zip(batch, vecs):
                fresh[h] = v

        for i, h in enumerate(hashes):
            if out[i] is None:
                out[i] = fresh[h]

        if fresh:
            got = len(next(iter(fresh.values())))
            if got != settings.embedding_dim:
                raise EmbeddingError(
                    f"Embedding model returned {got} dimensions but the database "
                    f"column is vector({settings.embedding_dim}). Set EMBEDDING_DIM={got} "
                    f"in .env, then recreate the database (docker compose down -v) "
                    f"and re-index."
                )

        # Query embeddings are cached too — repeat questions are common, and a
        # cache hit is the cheapest possible retrieval path.
        if use_cache:
            pool = await db.get_pool()
            async with pool.acquire() as conn:
                await conn.executemany(
                    "INSERT INTO embedding_cache (hash, embedding) VALUES ($1, $2) "
                    "ON CONFLICT (hash) DO NOTHING",
                    [(h, np.array(v, dtype=np.float32)) for h, v in fresh.items()],
                )

    return [v for v in out if v is not None]


async def embed_query(text: str) -> list[float]:
    vecs = await embed_texts([text], is_query=True)
    if not vecs:
        raise EmbeddingError("failed to embed query")
    return vecs[0]


def cosine(a: list[float], b: list[float]) -> float:
    va, vb = np.asarray(a, dtype=np.float32), np.asarray(b, dtype=np.float32)
    denom = float(np.linalg.norm(va) * np.linalg.norm(vb))
    return float(np.dot(va, vb) / denom) if denom else 0.0
