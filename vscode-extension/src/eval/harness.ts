import * as fs from 'fs';
import * as path from 'path';
import { patchPrompt, planPrompt } from '../agent/prompts';
import { callLLM } from '../agent/llm';
import { applyUnifiedDiff } from '../agent/patch';
import { runTests } from '../tools/testRunner';

export type Task = { id: string; task: string; contextFiles: string[] };

export async function runEvalSuite() {
  const tasksDir = path.join(__dirname, 'tasks');
  const suitePath = path.join(tasksDir, 'suite.json');
  if (!fs.existsSync(suitePath)) {
    console.log('No eval tasks found at ' + suitePath);
    return;
  }
  const tasks: Task[] = JSON.parse(fs.readFileSync(suitePath, 'utf8'));
  let pass = 0;

  for (const t of tasks) {
    const files = t.contextFiles.map((p) => ({ path: p, content: fs.readFileSync(p, 'utf8') }));
    const ctx = { currentFile: t.contextFiles[0], selection: '', files };
    // optional: ask for plan (not scored), useful for debugging prompt quality
    void planPrompt;

    const prompt = patchPrompt(t.task, ctx);
    const diff = await callLLM(prompt, { mode: 'patchOnly' });
    const applied = await applyUnifiedDiff(diff);
    if (!('ok' in applied) || !applied.ok) continue;
    const tests = await runTests(getCfg('tamilCoder.testCommand'));
    if (tests.ok) pass++;
  }
  console.log(`Accuracy: ${((pass / tasks.length) * 100).toFixed(1)}%`);
}

function getCfg<T = any>(key: string): T {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const vscode = require('vscode');
  return vscode.workspace.getConfiguration().get(key) as T;
}
