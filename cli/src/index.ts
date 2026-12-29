#!/usr/bin/env node
/**
 * tamil — command line interface to a local தமிழ் instance.
 *
 *   tamil up                      start the stack (docker compose)
 *   tamil status                  is it running, and what's indexed
 *   tamil index [dir]             index a folder (defaults to cwd)
 *   tamil crawl <url>             crawl a website
 *   tamil ask "question"          ask, streaming, with citations
 *   tamil search "query"          raw retrieval, no LLM
 *   tamil sources                 list indexed sources
 *   tamil rm <source-id>          delete a source
 *   tamil down                    stop the stack
 */
import * as path from 'node:path';
import * as readline from 'node:readline';
import { spawn } from 'node:child_process';
import { Tamil, TamilError } from '@tamil/sdk';
import { collectFiles } from '@tamil/sdk/files';

const ROOT = path.resolve(__dirname, '..', '..');

/* ── tiny terminal helpers ─────────────────────────────────────────────── */

const tty = process.stdout.isTTY;
const c = {
  dim: (s: string) => (tty ? `\x1b[2m${s}\x1b[0m` : s),
  bold: (s: string) => (tty ? `\x1b[1m${s}\x1b[0m` : s),
  red: (s: string) => (tty ? `\x1b[31m${s}\x1b[0m` : s),
  green: (s: string) => (tty ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s: string) => (tty ? `\x1b[33m${s}\x1b[0m` : s),
  cyan: (s: string) => (tty ? `\x1b[36m${s}\x1b[0m` : s),
};

function die(msg: string): never {
  console.error(c.red(`error: ${msg}`));
  process.exit(1);
}

function spinner(label: string) {
  if (!tty) {
    process.stderr.write(`${label}\n`);
    return { stop: () => {} };
  }
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let i = 0;
  const t = setInterval(() => {
    process.stderr.write(`\r${c.cyan(frames[i++ % frames.length])} ${label}`);
  }, 80);
  return {
    stop: () => {
      clearInterval(t);
      process.stderr.write(`\r${' '.repeat(label.length + 4)}\r`);
    },
  };
}

function compose(args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const p = spawn('docker', ['compose', ...args], {
      cwd: ROOT,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    p.on('close', (code) => resolve(code ?? 1));
    p.on('error', () => {
      console.error(c.red('could not run docker — is Docker installed and running?'));
      resolve(1);
    });
  });
}

const tamil = () => new Tamil({ url: process.env.TAMIL_URL });

async function requireUp(a: Tamil) {
  if (!(await a.isUp())) {
    die(`தமிழ் is not reachable at ${a.url}. Start it with:  tamil up`);
  }
}

/* ── commands ──────────────────────────────────────────────────────────── */

async function cmdUp() {
  console.log(c.dim('starting தமிழ் (docker compose up -d)…'));
  const code = await compose(['up', '-d']);
  if (code !== 0) die('docker compose failed');

  const a = tamil();
  const s = spinner('waiting for தமிழ் to come up…');
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (await a.isUp()) {
      s.stop();
      console.log(c.green(`தமிழ் is up at ${a.url}`));
      return;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  s.stop();
  die('தமிழ் did not become ready in time — check: docker compose logs');
}

async function cmdDown() {
  await compose(['down']);
}

async function cmdStatus() {
  const a = tamil();
  if (!(await a.isUp())) {
    console.log(c.yellow(`தமிழ் is not running at ${a.url}`));
    console.log(c.dim('start it with:  tamil up'));
    process.exit(1);
  }
  const [stats, sources] = await Promise.all([a.stats(), a.sources()]);
  console.log(c.green(`தமிழ் is up at ${a.url}`));
  console.log(
    `  ${stats.sources} sources · ${stats.documents} documents · ` +
      `${stats.chunks} chunks · ${stats.tokens.toLocaleString()} tokens`,
  );
  const busy = sources.filter((s) => s.status === 'processing');
  if (busy.length) {
    console.log(c.yellow(`  ${busy.length} source(s) still processing`));
  }
  const bad = sources.filter((s) => s.status === 'error');
  if (bad.length) {
    console.log(c.red(`  ${bad.length} source(s) failed:`));
    for (const s of bad) console.log(c.red(`    ${s.title}: ${s.error}`));
  }
}

async function cmdIndex(args: string[]) {
  const dir = path.resolve(args[0] ?? process.cwd());
  const nameFlag = flag(args, '--name');
  const name = nameFlag ?? path.basename(dir);
  const a = tamil();
  await requireUp(a);

  const s1 = spinner(`scanning ${dir}…`);
  const files = await collectFiles(dir, {
    maxFiles: Number(flag(args, '--max-files') ?? 5000),
  });
  s1.stop();

  if (!files.length) {
    die('no indexable text files found (checked code, markdown, config)');
  }

  const bytes = files.reduce((n, f) => n + f.bytes, 0);
  console.log(
    `${files.length} files, ${(bytes / 1024 / 1024).toFixed(1)}MB — indexing as ` +
      c.bold(name),
  );

  // Send in batches so a huge repo doesn't become one enormous request.
  const BATCH = 200;
  let sourceId: string | undefined = flag(args, '--source');
  let indexed = 0;
  let skipped = 0;

  for (let i = 0; i < files.length; i += BATCH) {
    const slice = files.slice(i, i + BATCH);
    const s = spinner(
      `embedding ${i + 1}-${i + slice.length} of ${files.length}…`,
    );
    try {
      const res = await a.addFiles(
        name,
        slice.map((f) => ({ path: f.path, content: f.content })),
        { sourceId, meta: { root: dir } },
      );
      sourceId = res.source_id;
      indexed += res.indexed;
      skipped += res.skipped;
      s.stop();
      if (res.errors?.length) {
        for (const e of res.errors) console.log(c.yellow(`  skipped ${e}`));
      }
    } catch (err: any) {
      s.stop();
      die(err.message);
    }
  }

  console.log(
    c.green(`indexed ${indexed} files`) +
      (skipped ? c.dim(` (${skipped} unchanged)`) : ''),
  );
  console.log(c.dim(`source id: ${sourceId}`));
}

async function cmdCrawl(args: string[]) {
  const url = args[0];
  if (!url) die('usage: tamil crawl <url> [--max-pages N] [--max-depth N]');
  const a = tamil();
  await requireUp(a);

  const res = await a.crawl(url, {
    maxPages: Number(flag(args, '--max-pages') ?? 50),
    maxDepth: Number(flag(args, '--max-depth') ?? 2),
  });
  const s = spinner(`crawling ${url}…`);
  const done = await a.waitForSource(res.source_id);
  s.stop();

  if (done.status === 'error') die(done.error ?? 'crawl failed');
  console.log(
    c.green(`crawled ${done.n_documents} pages`) +
      c.dim(` · ${done.n_chunks} chunks · ${done.id}`),
  );
}

async function cmdAsk(args: string[]) {
  const question = args.filter((x) => !x.startsWith('--')).join(' ');
  if (!question) die('usage: tamil ask "your question" [--mode auto|knowledge|web|off]');

  const a = tamil();
  await requireUp(a);

  const mode = (flag(args, '--mode') ?? 'auto') as any;
  const json = args.includes('--json');

  if (json) {
    const res = await a.chat(question, { mode });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  let spin: { stop: () => void } | null = spinner('thinking…');
  let citations: any[] = [];
  let printedAny = false;

  for await (const ev of a.chatStream(question, { mode })) {
    if (ev.type === 'tool' && ev.status === 'running') {
      spin?.stop();
      spin = spinner(
        ev.name === 'search_web'
          ? `searching the web: ${ev.args?.query ?? ''}`
          : `searching your knowledge base: ${ev.args?.query ?? ''}`,
      );
    } else if (ev.type === 'delta') {
      if (spin) {
        spin.stop();
        spin = null;
      }
      process.stdout.write(ev.text);
      printedAny = true;
    } else if (ev.type === 'verifying') {
      if (printedAny) process.stdout.write('\n');
      if (!spin) spin = spinner('checking the answer against its sources…');
    } else if (ev.type === 'verification' && ev.verification) {
      spin?.stop();
      spin = null;
      const v = ev.verification;
      if (v.problems.length) {
        console.log(
          '\n' +
            c.yellow(
              `⚠ ${v.problems.length} of ${v.checked} cited claims not fully supported:`,
            ),
        );
        for (const p of v.problems) {
          console.log(c.yellow(`  [${p.verdict}] ${p.claim}`));
          if (p.reason) console.log(c.dim(`    ${p.reason}`));
        }
      } else if (v.checked) {
        console.log('\n' + c.green(`✓ all ${v.checked} cited claims verified`));
      }
    } else if (ev.type === 'done') {
      citations = ev.citations ?? [];
    } else if (ev.type === 'error') {
      spin?.stop();
      die(ev.message);
    }
  }
  spin?.stop();

  if (printedAny) console.log();
  if (citations.length) {
    console.log(c.dim('\nSources'));
    for (const cite of citations) {
      console.log(c.dim(`  [${cite.n}] ${cite.title}${cite.uri ? ` — ${cite.uri}` : ''}`));
    }
  }
}

async function cmdSearch(args: string[]) {
  const query = args.filter((x) => !x.startsWith('--')).join(' ');
  if (!query) die('usage: tamil search "query" [--top-k N] [--json]');
  const a = tamil();
  await requireUp(a);

  const results = await a.search(query, {
    topK: Number(flag(args, '--top-k') ?? 8),
  });

  if (args.includes('--json')) {
    console.log(JSON.stringify(results, null, 2));
    return;
  }
  if (!results.length) {
    console.log(c.yellow('no matches'));
    return;
  }
  for (const r of results) {
    console.log(
      `${c.bold(r.title ?? 'untitled')} ${c.dim(`(${r.score})`)}` +
        (r.uri ? c.dim(`\n  ${r.uri}`) : ''),
    );
    console.log(`  ${r.content.replace(/\s+/g, ' ').slice(0, 220)}…\n`);
  }
}

async function cmdSources() {
  const a = tamil();
  await requireUp(a);
  const sources = await a.sources();
  if (!sources.length) {
    console.log(c.dim('nothing indexed yet — try: tamil index'));
    return;
  }
  for (const s of sources) {
    const status =
      s.status === 'ready'
        ? c.green('ready')
        : s.status === 'error'
          ? c.red('error')
          : c.yellow(s.status);
    console.log(
      `${status}  ${c.bold(s.title)} ${c.dim(
        `${s.kind} · ${s.n_documents} docs · ${s.n_chunks} chunks`,
      )}`,
    );
    console.log(c.dim(`       ${s.id}`));
    if (s.error) console.log(c.red(`       ${s.error}`));
  }
}

async function cmdRm(args: string[]) {
  const id = args[0];
  if (!id) die('usage: tamil rm <source-id>');
  const a = tamil();
  await requireUp(a);
  await a.deleteSource(id);
  console.log(c.green(`deleted ${id}`));
}

async function cmdRepl() {
  const a = tamil();
  await requireUp(a);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let conversationId: string | undefined;

  console.log(c.dim('தமிழ் — ctrl-c to exit\n'));
  const loop = () =>
    rl.question(c.cyan('› '), async (line) => {
      const q = line.trim();
      if (!q) return loop();
      try {
        for await (const ev of a.chatStream(q, { conversationId })) {
          if (ev.type === 'meta') conversationId = ev.conversationId;
          else if (ev.type === 'delta') process.stdout.write(ev.text);
          else if (ev.type === 'error') console.error(c.red(ev.message));
        }
        console.log('\n');
      } catch (err: any) {
        console.error(c.red(err.message));
      }
      loop();
    });
  loop();
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function usage() {
  console.log(`${c.bold('தமிழ்')} — local RAG search over your documents, code and the web

${c.bold('Usage')}
  tamil up                        start the stack
  tamil down                      stop the stack
  tamil status                    show what's running and indexed

  tamil index [dir]               index a folder (default: current directory)
                                    --name <n>  --max-files <n>  --source <id>
  tamil crawl <url>               crawl a website
                                    --max-pages <n>  --max-depth <n>
  tamil sources                   list indexed sources
  tamil rm <source-id>            delete a source and its chunks

  tamil ask "question"            ask a question, streamed, with citations
                                    --mode auto|knowledge|web|off  --json
  tamil search "query"            raw retrieval, no LLM
                                    --top-k <n>  --json
  tamil repl                      interactive chat session

${c.bold('Environment')}
  TAMIL_URL                       default http://localhost:3002
`);
}

async function main() {
  const [, , cmd, ...args] = process.argv;
  try {
    switch (cmd) {
      case 'up': return await cmdUp();
      case 'down': return await cmdDown();
      case 'status': return await cmdStatus();
      case 'index': return await cmdIndex(args);
      case 'crawl': return await cmdCrawl(args);
      case 'ask': return await cmdAsk(args);
      case 'search': return await cmdSearch(args);
      case 'sources': return await cmdSources();
      case 'rm': return await cmdRm(args);
      case 'repl': return await cmdRepl();
      case 'help': case '--help': case '-h': case undefined: return usage();
      default:
        die(`unknown command "${cmd}" — try: tamil help`);
    }
  } catch (err: any) {
    if (err instanceof TamilError) die(err.message);
    throw err;
  }
}

main();
