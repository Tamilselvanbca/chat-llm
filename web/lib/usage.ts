/**
 * Token accounting for a turn.
 *
 * A turn is not one model call: the agent loop runs several, plus a title and a
 * grounding check on the cheap deployment. Reporting only the last one would
 * understate a long investigation several-fold, so every call is added up and
 * attributed to the deployment that served it.
 *
 * Reasoning tokens are tracked separately because GPT-5 class models bill them
 * as output while never showing them to you — an answer of 40 visible words can
 * carry thousands of reasoning tokens, and a usage screen that hides that is
 * lying about the cost.
 */

export type Usage = {
  in: number;
  out: number;
  reasoning: number;
  cached: number;
  calls: number;
  /** Per-deployment totals, so a cheap side-call isn't priced as a main one. */
  byModel: Record<string, { in: number; out: number; reasoning: number; calls: number }>;
};

export function emptyUsage(): Usage {
  return { in: 0, out: 0, reasoning: 0, cached: 0, calls: 0, byModel: {} };
}

/** Folds one API response's usage block into the running total. */
export function addUsage(total: Usage, model: string, raw: any): Usage {
  if (!raw) return total;

  const input = Number(raw.prompt_tokens ?? 0);
  const output = Number(raw.completion_tokens ?? 0);
  const reasoning = Number(raw.completion_tokens_details?.reasoning_tokens ?? 0);
  const cached = Number(raw.prompt_tokens_details?.cached_tokens ?? 0);

  if (!input && !output) return total;

  total.in += input;
  total.out += output;
  total.reasoning += reasoning;
  total.cached += cached;
  total.calls += 1;

  const m = (total.byModel[model] ??= { in: 0, out: 0, reasoning: 0, calls: 0 });
  m.in += input;
  m.out += output;
  m.reasoning += reasoning;
  m.calls += 1;

  return total;
}

/**
 * Price per million tokens, from TAMIL_PRICES, e.g.
 *   TAMIL_PRICES=gpt-4o:2.5/10,Dreams-AI:1.25/10
 *
 * Deliberately not hard-coded: rates differ per region and contract, and a
 * stale built-in table would quote confident numbers that are simply wrong.
 * With nothing configured the UI shows tokens only, which is always true.
 */
export type Rate = { inPerM: number; outPerM: number };

export function loadRates(): Record<string, Rate> {
  const raw = process.env.TAMIL_PRICES?.trim();
  if (!raw) return {};
  const out: Record<string, Rate> = {};
  for (const entry of raw.split(',')) {
    const [model, pair] = entry.split(':');
    const [i, o] = (pair ?? '').split('/').map(Number);
    if (model && Number.isFinite(i) && Number.isFinite(o)) {
      out[model.trim()] = { inPerM: i, outPerM: o };
    }
  }
  return out;
}

/** Returns a cost estimate, or null when no rate is configured for a model used. */
export function estimateCost(usage: Usage, rates: Record<string, Rate>): number | null {
  if (!Object.keys(rates).length) return null;
  let total = 0;
  let priced = false;
  for (const [model, m] of Object.entries(usage.byModel)) {
    const rate = rates[model];
    if (!rate) continue;
    priced = true;
    // Reasoning tokens are already inside completion_tokens; don't double-count.
    total += (m.in / 1e6) * rate.inPerM + (m.out / 1e6) * rate.outPerM;
  }
  return priced ? total : null;
}
