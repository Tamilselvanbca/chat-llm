import * as vscode from 'vscode';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';

export type Msg = { role: 'system' | 'user' | 'assistant'; content: string };

type Provider = 'anthropic' | 'azure' | 'openai' | 'generic';

type Caps = { sampling: boolean; tokenParam: 'max_tokens' | 'max_completion_tokens' };
const capsCache = new Map<string, Caps>();

export async function callLLM(messages: Msg[] | any, opts: { mode: 'plan' | 'patchOnly' }) {
  const envfile = await readWorkspaceEnv();
  const model = getCfg<string>('tamilCoder.model') || 'azure/Dreams-AI';
  const apiKey = getCfg<string>('tamilCoder.apiKey') || process.env.TAMIL_CODER_API_KEY || envfile.TAMIL_CODER_API_KEY || '';
  const endpointEnv = process.env.TAMIL_CODER_BASE_URL || envfile.TAMIL_CODER_BASE_URL || '';

  const azureKey = process.env.AZURE_OPENAI_API_KEY || envfile.AZURE_OPENAI_API_KEY || getCfg<string>('tamilCoder.apiKey') || '';
  const azureEndpoint = (process.env.AZURE_OPENAI_ENDPOINT || envfile.AZURE_OPENAI_ENDPOINT || getCfg<string>('tamilCoder.azureEndpoint') || '').trim();
  const azureApiVersion = (process.env.AZURE_OPENAI_API_VERSION || envfile.AZURE_OPENAI_API_VERSION || getCfg<string>('tamilCoder.azureApiVersion') || '2025-04-01-preview').trim();

  // Provider detection: explicit Anthropic base URL or model prefix; else Azure via env/prefix; else OpenAI-compatible; else generic fallback
  const provider: Provider = isAnthropic(model, endpointEnv)
    ? 'anthropic'
    : isAzureDetect(model, azureEndpoint)
    ? 'azure'
    : isOpenAI(endpointEnv)
    ? 'openai'
    : 'generic';


  if (provider === 'anthropic') {
    const endpoint = endpointEnv || 'https://api.anthropic.com/v1/messages';
    const version = process.env.TAMIL_CODER_ANTHROPIC_VERSION || '2023-06-01';
    const { system, chat } = splitSystem(messages as Msg[]);
    const modelName = aliasAnthropic(stripPrefix(model, 'anthropic/'));
    const body = JSON.stringify({
      model: modelName,
      system: system || undefined,
      messages: chat.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
      max_tokens: 4096,
      temperature: opts.mode === 'patchOnly' ? 0 : 0.2,
      stop_sequences: opts.mode === 'patchOnly' ? ['*** END'] : undefined,
    });
    const res = await httpJsonRequest(endpoint, body, {
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': version,
      },
    });
    try {
      const j = JSON.parse(res);
      // Anthropic Messages API: content is an array of blocks with {type: 'text', text}
      const out = Array.isArray(j.content)
        ? j.content.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join('')
        : (j.content?.[0]?.text ?? j.output_text ?? j.completion ?? '');
      return String(out || '');
    } catch (e) {
      return res; // already raw text
    }
  }

  if (provider === 'azure') {
    const key = azureKey || apiKey;
    if (!key) throw new Error('LLM: missing Azure API key (set AZURE_OPENAI_API_KEY or tamilCoder.apiKey)');
    const endpointBase = (azureEndpoint || '').replace(/\/$/, '');
    if (!endpointBase) throw new Error('LLM: missing Azure endpoint (set AZURE_OPENAI_ENDPOINT or tamilCoder.azureEndpoint)');
    const deployment = model.startsWith('azure/')
      ? stripPrefix(model, 'azure/')
      : (process.env.AZURE_OPENAI_DEPLOYMENT_NAME || envfile.AZURE_OPENAI_DEPLOYMENT_NAME || '');
    if (!deployment) throw new Error('LLM: set AZURE_OPENAI_DEPLOYMENT_NAME or use model azure/<deployment>');

    const cacheKey = `azure:${deployment}`;
    const cap = capsCache.get(cacheKey) || ({ sampling: true, tokenParam: 'max_tokens' } as Caps);

    for (let attempt = 0; attempt < 3; attempt++) {
      const bodyObj: any = { messages };
      if (cap.sampling) bodyObj.temperature = opts.mode === 'patchOnly' ? 0 : 0.2;
      bodyObj[cap.tokenParam] = 4096;
      if (opts.mode === 'patchOnly') bodyObj.stop = ['*** END'];

      const endpoint = `${endpointBase}/openai/deployments/${encodeURIComponent(deployment)}/chat/completions?api-version=${encodeURIComponent(azureApiVersion)}`;
      try {
        const res = await httpJsonRequest(endpoint, JSON.stringify(bodyObj), {
          headers: { 'content-type': 'application/json', 'api-key': key },
        });
        try {
          const j = JSON.parse(res);
          const out = j.choices?.[0]?.message?.content ?? j.choices?.[0]?.text ?? '';
          return String(out || '');
        } catch {
          return res;
        }
      } catch (e: any) {
        const msg = String(e?.message || '').toLowerCase();
        let next: Caps | null = null;
        if (cap.sampling && (msg.includes("'temperature' does not support") || (msg.includes('unsupported_value') && msg.includes('temperature')))) {
          next = { ...cap, sampling: false };
        } else if (cap.tokenParam === 'max_tokens' && (msg.includes('max_completion_tokens') || msg.includes("'max_tokens' is not supported"))) {
          next = { ...cap, tokenParam: 'max_completion_tokens' } as Caps;
        }
        if (next) { capsCache.set(cacheKey, next); continue; }
        throw e;
      }
    }
    throw new Error('LLM: could not find an accepted parameter set for this Azure deployment');
  }

  if (provider === 'openai') {
    // Accept either a base URL ending in /v1 or a full /chat/completions path
    const base = endpointEnv || 'https://api.openai.com/v1';
    const endpoint = base.endsWith('/chat/completions') ? base : base.replace(/\/?$/, '/chat/completions');
    const body = JSON.stringify({
      model,
      messages,
      temperature: opts.mode === 'patchOnly' ? 0 : 0.2,
      max_tokens: 4096,
      stop: opts.mode === 'patchOnly' ? ['*** END'] : undefined,
    });
    const res = await httpJsonRequest(endpoint, body, {
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
    });
    try {
      const j = JSON.parse(res);
      const out = j.choices?.[0]?.message?.content ?? j.choices?.[0]?.text ?? '';
      return String(out || '');
    } catch {
      return res;
    }
  }

  // Generic fallback: send a flattened prompt to any simple text endpoint (e.g. local gateways)
  const endpoint = endpointEnv || 'http://localhost:11434/api/generate';
  const prompt = flattenMessages(messages as Msg[]);
  const body = JSON.stringify({ model, prompt, stream: false });
  const res = await httpJsonRequest(endpoint, body, {
    headers: { 'content-type': 'application/json' },
  });
  try {
    const j = JSON.parse(res);
    return (
      j.output || j.response || j.text || j.completion || j.data || res
    );
  } catch {
    return res;
  }
}

function getCfg<T = any>(key: string): T {
  return vscode.workspace.getConfiguration().get(key) as T;
}

function isAnthropic(model: string, endpoint: string): boolean {
  return (
    model.startsWith('anthropic/') ||
    /anthropic\.com/.test(endpoint || '')
  );
}

function isOpenAI(endpoint: string): boolean {
  return /\/v1(\/?$|\/)/.test(endpoint || '') || /openai\.com/.test(endpoint || '');
}

function stripPrefix(s: string, prefix: string): string {
  return s.startsWith(prefix) ? s.slice(prefix.length) : s;
}

function isAzureDetect(model: string, endpoint: string): boolean {
  return model.startsWith('azure/') || /\.cognitiveservices\.azure\.com/.test(endpoint || '');
}

function aliasAnthropic(model: string): string {
  // Allow friendly aliases to map to known Anthropic ids
  const map: Record<string, string> = {
    'opus-5.5': 'claude-3-7-sonnet-20250219', // example: adjust to your contracted id
    'opus': 'claude-3-opus-20240229',
    'sonnet': 'claude-3-7-sonnet-20250219',
    'haiku': 'claude-3-haiku-20240307',
  };
  return map[model] || model;
}

function splitSystem(msgs: Msg[]) {
  const system = msgs.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const chat = msgs.filter((m) => m.role !== 'system');
  return { system, chat };
}

function flattenMessages(msgs: Msg[]): string {
  return msgs.map((m) => `${m.role.toUpperCase()}:\n${m.content}`).join('\n\n');
}

async function readWorkspaceEnv(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  try {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!ws) return out;
    const envPath = path.join(ws, '.env');
    const buf = await fs.promises.readFile(envPath, 'utf8');
    for (const raw of buf.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      out[key] = val;
    }
  } catch {
    // ignore missing .env
  }
  return out;
}

async function httpJsonRequest(endpoint: string, payload: string, opts: { headers?: Record<string, any> }) {
  const url = new URL(endpoint);
  const isHttps = url.protocol === 'https:';
  const { request } = isHttps ? await import('node:https') : await import('node:http');
  return new Promise<string>((resolve, reject) => {
    const req = (request as typeof http.request)({
      method: 'POST',
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      headers: {
        ...(opts.headers || {}),
        'content-length': Buffer.byteLength(payload),
      },
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c.toString('utf8')));
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve(data);
        else reject(new Error(`LLM ${res.statusCode}: ${data}`));
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}
