/**
 * Running Yosys and GHDL: `child_process.spawn` with an argument array, never
 * a shell, with a time limit and a cancel signal.
 *
 * The elaboration code talks to a [Spawner], so every path through it (a
 * failed run, a timeout, the QuickPick for an ambiguous top) runs in tests
 * against a fake; [nodeSpawner] is the real one.
 */
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';

/** One program to run. */
export interface SpawnRequest {
  readonly command: string;
  readonly args: readonly string[];
  /** The working folder: relative paths in the tool's messages are relative to it. */
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  /** When set, stdout goes to this file instead of being kept (GHDL's emitted Verilog). */
  readonly stdoutFile?: string;
}

/** How it ended. */
export type SpawnResult =
  | { readonly kind: 'exited'; readonly code: number | null; readonly stdout: string; readonly stderr: string }
  | { readonly kind: 'timeout'; readonly stderr: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'launch-failed'; readonly message: string };

/** Runs one program. */
export type Spawner = (request: SpawnRequest) => Promise<SpawnResult>;

/** The most of each stream kept in memory; the rest is dropped. */
export const MAX_CAPTURED_BYTES = 1024 * 1024;

function capture(): { push(chunk: Buffer): void; text(): string } {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    push(chunk) {
      if (size >= MAX_CAPTURED_BYTES) return;
      const room = MAX_CAPTURED_BYTES - size;
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
      chunks.push(kept);
      size += kept.length;
    },
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

/** The real [Spawner]. */
export const nodeSpawner: Spawner = (request) =>
  new Promise<SpawnResult>((resolve) => {
    if (request.signal.aborted) {
      resolve({ kind: 'cancelled' });
      return;
    }
    const out = request.stdoutFile !== undefined ? createWriteStream(request.stdoutFile) : undefined;
    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = capture();
    const stderr = capture();
    let ending: 'timeout' | 'cancelled' | undefined;
    let settled = false;
    const finish = (result: SpawnResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal.removeEventListener('abort', onAbort);
      if (out === undefined) resolve(result);
      else out.end(() => resolve(result));
    };
    const kill = (why: 'timeout' | 'cancelled'): void => {
      if (ending !== undefined) return;
      ending = why;
      child.kill('SIGTERM');
      // A process that ignores SIGTERM is killed outright.
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
    };
    const onAbort = (): void => kill('cancelled');
    const timer = setTimeout(() => kill('timeout'), request.timeoutMs);
    timer.unref();
    request.signal.addEventListener('abort', onAbort);
    // An output file that cannot be written ends the run; unhandled, the
    // stream's error would take the extension host down with it.
    out?.on('error', (error) => {
      child.kill('SIGKILL');
      settled = true;
      clearTimeout(timer);
      request.signal.removeEventListener('abort', onAbort);
      resolve({ kind: 'launch-failed', message: error.message });
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (out !== undefined) out.write(chunk);
      else stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', (error) => finish({ kind: 'launch-failed', message: error.message }));
    child.once('close', (code) => {
      if (ending === 'cancelled') finish({ kind: 'cancelled' });
      else if (ending === 'timeout') finish({ kind: 'timeout', stderr: stderr.text() });
      else finish({ kind: 'exited', code, stdout: stdout.text(), stderr: stderr.text() });
    });
  });
