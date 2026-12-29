import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import { WORKER_URL } from './llm';

/* -- Retrieved-context budget --------------------------------------
 *
 * Tool results are the largest thing in the prompt by far: eight passages,
 * each expanded with its neighbours, runs to several thousand tokens. Send
 * that to an endpoint whose context is smaller and the server truncates it
 * silently -- HTTP 200, no warning, and the passages the answer depended on
 * are the ones dropped, because they sit at the end.
 *
 * LLM_CONTEXT_TOKENS in .env states the model's real window. Leave it unset
 * and nothing is trimmed, which is right for a hosted model with a large
 * window; set it and tool output is cut to a share of it, so what reaches
 * the model is chosen here rather than by whatever the server's tokenizer
 * happens to lop off.
 */
const CONTEXT_TOKENS = Number(process.env.LLM_CONTEXT_TOKENS ?? '') || 0;

/** Fraction of the window retrieved passages may occupy. The rest is the
 *  system prompt, the conversation, the question and room to answer. */
const RETRIEVAL_SHARE = (() => {
  const v = Number(process.env.LLM_RETRIEVAL_SHARE ?? '');
  return v > 0 && v < 1 ? v : 0.45;
})();

/** Rough bytes-per-token. Deliberately conservative -- undershooting the
 *  budget costs a little context, overshooting costs the whole tail. */
const CHARS_PER_TOKEN = 3.6;

const CONTEXT_CHAR_BUDGET = CONTEXT_TOKENS
  ? Math.max(400, Math.floor(CONTEXT_TOKENS * RETRIEVAL_SHARE * CHARS_PER_TOKEN))
  : Number.POSITIVE_INFINITY;

/**
 * Share a character budget across passages, cutting the long ones first.
 *
 * A flat per-passage cap would spend the same budget on a one-line hit as on
 * the one that actually answers the question. This gives every passage an
 * equal share, then hands whatever the short ones don't use back to the long
 * ones, so a single substantial passage can still arrive nearly whole.
 */
function fitToBudget(bodies: string[], budget: number): string[] {
  if (!Number.isFinite(budget) || !bodies.length) return bodies;

  const total = bodies.reduce((n, b) => n + b.length, 0);
  if (total <= budget) return bodies;

  // Separator overhead between passages is part of the cost.
  const usable = Math.max(200, budget - (bodies.length - 1) * 8);
  const out = bodies.slice();
  let share = Math.floor(usable / bodies.length);

  // Reclaim the unused remainder of passages already under their share and
  // redistribute it, until nothing more can be handed back.
  for (let pass = 0; pass < 4; pass++) {
    const under = out.filter((b) => b.length <= share);
    const spare = under.reduce((n, b) => n + (share - b.length), 0);
    const over = out.length - under.length;
    if (!spare || !over) break;
    share += Math.floor(spare / over);
  }

  return out.map((b) =>
    b.length <= share ? b : b.slice(0, Math.max(120, share - 3)) + '...',
  );
}

export type Citation = {
  n: number;
  kind: 'knowledge' | 'web';
  title: string;
  uri: string | null;
  snippet: string;
  score?: number;
  chunkId?: number;
  sourceTitle?: string;
};

export const TOOLS: ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'search_knowledge',
      description:
        "Search the user's private knowledge base (uploaded documents, crawled sites, connected databases). Use this FIRST for anything that could plausibly be in their own material: internal docs, policies, product details, their data. You may call it several times with different phrasings to widen coverage.",
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'A focused search query. Prefer the specific terms likely to appear in the source text over the user\'s exact question.',
          },
          top_k: {
            type: 'integer',
            description: 'How many passages to return (default 8, max 20).',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_web',
      description:
        'Search the live web. Use for current events, prices, releases, anything after your training cutoff, or when the knowledge base has no answer. Do not use it for questions about the user\'s own documents.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The web search query.' },
          k: { type: 'integer', description: 'Number of results (default 6).' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description:
        'Fetch and read the full text of a specific URL. Use when a search result looks promising but its snippet is too thin, or when the user gives you a link.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'Absolute http(s) URL.' } },
        required: ['url'],
      },
    },
  },
];

async function post(path: string, body: unknown, timeoutMs = 90_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${WORKER_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`worker ${path} -> ${res.status} ${await res.text()}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs a tool and returns both the text the model sees and the citations the
 * UI renders. Citation numbers are assigned by the caller so they stay unique
 * and stable across multiple tool calls in one turn.
 */
export async function runTool(
  name: string,
  args: any,
  sourceIds: string[] | undefined,
  nextCitationNumber: () => number,
  /** Filled with the full passage text per citation number, for grounding checks. */
  evidence?: Record<number, string>,
): Promise<{ content: string; citations: Citation[] }> {
  try {
    if (name === 'search_knowledge') {
      const data = await post('/search', {
        query: String(args.query ?? ''),
        top_k: Math.min(Number(args.top_k) || 8, 20),
        source_ids: sourceIds?.length ? sourceIds : null,
      });
      const results = data.results ?? [];
      if (!results.length) {
        return {
          content:
            'No passages found in the knowledge base for that query. Try a different phrasing, or say so and fall back to search_web.',
          citations: [],
        };
      }
      const citations: Citation[] = results.map((r: any) => ({
        n: nextCitationNumber(),
        kind: 'knowledge' as const,
        title: r.title ?? 'Untitled',
        uri: r.uri ?? null,
        snippet: String(r.content).slice(0, 400),
        score: r.score,
        chunkId: r.chunk_id,
        sourceTitle: r.source_title,
      }));
      // `expanded` carries the neighbouring chunks, so the model sees the
      // passage whole rather than cropped at an arbitrary chunk boundary.
      const bodies: string[] = results.map((r: any) => r.expanded || r.content);
      // Grounding checks compare claims against the passage, so `evidence`
      // keeps the untrimmed text even when the prompt gets the short version.
      citations.forEach((c, i) => {
        if (evidence) evidence[c.n] = bodies[i];
      });
      const content = fitToBudget(bodies, CONTEXT_CHAR_BUDGET)
        .map(
          (body, i) =>
            `[${citations[i].n}] ${citations[i].title}${
              results[i].context ? ` — ${results[i].context}` : ''
            }\n${body}`,
        )
        .join('\n\n---\n\n');
      return { content, citations };
    }

    if (name === 'search_web') {
      const data = await post('/websearch', {
        query: String(args.query ?? ''),
        k: Math.min(Number(args.k) || 6, 10),
      });
      const results = data.results ?? [];
      if (!results.length) {
        return { content: 'Web search returned no results.', citations: [] };
      }
      const citations: Citation[] = results.map((r: any) => ({
        n: nextCitationNumber(),
        kind: 'web' as const,
        title: r.title || r.url,
        uri: r.url,
        snippet: String(r.snippet ?? '').slice(0, 400),
      }));
      const webBodies: string[] = results.map((r: any) =>
        String(r.text || r.snippet || '').slice(0, 3000),
      );
      citations.forEach((c, i) => {
        if (evidence) evidence[c.n] = webBodies[i];
      });
      const content = fitToBudget(webBodies, CONTEXT_CHAR_BUDGET)
        .map(
          (body, i) =>
            `[${citations[i].n}] ${results[i].title}\nURL: ${results[i].url}\n${body}`,
        )
        .join('\n\n---\n\n');
      return { content, citations };
    }

    if (name === 'fetch_url') {
      const url = String(args.url ?? '');
      if (!/^https?:\/\//i.test(url)) {
        return { content: 'Invalid URL — must be absolute http(s).', citations: [] };
      }
      const data = await post('/websearch', { query: url, k: 1, fetch_content: true });
      const hit = (data.results ?? [])[0];
      const text = hit?.text ?? '';
      if (!text) return { content: `Could not extract readable text from ${url}.`, citations: [] };
      const c: Citation = {
        n: nextCitationNumber(),
        kind: 'web',
        title: hit.title || url,
        uri: url,
        snippet: text.slice(0, 400),
      };
      const full = text.slice(0, 8000);
      if (evidence) evidence[c.n] = full;
      const body = fitToBudget([full], CONTEXT_CHAR_BUDGET)[0];
      return { content: `[${c.n}] ${c.title}\nURL: ${url}\n${body}`, citations: [c] };
    }

    return { content: `Unknown tool: ${name}`, citations: [] };
  } catch (err: any) {
    // Tool failures are reported back to the model rather than thrown, so it
    // can apologise or try another route instead of the stream dying.
    return { content: `Tool "${name}" failed: ${err?.message ?? err}`, citations: [] };
  }
}
