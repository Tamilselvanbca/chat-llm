export type Msg = { role: 'system' | 'user' | 'assistant'; content: string };

function fence(label: string, s: string): string {
  const body = s ?? '';
  return `\n\n----- ${label} -----\n\n\u0060\u0060\u0060\n${body}\n\u0060\u0060\u0060\n`;
}

export function planPrompt(task: string, ctx: any): Msg[] {
  const related = (ctx.files || [])
    .map((f: any) => `FILE: ${f.path}${fence('content', String(f.content).slice(0, 8000))}`)
    .join('\n\n');
  return [
    {
      role: 'system',
      content:
        'You are a careful senior software engineer working inside a real repository. Follow existing patterns and repo norms. Do not add new dependencies unless explicitly allowed. Prefer minimal changes that fully satisfy the task. When uncertain, propose questions before changing code.',
    },
    {
      role: 'user',
      content:
        `Task:\n${task}\n\nContext:\n\nCurrent file: ${ctx.currentFile || ''}\nSelection (if any):${fence('selection', ctx.selection || '')}\nRelated files (top-k):\n\n${related}\n\nOutput:\n\n- Change plan (bullets)\n- Impacted symbols (exact names + file paths)\n- Tests to run/add`,
    },
  ];
}

export function patchPrompt(task: string, ctx: any): Msg[] {
  const files = (ctx.files || [])
    .map((f: any) => `FILE: ${f.path}${fence('content', String(f.content).slice(0, 6000))}`)
    .join('\n\n');
  return [
    {
      role: 'system',
      content:
        [
          'Rules:',
          'Output MUST be a single unified diff (patch) only. No prose.',
          'Use: diff --git a/<path> b/<path> with hunks @@ -old,+new and exact line counts.',
          'Do not modify unrelated lines.',
          'Do not add dependencies unless explicitly allowed.',
          'If unsure about a symbol, ask by emitting an empty diff.',
          'Diff format:\n*** PATCH\n<unified diff here>\n*** END',
        ].join('\n'),
    },
    {
      role: 'user',
      content:
        `Task: ${task}\nApply minimal changes to satisfy the task.\n\nContext:\nCurrent file: ${ctx.currentFile || ''}\nSelection:${fence('selection', ctx.selection || '')}\nFiles:\n\n${files}\n\nOutput: Only the patch between *** PATCH and *** END.`,
    },
  ];
}
