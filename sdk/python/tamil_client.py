"""Tamil Python client.

    from tamil_client import Tamil

    tamil = Tamil()                                  # http://localhost:3002
    tamil.add_text("Notes", "...")

    for ev in tamil.chat_stream("What do my notes say?"):
        if ev["type"] == "delta":
            print(ev["text"], end="", flush=True)

Sync by default because that is what scripts, notebooks and data pipelines
want. Every method has an async twin on `AsyncTamil` for use inside an event
loop.
"""
from __future__ import annotations

import json
import os
from typing import Any, AsyncIterator, Iterator

import httpx

__all__ = ["Tamil", "AsyncTamil", "TamilError"]

DEFAULT_URL = os.environ.get("TAMIL_URL", "http://localhost:3002")


class TamilError(RuntimeError):
    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status


def _parse_sse(line: str) -> dict | None:
    if not line.startswith("data:"):
        return None
    try:
        return json.loads(line[5:].strip())
    except Exception:
        return None


def _unreachable(url: str, err: Exception) -> TamilError:
    return TamilError(f"Cannot reach தமிழ் at {url}. Is it running? ({err})")


class Tamil:
    def __init__(self, url: str = DEFAULT_URL, timeout: float = 300.0):
        self.url = url.rstrip("/")
        self.timeout = timeout
        self._client = httpx.Client(timeout=timeout)

    # ── plumbing ────────────────────────────────────────────────────────

    def _request(self, method: str, path: str, **kw) -> Any:
        try:
            r = self._client.request(method, f"{self.url}{path}", **kw)
        except httpx.HTTPError as e:
            raise _unreachable(self.url, e) from e
        if r.status_code >= 400:
            detail: Any = r.text
            try:
                body = r.json()
                detail = body.get("error") or body.get("detail") or r.text
            except Exception:
                pass
            raise TamilError(str(detail), r.status_code)
        return r.json() if r.content else None

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> "Tamil":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    # ── health ──────────────────────────────────────────────────────────

    def is_up(self) -> bool:
        try:
            self.stats()
            return True
        except TamilError:
            return False

    def stats(self) -> dict:
        return self._request("GET", "/api/stats")

    # ── retrieval ───────────────────────────────────────────────────────

    def search(
        self,
        query: str,
        top_k: int | None = None,
        source_ids: list[str] | None = None,
        rerank: bool | None = None,
    ) -> list[dict]:
        """Hybrid search with no LLM generation."""
        data = self._request(
            "POST",
            "/api/search",
            json={
                "query": query,
                "top_k": top_k,
                "source_ids": source_ids,
                "rerank": rerank,
            },
        )
        return (data or {}).get("results", [])

    # ── chat ────────────────────────────────────────────────────────────

    def chat_stream(
        self,
        message: str,
        conversation_id: str | None = None,
        mode: str = "auto",
        source_ids: list[str] | None = None,
    ) -> Iterator[dict]:
        """Yields events: meta, tool, citations, delta, verification, done."""
        payload = {
            "message": message,
            "conversationId": conversation_id,
            "mode": mode,
            "sourceIds": source_ids,
        }
        try:
            with self._client.stream(
                "POST", f"{self.url}/api/chat", json=payload
            ) as r:
                if r.status_code >= 400:
                    raise TamilError(r.read().decode(errors="replace"), r.status_code)
                for line in r.iter_lines():
                    evt = _parse_sse(line)
                    if evt is not None:
                        yield evt
        except httpx.HTTPError as e:
            raise _unreachable(self.url, e) from e

    def chat(
        self,
        message: str,
        conversation_id: str | None = None,
        mode: str = "auto",
        source_ids: list[str] | None = None,
    ) -> dict:
        """Collects the stream and returns the finished answer."""
        out: dict = {
            "conversation_id": conversation_id,
            "answer": "",
            "citations": [],
            "verification": None,
            "ttft_ms": None,
            "total_ms": 0,
        }
        for ev in self.chat_stream(message, conversation_id, mode, source_ids):
            t = ev.get("type")
            if t == "meta":
                out["conversation_id"] = ev["conversationId"]
            elif t == "delta":
                out["answer"] += ev["text"]
            elif t == "ttft":
                out["ttft_ms"] = ev["ms"]
            elif t == "citations":
                out["citations"].extend(ev["citations"])
            elif t == "verification":
                out["verification"] = ev.get("verification")
            elif t == "done":
                out["total_ms"] = ev["totalMs"]
                if ev.get("citations"):
                    out["citations"] = ev["citations"]
            elif t == "error":
                raise TamilError(ev.get("message", "chat failed"))
        return out

    # ── ingestion ───────────────────────────────────────────────────────

    def add_text(self, title: str, text: str, meta: dict | None = None) -> dict:
        return self._request(
            "POST",
            "/api/ingest/text",
            json={"title": title, "text": text, "meta": meta or {}},
        )

    def add_files(
        self,
        name: str,
        files: list[dict],
        source_id: str | None = None,
        meta: dict | None = None,
    ) -> dict:
        """`files` is a list of {"path": str, "content": str}."""
        return self._request(
            "POST",
            "/api/ingest/batch",
            json={
                "name": name,
                "files": files,
                "source_id": source_id,
                "meta": meta or {},
            },
        )

    def add_folder(
        self,
        folder: str,
        name: str | None = None,
        extensions: set[str] | None = None,
        max_files: int = 3000,
        batch: int = 150,
    ) -> dict:
        """Walks a folder and indexes its text files under one source."""
        import pathlib

        root = pathlib.Path(folder).resolve()
        if not root.is_dir():
            raise TamilError(f"{root} is not a directory")

        exts = extensions or {
            ".py", ".js", ".jsx", ".ts", ".tsx", ".go", ".rs", ".java", ".rb",
            ".php", ".c", ".h", ".cpp", ".cs", ".sql", ".sh", ".md", ".txt",
            ".rst", ".json", ".yaml", ".yml", ".toml", ".ini", ".csv", ".html",
        }
        skip = {
            "node_modules", ".git", "dist", "build", "__pycache__", ".venv",
            "venv", "target", "vendor", ".next", "coverage", ".mypy_cache",
        }

        collected: list[dict] = []
        for p in root.rglob("*"):
            if len(collected) >= max_files:
                break
            if not p.is_file() or p.suffix.lower() not in exts:
                continue
            if any(part in skip or part.startswith(".") for part in p.parts):
                continue
            try:
                if p.stat().st_size > 1_048_576:
                    continue
                collected.append(
                    {
                        "path": str(p.relative_to(root)).replace("\\", "/"),
                        "content": p.read_text(encoding="utf-8", errors="replace"),
                    }
                )
            except OSError:
                continue

        if not collected:
            raise TamilError(f"no indexable text files found under {root}")

        label = name or root.name
        source_id = None
        indexed = skipped = 0
        for i in range(0, len(collected), batch):
            res = self.add_files(
                label,
                collected[i : i + batch],
                source_id=source_id,
                meta={"root": str(root)},
            )
            source_id = res["source_id"]
            indexed += res.get("indexed", 0)
            skipped += res.get("skipped", 0)

        return {
            "source_id": source_id,
            "files": len(collected),
            "indexed": indexed,
            "skipped": skipped,
        }

    def crawl(self, url: str, max_pages: int = 50, max_depth: int = 2) -> dict:
        return self._request(
            "POST",
            "/api/ingest/crawl",
            json={"url": url, "max_pages": max_pages, "max_depth": max_depth},
        )

    def connect(self, name: str, kind: str, config: dict) -> dict:
        return self._request(
            "POST",
            "/api/ingest/connector",
            json={"name": name, "kind": kind, "config": config},
        )

    # ── sources ─────────────────────────────────────────────────────────

    def sources(self) -> list[dict]:
        return (self._request("GET", "/api/sources") or {}).get("sources", [])

    def delete_source(self, source_id: str) -> dict:
        return self._request("DELETE", f"/api/sources/{source_id}")

    def wait_for_source(self, source_id: str, timeout: float = 600.0) -> dict:
        import time

        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            for s in self.sources():
                if s["id"] == source_id and s["status"] not in ("processing", "pending"):
                    return s
            time.sleep(2)
        raise TamilError(f"source {source_id} did not finish within {timeout}s")


class AsyncTamil:
    """Async twin of :class:`Tamil`, for use inside an event loop."""

    def __init__(self, url: str = DEFAULT_URL, timeout: float = 300.0):
        self.url = url.rstrip("/")
        self._client = httpx.AsyncClient(timeout=timeout)

    async def aclose(self) -> None:
        await self._client.aclose()

    async def __aenter__(self) -> "AsyncTamil":
        return self

    async def __aexit__(self, *exc) -> None:
        await self.aclose()

    async def _request(self, method: str, path: str, **kw) -> Any:
        try:
            r = await self._client.request(method, f"{self.url}{path}", **kw)
        except httpx.HTTPError as e:
            raise _unreachable(self.url, e) from e
        if r.status_code >= 400:
            raise TamilError(r.text, r.status_code)
        return r.json() if r.content else None

    async def stats(self) -> dict:
        return await self._request("GET", "/api/stats")

    async def search(self, query: str, top_k: int | None = None) -> list[dict]:
        data = await self._request(
            "POST", "/api/search", json={"query": query, "top_k": top_k}
        )
        return (data or {}).get("results", [])

    async def chat_stream(
        self, message: str, conversation_id: str | None = None, mode: str = "auto"
    ) -> AsyncIterator[dict]:
        payload = {
            "message": message,
            "conversationId": conversation_id,
            "mode": mode,
        }
        async with self._client.stream(
            "POST", f"{self.url}/api/chat", json=payload
        ) as r:
            if r.status_code >= 400:
                raise TamilError(await r.aread(), r.status_code)
            async for line in r.aiter_lines():
                evt = _parse_sse(line)
                if evt is not None:
                    yield evt

    async def chat(self, message: str, mode: str = "auto") -> dict:
        out = {"answer": "", "citations": [], "verification": None}
        async for ev in self.chat_stream(message, mode=mode):
            if ev["type"] == "delta":
                out["answer"] += ev["text"]
            elif ev["type"] == "done" and ev.get("citations"):
                out["citations"] = ev["citations"]
            elif ev["type"] == "verification":
                out["verification"] = ev.get("verification")
            elif ev["type"] == "error":
                raise TamilError(ev.get("message", "chat failed"))
        return out
