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

/** What the relay needs from the backend process. */
export interface BackendProcess {
  write(bytes: Uint8Array): void;
  onStdout(listener: (chunk: Uint8Array) => void): void;
  onStderr(listener: (chunk: Uint8Array) => void): void;
  /** Once, when the process has exited or failed to start. */
  onExit(listener: (description: string) => void): void;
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
  /** Told once when the connection ends for any reason but [BackendRelay.dispose]. */
  readonly onEnded?: (detail: string) => void;
}

/** Why the relay refused or dropped a frame from the webview. */
export type RelayRefusal = 'not_a_frame' | 'too_large' | 'list_refused' | 'open_refused';

export class BackendRelay {
  private readonly reader = new BackendStdoutReader();
  private readonly stderrTail: string[] = [];
  private stderrPartial = '';
  private ended = false;
  private disposed = false;

  constructor(private readonly options: BackendRelayOptions) {
    const { process } = options;
    process.onStdout((chunk) => this.fromProcess(chunk));
    process.onStderr((chunk) => this.fromStderr(chunk));
    process.onExit((description) => {
      try {
        this.reader.end();
      } catch (error) {
        this.end(messageOf(error));
        return;
      }
      this.end(description);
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
    if (this.ended) return true;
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
      this.end(messageOf(error));
      return;
    }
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

  /** Ends the connection: the webview is told why, and the process is stopped. */
  private end(description: string): void {
    if (this.ended) return;
    this.ended = true;
    const tail = this.stderrPartial.trim();
    if (tail.length > 0) this.stderrTail.push(tail);
    const last = this.stderrTail[this.stderrTail.length - 1];
    const detail = last !== undefined && !description.includes(last) ? `${description}: ${last}` : description;
    this.options.log(`   backend: ended (${detail})`);
    this.options.process.kill();
    if (this.disposed) return;
    this.post({ type: BACKEND_FRAME_TYPE, protocol: BRIDGE_PROTOCOL, ended: true, detail });
    this.options.onEnded?.(detail);
  }

  private stop(): void {
    if (this.ended) return;
    this.ended = true;
    this.options.process.kill();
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
