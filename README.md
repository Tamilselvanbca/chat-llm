# தமிழ் — LLM + RAG search engine

A ChatGPT-style assistant that searches **your** material — uploaded documents,
crawled websites, connected databases and REST APIs — plus the **live web**, and
answers with citations you can click open.

Runs entirely on Docker. Nothing to install on the host.

```
┌──────────────┐    SSE stream     ┌──────────────┐
│  Next.js UI  │◄─────────────────►│  /api/chat   │  agentic tool loop
│  (React 18)  │                   │  OpenAI/Azure│
└──────────────┘                   └──────┬───────┘
                                          │ search_knowledge / search_web
                                   ┌──────▼───────┐
                                   │ Python worker│  parse · chunk · embed
                                   │  (FastAPI)   │  hybrid retrieve · rerank
                                   └──┬────────┬──┘
                                      │        │
                          ┌───────────▼──┐  ┌──▼─────────┐
                          │ Postgres 16  │  │  SearXNG   │
                          │ + pgvector   │  │ (web search)│
                          └──────────────┘  └────────────┘
```

---

## Quick start

```bash
docker compose up -d --build     # first run pulls images and installs deps
```

Then open **http://localhost:3002**.

| Service | URL | What it is |
|---|---|---|
| Web UI | http://localhost:3002 | The chat app |
| Worker API | http://localhost:8001/docs | FastAPI docs for ingestion + retrieval |
| SearXNG | http://localhost:8088 | Self-hosted web search (no API key needed) |
| take-ai LLM | http://127.0.0.1:8080/v1 | Self-hosted OpenAI-compatible model server (runs on the host, not in compose) |
| Postgres | localhost:5433 | `tamil` / `tamil_dev_pw` |

> Port 3002, not 3000, because other things on this machine were already
> listening on 3000 and 3001. Change `WEB_PORT` in `.env` to use another.

> SearXNG is published on **8088**, not 8080, because the self-hosted take-ai
> LLM server owns host port 8080 (see `OPENAI_BASE_URL` in `.env`). The worker
> is published on **8001**, not 8000. In both cases only the host-side port
> moved — inside the compose network they still answer on
> `http://searxng:8080` and `http://worker:8000`.

> The LLM server is not started by `docker compose`. Start it on the host
> before bringing the stack up:
>
> ```powershell
> $env:TAKEAI_API_KEYS = "sk-takeai-..."      # same value as OPENAI_API_KEY in .env
> takeai serve --checkpoint checkpoints/pretrain/best.pt --host 0.0.0.0 --port 8080
> ```
>
> `--host 0.0.0.0` matters: a 127.0.0.1 bind is unreachable from the
> containers, which address it as `host.docker.internal:8080`.

Check everything is healthy:

```bash
curl http://localhost:8001/health
```

---

## Four ways to use it

| | What it is | Start here |
|---|---|---|
| **Web app** | The full UI in a browser | http://localhost:3002 |
| **Desktop app** | Same UI in its own window; starts Docker for you | [`desktop/`](desktop/) |
| **VS Code** | Sidebar chat over your open workspace | [`vscode-extension/`](vscode-extension/) |
| **CLI + SDK** | Scripts, pipelines, your own projects | [`cli/`](cli/), [`sdk/`](sdk/) |

All four talk to the same local instance, share one index, and see the same
conversations.

### Coding in the web app and VS Code

The VS Code extension automatically shares the active editor context and can
read the open workspace. In the web app, choose **Connect folder** to grant the
browser access to a project. The model reads files on demand; proposed edits are
shown as before/after content and are written only after you choose **Apply
change**. Disconnect the folder to stop the app from using it. Browser folder access requires
a Chromium-based browser with the File System Access API.

The web app does not run shell commands or read editor diagnostics. Use the
VS Code extension for those approved, editor-integrated actions. Both surfaces
use the coding deployment configured by `CODE_MODEL_DEPLOYMENT`.

### Desktop app

```bash
cd desktop
npm install
npm start              # run it
npm run dist           # build a Windows installer into desktop/release/
```

It checks whether Tamil is already running, starts the Docker stack if not,
waits for it to actually answer, then opens the UI in a native window. On quit
it asks whether to stop the containers — and only if it was the one that
started them.

### VS Code extension

```bash
cd vscode-extension
npm install
npm run package
code --install-extension tamil-rag-1.2.0.vsix
```

Reload the window afterwards (`Developer: Reload Window`), then open **Tamil**
in the **right-hand side bar**.

Using a VS Code fork (Antigravity, Cursor, VSCodium)? They keep their own
extension directories, so install the same `.vsix` from inside the editor:
**Extensions → ⋯ → Install from VSIX**. Let the editor register it rather than
copying the folder across by hand — each fork maintains its own
`extensions.json`.

**It reads the code you're looking at.** Every question carries your active
file, your current selection, and the errors the editor is reporting — so
"why is this failing?" and "is there a bug here?" work on the buffer in front
of you, not just on what was indexed. Chips above the input show exactly what
was attached, so it's never a guess what the model could see.

| Action | How |
|---|---|
| Ask about a selection | Select, then `Ctrl+Alt+A` (`Cmd+Alt+A` on macOS) |
| Explain / review | Right-click → **Tamil: Explain Selection** / **Review This File** |
| Search the whole project | **Index this workspace**, then ask |
| Open a citation | Click `[1]` — jumps to that file and scrolls to the passage |

Turn the attachments off individually with `tamil.attachActiveFile`,
`tamil.attachDiagnostics` and `tamil.attachOpenTabs`.

Re-indexing is cheap — unchanged files are content-hashed and skipped before
they reach the embedding model, so you can re-run it freely.

### CLI

```bash
cd cli && npm install && npm run build
npm link                      # puts `tamil` on your PATH

tamil up                      # start the stack
tamil index                   # index the current folder
tamil ask "how does auth work in this codebase?"
tamil search "retry logic" --json
tamil repl                    # interactive session
```

### SDK

TypeScript:

```ts
import { Tamil } from '@tamil/sdk';

const tamil = new Tamil();                       // http://localhost:3002
await tamil.addFiles('My Project', files);

for await (const ev of tamil.chatStream('What changed in the auth flow?')) {
  if (ev.type === 'delta') process.stdout.write(ev.text);
}
```

Python:

```python
from tamil_client import Tamil

tamil = Tamil()
tamil.add_folder("./src", name="My Project")

res = tamil.chat("Where do we validate the API key?", mode="knowledge")
print(res["answer"])
print(res["verification"])     # which claims the sources actually support
```

Both wrap the same HTTP API, so you can also just `curl` it:

| Endpoint | Does |
|---|---|
| `POST /api/chat` | Streaming answer (SSE) with tools and citations |
| `POST /api/search` | Hybrid retrieval, no LLM |
| `POST /api/ingest/batch` | Index many files as one source |
| `POST /api/ingest/text` \| `/crawl` \| `/connector` | Other ingestion routes |
| `GET /api/sources` \| `DELETE /api/sources/:id` | Manage what's indexed |
| `GET /api/stats` | Index size |

---

## Using it

### 1. Index something

Open **Knowledge base** (sidebar, or the button top-right):

- **Upload** — PDF, DOCX, PPTX, XLSX, CSV, MD, TXT, HTML, source code. You can
  also drag files straight onto the composer.
- **Crawl** — give it a URL. Same-origin, robots.txt-respecting, uses
  `sitemap.xml` when the site has one.
- **Connector** — pull rows from an external Postgres/MySQL database or any REST
  API. Each row becomes a document; `group_rows` batches small rows together.

### 2. Ask — by typing or by voice

Click the **microphone** in the composer, speak, click again to stop. The
recording goes to your **Whisper** model and the transcript lands in
the input, appended to whatever you had already typed — so you can speak a
follow-up clause onto a half-written question.

The button pulses with your actual input level, because a silently muted
microphone otherwise looks identical to a working one.

Transcription is biased toward this project's vocabulary (`pgvector`, `HNSW`,
`embedding`, `TypeScript`…) via Whisper's prompt hint. Without that, "pgvector"
comes back as "PG vector" and then fails to match anything in the index.

| Where | Voice support |
|---|---|
| Web app | Yes |
| Desktop app | Yes — the Electron shell grants mic permission for its own origin |
| VS Code panel | Yes if the editor's webview sandbox allows it; it says so plainly if not |
| CLI / SDK | `POST /api/transcribe`, or `client.transcribe(bytes)` |

Set `OPENAI_WHISPER_MODEL` (or `AZURE_OPENAI_WHISPER_DEPLOYMENT_NAME` under the
Azure provider) in `.env` if your model is named something other than
`whisper-1` / `whisper`.

### 3. Retrieval modes

The mode selector above the composer controls retrieval:

| Mode | Behaviour |
|---|---|
| **Auto** | The model decides — knowledge base first, web when it needs current information |
| **Knowledge** | Your indexed sources only |
| **Web** | Live web only |
| **Direct** | No retrieval; the model answers alone |

Click any source in the knowledge panel to **restrict search to it**. Click a
citation chip `[1]` to open the exact passage with its surrounding context.

---

## How retrieval works

Naive "embed everything, cosine top-5" RAG fails in predictable ways. What runs
here instead:

**Chunking** splits on document structure (headings → paragraphs → sentences)
rather than a fixed character count, and carries a heading breadcrumb into every
chunk. That breadcrumb is embedded and indexed with the text, so a paragraph
under *"Pricing > Enterprise"* is findable by "enterprise cost" even if it never
says either word.

**Retrieval** fuses four ranked lists with Reciprocal Rank Fusion:

| Signal | Catches | Misses |
|---|---|---|
| HNSW vector ANN | paraphrase, concepts | exact IDs, rare names |
| Postgres BM25 (`ts_rank_cd`) | exact terms, codes | synonyms |
| Trigram similarity | typos, partial matches | semantics |
| LLM query paraphrases | vocabulary mismatch | — |

RRF fuses *ranks*, not scores, which sidesteps having to calibrate two
incomparable score scales.

**MMR** then drops near-duplicate passages so the context window isn't spent on
the same paragraph three times, and an **LLM reranker** scores each survivor on
whether it actually *answers* the question — not merely whether it's on topic.

**Cost control:** every chunk is content-hashed and embedded at most once, ever.
Re-uploading the same file, or re-crawling an unchanged page, costs nothing.

---

## Configuration

Everything lives in `.env`.

### Embeddings — read this first

Remote embeddings are optional here, and the system ships using a local
embedding model — no key, no network, no per-token cost:

```bash
EMBEDDING_PROVIDER=local
LOCAL_EMBEDDING_MODEL=BAAI/bge-small-en-v1.5
EMBEDDING_DIM=384
```

This runs on CPU via ONNX, needs no API key, and costs nothing per token. It is
good — but `text-embedding-3-small` is better, especially on long or technical
passages.

**To switch to remote embeddings:**

1. Make sure `text-embedding-3-small` is reachable on whichever endpoint
   `LLM_PROVIDER` selects — enabled on the OpenAI key, or deployed on the
   Azure resource.
2. In `.env`:
   ```bash
   EMBEDDING_PROVIDER=azure          # "remote", whichever LLM_PROVIDER is active
   EMBEDDING_DIM=1536
   OPENAI_EMBEDDING_MODEL=text-embedding-3-small
   # or, under LLM_PROVIDER=azure:
   # AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME=text-embedding-3-small
   ```
3. Recreate the database and re-index:
   ```bash
   docker compose down -v && docker compose up -d
   ```

Step 3 is not optional. A `vector(N)` column's dimension is fixed at creation,
so changing embedding model means recreating the table and re-embedding
everything. The worker refuses to write mismatched vectors rather than
corrupting the index, and tells you which `EMBEDDING_DIM` to set.

### Web search provider

Default is the bundled SearXNG container — free, private, no key.

```bash
WEB_SEARCH_PROVIDER=searxng   # or: tavily | brave | none
TAVILY_API_KEY=
BRAVE_API_KEY=
```

### Retrieval tuning

```bash
CHUNK_TOKENS=512          # smaller = more precise, larger = more context
RETRIEVE_VECTOR_K=40      # ANN candidates before fusion
RETRIEVE_FINAL_K=8        # passages handed to the model
MMR_LAMBDA=0.65           # 1.0 = pure relevance, 0.0 = pure diversity
RERANK_ENABLED=true       # costs one extra LLM call, meaningfully better results
HNSW_EF_SEARCH=100        # raise for recall, lower for speed
```

Turn `RERANK_ENABLED=false` if you need the lowest possible latency and can
accept weaker passage ordering.

---

## Measuring accuracy

"Accurate" is not a claim you can make without a number, so accuracy is
measured rather than asserted:

```bash
docker compose exec worker python /eval/run_eval.py --mode knowledge --concurrency 1
```

It runs a fixed question set through the real chat endpoint — same retrieval,
same model, same prompts the UI uses — and scores four things separately,
because they fail for different reasons and have different fixes:

| Dimension | Asks | Fix when it drops |
|---|---|---|
| **Retrieval** | Did the right source come back at all? | chunking, index, embeddings |
| **Answer** | Are the required facts in the answer? | prompt, model |
| **Abstention** | Does it decline when the answer isn't in the corpus? | prompt |
| **Grounding** | Does its own verifier find unsupported claims? | model, passage quality |

Current baseline on the bundled 20-question set (GPT-5, `--concurrency 1`):

```
Retrieval (expected source cited)         100.0%  16/16
Answer content (required facts present)   100.0%  16/16
Abstention (declines when not in corpus)  100.0%   4/4
Grounding (no unsupported claims)         100.0%  16/16
OVERALL                                   100.0%  20/20
```

**Read that honestly.** Twenty hand-written questions over a small corpus is a
smoke test, not a benchmark — it is saturated, which means it has stopped being
informative. The useful next step is to add questions from your own material
until it starts failing again, then fix what it finds. Add cases to
`eval/dataset.jsonl`; `must_include` accepts nested lists as
"any of these variants is acceptable".

Two things this harness caught that manual testing missed:

- GPT-4o answering *"Your main competitor charges $4,800 per seat"* — Tamil's own
  pricing, reattributed to a competitor, with a citation attached.
- Twice, **the harness itself was wrong**, not the model: a regex using ASCII
  apostrophes never matched GPT-5's typographic ones, and two test assertions
  demanded one specific correct phrasing out of several. An eval you haven't
  tested reports its own bugs as model failures.

### Model choice

Measured on the same set:

| Deployment | Overall | Abstention | p50 latency |
|---|---|---|---|
| `Dreams-AI` (GPT-5) | 100% | 100% | ~24s |
| `gpt-4o` | 90% | 50% | ~11s |

The entire gap is abstention — GPT-4o answered questions whose answers were not
in the corpus. GPT-5 is the default for that reason, at roughly double the
latency. Switch via `OPENAI_MODEL` (or `AZURE_OPENAI_DEPLOYMENT_NAME` under the
Azure provider) in `.env` if you would rather have the speed.

> Those numbers were measured against the Azure deployments named above. The
> default provider is now `openai`, so re-run the eval before quoting them for
> the models you actually have configured.

> GPT-5 throughput on this Azure resource is limited. Running the eval at
> `--concurrency 4` produced five spurious failures from throttling; at
> `--concurrency 1` the same set scores 20/20. Expect the same under concurrent
> real users.

---

## Performance notes

- **Streaming throughout.** Tokens reach the browser as they're produced; the UI
  reports time-to-first-token.
- **Parallel tool calls.** Two searches in one turn cost one search's latency.
- **Parallel retrieval.** Vector, BM25, trigram and every query variant run
  concurrently in one `asyncio.gather`.
- **Batched, concurrent embeddings** with a semaphore so ingestion saturates the
  embedding endpoint without tripping rate limits.
- **HNSW** (`m=16`, `ef_construction=96`) gives sub-10ms ANN over millions of
  chunks; the index is maintained incrementally, never rebuilt.
- **Pooled connections** on both sides, cached across Next.js dev reloads.

Scaling past this box: move Postgres to a managed instance with more RAM
(pgvector is memory-bound), and run several worker replicas behind the
`WORKER_URL` — the worker is stateless.

---

## Project layout

```
db/
  schema.sql.template    schema; vector(N) substituted at container init
  00-init.sh             applies it with EMBEDDING_DIM baked in

worker/app/               Python: ingestion + retrieval
  chunking.py            structure-aware prose splitter + code-aware splitter
  embeddings.py          pluggable backend (remote | local) + dedupe cache
  retrieval.py           hybrid search, RRF, MMR, rerank, context expansion
  websearch.py           SearXNG / Tavily / Brave + page extraction
  llm.py                 capability-adaptive chat calls (OpenAI or Azure)
  ingest/
    files.py             PDF, DOCX, PPTX, XLSX, CSV, HTML parsers
    crawl.py             BFS crawler with sitemap + robots.txt
    connectors.py        external Postgres / MySQL / REST
    store.py             shared chunk→embed→write path
  main.py                FastAPI endpoints

web/                      Next.js: chat UI + the public HTTP API
  app/api/chat/route.ts  streaming agentic loop (the core)
  lib/llm.ts             capability-adaptive client (OpenAI or Azure), strong + fast models
  lib/verify.ts          post-answer grounding check
  lib/tools.ts           tool definitions + dispatch
  components/            chat UI, citations, knowledge panel

sdk/typescript/           @tamil/sdk — client + workspace file walker
sdk/python/               tamil_client.py — sync and async clients
cli/                      the `tamil` command
vscode-extension/         sidebar chat, workspace indexing, click-through cites
desktop/                  Electron shell + Docker lifecycle
eval/                     accuracy harness and question set
```

---

## Operations

```bash
docker compose logs -f worker      # ingestion / retrieval logs
docker compose restart worker      # after editing Python (also hot-reloads)
docker compose down                # stop
docker compose down -v             # stop and wipe the index
```

Reset just the knowledge base, keeping chats:

```bash
docker compose exec db psql -U tamil -d tamil -c "TRUNCATE sources CASCADE;"
```

---

## Security

`.env` holds live API keys (an OpenAI key, and the Azure key it replaced) and is
gitignored. **Both were shared in plaintext during setup — rotate them with their
issuers before this goes anywhere near production.**

The app ships with no authentication: anyone who can reach port 3000 can read
every conversation and every indexed document. Put it behind an authenticating
proxy before exposing it beyond localhost.
