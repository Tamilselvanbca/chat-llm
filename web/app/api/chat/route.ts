import { NextRequest } from 'next/server';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';

import { createChat, CODE_DEPLOYMENT, DEPLOYMENT, quickComplete } from '@/lib/llm';
import { TOOLS, runTool, type Citation } from '@/lib/tools';
import { verifyGrounding } from '@/lib/verify';
import { renderContext } from '@/lib/context';
import {
  WORKSPACE_TOOLS,
  WORKSPACE_TOOL_NAMES,
  runWorkspaceTool,
  type FileAccess,
} from '@/lib/workspaceTools';
import { addUsage, emptyUsage, estimateCost, loadRates } from '@/lib/usage';
import {
  buildUserMessage,
  describeAttachments,
  type Attachment,
} from '@/lib/attachments';
import { query, queryOne } from '@/lib/db';
import { requestBrowserWorkspace } from '@/lib/browserWorkspaceRequests';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Reading a project takes several passes: list, read, grep, then answer. Too
// low a ceiling truncates the investigation mid-way. Coding in a workspace
// needs far more — read, edit, check the errors, fix, run the tests — and
// cutting that loop short leaves a half-finished change behind.
const MAX_TOOL_ROUNDS = 8;
const MAX_WORKSPACE_ROUNDS = Number(process.env.AGENT_MAX_ROUNDS ?? '') || 30;

type Effort = 'minimal' | 'low' | 'medium' | 'high';
const effort = (v: string | undefined): Effort | undefined =>
  v && ['minimal', 'low', 'medium', 'high'].includes(v) ? (v as Effort) : undefined;
// How hard a reasoning model (GPT-5) thinks per step. Coding turns default to
// high: a wrong edit costs the user far more than the extra seconds.
const CHAT_EFFORT = effort(process.env.LLM_REASONING_EFFORT);
const CODE_EFFORT = effort(process.env.CODE_REASONING_EFFORT) ?? 'high';
const VERIFY = process.env.VERIFY_GROUNDING !== 'false';
const HISTORY_LIMIT = 20;

type Mode = 'auto' | 'knowledge' | 'web' | 'off';

function isProjectPdfRequest(message: string): boolean {
  return (
    /\b(?:pdf|portable document format)\b/i.test(message) &&
    /\b(?:generate|create|make|build|export|prepare|produce|need|want|give)\b/i.test(
      message,
    )
  );
}

function systemPrompt(
  mode: Mode,
  hasKnowledge: boolean,
  hasEditorContext = false,
  hasWorkspace = false,
  browserWorkspace = false,
  projectPdfRequest = false,
): string {
  const today = new Date().toISOString().slice(0, 10);
  const base = `You are Tamil, a research assistant with retrieval tools. Today is ${today}.

## How to answer
- Lead with the answer. No preamble, no restating the question.
- Match length to the question: one line for a simple fact, structured detail for a real question. Never pad.
- Use markdown — headings, lists and tables where they genuinely help, prose where they don't.
- Reply in the language the user wrote their message in. Your name and this product's branding are not a signal about that — an English question gets an English answer even though the app is called தமிழ். Switch only when the user switches.

## Citations — non-negotiable
Every sentence containing a fact you got from a tool result MUST end with its
source marker before the full stop. This applies to one-line answers exactly as
much as to long ones.

  Right: The Enterprise plan costs $4,800 per seat per year [1].
  Right: It requires 25 seats minimum [1], and discounts start at 200 [1][3].
  Wrong: The Enterprise plan costs $4,800 per seat per year.

- Use only numbers that appeared in tool results you actually received. Never invent one.
- If the tools found nothing, say so plainly and answer from your own knowledge, flagged as unsourced. Never fabricate a source, quote, figure or URL.
- That flag is for factual claims about the world. Code you write, and explanations of code, never carry an "unsourced" label.
- When sources disagree, say so and cite both.

## Using the tools
- Search before answering anything factual, specific, recent, or about the user's own material.
- Prefer several narrow searches over one broad one; different phrasings surface different passages.
- Don't search for things you plainly know (definitions, arithmetic, code syntax) or for chit-chat.
- After searching, if the results don't answer the question, say that rather than stretching them to fit.`;

  const modeNote: Record<Mode, string> = {
    auto: hasKnowledge
      ? '\n\nBoth the knowledge base and the live web are available. Check the knowledge base first for anything that could be in the user\'s own documents.'
      : '\n\nThe knowledge base is currently empty, so rely on web search and your own knowledge. If the user seems to expect their documents to be searched, tell them nothing has been indexed yet.',
    knowledge:
      '\n\nKnowledge-base mode: use ONLY search_knowledge. If it has no answer, say so — do not fall back to the web.',
    web: '\n\nWeb mode: use ONLY search_web and fetch_url, and search before answering even when you think you already know — your training data is stale and the user chose this mode precisely to get current, citable sources. Prefer recent, primary sources.',
    off: '\n\nTools are disabled for this turn. Answer from your own knowledge and be explicit about uncertainty.',
  };

  const editorNote = hasEditorContext
    ? `

## Working in the editor
The user has sent their live editor state — the file they are looking at, what
they selected, and any errors the editor is reporting. That is ground truth for
the current state of their code; the index may be older.

- Answer about the code in front of them directly. It needs no citation marker; only tool results do.
- Reason about the actual code shown. Quote the specific line or symbol you mean, name it, and say what it does — never describe it in generalities.
- Search the knowledge base when the question reaches past the attached files: callers, related modules, prior decisions, project conventions.
- If the attached code contradicts what you retrieved, trust the attached code and say so.`
    : '';

  // Emitted whenever the client can apply edits — which is true if it sent
  // editor state OR offered file access. Keeping this with the editor block
  // alone meant a workspace-only request got no format rule, and the model put
  // the path on the line above the fence, where nothing could act on it.
  const editsNote =
    hasEditorContext || hasWorkspace
      ? `

## Making code changes
When you have write_file, USE IT. A task like "add X", "fix Y" or "rename Z" is
not finished by printing code — finish it by writing the files, then say what you
changed. The user reviews a diff and approves each write, so proposing instead of
writing does not make it safer, it just makes them do the typing.

- **Use edit_file to change an existing file.** It sends only the snippet that changes. write_file re-sends the entire file, which is slow, expensive, and on a large file can be cut off mid-argument so nothing happens at all.
- write_file is for new files, or small ones you are replacing wholesale.
- Read a file before editing it, and copy old_text out of it verbatim — indentation included. Include a line of surrounding context so the snippet matches exactly once.
- Several changes in one file are several edit_file calls, each with its own unique snippet.
- After writing, run the project's own check if it has one (tests, typecheck, build) and fix what breaks.
- If the user declines a write, stop and ask — do not rewrite the same thing a different way.
- Only fall back to a path-tagged code block when write_file is unavailable.

## Proposing code changes (when you cannot write)
Every code block that is a real change to a file MUST carry that file's path in
the fence info string. That is what turns it into a one-click apply:

  \`\`\`js path=src/planner.js
  // the COMPLETE new contents of src/planner.js
  \`\`\`

- \`path=\` goes ON the fence line, after the language. Never on a line above it, never as a heading — a path written anywhere else cannot be applied and the user has to copy code by hand.
- The block holds the WHOLE file after your change. Not a diff, not an excerpt, not "// ... rest unchanged" — it is written to disk verbatim, so anything you omit is deleted.
- Never tag a file you have not read in full this turn.
- Use the exact relative path from the workspace root, as read_file/list_files report it.
- Changing several files means several tagged blocks, one per file.
- For illustration rather than an edit, omit \`path=\`. A tagged block is a real write.
- Make the smallest change that solves the problem; keep the file's existing style, imports and indentation.`
      : '';

  const workspaceNote = hasWorkspace
    ? `

## Working in this project
You are attached to the project the user has open, working as a senior software
engineer. read_file, list_files and grep_workspace read it; edit_file and
write_file propose changes for explicit review before they are applied. ${
    browserWorkspace
      ? 'This browser workspace does not provide shell commands or editor diagnostics. Sensitive environment and credential files are intentionally unavailable.'
      : 'get_diagnostics reads editor diagnostics and run_command executes approved commands.'
  } These are the project itself, not retrieved fragments, so they need no citation.
Indexing is optional for project work; it is only needed for semantic retrieval.
For project-specific requests, inspect the connected files with list_files,
grep_workspace and read_file before answering. Do not ask the user to index first
or substitute web examples for the project's actual code. Use web search only
when the user explicitly asks for external or current information.

### Coding accuracy comes first
A wrong change costs the user far more than a slow one. Work in this order:

1. **Understand before changing.** Read every file involved in full, grep for the
   callers and usages of anything you touch, and look at how the project already
   solves similar problems — its helpers, patterns and the libraries in its
   manifest. Never guess an API, import path, config key or function signature:
   find it in the workspace, and if it is not there, say so.
2. **Plan, then make the smallest correct change.** For work spanning several
   files, decide the full set of edits before the first one. Match the file's
   existing style, naming and error handling. Don't refactor what you weren't
   asked to.
3. **Verify.** Every edit result reports the errors the editor sees in that file
   afterwards — fix any you introduced before going on. After a multi-file
   change, call get_diagnostics. Then run the project's own typecheck, lint or
   test script when it has one, and fix what fails.
4. **Report honestly.** Say what changed, file by file. Never claim something
   works that you have not observed working; if a check could not run (no tests,
   a declined command), name exactly what is unverified.

When asked to analyse, review or find bugs: read the real code, report each
finding with file:line, the concrete input or state that triggers it and what
goes wrong, most severe first. Skip style nits unless asked. Line numbers in
read_file output are for reference only.

- "This project" always means the workspace these tools reach. Never answer about a different codebase.
- Investigate before you answer. For "how do I run this?" read package.json, the README, the Dockerfile. For "fix this bug" read the whole file first, then grep for its callers.

### Doing, not just explaining
When the user says "run this project", "install it", "run the tests" or "build
it", they want it done. Find the right command in the project's own manifest and
run it — do not paste a list of steps and stop.

- Work in order: read package.json (or the equivalent) → run the install step if dependencies are missing → run the start/test script the project actually defines.
- One command per call, then read its output before the next. If it fails, read the error, fix the cause, and try again.
- Never invent a command. Use the scripts the project defines; if there is no obvious one, say so and ask.
- A dev server stays running; report that it started and on which port, rather than waiting for it to exit.
- Follow the command runner's approval policy. If approval is declined, stop and explain — do not retry through a different command. Combine dependent, low-risk steps into one transparent command when reliable; never use chaining to conceal destructive or unrelated actions.
- NEVER edit a file you have not read in full this turn. Proposing a whole-file replacement from a fragment silently deletes the parts you did not see.
- Before changing a function signature, grep for its usages and update them too, or say which ones you left.
- Prefer reading two or three specific files over one broad search. You can call these repeatedly.
- If a file you expected is missing, say so — do not assume a conventional layout.`
    : '';

  const projectPdfNote = projectPdfRequest
    ? hasWorkspace
      ? `\n\n## Project-only PDF generation
The user wants a PDF about a flow in the connected project. Treat the connected
workspace as the sole source of truth. Do not use web search, knowledge-base
results, W3Schools, generic samples, or external screenshots/assets.

Before drafting, inspect the file inventory and read the files that implement
the requested flow. Trace its actual screens/components, routes, data and API
behavior, and look for the project's existing PDF/export mechanism and assets.
Use only details verified in those files; ignore generic or external examples
from earlier conversation turns. If screenshots are needed, use only screens or
assets from this project. If the flow is ambiguous, ask which flow after
examining the project rather than guessing.

Generate the PDF in the project using its existing tooling and conventions. In
VS Code, use run_command for project-appropriate commands, follow the user's
command-approval policy, and verify the resulting file. Avoid unnecessary
approval pauses by using one clear command for related safe steps when possible.
In a browser workspace, shell commands are not
available; do not claim a PDF was created if the workspace cannot create one.
If the project has no usable PDF-generation path, explain that limitation and
offer a project-grounded, PDF-ready document instead. Never fabricate screens,
behavior, screenshots, or details.`
      : `\n\n## Project-only PDF request
The user wants a PDF based on a project flow, but no project workspace is
connected. Do not search the web, use W3Schools, or invent project details.
Ask the user to connect the project folder before analyzing or generating it.`
    : '';

  return (
    base +
    (projectPdfRequest ? '' : modeNote[mode]) +
    editorNote +
    workspaceNote +
    editsNote +
    projectPdfNote
  );
}

function toolsFor(
  mode: Mode,
  workspace: boolean,
  browserWorkspace = false,
  projectPdfRequest = false,
): ChatCompletionTool[] | undefined {
  const extra = workspace
    ? WORKSPACE_TOOLS.filter(
        (tool) =>
          !browserWorkspace ||
          !['run_command', 'get_diagnostics'].includes(tool.function.name),
      )
    : [];
  if (projectPdfRequest) return extra.length ? extra : undefined;
  const base = baseToolsFor(mode);
  if (!base) return extra.length ? extra : undefined;
  return [...base, ...extra];
}

function baseToolsFor(mode: Mode): ChatCompletionTool[] | undefined {
  if (mode === 'off') return undefined;
  if (mode === 'knowledge') return TOOLS.filter((t) => t.function.name === 'search_knowledge');
  if (mode === 'web') return TOOLS.filter((t) => t.function.name !== 'search_knowledge');
  return TOOLS;
}

export async function POST(req: NextRequest) {
  const started = Date.now();

  let body: any;
  try {
    body = await req.json();
  } catch {
    return new Response('invalid JSON body', { status: 400 });
  }

  const message: string = (body.message ?? '').toString().trim();
  const mode: Mode = (body.mode ?? 'auto') as Mode;
  const sourceIds: string[] | undefined = body.sourceIds;
  // Present when the VS Code extension can serve its workspace to the model.
  const fileAccess: FileAccess | undefined = body.fileAccess;
  const browserWorkspaceId =
    typeof body.browserWorkspaceId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      body.browserWorkspaceId,
    )
      ? body.browserWorkspaceId
      : undefined;
  /** Images and documents sent with this question only — never indexed. */
  const attachments: Attachment[] | undefined = body.attachments;
  let conversationId: string | undefined = body.conversationId;

  if (!message) return new Response('message is required', { status: 400 });
  const projectPdfRequest = isProjectPdfRequest(message);

  // ── Persist the user turn before streaming, so a dropped connection
  //    doesn't lose it.
  let isNewConversation = false;
  if (!conversationId) {
    const row = await queryOne<{ id: string }>(
      'INSERT INTO conversations (title) VALUES ($1) RETURNING id',
      [message.slice(0, 60)],
    );
    conversationId = row!.id;
    isNewConversation = true;
  }

  // Record what was attached on the stored turn, so a reopened conversation
  // still shows that the question came with a screenshot or a PDF.
  const attachNote = describeAttachments(attachments);
  await query(
    'INSERT INTO messages (conversation_id, role, content) VALUES ($1, $2, $3)',
    [
      conversationId,
      'user',
      attachNote ? `${message}\n\n[attached: ${attachNote}]` : message,
    ],
  );

  const history = await query<{ role: string; content: string }>(
    `SELECT role, content FROM messages
     WHERE conversation_id = $1 AND role IN ('user','assistant') AND content <> ''
     ORDER BY created_at DESC LIMIT $2`,
    [conversationId, HISTORY_LIMIT],
  );
  history.reverse();

  const chunkCount = await queryOne<{ n: string }>('SELECT count(*) AS n FROM chunks');
  const hasKnowledge = Number(chunkCount?.n ?? 0) > 0;

  // `history` ends with the turn we just stored, so the editor context is
  // spliced in just before it — present for this answer, absent from the
  // stored conversation, so a long chat never carries stale file copies.
  const prior = history.slice(0, -1);
  const contextBlock = body.context ? renderContext(body.context) : null;
  const hasWorkspace = !!fileAccess || !!browserWorkspaceId;
  const codeTurn = hasWorkspace || !!contextBlock || projectPdfRequest;
  const turnDeployment = codeTurn ? CODE_DEPLOYMENT : DEPLOYMENT;

  const messages: ChatCompletionMessageParam[] = [
    {
      role: 'system',
      content: systemPrompt(
        mode,
        hasKnowledge,
        !!contextBlock,
        hasWorkspace,
        !!browserWorkspaceId,
        projectPdfRequest,
      ),
    },
    ...prior.map(
      (h) =>
        ({
          role: h.role as 'user' | 'assistant',
          content: h.content,
        }) as ChatCompletionMessageParam,
    ),
    ...(contextBlock
      ? [{ role: 'user' as const, content: contextBlock }]
      : []),
    buildUserMessage(message, attachments),
  ];

  const encoder = new TextEncoder();
  const allCitations: Citation[] = [];
  const steps: any[] = [];
  /** Full passage text per citation number — the evidence a grounding check needs. */
  const evidence: Record<number, string> = {};
  /** Every model call this turn, summed — one answer is many calls. */
  const usage = emptyUsage();
  let citationCounter = 0;
  const nextCitationNumber = () => ++citationCounter;

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const send = (obj: unknown) => {
        if (closed) return;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      };

      let answer = '';
      let ttft: number | null = null;
      let projectInventoryAttempted = false;
      let projectInventorySucceeded = false;
      let projectFileReadSucceeded = false;
      let projectFileReadAttempts = 0;

      try {
        send({ type: 'meta', conversationId, isNewConversation });

        const maxRounds = hasWorkspace ? MAX_WORKSPACE_ROUNDS : MAX_TOOL_ROUNDS;
        for (let round = 0; round <= maxRounds; round++) {
          const lastRound = round === maxRounds;

          // In an explicit retrieval mode the user has already decided that
          // this answer must be grounded, so the first search is compulsory —
          // left to itself the model will happily answer from stale memory.
          const requiredProjectTool =
            projectPdfRequest && hasWorkspace
              ? !projectInventoryAttempted
                ? 'list_files'
                : projectInventorySucceeded &&
                    !projectFileReadSucceeded &&
                    projectFileReadAttempts < 3
                  ? 'read_file'
                  : undefined
              : undefined;
          const forced =
            requiredProjectTool
              ? ({
                  type: 'function',
                  function: { name: requiredProjectTool },
                } as const)
              : round === 0 &&
                  !projectPdfRequest &&
                  (mode === 'web' || mode === 'knowledge')
                ? ({
                  type: 'function',
                  function: {
                    name: mode === 'web' ? 'search_web' : 'search_knowledge',
                  },
                } as const)
              : undefined;

          const completion = await createChat({
            deployment: turnDeployment,
            messages,
            tools: lastRound
              ? undefined
              : toolsFor(
                  mode,
                  hasWorkspace,
                  !!browserWorkspaceId,
                  projectPdfRequest,
                ),
            toolChoice:
              lastRound ||
              (mode === 'off' && !projectPdfRequest) ||
              (projectPdfRequest && !hasWorkspace)
                ? undefined
                : (forced ?? 'auto'),
            // Low temperature: this is a retrieval assistant, not a writer.
            // Deployments that reject sampling params drop them automatically.
            temperature: 0.2,
            topP: 0.95,
            reasoningEffort:
              codeTurn && turnDeployment !== DEPLOYMENT
                ? undefined
                : codeTurn
                  ? CODE_EFFORT
                  : CHAT_EFFORT,
            // Tool arguments count against this. A whole-file write on a big
            // file used to exhaust it mid-JSON and silently do nothing.
            maxTokens: 16000,
            stream: true,
          });

          // Accumulate the assistant turn: text deltas stream straight through,
          // tool-call deltas arrive fragmented and must be stitched by index.
          let textBuf = '';
          const toolAcc: Record<
            number,
            { id: string; name: string; args: string }
          > = {};
          // finish_reason is recorded for debugging only; see the note below.
          let finish: string | null = null;

          for await (const part of completion) {
            // The usage block arrives in its own final chunk, which carries no
            // choices — so it must be read before the choices guard below.
            if (part.usage) addUsage(usage, turnDeployment, part.usage);

            const choice = part.choices?.[0];
            if (!choice) continue;

            const delta = choice.delta as any;

            if (delta?.content) {
              if (ttft === null) {
                ttft = Date.now() - started;
                send({ type: 'ttft', ms: ttft });
              }
              textBuf += delta.content;
              answer += delta.content;
              send({ type: 'delta', text: delta.content });
            }

            if (delta?.tool_calls) {
              for (const tc of delta.tool_calls) {
                const i = tc.index ?? 0;
                toolAcc[i] ??= { id: '', name: '', args: '' };
                if (tc.id) toolAcc[i].id = tc.id;
                if (tc.function?.name) toolAcc[i].name += tc.function.name;
                if (tc.function?.arguments) toolAcc[i].args += tc.function.arguments;
              }
            }

            if (choice.finish_reason) finish = choice.finish_reason;
          }

          const calls = Object.values(toolAcc).filter((c) => c.name);

          // Note: a *forced* tool_choice comes back with finish_reason "stop",
          // not "tool_calls" — so trust the accumulated calls, not the reason.
          if (calls.length === 0) break;

          messages.push({
            role: 'assistant',
            content: textBuf || null,
            tool_calls: calls.map((c) => ({
              id: c.id,
              type: 'function' as const,
              function: { name: c.name, arguments: c.args || '{}' },
            })),
          } as ChatCompletionMessageParam);

          // Run every tool call in this round concurrently — two searches
          // shouldn't cost twice the latency.
          const results = await Promise.all(
            calls.map(async (call) => {
              let args: any = {};
              let argsBroken = false;
              try {
                args = JSON.parse(call.args || '{}');
              } catch {
                // Usually the model hit its token ceiling mid-arguments, which
                // truncates the JSON. Swallowing it produced a tool call with
                // no path that silently did nothing; say so instead so the
                // model can retry with a smaller payload.
                argsBroken = true;
              }

              if (argsBroken) {
                const took = 0;
                const detail = 'arguments truncated';
                send({
                  type: 'tool',
                  name: call.name,
                  args: {},
                  status: 'done',
                  ms: took,
                  detail,
                  ok: false,
                });
                steps.push({
                  name: call.name,
                  args: {},
                  status: 'done' as const,
                  ms: took,
                  detail,
                  ok: false,
                });
                return {
                  call,
                  out: {
                    content:
                      `The arguments to ${call.name} were cut off before they were ` +
                      `complete, so nothing ran. Send a smaller payload — for an ` +
                      `existing file use edit_file with just the snippet that ` +
                      `changes, rather than write_file with the whole file.`,
                    citations: [],
                  },
                };
              }
              send({ type: 'tool', name: call.name, args, status: 'running' });
              const t0 = Date.now();

              // Workspace tools read the user's actual files; they produce no
              // citations because the code IS the source, not a retrieved
              // passage standing in for one.
              if (WORKSPACE_TOOL_NAMES.has(call.name) && hasWorkspace) {
                if (projectPdfRequest && call.name === 'list_files') {
                  projectInventoryAttempted = true;
                }
                if (projectPdfRequest && call.name === 'read_file') {
                  projectFileReadAttempts++;
                }
                const res = browserWorkspaceId
                  ? await requestBrowserWorkspace(
                      send,
                      browserWorkspaceId,
                      call.name,
                      args,
                    )
                  : await runWorkspaceTool(call.name, args, fileAccess!);
                if (projectPdfRequest && call.name === 'list_files' && res.ok) {
                  projectInventorySucceeded = true;
                }
                if (projectPdfRequest && call.name === 'read_file' && res.ok) {
                  projectFileReadSucceeded = true;
                }
                const took = Date.now() - t0;
                const step = {
                  name: call.name,
                  args,
                  status: 'done' as const,
                  ms: took,
                  detail: res.detail,
                  ok: res.ok,
                  path: res.path,
                };
                send({ type: 'tool', ...step });
                steps.push(step);
                return { call, out: { content: res.content, citations: [] } };
              }

              const out = await runTool(
                call.name,
                args,
                sourceIds,
                nextCitationNumber,
                evidence,
              );
              const took = Date.now() - t0;
              const n = out.citations.length;
              const step = {
                name: call.name,
                args,
                status: 'done' as const,
                ms: took,
                results: n,
                detail:
                  n === 0
                    ? 'nothing found'
                    : call.name === 'search_web'
                      ? `${n} result${n > 1 ? 's' : ''}`
                      : `${n} passage${n > 1 ? 's' : ''}`,
                ok: n > 0,
              };
              send({ type: 'tool', ...step });
              steps.push(step);
              return { call, out };
            }),
          );

          for (const { call, out } of results) {
            if (out.citations.length) {
              allCitations.push(...out.citations);
              send({ type: 'citations', citations: out.citations });
            }
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: out.content.slice(0, 60_000),
            } as ChatCompletionMessageParam);
          }
        }

        const totalMs = Date.now() - started;

        // Keep only citations the model actually referenced, so the footnote
        // list matches the markers in the text instead of listing every hit.
        //
        // When the model cites nothing, that is usually because it is telling
        // the user the sources don't answer the question. Falling back to "show
        // everything we retrieved" then contradicts the answer — a list of 30
        // sources under "I couldn't find this" reads as if it were supported.
        // No markers means no source list; the tool trace already discloses
        // what was searched.
        const used = new Set(
          [...answer.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])),
        );

        // Several chunks of one file arrive as separate citations; collapse
        // them so the reader sees sources, not chunk ids.
        const seen = new Set<string>();
        const cited = allCitations
          .filter((c) => used.has(c.n))
          .filter((c) => {
            const key = `${c.kind}:${c.uri ?? c.title}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });

        // Release the finished answer first. Verification is an assurance
        // layer, not a gate — making the user stare at a caret while we
        // fact-check would trade real latency for no extra correctness.
        send({
          type: 'done',
          totalMs,
          ttftMs: ttft,
          citations: cited,
          usage: { ...usage, cost: estimateCost(usage, loadRates()) },
        });

        // ── Grounding check ─────────────────────────────────────────────
        // Re-reads the answer against the passages it cited and flags claims
        // the sources do not actually support. Everything upstream (embedding,
        // fusion, reranking) happens before generation; nothing there can catch
        // a model that retrieved the right passage and then misread it.
        let verification = null;
        if (VERIFY && answer && Object.keys(evidence).length) {
          send({ type: 'verifying' });
          verification = await verifyGrounding(answer, evidence, {
            deployment: turnDeployment,
            question: message,
          });
          send({ type: 'verification', verification });
        }

        await query(
          `INSERT INTO messages
             (conversation_id, role, content, citations, steps, latency_ms,
              verification, tokens_in, tokens_out, tokens_reasoning, model,
              usage_detail)
           VALUES ($1, 'assistant', $2, $3::jsonb, $4::jsonb, $5, $6::jsonb,
                   $7, $8, $9, $10, $11::jsonb)`,
          [
            conversationId,
            answer,
            JSON.stringify(cited),
            JSON.stringify(steps),
            totalMs,
            verification ? JSON.stringify(verification) : null,
            usage.in,
            usage.out,
            usage.reasoning,
            turnDeployment,
            JSON.stringify(usage.byModel),
          ],
        );
        await query('UPDATE conversations SET updated_at = now() WHERE id = $1', [
          conversationId,
        ]);

        // Title the conversation from the real exchange, not just the first line.
        if (isNewConversation) {
          try {
            const title = await quickComplete(
              `User asked: ${message}\n\nAssistant answered: ${answer.slice(0, 500)}`,
              'Write a 2-5 word title for this conversation. Title case, no quotes, no trailing punctuation.',
              500,
            );
            if (title) {
              const clean = title.replace(/^["']|["']$/g, '').slice(0, 80);
              await query('UPDATE conversations SET title = $2 WHERE id = $1', [
                conversationId,
                clean,
              ]);
              send({ type: 'title', title: clean });
            }
          } catch {
            /* a missing title is cosmetic — never fail the turn over it */
          }
        }
      } catch (err: any) {
        console.error('[chat]', err);
        send({ type: 'error', message: err?.message ?? 'Something went wrong.' });
      } finally {
        closed = true;
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
