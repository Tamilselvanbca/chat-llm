import OpenAI, { AzureOpenAI } from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';

/**
 * Which API the chat calls go to:
 *   'openai' — any OpenAI-compatible endpoint (api.openai.com, or a gateway
 *              such as LiteLLM/OpenRouter), addressed by model name.
 *   'azure'  — Azure OpenAI, addressed by deployment name.
 *
 * Both clients expose the same `.chat.completions` surface, so nothing
 * downstream of `llm()` has to know which one is active.
 */
export const IS_OPENAI =
  (process.env.LLM_PROVIDER ?? 'azure').trim().toLowerCase() === 'openai';

let client: AzureOpenAI | OpenAI | null = null;

export function llm(): AzureOpenAI | OpenAI {
  if (!client) {
    if (IS_OPENAI) {
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) {
        throw new Error(
          'OPENAI_API_KEY must be set when LLM_PROVIDER=openai (see .env)',
        );
      }
      client = new OpenAI({
        apiKey,
        baseURL: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
        maxRetries: 3,
        timeout: 180_000,
      });
    } else {
      const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
      const apiKey = process.env.AZURE_OPENAI_API_KEY;
      if (!endpoint || !apiKey) {
        throw new Error(
          'AZURE_OPENAI_ENDPOINT and AZURE_OPENAI_API_KEY must be set (see .env)',
        );
      }
      client = new AzureOpenAI({
        // The SDK defaults baseURL to process.env.OPENAI_BASE_URL, which .env
        // keeps set for the openai provider — and baseURL + endpoint throws
        // "mutually exclusive". null opts out of that default.
        baseURL: null,
        endpoint,
        apiKey,
        apiVersion: process.env.AZURE_OPENAI_API_VERSION ?? '2025-04-01-preview',
        maxRetries: 3,
        timeout: 180_000,
      });
    }
  }
  return client;
}

/** Strongest model — used for answers, where correctness matters most. */
export const DEPLOYMENT = IS_OPENAI
  ? (process.env.OPENAI_MODEL ?? 'gpt-4o')
  : (process.env.AZURE_OPENAI_DEPLOYMENT_NAME ?? 'Dreams-AI');

/** Cheap/fast model — titles, query rewriting, anything the user never reads. */
export const FAST_DEPLOYMENT = IS_OPENAI
  ? (process.env.OPENAI_FAST_MODEL ?? DEPLOYMENT)
  : (process.env.AZURE_OPENAI_FAST_DEPLOYMENT_NAME ?? DEPLOYMENT);

/** Optional faster deployment for editor/workspace coding turns. */
export const CODE_DEPLOYMENT =
  process.env.CODE_MODEL_DEPLOYMENT ?? DEPLOYMENT;

export const WORKER_URL = process.env.WORKER_URL ?? 'http://worker:8000';

/* ── Model capability probing ────────────────────────────────────────
 *
 * Deployments disagree about their own API. GPT-5 class models reject
 * `temperature` and `top_p` outright and rename `max_tokens` to
 * `max_completion_tokens`; GPT-4o accepts all three. Hard-coding a model list
 * goes stale the moment someone deploys something new, so instead we send the
 * richer request, read the rejection, and remember what that deployment
 * accepts. One wasted call per deployment per process, then never again.
 */

type Caps = {
  sampling: boolean; // accepts temperature / top_p
  tokenParam: 'max_tokens' | 'max_completion_tokens';
  tokenCap: number; // largest token budget this deployment will accept
  reasoning: boolean; // accepts reasoning_effort (GPT-5 / o-series only)
};

/**
 * Ceiling on the token budget, for endpoints that reject anything higher.
 * Small self-hosted servers cap this far below what a hosted GPT-4o allows —
 * take-ai, for instance, refuses anything over 8192 with a bare 422. Set
 * LLM_MAX_TOKENS in .env to that limit and no call ever wastes a round trip
 * discovering it; leave it unset and the ceiling is learned on rejection.
 */
const CONFIGURED_TOKEN_CAP =
  Number(process.env.LLM_MAX_TOKENS ?? '') || Number.POSITIVE_INFINITY;

/** Below this a clamped retry is pointless — the failure is something else. */
const MIN_TOKEN_CAP = 256;

const capsCache = new Map<string, Caps>();

function caps(deployment: string): Caps {
  return (
    capsCache.get(deployment) ?? {
      sampling: true,
      tokenParam: 'max_tokens',
      tokenCap: CONFIGURED_TOKEN_CAP,
      reasoning: true,
    }
  );
}

/**
 * Returns adjusted caps if the error is a capability complaint, else null.
 *
 * `sent` is the token budget this attempt actually carried, needed because a
 * server that rejects the budget may not say so in any parseable way.
 */
function adapt(current: Caps, err: any, sent?: number): Caps | null {
  const msg = String(err?.message ?? err?.error?.message ?? '').toLowerCase();
  const param = String(err?.param ?? err?.error?.param ?? '').toLowerCase();
  const status = Number(err?.status ?? err?.error?.status ?? 0);

  if (
    current.sampling &&
    (param === 'temperature' ||
      param === 'top_p' ||
      msg.includes("'temperature' does not support") ||
      msg.includes("'top_p' does not support"))
  ) {
    return { ...current, sampling: false };
  }

  // GPT-4o and friends have no reasoning phase and reject the parameter.
  if (
    current.reasoning &&
    (param === 'reasoning_effort' || msg.includes('reasoning_effort'))
  ) {
    return { ...current, reasoning: false };
  }

  if (
    current.tokenParam === 'max_tokens' &&
    (msg.includes('max_completion_tokens') ||
      msg.includes("'max_tokens' is not supported"))
  ) {
    return { ...current, tokenParam: 'max_completion_tokens' };
  }

  /* The budget was too high for this endpoint.
   *
   * Two shapes to catch. A well-behaved server names the parameter and its
   * limit, and we take the number it gives us. A stricter one — FastAPI's
   * default 422, say — answers with a `detail` array the OpenAI client throws
   * away before we ever see it, leaving nothing but the status. Since a
   * validation rejection of a request that carried a token budget is far more
   * often that budget than anything else, halve it and try again; the retry
   * budget bounds how long that can go on, and MIN_TOKEN_CAP stops it from
   * grinding down through failures that were never about tokens at all. */
  const limit = Number(
    /(?:less than or equal to|at most|maximum of)\s+(\d+)/.exec(msg)?.[1] ??
      err?.ctx?.le ??
      NaN,
  );
  const namesTokenParam = param.includes('token') || msg.includes('max_tokens');

  if (sent && (namesTokenParam || status === 422 || status === 400)) {
    const next = Number.isFinite(limit) ? Math.min(limit, sent) : Math.floor(sent / 2);
    if (next >= MIN_TOKEN_CAP && next < sent) {
      return { ...current, tokenCap: next };
    }
  }

  return null;
}

export type ChatArgs = {
  deployment?: string;
  messages: ChatCompletionMessageParam[];
  tools?: ChatCompletionTool[];
  toolChoice?: any;
  stream?: boolean;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  responseFormat?: any;
  /** How long a reasoning model thinks before answering. Ignored by others. */
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
};

/**
 * Capability-adaptive chat call. Same signature whether the deployment is
 * GPT-4o or GPT-5; the differences are absorbed here.
 */
export async function createChat(args: ChatArgs): Promise<any> {
  const deployment = args.deployment ?? DEPLOYMENT;

  for (let attempt = 0; attempt < 3; attempt++) {
    const c = caps(deployment);
    const body: Record<string, any> = {
      model: deployment,
      messages: args.messages,
    };

    if (args.tools?.length) {
      body.tools = args.tools;
      if (args.toolChoice !== undefined) body.tool_choice = args.toolChoice;
    }
    if (args.stream) {
      body.stream = true;
      // Without this a streamed call reports no usage at all, and every
      // answer would cost an unknown number of tokens.
      body.stream_options = { include_usage: true };
    }
    if (args.responseFormat) body.response_format = args.responseFormat;
    const sentTokens = args.maxTokens
      ? Math.min(args.maxTokens, c.tokenCap)
      : undefined;
    if (sentTokens) body[c.tokenParam] = sentTokens;
    if (args.reasoningEffort && c.reasoning) {
      body.reasoning_effort = args.reasoningEffort;
    }
    if (c.sampling) {
      if (args.temperature !== undefined) body.temperature = args.temperature;
      if (args.topP !== undefined) body.top_p = args.topP;
    }

    try {
      return await llm().chat.completions.create(body as any);
    } catch (err: any) {
      const next = adapt(caps(deployment), err, sentTokens);
      if (!next) throw err;
      capsCache.set(deployment, next);
    }
  }

  throw new Error(`could not find an accepted parameter set for ${deployment}`);
}

/** Cheap, non-streaming call used for titles and other side tasks. */
export async function quickComplete(
  prompt: string,
  system = 'You are concise.',
  maxTokens = 2000,
): Promise<string> {
  const res = await createChat({
    deployment: FAST_DEPLOYMENT,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
    temperature: 0.3,
    maxTokens,
  });
  return res.choices?.[0]?.message?.content?.trim() ?? '';
}
