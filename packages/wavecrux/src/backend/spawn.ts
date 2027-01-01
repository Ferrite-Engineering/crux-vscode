/**
 * Finding and starting the backend: the open-core `wavecrux` CLI bundle that
 * the linux-x64 platform package carries under `bin/linux-x64/`.
 *
 * Only that package carries it (`tool/build-wavecrux-backend.mjs` stages it):
 * linux-x64 is what VS Code installs on a Remote SSH, WSL or dev-container
 * host, which is where a dump too large to send lives. Every other install
 * gets the universal package, finds no binary here, and keeps the byte path.
 *
 * No `vscode` import: the extension passes its own install directory.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BackendExit, BackendProcess } from './relay';

/** The bundle's place inside the extension: `bin/wavecrux` and the `lib/` it loads from. */
export const BACKEND_BUNDLE_DIRECTORY = ['bin', 'linux-x64'] as const;

/** The executable inside the bundle. */
export const BACKEND_EXECUTABLE = ['bin', 'wavecrux'] as const;

/** The arguments that start the protocol on stdio. */
export const BACKEND_ARGUMENTS: readonly string[] = ['serve', '--stdio'];

/** What [findBackend] may consult; every field defaults to the real thing. */
export interface BackendEnvironment {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly isFile?: (file: string) => boolean;
}

/** Where the backend is, or why there is none. */
export type BackendLocation =
  | { readonly available: true; readonly executable: string }
  | { readonly available: false; readonly reason: 'platform' | 'not_packaged' };

/**
 * The backend executable under [extensionPath], when this install carries one
 * and can run it.
 */
export function findBackend(extensionPath: string, env: BackendEnvironment = {}): BackendLocation {
  const platform = env.platform ?? process.platform;
  const arch = env.arch ?? process.arch;
  if (platform !== 'linux' || arch !== 'x64') return { available: false, reason: 'platform' };
  const executable = path.join(extensionPath, ...BACKEND_BUNDLE_DIRECTORY, ...BACKEND_EXECUTABLE);
  const isFile = env.isFile ?? defaultIsFile;
  if (!isFile(executable)) return { available: false, reason: 'not_packaged' };
  return { available: true, executable };
}

/**
 * Start `<executable> serve --stdio` with no shell: the arguments are fixed
 * and no path is ever on the command line (the file's path travels in the
 * protocol's `open` frame).
 *
 * A package whose zip extraction dropped the executable bit gets it back
 * first; the file is the extension's own.
 */
export function startBackend(executable: string): BackendProcess {
  ensureExecutable(executable);
  const child = spawn(executable, [...BACKEND_ARGUMENTS], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let exited = false;
  const exitListeners: ((exit: BackendExit) => void)[] = [];
  const exit = (how: BackendExit): void => {
    if (exited) return;
    exited = true;
    for (const listener of exitListeners) listener(how);
  };
  // Data, not words: the relay words it for the log, the extension for the user.
  child.on('error', (error) => exit({ kind: 'error', message: error.message }));
  child.on('exit', (code, signal) =>
    exit(signal !== null ? { kind: 'signal', signal } : { kind: 'exit', code: code ?? 0 }),
  );
  // A write after the process died raises EPIPE on stdin; the exit listener
  // already says what happened.
  child.stdin.on('error', () => undefined);
  return {
    write: (bytes) => {
      if (!exited && child.stdin.writable) child.stdin.write(bytes);
    },
    onStdout: (listener) => {
      child.stdout.on('data', (chunk: Buffer) => listener(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.length)));
    },
    onStderr: (listener) => {
      child.stderr.on('data', (chunk: Buffer) => listener(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.length)));
    },
    onExit: (listener) => {
      exitListeners.push(listener);
    },
    kill: () => {
      if (exited) return;
      // End of input is the protocol's own "stop"; the signal covers a
      // process that is stuck in a read.
      child.stdin.end();
      child.kill('SIGTERM');
    },
  };
}

function ensureExecutable(file: string): void {
  try {
    const mode = fs.statSync(file).mode;
    if ((mode & 0o111) === 0) fs.chmodSync(file, mode | 0o755);
  } catch {
    // The spawn reports what is wrong.
  }
}

function defaultIsFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
