/**
 * Asking the webview to run a WCP command: the host's half of
 * `crux.wcp_command`, which the Dart side (`EditorHostBridge`) relays into
 * the WaveCrux app's own WCP dispatcher, the same handlers a WCP client
 * reaches over TCP. One implementation, a third front door.
 *
 * The viewer API uses it for what `request_highlight` and the value query
 * cannot do: remove a displayed signal (`get_item_list`, `remove_items`),
 * place either cursor with no signal (`set_cursor`, with the WaveCrux
 * parameter `cursor: "secondary"`), read a value at any time
 * (`wavecrux.getValueAt`), and put a displayed list back (`clear`,
 * `add_items`). The terminal links and `wavecrux://` links use `set_cursor`
 * for a time with no signal.
 *
 * It also reads the app's `crux.item_added` / `crux.item_removed` notices,
 * which the API turns into `onDidAddSignal` / `onDidRemoveSignal` and the
 * displayed list of the viewer state.
 *
 * No `vscode` import: tests drive it with scripted answers.
 */
import { cxp } from '@crux-vscode/host-core';
import { hostBridgeFrame, type HostBridgeFrame } from './open-waveform';
import { ERROR_RESPONSE_KIND } from './highlight-bridge';

/** Mirrors `kHostBridgeWcpCommandKind`. */
export const WCP_COMMAND_KIND = 'crux.wcp_command';

/** Mirrors `kHostBridgeWcpResultKind`. */
export const WCP_RESULT_KIND = 'crux.wcp_result';

/** Mirrors `kHostBridgeItemAddedKind`. */
export const ITEM_ADDED_KIND = 'crux.item_added';

/** Mirrors `kHostBridgeItemRemovedKind`. */
export const ITEM_REMOVED_KIND = 'crux.item_removed';

/** The CXP error code an app answers a kind it does not act on with. */
export const UNKNOWN_KIND_CODE = 'unknown_kind';

/**
 * How long to wait for the app's answer to one command. As long as a
 * highlight's: `wavecrux.getValueAt` may load a signal first.
 */
export const WCP_RELAY_TIMEOUT_MS = 5_000;

/** One WCP command for the app. */
export interface WcpRelayRequest {
  /** The WCP command name (`set_cursor`, `remove_items`, ...). */
  readonly command: string;
  /** Its parameters. */
  readonly data?: cxp.JsonObject;
  /**
   * A time in the link `t` grammar, which the app converts with the open
   * waveform's timescale into the command's tick parameter.
   */
  readonly time?: string;
}

/** The app's answer to one [WcpRelayRequest]. */
export type WcpRelayAnswer =
  /** The command ran. [result] is its payload; [tick] the converted time; [timeReason] why it moved. */
  | {
      readonly outcome: 'ok';
      readonly result: cxp.JsonObject;
      readonly tick?: number;
      readonly timeReason?: string;
    }
  /** The command was refused with WCP's error [code] (3 bad argument, 5 nothing loaded, 6 not found). */
  | { readonly outcome: 'refused'; readonly code: number; readonly detail: string }
  /** The viewer in this panel does not take the frame: a payload from before the relay. */
  | { readonly outcome: 'unsupported'; readonly detail: string }
  /** `error_response` for another reason: the app could not act on the frame. */
  | { readonly outcome: 'error'; readonly detail?: string }
  /** No answer inside [WCP_RELAY_TIMEOUT_MS]. */
  | { readonly outcome: 'timeout' }
  /** No webview to ask: no waveform tab, or one that was disposed. */
  | { readonly outcome: 'unavailable' };

/** A `crux.item_added` or `crux.item_removed` notice, read. */
export interface ItemNotice {
  readonly added: boolean;
  /** The paths of the rows added or removed (at most 4096 of [count]). */
  readonly paths: readonly string[];
  readonly count: number;
  /** Every displayed path after the change, in display order; absent past the app's bound. */
  readonly displayed?: readonly string[];
}

/** Read [envelope] as an item notice, or `undefined` when it is not one. */
export function parseItemNotice(envelope: unknown): ItemNotice | undefined {
  if (typeof envelope !== 'object' || envelope === null) return undefined;
  const { kind, payload } = envelope as { kind?: unknown; payload?: unknown };
  if (kind !== ITEM_ADDED_KIND && kind !== ITEM_REMOVED_KIND) return undefined;
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { paths, count, displayed } = payload as { paths?: unknown; count?: unknown; displayed?: unknown };
  const names = stringList(paths);
  if (names === undefined) return undefined;
  const shown = displayed === undefined ? undefined : stringList(displayed);
  return {
    added: kind === ITEM_ADDED_KIND,
    paths: names,
    count: typeof count === 'number' && Number.isSafeInteger(count) && count >= names.length ? count : names.length,
    ...(shown !== undefined ? { displayed: shown } : {}),
  };
}

function stringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === 'string');
}

/** What [WebviewWcpRelay] needs from the panel it speaks for. */
export interface WebviewWcpRelayOptions {
  readonly post: (frame: HostBridgeFrame) => PromiseLike<boolean> | boolean;
  readonly timeoutMs?: number;
  readonly schedule?: (run: () => void, delayMs: number) => () => void;
}

/**
 * One waveform panel, as a WCP destination. Same lifetime as the tab's
 * `WebviewHighlightTarget`: [open] once the waveform is on its way, [close]
 * when the panel goes (every request in flight then settles `unavailable`).
 */
export class WebviewWcpRelay {
  constructor(private readonly options: WebviewWcpRelayOptions) {}

  private readonly pending = new Map<string, { settle: (answer: WcpRelayAnswer) => void; cancelTimeout: () => void }>();

  private ready = false;

  open(): void {
    this.ready = true;
  }

  close(): void {
    this.ready = false;
    for (const messageId of [...this.pending.keys()]) this.settle(messageId, { outcome: 'unavailable' });
  }

  /** In-flight requests. Test observability. */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** Post [request] and wait for the app's answer. Never rejects. */
  async request(request: WcpRelayRequest): Promise<WcpRelayAnswer> {
    if (!this.ready) return { outcome: 'unavailable' };
    const messageId = cxp.newCxpMessageId();
    const frame = hostBridgeFrame({
      kind: WCP_COMMAND_KIND,
      messageId,
      payload: {
        command: request.command,
        ...(request.data !== undefined && Object.keys(request.data).length > 0 ? { data: request.data } : {}),
        ...(request.time !== undefined ? { time: request.time } : {}),
      },
    });
    const answered = new Promise<WcpRelayAnswer>((resolve) => {
      const cancelTimeout = (this.options.schedule ?? defaultSchedule)(() => {
        this.settle(messageId, { outcome: 'timeout' });
      }, this.options.timeoutMs ?? WCP_RELAY_TIMEOUT_MS);
      this.pending.set(messageId, { settle: resolve, cancelTimeout });
    });
    try {
      await this.options.post(frame);
    } catch {
      this.settle(messageId, { outcome: 'unavailable' });
    }
    return await answered;
  }

  /** Route one inbound envelope. Returns whether it answered a request of ours. */
  accept(envelope: unknown): boolean {
    if (typeof envelope !== 'object' || envelope === null) return false;
    const { kind, payload } = envelope as { kind?: unknown; payload?: unknown };
    if (kind !== WCP_RESULT_KIND && kind !== ERROR_RESPONSE_KIND) return false;
    if (typeof payload !== 'object' || payload === null) return false;
    const answer = payload as Record<string, unknown>;
    const inReplyTo = answer.in_reply_to;
    if (typeof inReplyTo !== 'string' || !this.pending.has(inReplyTo)) return false;
    this.settle(inReplyTo, kind === ERROR_RESPONSE_KIND ? errorAnswerOf(answer) : resultAnswerOf(answer));
    return true;
  }

  private settle(messageId: string, answer: WcpRelayAnswer): void {
    const entry = this.pending.get(messageId);
    if (entry === undefined) return;
    this.pending.delete(messageId);
    entry.cancelTimeout();
    entry.settle(answer);
  }
}

/**
 * An `error_response` to a relayed command, as an answer. Decision code: see
 * the mutation tests. `unknown_kind` is a viewer that does not take the
 * frame at all (a payload from before it), which the caller reports as not
 * answered with that reason, never as the command failing.
 */
export function errorAnswerOf(payload: Record<string, unknown>): WcpRelayAnswer {
  const message = typeof payload.message === 'string' && payload.message.length > 0 ? payload.message : undefined;
  if (payload.code === UNKNOWN_KIND_CODE) {
    return {
      outcome: 'unsupported',
      detail: message ?? 'the WaveCrux viewer in this panel does not take WCP commands',
    };
  }
  return { outcome: 'error', ...(message !== undefined ? { detail: message } : {}) };
}

/** A `crux.wcp_result`, as an answer. Decision code: see the mutation tests. */
export function resultAnswerOf(payload: Record<string, unknown>): WcpRelayAnswer {
  if (payload.ok === true) {
    const result = payload.result;
    return {
      outcome: 'ok',
      result: typeof result === 'object' && result !== null && !Array.isArray(result) ? (result as cxp.JsonObject) : {},
      ...(typeof payload.tick === 'number' && Number.isSafeInteger(payload.tick) ? { tick: payload.tick } : {}),
      ...(typeof payload.time_reason === 'string' && payload.time_reason.length > 0
        ? { timeReason: payload.time_reason }
        : {}),
    };
  }
  if (payload.ok === false && typeof payload.code === 'number') {
    return {
      outcome: 'refused',
      code: payload.code,
      detail: typeof payload.message === 'string' ? payload.message : '',
    };
  }
  // Neither shape: not an answer to act on, and not to be read as a refusal.
  return { outcome: 'error' };
}

const defaultSchedule = (run: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  return () => {
    clearTimeout(timer);
  };
};
