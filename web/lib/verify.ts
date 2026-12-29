import { createChat, DEPLOYMENT } from './llm';

export type ClaimVerdict = {
  claim: string;
  cites: number[];
  verdict: 'supported' | 'partial' | 'unsupported';
  reason?: string;
};

export type Verification = {
  checked: number;
  supported: number;
  partial: number;
  unsupported: number;
  problems: ClaimVerdict[];
};

/**
 * Splits an answer into sentences that carry citation markers.
 *
 * Only cited sentences are checked: an uncited sentence is either connective
 * prose or something the model already flagged as its own knowledge, and
 * judging those against passages it never claimed to be quoting produces
 * noise, not signal.
 */
function citedSentences(answer: string): { text: string; cites: number[] }[] {
  // Strip fenced code — code is not prose and confuses sentence splitting.
  const prose = answer.replace(/```[\s\S]*?```/g, ' ');

  // Ellipses are not sentence ends. Left alone, a quoted snippet like
  // "SELECT ... FROM embedding_cache" splits into two fragments, and the
  // verifier then judges half a sentence against the sources and calls it
  // unsupported — a false alarm that teaches the user to ignore real ones.
  const ELLIPSIS = '';
  const guarded = prose.replace(/\.\.\.|…/g, ELLIPSIS);

  const out: { text: string; cites: number[] }[] = [];
  // Split on sentence enders, but keep markers attached to their sentence.
  const parts = guarded.split(/(?<=[.!?])\s+(?=[A-Z0-9*#\-])/);

  for (const raw of parts) {
    const text = raw.replace(new RegExp(ELLIPSIS, 'g'), '...')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    const cites = [...text.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
    if (cites.length) {
      out.push({ text, cites: [...new Set(cites)] });
    }
  }
  return out;
}

/**
 * Checks every cited sentence against the passage text that was actually
 * retrieved for those citation numbers.
 *
 * This is the difference between "the model said it had a source" and "the
 * source says that". Embedding similarity and reranking both operate before
 * generation; nothing upstream can catch a model that retrieved the right
 * passage and then misread it.
 */
export async function verifyGrounding(
  answer: string,
  evidence: Record<number, string>,
  opts: { deployment?: string; maxClaims?: number; question?: string } = {},
): Promise<Verification | null> {
  const claims = citedSentences(answer).slice(0, opts.maxClaims ?? 25);
  if (!claims.length) return null;

  // Only include the evidence the answer actually cites.
  const used = [...new Set(claims.flatMap((c) => c.cites))];
  const passages = used
    .filter((n) => evidence[n])
    .map((n) => `[${n}] ${evidence[n].slice(0, 4000)}`)
    .join('\n\n---\n\n');

  if (!passages) return null;

  const numbered = claims
    .map((c, i) => `${i}. ${c.text}`)
    .join('\n');

  try {
    const res = await createChat({
      deployment: opts.deployment ?? DEPLOYMENT,
      messages: [
        {
          role: 'system',
          content:
            'You are a fact-checker. For each numbered claim, decide whether the cited passages actually state it.\n\n' +
            '- "supported": the passages state this claim, about this subject, including its specifics (numbers, names, dates, conditions).\n' +
            '- "partial": the gist is there but a specific detail is altered, missing, or overstated.\n' +
            '- "unsupported": the passages do not state this, contradict it, or state it about a DIFFERENT subject.\n\n' +
            'Check the subject, not just the figures. A claim that attributes a passage\'s fact to a different company, ' +
            'product, person, team or time period is "unsupported" even when every number matches — that is the most ' +
            'damaging error a grounded answer can make, because the details look verifiable.\n\n' +
            'Judge ONLY against the passages provided. Plausible-sounding world knowledge that is not in the passages is "unsupported". ' +
            'Be strict about numbers and qualifiers.\n\n' +
            'Read each claim as an answer to the question, not as a standalone sentence. ' +
            'A short reply like "25 seats" answering "what is the seat minimum?" is fully supported if the passage says so — ' +
            'do not mark a claim down for brevity, omitted subjects or pronouns that the question makes obvious. ' +
            'You are checking truth against the passages, not style.\n\n' +
            'Reply as JSON: {"results":[{"i":0,"v":"supported","why":"..."}]} covering every claim index. Keep "why" under 15 words and only for non-supported claims.',
        },
        {
          role: 'user',
          content:
            (opts.question ? `QUESTION ASKED:\n${opts.question}\n\n` : '') +
            `PASSAGES:\n${passages}\n\nCLAIMS:\n${numbered}`,
        },
      ],
      temperature: 0,
      maxTokens: 4000,
      responseFormat: { type: 'json_object' },
    });

    const parsed = JSON.parse(res.choices?.[0]?.message?.content || '{}');
    const rows: any[] = parsed.results ?? [];

    const problems: ClaimVerdict[] = [];
    let supported = 0;
    let partial = 0;
    let unsupported = 0;

    for (const row of rows) {
      const claim = claims[Number(row.i)];
      if (!claim) continue;
      const verdict =
        row.v === 'supported' || row.v === 'partial' || row.v === 'unsupported'
          ? row.v
          : 'supported';

      if (verdict === 'supported') supported++;
      else {
        if (verdict === 'partial') partial++;
        else unsupported++;
        problems.push({
          claim: claim.text,
          cites: claim.cites,
          verdict,
          reason: typeof row.why === 'string' ? row.why : undefined,
        });
      }
    }

    return {
      checked: supported + partial + unsupported,
      supported,
      partial,
      unsupported,
      problems,
    };
  } catch {
    // Verification is an assurance layer, never a gate — a failure here must
    // not cost the user their answer.
    return null;
  }
}
