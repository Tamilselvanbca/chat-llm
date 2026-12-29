"""Website crawler.

Breadth-first, same-origin by default, respects robots.txt, bounded by page
count and depth, with a concurrency semaphore so we don't hammer a host.
Prefers sitemap.xml when one exists - it is cheaper and more complete than
following links.
"""
import asyncio
import logging
import re
import urllib.robotparser as robotparser
from urllib.parse import urljoin, urlparse, urldefrag

import httpx
import trafilatura
from bs4 import BeautifulSoup

from ..config import settings
from . import store

log = logging.getLogger("ingest.crawl")

SKIP_EXT = re.compile(
    r"\.(png|jpe?g|gif|svg|webp|ico|css|js|zip|gz|tar|mp4|mp3|avi|woff2?|ttf|eot)$",
    re.I,
)


def _norm(url: str) -> str:
    url, _ = urldefrag(url)
    return url.rstrip("/")


def _same_site(a: str, b: str) -> bool:
    ha, hb = urlparse(a).netloc.lower(), urlparse(b).netloc.lower()
    return ha.removeprefix("www.") == hb.removeprefix("www.")


async def _robots(client: httpx.AsyncClient, root: str) -> robotparser.RobotFileParser:
    rp = robotparser.RobotFileParser()
    parsed = urlparse(root)
    try:
        r = await client.get(f"{parsed.scheme}://{parsed.netloc}/robots.txt", timeout=10)
        rp.parse(r.text.splitlines() if r.status_code == 200 else [])
    except Exception:
        rp.parse([])
    return rp


async def _sitemap_urls(client: httpx.AsyncClient, root: str, limit: int) -> list[str]:
    parsed = urlparse(root)
    out: list[str] = []
    for path in ("/sitemap.xml", "/sitemap_index.xml"):
        try:
            r = await client.get(f"{parsed.scheme}://{parsed.netloc}{path}", timeout=15)
            if r.status_code != 200:
                continue
            soup = BeautifulSoup(r.text, "xml")
            # A sitemap index points at more sitemaps; follow one level.
            if soup.find("sitemapindex"):
                for sm in soup.find_all("loc")[:20]:
                    try:
                        rr = await client.get(sm.text.strip(), timeout=15)
                        sub = BeautifulSoup(rr.text, "xml")
                        out.extend(loc.text.strip() for loc in sub.find_all("loc"))
                    except Exception:
                        continue
            else:
                out.extend(loc.text.strip() for loc in soup.find_all("loc"))
            if out:
                break
        except Exception:
            continue
    seen, uniq = set(), []
    for u in out:
        n = _norm(u)
        if n not in seen and not SKIP_EXT.search(n):
            seen.add(n)
            uniq.append(n)
    return uniq[:limit]


def _extract(html: str, url: str) -> tuple[str, str, list[str]]:
    """Return (title, text, links)."""
    text = (
        trafilatura.extract(
            html, include_comments=False, include_tables=True, url=url
        )
        or ""
    )
    soup = BeautifulSoup(html, "lxml")
    title = (soup.title.string or "").strip() if soup.title else ""
    if not text:
        for tag in soup(["script", "style", "nav", "footer", "header", "aside"]):
            tag.decompose()
        text = soup.get_text("\n", strip=True)
    links = [
        urljoin(url, a["href"])
        for a in soup.find_all("a", href=True)
        if not a["href"].startswith(("mailto:", "tel:", "javascript:"))
    ]
    return title or url, text, links


async def crawl_site(
    source_id: str,
    start_url: str,
    max_pages: int | None = None,
    max_depth: int | None = None,
    same_origin: bool = True,
    on_progress=None,
) -> dict:
    max_pages = max_pages or settings.crawl_max_pages
    max_depth = max_depth or settings.crawl_max_depth
    start = _norm(start_url)

    seen: set[str] = set()
    ingested = 0
    failed = 0
    sem = asyncio.Semaphore(settings.crawl_concurrency)

    headers = {"User-Agent": settings.crawl_user_agent}
    async with httpx.AsyncClient(
        headers=headers, follow_redirects=True, timeout=20.0
    ) as client:
        rp = await _robots(client, start)

        def allowed(u: str) -> bool:
            try:
                return rp.can_fetch(settings.crawl_user_agent, u)
            except Exception:
                return True

        frontier: list[tuple[str, int]] = [(start, 0)]

        sitemap = await _sitemap_urls(client, start, max_pages)
        if sitemap:
            log.info("sitemap found for %s: %d urls", start, len(sitemap))
            frontier = [(u, 0) for u in sitemap if not same_origin or _same_site(u, start)]
            if start not in {u for u, _ in frontier}:
                frontier.insert(0, (start, 0))

        async def handle(url: str, depth: int) -> list[tuple[str, int]]:
            nonlocal ingested, failed
            async with sem:
                try:
                    r = await client.get(url)
                    if r.status_code >= 400:
                        return []
                    ctype = r.headers.get("content-type", "")
                    if "html" not in ctype and "text" not in ctype:
                        return []
                    title, text, links = _extract(r.text, url)
                    if len(text.strip()) > 200:
                        await store.ingest_document(
                            source_id,
                            title=title,
                            text=text,
                            uri=url,
                            meta={"crawled_from": start, "depth": depth},
                        )
                        ingested += 1
                        if on_progress:
                            on_progress(ingested, url)
                    if depth >= max_depth:
                        return []
                    out = []
                    for link in links:
                        n = _norm(link)
                        if (
                            n
                            and n not in seen
                            and not SKIP_EXT.search(n)
                            and n.startswith("http")
                            and (not same_origin or _same_site(n, start))
                            and allowed(n)
                        ):
                            out.append((n, depth + 1))
                    return out
                except Exception as e:
                    failed += 1
                    log.warning("crawl failed %s: %s", url, e)
                    return []

        while frontier and len(seen) < max_pages:
            batch: list[tuple[str, int]] = []
            while frontier and len(batch) < settings.crawl_concurrency * 2:
                url, depth = frontier.pop(0)
                if url in seen or not allowed(url):
                    continue
                seen.add(url)
                batch.append((url, depth))
                if len(seen) >= max_pages:
                    break
            if not batch:
                break

            found = await asyncio.gather(*(handle(u, d) for u, d in batch))
            for group in found:
                for item in group:
                    if item[0] not in seen:
                        frontier.append(item)

    await store.refresh_source_counts(source_id)
    return {"visited": len(seen), "ingested": ingested, "failed": failed}
