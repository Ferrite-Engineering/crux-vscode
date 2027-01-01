/**
 * The relay between one waveform panel's webview and the backend process
 * beside the file.
 *
 * The extension host runs `wavecrux serve --stdio` (the open core's headless
 * CLI) and this relay moves frames: stdout frames to the webview as
 * `{type: 'crux.backend', frame}` messages, the webview's frames to stdin.
 * Under Remote SSH the extension host, the process and the file are all on
 * the remote machine, so only these frames cross VS Code's connection to the
 * local webview; the dump's bytes never do.
 *
 * It parses one thing, the header of each frame the webview sends, because
 * the webview is not trusted with the process: an `open` of any path but the
 * file VS Code handed this editor is refused, `list` (a directory browser for
 * the desktop client) is refused, and a frame over the size limit or not
 * shaped like a frame is dropped. Refusals are answered in the protocol's
 * own error shape, so the client's request fails instead of hanging.
 *
 * [BackendRelay.ready] says whether the process started (its preamble
 * arrived); the editor waits for it before it tells the app to use the
 * backend. Once the connection has ended, every later frame from the webview
 * is answered with the `ended` message again, so a client that subscribed
 * after the first one still learns why.
 *
 * No `vscode` import: the process is an interface, so the rules are tested
 * against a fake process and, behind an opt-in, the real binary.
 */
import {
  BackendStdoutReader,
  MAX_FRAME_BYTES,
  frameHeader,
  headerOnlyPayload,
  lengthPrefixed,
} from './framer';

/** Message `type` of a relayed frame. Mirrors `kHostBridgeBackendFrameType`. */
export const BACKEND_FRAME_TYPE = 'crux.backend';

/** Bridge framing version. Mirrors `kHostBridgeProtocolVersion`. */
const BRIDGE_PROTOCOL = 1;

/** How many stderr lines the relay keeps to explain an exit. */
export const STDERR_TAIL_LINES = 20;

/**
 * How long a process has to print the preamble before the relay gives up on
 * it. Starting the CLI reads nothing of the dump (the file opens on the
 * client's `open`), so this covers a cold binary on a slow remote disk.
 */
export const BACKEND_START_TIMEOUT_MS = 15_000;

/** How the process ended, as data: an exit code, a signal, or a spawn error. */
export type BackendExit =
  | { readonly kind: 'exit'; readonly code: number }
  | { readonly kind: 'signal'; readonly signal: string }
  | { readonly kind: 'error'; readonly message: string };

/**
 * Why the connection ended, as data. The extension builds the user's
 * notification from whole localized sentences keyed on [kind]; the English
 * words (and the stderr tail) stay in the output channel and the `ended`
 * message's `detail`. `protocol` is the process printing something that is
 * not the protocol (a banner, another major, an oversized frame); `start` is
 * a process that never started (a spawn error, no preamble in time).
 */
export type BackendEndReason =
  | { readonly kind: 'exit'; readonly code: number }
  | { readonly kind: 'signal'; readonly signal: string }
  | { readonly kind: 'protocol' }
  | { readonly kind: 'start' };

/** What the relay needs from the backend process. */
export interface BackendProcess {
  write(bytes: Uint8Array): void;
  onStdout(listener: (chunk: Uint8Array) => void): void;
  onStderr(listener: (chunk: Uint8Array) => void): void;
  /** Once, when the process has exited or failed to start. */
  onExit(listener: (exit: BackendExit) => void): void;
  kill(): void;
}

/** A message posted to the webview. */
export type BackendMessage =
  | { readonly type: typeof BACKEND_FRAME_TYPE; readonly protocol: number; readonly frame: Uint8Array }
  | { readonly type: typeof BACKEND_FRAME_TYPE; readonly protocol: number; readonly ended: true; readonly detail: string };

export interface BackendRelayOptions {
  readonly process: BackendProcess;
  /** The only path an `open` may name: the file of the document this editor holds. */
  readonly allowedPath: string;
  /** `webview.postMessage`. */
  readonly post: (message: BackendMessage) => PromiseLike<boolean> | boolean;
  /** The output channel. */
  readonly log: (line: string) => void;
  /**
   * Told once when the connection ends for any reason but [BackendRelay.dispose],
   * with the reason as data and never a sentence.
   */
  readonly onEnded?: (reason: BackendEndReason) => void;
  /** Overrides [BACKEND_START_TIMEOUT_MS]. */
  readonly startTimeoutMs?: number;
}

/** Why the relay refused or dropped a frame from the webview. */
export type RelayRefusal = 'not_a_frame' | 'too_large' | 'list_refused' | 'open_refused';

export class BackendRelay {
  private readonly reader = new BackendStdoutReader();
  private readonly stderrTail: string[] = [];
  private stderrPartial = '';
  private ended = false;
  private disposed = false;
  /** Why the connection ended, once [end] has run; unset after [stop]. */
  private endedDetail: string | undefined;
  private startSettled = false;
  private resolveStart!: () => void;
  private rejectStart!: (error: Error) => void;
  private startTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Settles once the process has shown it speaks the protocol: resolves when
   * its preamble arrives, rejects with the reason when it exits, prints
   * something else, speaks another major, or stays silent past
   * [BACKEND_START_TIMEOUT_MS] first (and when the relay is stopped first).
   * The editor waits on it before it tells the app to use the backend, so a
   * process that cannot run leaves the tab on the byte path.
   */
  readonly ready: Promise<void>;

  constructor(private readonly options: BackendRelayOptions) {
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveStart = resolve;
      this.rejectStart = reject;
    });
    // Nobody has to wait on it; an unread rejection is not an error.
    this.ready.catch(() => undefined);
    const startTimeoutMs = options.startTimeoutMs ?? BACKEND_START_TIMEOUT_MS;
    this.startTimer = setTimeout(() => {
      this.startTimer = undefined;
      this.end(`the backend did not start within ${Math.round(startTimeoutMs / 1000)} s`, { kind: 'start' });
    }, startTimeoutMs);
    // The watch must not keep a test run or a shutting-down host alive.
    this.startTimer.unref();
    const { process } = options;
    process.onStdout((chunk) => this.fromProcess(chunk));
    process.onStderr((chunk) => this.fromStderr(chunk));
    process.onExit((exit) => {
      try {
        this.reader.end();
      } catch (error) {
        // Only before the preamble: text that never became it is a banner.
        this.end(messageOf(error), { kind: 'protocol' });
        return;
      }
      this.end(describeExit(exit), reasonOf(exit));
    });
  }

  /** Whether the connection has ended (the process exited, or was stopped). */
  get isEnded(): boolean {
    return this.ended;
  }

  /**
   * Route one message from the webview. Returns `true` when it was a backend
   * message (claimed, whatever became of it), `false` otherwise.
   */
  acceptFromWebview(raw: unknown): boolean {
    if (typeof raw !== 'object' || raw === null) return false;
    const message = raw as { type?: unknown; frame?: unknown; close?: unknown };
    if (message.type !== BACKEND_FRAME_TYPE) return false;
    if (this.ended) {
      // The `ended` posted when the process stopped may have reached the
      // webview before its client subscribed (the bridge's inbound stream
      // drops a message nobody listens for). Say it again to every frame
      // after, so the client's request fails instead of waiting for good.
      // Not after the viewer's own close, and not after dispose (post drops).
      if (this.endedDetail !== undefined && message.close !== true) this.postEnded(this.endedDetail);
      return true;
    }
    if (message.close === true) {
      this.options.log('   backend: closed by the viewer');
      this.stop();
      return true;
    }
    const refusal = this.forward(message.frame);
    if (refusal !== undefined) this.options.log(`   backend: frame from the viewer refused (${refusal})`);
    return true;
  }

  /** Stop the process and forget the webview. Nothing is posted after this. */
  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  private forward(frame: unknown): RelayRefusal | undefined {
    const payload = asBytes(frame);
    if (payload === undefined) return 'not_a_frame';
    if (payload.length > MAX_FRAME_BYTES) return 'too_large';
    const header = frameHeader(payload);
    if (header === undefined) return 'not_a_frame';
    const id = header['id'];
    const op = header['op'];
    if (typeof id !== 'number' || typeof op !== 'string') return 'not_a_frame';
    if (op === 'list') {
      this.refuse(id, 'unsupported', 'Browsing directories is not available in the editor panel.');
      return 'list_refused';
    }
    if (op === 'open' && header['path'] !== this.options.allowedPath) {
      this.refuse(id, 'bad_request', 'This editor opens only the file it was given.');
      return 'open_refused';
    }
    this.options.process.write(lengthPrefixed(payload));
    return undefined;
  }

  private refuse(id: number, code: string, message: string): void {
    this.post({
      type: BACKEND_FRAME_TYPE,
      protocol: BRIDGE_PROTOCOL,
      frame: headerOnlyPayload({ id, ok: false, error: { code, message } }),
    });
  }

  private fromProcess(chunk: Uint8Array): void {
    if (this.ended) return;
    let frames: Uint8Array[];
    try {
      frames = this.reader.push(chunk);
    } catch (error) {
      this.end(messageOf(error), { kind: 'protocol' });
      return;
    }
    if (this.reader.started) this.settleStart();
    for (const frame of frames) {
      this.post({ type: BACKEND_FRAME_TYPE, protocol: BRIDGE_PROTOCOL, frame });
    }
  }

  private fromStderr(chunk: Uint8Array): void {
    const text = this.stderrPartial + new TextDecoder('utf-8').decode(chunk);
    const lines = text.split('\n');
    this.stderrPartial = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trimEnd();
      if (trimmed.length === 0) continue;
      this.options.log(`   backend: ${trimmed}`);
      this.stderrTail.push(trimmed);
      if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
    }
  }

  /**
   * Ends the connection: the webview is told why in English words (the log's),
   * [BackendRelayOptions.onEnded] gets [reason], and the process is stopped.
   */
  private end(description: string, reason: BackendEndReason): void {
    if (this.ended) return;
    this.ended = true;
    const tail = this.stderrPartial.trim();
    if (tail.length > 0) this.stderrTail.push(tail);
    const last = this.stderrTail[this.stderrTail.length - 1];
    const detail = last !== undefined && !description.includes(last) ? `${description}: ${last}` : description;
    this.endedDetail = detail;
    this.options.log(`   backend: ended (${detail})`);
    this.options.process.kill();
    this.settleStart(detail);
    if (this.disposed) return;
    this.postEnded(detail);
    this.options.onEnded?.(reason);
  }

  private stop(): void {
    if (this.ended) return;
    this.ended = true;
    this.options.process.kill();
    this.settleStart('the backend was stopped before it started');
  }

  /**
   * Settles [ready] once: resolved without [failure], rejected with it. A
   * failure after the preamble changes nothing here; [end] reports it.
   */
  private settleStart(failure?: string): void {
    if (this.startSettled) return;
    this.startSettled = true;
    if (this.startTimer !== undefined) {
      clearTimeout(this.startTimer);
      this.startTimer = undefined;
    }
    if (failure === undefined) this.resolveStart();
    else this.rejectStart(new Error(failure));
  }

  private postEnded(detail: string): void {
    this.post({ type: BACKEND_FRAME_TYPE, protocol: BRIDGE_PROTOCOL, ended: true, detail });
  }

  private post(message: BackendMessage): void {
    if (this.disposed) return;
    void Promise.resolve(this.options.post(message)).catch(() => undefined);
  }
}

/** A frame as it arrives from the webview: a structured-cloned `Uint8Array`. */
function asBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return undefined;
}

/** The English words for [exit], for the output channel and the `ended` detail. */
function describeExit(exit: BackendExit): string {
  switch (exit.kind) {
    case 'exit':
      return `the backend exited with code ${exit.code}`;
    case 'signal':
      return `the backend stopped (${exit.signal})`;
    case 'error':
      return `the backend did not start: ${exit.message}`;
  }
}

function reasonOf(exit: BackendExit): BackendEndReason {
  switch (exit.kind) {
    case 'exit':
      return { kind: 'exit', code: exit.code };
    case 'signal':
      return { kind: 'signal', signal: exit.signal };
    case 'error':
      return { kind: 'start' };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
