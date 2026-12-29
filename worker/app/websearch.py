"""Live web search with pluggable providers.

Default provider is the self-hosted SearXNG container, which needs no API key.
Tavily and Brave are drop-in alternatives if you'd rather pay for quality.

Search results alone are thin (title + snippet), so for the top few hits we
also fetch and extract the real page text - that is what actually grounds an
answer well enough to cite.
"""
import asyncio

import httpx
import trafilatura

from .config import settings


class WebSearchError(RuntimeError):
    pass


# ─── Providers ──────────────────────────────────────────────────────────────

async def _searxng(client: httpx.AsyncClient, query: str, k: int) -> list[dict]:
    r = await client.get(
        f"{settings.searxng_url.rstrip('/')}/search",
        params={
            "q": query,
            "format": "json",
            "language": "en",
            "safesearch": 0,
        },
        timeout=20.0,
    )
    r.raise_for_status()
    data = r.json()
    return [
        {
            "title": item.get("title") or "",
            "url": item.get("url") or "",
            "snippet": item.get("content") or "",
            "engine": item.get("engine"),
        }
        for item in (data.get("results") or [])[:k]
    ]


async def _tavily(client: httpx.AsyncClient, query: str, k: int) -> list[dict]:
    if not settings.tavily_api_key:
        raise WebSearchError("TAVILY_API_KEY is not set")
    r = await client.post(
        "https://api.tavily.com/search",
        json={
            "api_key": settings.tavily_api_key,
            "query": query,
            "max_results": k,
            "search_depth": "advanced",
            "include_raw_content": True,
        },
        timeout=30.0,
    )
    r.raise_for_status()
    data = r.json()
    return [
        {
            "title": item.get("title") or "",
            "url": item.get("url") or "",
            "snippet": item.get("content") or "",
            "text": item.get("raw_content") or "",
        }
        for item in (data.get("results") or [])[:k]
    ]


async def _brave(client: httpx.AsyncClient, query: str, k: int) -> list[dict]:
    if not settings.brave_api_key:
        raise WebSearchError("BRAVE_API_KEY is not set")
    r = await client.get(
        "https://api.search.brave.com/res/v1/web/search",
        params={"q": query, "count": k},
        headers={
            "Accept": "application/json",
            "X-Subscription-Token": settings.brave_api_key,
        },
        timeout=20.0,
    )
    r.raise_for_status()
    data = r.json()
    return [
        {
            "title": item.get("title") or "",
            "url": item.get("url") or "",
            "snippet": item.get("description") or "",
        }
        for item in ((data.get("web") or {}).get("results") or [])[:k]
    ]


_PROVIDERS = {"searxng": _searxng, "tavily": _tavily, "brave": _brave}


# ─── Page extraction ────────────────────────────────────────────────────────

async def fetch_page_text(
    client: httpx.AsyncClient, url: str, max_chars: int = 6000
) -> str:
    try:
        r = await client.get(
            url,
            timeout=15.0,
            follow_redirects=True,
            headers={"User-Agent": settings.crawl_user_agent},
        )
        r.raise_for_status()
        ctype = r.headers.get("content-type", "")
        if "html" not in ctype and "text" not in ctype:
            return ""
        text = trafilatura.extract(
            r.text,
            include_comments=False,
            include_tables=True,
            favor_precision=True,
        )
        return (text or "")[:max_chars]
    except Exception:
        return ""


# ─── Entry point ────────────────────────────────────────────────────────────

async def web_search(query: str, k: int = 6, fetch_content: bool = True) -> list[dict]:
    provider = settings.web_search_provider.lower()
    if provider == "none":
        return []
    fn = _PROVIDERS.get(provider)
    if fn is None:
        raise WebSearchError(f"unknown WEB_SEARCH_PROVIDER: {provider}")

    async with httpx.AsyncClient() as client:
        results = await fn(client, query, k)

        if fetch_content:
            # Only the top hits are worth a round trip; the rest keep snippets.
            need = [r for r in results[:5] if not r.get("text")]
            texts = await asyncio.gather(
                *(fetch_page_text(client, r["url"]) for r in need),
                return_exceptions=True,
            )
            for r, t in zip(need, texts):
                r["text"] = t if isinstance(t, str) else ""

    for r in results:
        if not r.get("text"):
            r["text"] = r.get("snippet", "")
    return [r for r in results if r.get("url")]
