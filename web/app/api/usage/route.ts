import { NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { estimateCost, loadRates, emptyUsage, type Usage } from '@/lib/usage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * What this instance has actually spent.
 *
 * Aggregated from stored messages rather than a running counter, so it survives
 * restarts and can be broken down after the fact. Cost appears only when
 * TAMIL_PRICES is configured — quoting a number from a guessed rate card would
 * be worse than showing none.
 */
export async function GET() {
  const [totals] = await query<{
    turns: string;
    tokens_in: string;
    tokens_out: string;
    tokens_reasoning: string;
    avg_ms: string | null;
  }>(
    `SELECT count(*)                          AS turns,
            coalesce(sum(tokens_in), 0)       AS tokens_in,
            coalesce(sum(tokens_out), 0)      AS tokens_out,
            coalesce(sum(tokens_reasoning),0) AS tokens_reasoning,
            avg(latency_ms)                   AS avg_ms
     FROM messages
     WHERE role = 'assistant' AND tokens_in IS NOT NULL`,
  );

  const daily = await query(
    `SELECT date_trunc('day', created_at)::date AS day,
            count(*)                            AS turns,
            coalesce(sum(tokens_in), 0)         AS tokens_in,
            coalesce(sum(tokens_out), 0)        AS tokens_out
     FROM messages
     WHERE role = 'assistant' AND tokens_in IS NOT NULL
     GROUP BY 1 ORDER BY 1 DESC LIMIT 30`,
  );

  const byModelRows = await query<{ model: string; tin: string; tout: string; n: string }>(
    `SELECT coalesce(model, 'unknown') AS model,
            coalesce(sum(tokens_in), 0)  AS tin,
            coalesce(sum(tokens_out), 0) AS tout,
            count(*)                     AS n
     FROM messages
     WHERE role = 'assistant' AND tokens_in IS NOT NULL
     GROUP BY 1 ORDER BY 2 DESC`,
  );

  // Rebuild a Usage shape so the same cost function serves the API and the UI.
  const usage: Usage = emptyUsage();
  for (const r of byModelRows) {
    const i = Number(r.tin);
    const o = Number(r.tout);
    usage.in += i;
    usage.out += o;
    usage.calls += Number(r.n);
    usage.byModel[r.model] = { in: i, out: o, reasoning: 0, calls: Number(r.n) };
  }

  const rates = loadRates();

  return NextResponse.json({
    totals: {
      turns: Number(totals?.turns ?? 0),
      tokensIn: Number(totals?.tokens_in ?? 0),
      tokensOut: Number(totals?.tokens_out ?? 0),
      tokensReasoning: Number(totals?.tokens_reasoning ?? 0),
      avgLatencyMs: totals?.avg_ms ? Math.round(Number(totals.avg_ms)) : null,
      cost: estimateCost(usage, rates),
    },
    byModel: byModelRows.map((r) => ({
      model: r.model,
      turns: Number(r.n),
      tokensIn: Number(r.tin),
      tokensOut: Number(r.tout),
    })),
    daily,
    pricesConfigured: Object.keys(rates).length > 0,
  });
}
