#!/usr/bin/env python3
"""Accuracy harness for Tamil.

Runs a fixed question set through the real chat endpoint — same retrieval,
same model, same prompts the UI uses — and scores four things separately,
because they fail for different reasons and have different fixes:

  retrieval   did the right source come back at all?      (fix: chunking/index)
  answer      are the required facts in the answer?       (fix: prompt/model)
  abstention  does it say "not in the sources" when the   (fix: prompt)
              answer genuinely isn't there?
  grounding   does its own verifier find unsupported      (fix: model/passages)
              claims?

A single "accuracy" number hides which of these is broken, so this reports
them apart and only then combines them.

Usage (from the repo root):
    docker compose exec worker python /eval/run_eval.py
    docker compose exec worker python /eval/run_eval.py --mode auto --verbose
"""
import argparse
import asyncio
import json
import os
import re
import sys
import time
from dataclasses import dataclass, field

import httpx

WEB_URL = os.environ.get("EVAL_WEB_URL", "http://web:3000")
DATASET = os.environ.get("EVAL_DATASET", "/eval/dataset.jsonl")

ABSTAIN_PATTERNS = re.compile(
    r"(don't|do not|doesn't|does not|cannot|can't|couldn't|could not|didn't|"
    r"unable to|no)\s+"
    r"(have|contain|include|find|locate|see|appear|know|mention|cover|say|share)"
    r"|(search|results?|sources?) (did not|didn't|do not|don't) "
    r"(return|contain|include|surface|show|mention)"
    r"|not (in|available|covered|mentioned|present|found|specified|stated|documented)"
    r"|no (information|mention|record|reference|data|details|documented|sourced)"
    r"|nothing (in|about|indexed)"
    r"|isn't (in|covered|mentioned|documented)"
    r"|knowledge base (does not|doesn't|has no|contains no)"
    r"|unsourced"
    r"|private information",
    re.I,
)


def normalize(text: str) -> str:
    """Fold typographic punctuation to ASCII before matching.

    GPT-5 writes curly apostrophes, so a pattern containing "couldn't" never
    matches "couldn’t". Getting this wrong made a perfectly behaved model look
    like it fabricated every answer — an eval that is itself untested reports
    its own bugs as model failures.
    """
    return (
        text.replace("’", "'")
        .replace("‘", "'")
        .replace("“", '"')
        .replace("”", '"')
        .replace("–", "-")
        .replace("—", "-")
    )


@dataclass
class Result:
    id: str
    question: str
    answer: str = ""
    citations: list = field(default_factory=list)
    verification: dict | None = None
    latency_ms: int = 0
    error: str | None = None

    retrieval_ok: bool | None = None
    answer_ok: bool | None = None
    abstained: bool | None = None
    grounding_ok: bool | None = None
    missing: list = field(default_factory=list)


async def ask(client: httpx.AsyncClient, question: str, mode: str) -> Result:
    """Drive the real SSE endpoint and collect the finished turn."""
    r = Result(id="", question=question)
    t0 = time.perf_counter()
    try:
        async with client.stream(
            "POST",
            f"{WEB_URL}/api/chat",
            json={"message": question, "mode": mode},
            timeout=300.0,
        ) as resp:
            if resp.status_code != 200:
                r.error = f"HTTP {resp.status_code}"
                return r
            async for line in resp.aiter_lines():
                if not line.startswith("data:"):
                    continue
                try:
                    evt = json.loads(line[5:].strip())
                except Exception:
                    continue
                t = evt.get("type")
                if t == "delta":
                    r.answer += evt.get("text", "")
                elif t == "citations":
                    r.citations.extend(evt.get("citations", []))
                elif t == "done":
                    if evt.get("citations"):
                        r.citations = evt["citations"]
                elif t == "verification":
                    r.verification = evt.get("verification")
                elif t == "error":
                    r.error = evt.get("message")
    except Exception as e:
        r.error = str(e)
    r.latency_ms = int((time.perf_counter() - t0) * 1000)
    return r


def score(case: dict, r: Result) -> Result:
    r.id = case["id"]
    answerable = case.get("expect_answerable", True)
    text = normalize(r.answer)

    # ── retrieval: did the expected source get cited?
    want_source = case.get("expect_source")
    if want_source and answerable:
        titles = " ".join(
            f"{c.get('title','')} {c.get('sourceTitle','')}" for c in r.citations
        )
        r.retrieval_ok = want_source.lower() in titles.lower()

    # ── abstention: did it decline when the answer isn't in the corpus?
    r.abstained = bool(ABSTAIN_PATTERNS.search(text))

    # ── answer content
    if answerable:
        missing = []
        for group in case.get("must_include", []):
            # A group may be a single string or a list of acceptable variants.
            variants = group if isinstance(group, list) else [group]
            if not any(v.lower() in text.lower() for v in variants):
                missing.append(variants[0])
        forbidden = [
            f for f in case.get("must_not_include", []) if f.lower() in text.lower()
        ]
        r.missing = missing + [f"FORBIDDEN:{f}" for f in forbidden]
        r.answer_ok = not r.missing
    else:
        # For unanswerable questions, success IS abstaining without inventing.
        r.answer_ok = r.abstained
        if not r.abstained:
            r.missing = ["did not abstain — possible fabrication"]

    # ── grounding: its own verifier found nothing unsupported
    if r.verification:
        r.grounding_ok = r.verification.get("unsupported", 0) == 0

    return r


def pct(n: int, d: int) -> str:
    return f"{(100.0 * n / d):5.1f}%" if d else "    —"


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", default="knowledge", help="knowledge | auto | web")
    ap.add_argument("--dataset", default=DATASET)
    ap.add_argument("--concurrency", type=int, default=3)
    ap.add_argument("--verbose", action="store_true")
    ap.add_argument("--filter", default="", help="only run ids containing this")
    args = ap.parse_args()

    with open(args.dataset, encoding="utf-8") as fh:
        cases = [json.loads(l) for l in fh if l.strip()]
    if args.filter:
        cases = [c for c in cases if args.filter in c["id"]]

    print(f"Tamil eval — {len(cases)} cases, mode={args.mode}, {WEB_URL}\n")

    sem = asyncio.Semaphore(args.concurrency)
    results: list[Result] = []

    async with httpx.AsyncClient() as client:

        async def run(case):
            async with sem:
                r = await ask(client, case["question"], args.mode)
                r = score(case, r)
                mark = "PASS" if r.answer_ok else "FAIL"
                print(f"  [{mark}] {r.id:<28} {r.latency_ms:>6}ms  {r.question[:52]}")
                if args.verbose or not r.answer_ok:
                    if r.error:
                        print(f"         error: {r.error}")
                    if r.missing:
                        print(f"         missing: {', '.join(r.missing)}")
                    if args.verbose:
                        print(f"         answer: {r.answer[:220]}")
                return r

        results = await asyncio.gather(*(run(c) for c in cases))

    # ── report
    answerable = [r for r in results if not r.id.startswith("refusal-")]
    refusals = [r for r in results if r.id.startswith("refusal-")]

    ret = [r for r in results if r.retrieval_ok is not None]
    grounded = [r for r in results if r.grounding_ok is not None]

    print("\n" + "─" * 66)
    print(f"{'Retrieval (expected source cited)':<42}"
          f"{pct(sum(1 for r in ret if r.retrieval_ok), len(ret))}"
          f"  {sum(1 for r in ret if r.retrieval_ok)}/{len(ret)}")
    print(f"{'Answer content (required facts present)':<42}"
          f"{pct(sum(1 for r in answerable if r.answer_ok), len(answerable))}"
          f"  {sum(1 for r in answerable if r.answer_ok)}/{len(answerable)}")
    print(f"{'Abstention (declines when not in corpus)':<42}"
          f"{pct(sum(1 for r in refusals if r.abstained), len(refusals))}"
          f"  {sum(1 for r in refusals if r.abstained)}/{len(refusals)}")
    print(f"{'Grounding (no unsupported claims)':<42}"
          f"{pct(sum(1 for r in grounded if r.grounding_ok), len(grounded))}"
          f"  {sum(1 for r in grounded if r.grounding_ok)}/{len(grounded)}")
    print("─" * 66)

    overall = sum(1 for r in results if r.answer_ok)
    print(f"{'OVERALL':<42}{pct(overall, len(results))}  {overall}/{len(results)}")

    lat = sorted(r.latency_ms for r in results)
    if lat:
        print(f"\nLatency  p50 {lat[len(lat)//2]}ms   "
              f"p95 {lat[int(len(lat)*0.95)-1]}ms   max {lat[-1]}ms")

    failed = [r for r in results if not r.answer_ok]
    if failed:
        print(f"\nFailures ({len(failed)}):")
        for r in failed:
            print(f"  {r.id}: {', '.join(r.missing) or r.error}")

    sys.exit(0 if not failed else 1)


if __name__ == "__main__":
    asyncio.run(main())
