"""Connectors for data you already have: Postgres, MySQL, or any REST API.

A connector is a saved config describing where rows come from and how to turn
one row into a document:

    {
      "kind": "postgres",
      "config": {
        "dsn": "postgresql://user:pw@host:5432/db",
        "query": "SELECT id, title, body, updated_at FROM articles",
        "id_field": "id",
        "title_field": "title",
        "text_fields": ["body"],          # omit -> every remaining column
        "uri_template": "https://app/{id}"
      }
    }

REST works the same way with `url`, `json_path` (dotted path to the array),
`headers`, and optional `page_param`/`page_size` for pagination.
"""
import logging
from typing import Any

import httpx

from . import store

log = logging.getLogger("ingest.connectors")


def _dig(data: Any, path: str) -> Any:
    """Walk a dotted path like 'data.items' through nested dicts/lists."""
    if not path:
        return data
    cur = data
    for part in path.split("."):
        if isinstance(cur, dict):
            cur = cur.get(part)
        elif isinstance(cur, list):
            try:
                cur = cur[int(part)]
            except (ValueError, IndexError):
                return None
        else:
            return None
    return cur


def row_to_document(row: dict, cfg: dict) -> dict:
    id_field = cfg.get("id_field")
    title_field = cfg.get("title_field")
    text_fields = cfg.get("text_fields") or []

    row_id = str(row.get(id_field)) if id_field and row.get(id_field) is not None else None
    title = str(row.get(title_field)) if title_field and row.get(title_field) else None

    if text_fields:
        parts = [f"{f}: {row[f]}" for f in text_fields if row.get(f) not in (None, "")]
    else:
        skip = {id_field, title_field}
        parts = [
            f"{k}: {v}" for k, v in row.items() if k not in skip and v not in (None, "")
        ]

    text = "\n\n".join(parts)
    if title:
        text = f"# {title}\n\n{text}"

    uri = None
    tpl = cfg.get("uri_template")
    if tpl:
        try:
            uri = tpl.format(**row)
        except Exception:
            uri = None

    return {
        "title": title or (f"Record {row_id}" if row_id else "Record"),
        "text": text,
        "uri": uri,
        "meta": {"row_id": row_id, "connector": cfg.get("name")},
    }


# ─── SQL sources ────────────────────────────────────────────────────────────

async def _rows_postgres(cfg: dict, limit: int) -> list[dict]:
    import asyncpg

    conn = await asyncpg.connect(cfg["dsn"], timeout=30)
    try:
        query = cfg["query"].rstrip().rstrip(";")
        records = await conn.fetch(f"SELECT * FROM ({query}) AS _src LIMIT {int(limit)}")
        return [dict(r) for r in records]
    finally:
        await conn.close()


async def _rows_mysql(cfg: dict, limit: int) -> list[dict]:
    import aiomysql

    conn = await aiomysql.connect(
        host=cfg.get("host", "localhost"),
        port=int(cfg.get("port", 3306)),
        user=cfg["user"],
        password=cfg.get("password", ""),
        db=cfg["database"],
        connect_timeout=30,
    )
    try:
        async with conn.cursor(aiomysql.DictCursor) as cur:
            query = cfg["query"].rstrip().rstrip(";")
            await cur.execute(f"SELECT * FROM ({query}) AS _src LIMIT {int(limit)}")
            return list(await cur.fetchall())
    finally:
        conn.close()


async def _rows_rest(cfg: dict, limit: int) -> list[dict]:
    rows: list[dict] = []
    headers = cfg.get("headers") or {}
    page_param = cfg.get("page_param")
    page_size = int(cfg.get("page_size", 100))

    async with httpx.AsyncClient(headers=headers, timeout=45.0) as client:
        page = int(cfg.get("start_page", 1))
        while len(rows) < limit:
            params = dict(cfg.get("params") or {})
            if page_param:
                params[page_param] = page
                if cfg.get("size_param"):
                    params[cfg["size_param"]] = page_size

            r = await client.get(cfg["url"], params=params)
            r.raise_for_status()
            payload = r.json()
            batch = _dig(payload, cfg.get("json_path", ""))

            if isinstance(batch, dict):
                batch = [batch]
            if not batch:
                break

            rows.extend([b for b in batch if isinstance(b, dict)])
            if not page_param or len(batch) < page_size:
                break
            page += 1

    return rows[:limit]


_FETCHERS = {"postgres": _rows_postgres, "mysql": _rows_mysql, "rest": _rows_rest}


# ─── Runner ─────────────────────────────────────────────────────────────────

async def run_connector(
    source_id: str, kind: str, cfg: dict, limit: int = 5000
) -> dict:
    fetch = _FETCHERS.get(kind)
    if fetch is None:
        raise ValueError(f"unsupported connector kind: {kind}")

    rows = await fetch(cfg, limit)
    log.info("connector %s returned %d rows", kind, len(rows))

    ingested = 0
    group_size = int(cfg.get("group_rows", 1))

    if group_size > 1:
        # Small records (log lines, lookup tables) embed poorly one at a time;
        # grouping gives each chunk enough substance to be retrievable.
        for i in range(0, len(rows), group_size):
            block = rows[i : i + group_size]
            docs = [row_to_document(dict(r), cfg) for r in block]
            text = "\n\n---\n\n".join(d["text"] for d in docs)
            res = await store.ingest_document(
                source_id,
                title=f"{cfg.get('name', kind)} rows {i + 1}-{i + len(block)}",
                text=text,
                uri=cfg.get("url") or cfg.get("dsn"),
                meta={"connector": kind, "row_span": [i, i + len(block)]},
            )
            ingested += 1 if res.get("chunks") else 0
    else:
        for r in rows:
            doc = row_to_document(dict(r), cfg)
            res = await store.ingest_document(
                source_id,
                title=doc["title"],
                text=doc["text"],
                uri=doc["uri"],
                meta={**doc["meta"], "connector": kind},
            )
            ingested += 1 if res.get("chunks") else 0

    await store.refresh_source_counts(source_id)
    return {"rows": len(rows), "documents": ingested}
