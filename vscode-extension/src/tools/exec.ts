import { spawn } from 'child_process';

export function runCmd(cmd: string, opts: { cwd?: string } = {}) {
  return new Promise<{ ok: boolean; stdout: string; stderr: string; code: number }>((res) => {
    const shell = process.platform === 'win32';
    const p = spawn(cmd, { cwd: opts.cwd, shell });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d.toString()));
    p.stderr.on('data', (d) => (err += d.toString()));
    p.on('close', (code) => res({ ok: (code ?? 1) === 0, stdout: out, stderr: err, code: code ?? -1 }));
  });
}
