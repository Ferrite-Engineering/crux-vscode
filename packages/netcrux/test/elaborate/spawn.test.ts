import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nodeSpawner } from '../../src/elaborate/spawn';

/** Real child processes: this Node binary, with an argument array and no shell. */
const NODE = process.execPath;

let dir = '';
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'netcrux-spawn-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function run(script: string, overrides: { timeoutMs?: number; signal?: AbortSignal; stdoutFile?: string } = {}) {
  return nodeSpawner({
    command: NODE,
    args: ['-e', script],
    cwd: dir,
    timeoutMs: overrides.timeoutMs ?? 20_000,
    signal: overrides.signal ?? new AbortController().signal,
    ...(overrides.stdoutFile !== undefined ? { stdoutFile: overrides.stdoutFile } : {}),
  });
}

describe('the real spawner', () => {
  it('returns the exit code and both streams', async () => {
    const result = await run('process.stdout.write("out"); process.stderr.write("x.v:1: ERROR: e\\n"); process.exit(3)');
    expect(result).toEqual({ kind: 'exited', code: 3, stdout: 'out', stderr: 'x.v:1: ERROR: e\n' });
  });

  it('runs in the working folder it is given', async () => {
    const result = await run('process.stdout.write(process.cwd())');
    expect(result.kind === 'exited' ? await realpathOf(result.stdout) : '').toBe(await realpathOf(dir));
  });

  it('passes an argument with shell characters as one argument, never to a shell', async () => {
    const result = await nodeSpawner({
      command: NODE,
      args: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '$(touch pwned); `x` | y'],
      cwd: dir,
      timeoutMs: 20_000,
      signal: new AbortController().signal,
    });
    expect(result.kind === 'exited' ? JSON.parse(result.stdout) : undefined).toEqual(['$(touch pwned); `x` | y']);
  });

  it('writes stdout to a file when asked', async () => {
    const file = path.join(dir, 'lowered.v');
    const result = await run('process.stdout.write("module m; endmodule\\n")', { stdoutFile: file });
    expect(result).toMatchObject({ kind: 'exited', code: 0, stdout: '' });
    expect(await readFile(file, 'utf8')).toBe('module m; endmodule\n');
  });

  it('kills a run past its time limit', async () => {
    const result = await run('setInterval(() => {}, 1000)', { timeoutMs: 300 });
    expect(result.kind).toBe('timeout');
  });

  it('kills a run when cancelled', async () => {
    const controller = new AbortController();
    const pending = run('setInterval(() => {}, 1000)', { signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    expect((await pending).kind).toBe('cancelled');
  });

  it('says when the program cannot be started', async () => {
    const result = await nodeSpawner({
      command: path.join(dir, 'no-such-yosys'),
      args: [],
      cwd: dir,
      timeoutMs: 5000,
      signal: new AbortController().signal,
    });
    expect(result.kind).toBe('launch-failed');
  });
});

async function realpathOf(fsPath: string): Promise<string> {
  const { realpath } = await import('node:fs/promises');
  return await realpath(fsPath);
}
