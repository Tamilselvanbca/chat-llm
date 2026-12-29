# தமிழ் SDKs

Two clients over the same local HTTP API. Both assume Tamil is running at
`http://localhost:3002` (override with `TAMIL_URL`).

---

## TypeScript

```bash
cd sdk/typescript && npm install && npm run build
```

Then from your project:

```bash
npm install file:../path/to/tamil/sdk/typescript
```

```ts
import { Tamil } from '@tamil/sdk';
import { collectFiles } from '@tamil/sdk/files';   // Node only

const tamil = new Tamil();

// Index a folder
const files = await collectFiles('./src');
await tamil.addFiles('My Project', files.map(f => ({ path: f.path, content: f.content })));

// Stream an answer
for await (const ev of tamil.chatStream('Where is retry logic handled?', { mode: 'knowledge' })) {
  if (ev.type === 'delta') process.stdout.write(ev.text);
  if (ev.type === 'verification' && ev.verification?.problems.length) {
    console.warn('\nUnsupported claims:', ev.verification.problems);
  }
}

// Or retrieval only — no LLM cost
const hits = await tamil.search('connection pooling', { topK: 5 });
```

`collectFiles` walks a directory, honours `.gitignore`, skips `node_modules`,
build output and binaries, and caps file size — so you can point it at a repo
root without thinking about it.

---

## Python

```bash
pip install -e sdk/python      # or just copy tamil_client.py
```

```python
from tamil_client import Tamil

tamil = Tamil()

tamil.add_folder("./src", name="My Project")

res = tamil.chat("Where is retry logic handled?", mode="knowledge")
print(res["answer"])

for c in res["citations"]:
    print(c["n"], c["title"], c["uri"])

# Which claims the sources actually support
print(res["verification"])
```

Streaming, and the async twin:

```python
for ev in tamil.chat_stream("..."):
    if ev["type"] == "delta":
        print(ev["text"], end="", flush=True)

from tamil_client import AsyncTamil
async with AsyncTamil() as a:
    print(await a.search("retry"))
```

---

## What the API gives you

| Method | TS | Python |
|---|---|---|
| Streaming chat | `chatStream` | `chat_stream` |
| Blocking chat | `chat` | `chat` |
| Retrieval only | `search` | `search` |
| Index a folder | `addFiles` + `collectFiles` | `add_folder` |
| Index text | `addText` | `add_text` |
| Crawl a site | `crawl` | `crawl` |
| Connect a DB/API | `connect` | `connect` |
| List / delete sources | `sources`, `deleteSource` | `sources`, `delete_source` |
| Wait for async ingest | `waitForSource` | `wait_for_source` |

Every chat result carries `citations` and `verification`. `verification`
reports which cited claims the retrieved passages actually support — check
`problems` before trusting an answer programmatically.

Both clients raise a clear error when Tamil is unreachable rather than hanging,
so a script tells you to start it instead of timing out silently.
