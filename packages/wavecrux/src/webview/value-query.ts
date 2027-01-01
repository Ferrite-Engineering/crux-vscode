/**
 * Asking the webview what the signals on screen are worth.
 *
 * The host draws the decorations; the app owns the waveform, the cursor, the
 * per-signal radix and the translators. So RTL annotation needs one question to cross
 * the bridge, and this module is the host's half of it. No `vscode` import,
 * so every bound below is testable without an extension host.
 *
 * ### A standing query, and why the host does not poll
 *
 * The obvious protocol is request/response per cursor move. The host cannot
 * implement it: it has no way to know the cursor moved, because the cursor
 * is the app's. Polling would either lag a drag or spend a frame budget
 * asking a question whose answer usually has not changed.
 *
 * So the most recent query *stands*. The app answers it now and again on
 * every debounced cursor move, until a later query replaces the path list.
 * That puts the cursor-follow debounce on the side that owns the cursor —
 * `kHostAnnotationCursorDebounce`, deliberately equal to the CXP emitter's,
 * so the editor and a peer app never disagree about where the cursor is.
 *
 * ### The re-render loop, and how it is broken
 *
 * An unsolicited response makes the host re-render, which re-resolves the
 * viewport, which asks for values again — a loop that would post a frame per
 * cursor tick forever. [WebviewValueSource.valuesAt] breaks it: a request
 * for the **same path list** as the standing query is answered from the last
 * snapshot without posting anything. Only a genuinely different viewport
 * costs a frame. This is the single most important behaviour in the file and
 * it has its own test.
 *
 * ### Two readers, one standing query
 *
 * RTL annotation ([WebviewValueSource.valuesAt]) and the public viewer API
 * ([WebviewValueSource.freshValuesAt]) share the one standing query the app
 * keeps. A read of one kind never replaces a pending read of the other: it
 * waits for that read to end first (the query timeout bounds the wait).
 * Replacing an annotation read would hand the annotations an empty snapshot
 * and clear them; replacing an API read would make the API answer
 * "not answered". Within a kind, a later read still replaces an earlier one
 * (a scroll supersedes the previous viewport).
 *
 * The wait is for one read only, so a reader cannot be starved by a stream
 * of the other kind. When an API read does replace an annotation read, the
 * host is told to re-render once the API read ends, so the annotations go
 * blank and come back rather than staying blank. A stale snapshot is never
 * substituted: wrong values painted into source is worse than none.
 */
import type { annotate } from '@crux-vscode/host-core';
import { hostBridgeFrame, type HostBridgeFrame } from './open-waveform';

/** Mirrors `kHostBridgeValueQueryKind`. */
export const VALUE_QUERY_KIND = 'crux.value_query';

/** Mirrors `kHostBridgeValueResponseKind`. */
export const VALUE_RESPONSE_KIND = 'crux.value_response';

/** Mirrors `kHostBridgeMaxValueQueryPaths`. Both sides enforce it. */
export const MAX_VALUE_QUERY_PATHS = 256;

/**
 * How long to wait for a first answer before rendering nothing.
 *
 * Generous, because the app may have to *load* a signal the user never added
 * to the viewer before it can sample it, and a cold FST signal load is not
 * instant. Nothing is blocked while this runs — the editor is responsive and
 * the decorations simply have not appeared yet.
 */
export const VALUE_QUERY_TIMEOUT_MS = 4_000;

/** The frame that opens (or replaces) the standing query. */
export function valueQueryFrame(options: {
  readonly queryId: string;
  readonly paths: readonly string[];
}): HostBridgeFrame {
  return hostBridgeFrame({
    kind: VALUE_QUERY_KIND,
    payload: { query_id: options.queryId, paths: [...options.paths] },
  });
}

/** A decoded `crux.value_response` payload. */
export interface ValueResponse {
  readonly queryId: string;
  readonly values: ReadonlyMap<string, string>;
  readonly cursorLabel?: string;
}

/**
 * Decode an inbound CXP envelope as a value response, or `undefined`.
 *
 * Every field is validated because a webview's messages are untrusted input
 * in exactly the way a peer's are — and because a malformed response that
 * was *partially* believed would put wrong values into someone's source
 * file, which is the failure this whole feature is designed around.
 */
export function parseValueResponse(envelope: unknown): ValueResponse | undefined {
  if (typeof envelope !== 'object' || envelope === null) return undefined;
  const { kind, payload } = envelope as { kind?: unknown; payload?: unknown };
  if (kind !== VALUE_RESPONSE_KIND) return undefined;
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { query_id: queryId, values: rawValues, cursor_label: cursorLabel } = payload as {
    query_id?: unknown;
    values?: unknown;
    cursor_label?: unknown;
  };
  if (typeof queryId !== 'string' || queryId.length === 0) return undefined;
  if (typeof rawValues !== 'object' || rawValues === null) return undefined;
  const values = new Map<string, string>();
  for (const [path, value] of Object.entries(rawValues as Record<string, unknown>)) {
    // A non-string value is dropped, not fatal: one signal the app could not
    // render must not cost the other thirty-nine their annotations.
    if (typeof value === 'string' && value.length > 0) values.set(path, value);
  }
  return {
    queryId,
    values,
    ...(typeof cursorLabel === 'string' && cursorLabel.length > 0 ? { cursorLabel } : {}),
  };
}

/** What [WebviewValueSource] needs from the panel it speaks for. */
export interface WebviewValueSourceOptions {
  /** Post a frame into the webview. `Webview.postMessage`. */
  readonly post: (frame: HostBridgeFrame) => PromiseLike<boolean> | boolean;
  /**
   * Called when the app answered *without being asked* — i.e. the waveform
   * cursor moved. The surface re-renders the visible editors; it must not
   * issue a new query, and [valuesAt] makes sure re-rendering does not.
   */
  readonly onCursorMoved?: () => void;
  /** Timeout seam. Defaults to [VALUE_QUERY_TIMEOUT_MS]. */
  readonly timeoutMs?: number;
  /** Timer seam, for tests. Defaults to `setTimeout`/`clearTimeout`. */
  readonly schedule?: (run: () => void, delayMs: number) => () => void;
}

const EMPTY_SNAPSHOT: annotate.SignalValueSnapshot = { values: new Map<string, string>() };

/**
 * How a query ended. Only `answer` carries the app's word; every other way
 * ends with an empty snapshot that must not be read as "no such values":
 * `superseded` (a later query replaced it before the app answered),
 * `timeout` (the app did not answer in time), `closed` (the panel is gone,
 * or was never ready).
 */
export type ValueQuerySettledBy = 'answer' | 'superseded' | 'timeout' | 'closed';

/** A query's snapshot, and how it ended. */
export interface ValueQueryAnswer {
  readonly snapshot: annotate.SignalValueSnapshot;
  readonly settledBy: ValueQuerySettledBy;
}

/** Who asked: RTL annotation ([valuesAt]) or the viewer API ([freshValuesAt]). */
type ValueReadKind = 'annotation' | 'api';

/**
 * The waveform in one webview panel, as `annotate/` wants to see it.
 *
 * One per open waveform tab. `isReady` is false until the panel has been
 * told a waveform is on the way and false again once it is disposed, so a
 * window with a stale tab never annotates from a dead panel.
 */
export class WebviewValueSource implements annotate.SignalValueSource {
  constructor(private readonly options: WebviewValueSourceOptions) {}

  private queryId: string | undefined;
  private queryPaths: readonly string[] = [];
  private snapshot: annotate.SignalValueSnapshot | undefined;
  private pending: ((answer: ValueQueryAnswer) => void) | undefined;
  /** Who is waiting on [pending], and the promise it will settle. */
  private pendingKind: ValueReadKind | undefined;
  private pendingAnswer: Promise<ValueQueryAnswer> | undefined;
  /**
   * An API read replaced a pending annotation read, which ended empty: the
   * host must re-render once the replacing query ends, answered or not.
   */
  private annotationOwed = false;
  private cancelTimeout: (() => void) | undefined;
  private ready = false;
  private nextQuery = 0;

  /** Mark the panel as able to answer — called once the bytes are posted. */
  open(): void {
    this.ready = true;
  }

  /** Mark the panel as gone. Any pending query resolves empty. */
  close(): void {
    this.ready = false;
    this.queryId = undefined;
    this.queryPaths = [];
    this.snapshot = undefined;
    this.annotationOwed = false;
    this.settle(EMPTY_SNAPSHOT, 'closed');
  }

  isReady(): boolean {
    return this.ready;
  }

  /**
   * Values for [paths] at the app's current cursor.
   *
   * Answered from the last snapshot when [paths] matches the standing query,
   * which is what stops an unsolicited cursor update from provoking a fresh
   * query and looping. Otherwise the standing query is replaced and the
   * first answer to it is awaited, after a pending API read has ended.
   */
  async valuesAt(
    paths: readonly string[],
    cancellation: annotate.AnnotationCancellation,
  ): Promise<annotate.SignalValueSnapshot> {
    if (!this.ready || paths.length === 0) return EMPTY_SNAPSHOT;
    const cached = this.cachedFor(paths);
    if (cached !== undefined) return cached;

    const otherRead = this.pendingReadOtherThan('annotation');
    if (otherRead !== undefined) {
      await otherRead;
      if (!this.ready || cancellation.isCancelled()) return EMPTY_SNAPSHOT;
      // The API read may have asked for this very path list.
      const answeredByOther = this.cachedFor(paths);
      if (answeredByOther !== undefined) return answeredByOther;
    }

    const { answered } = await this.postQuery(paths, 'annotation');
    if (cancellation.isCancelled()) return EMPTY_SNAPSHOT;
    // A read an API read replaced ends empty too (the annotations blank);
    // [annotationOwed] has the host re-render once that API read ends.
    return (await answered).snapshot;
  }

  /**
   * Values for [paths] at the app's cursor as it is now, and how the query
   * ended.
   *
   * Always posts a new query, even for the standing query's own path list:
   * the cached snapshot is the app's answer from before its last debounced
   * re-answer, so a caller that has just moved the cursor would read the
   * previous cursor's values from it. The app answers a new query at once
   * (`HostAnnotationValueService.accept`). For the public viewer API; RTL
   * annotation keeps the loop-breaking [valuesAt].
   */
  async freshValuesAt(paths: readonly string[]): Promise<ValueQueryAnswer> {
    if (!this.ready || paths.length === 0) return { snapshot: EMPTY_SNAPSHOT, settledBy: 'closed' };
    const otherRead = this.pendingReadOtherThan('api');
    if (otherRead !== undefined) {
      await otherRead;
      if (!this.ready) return { snapshot: EMPTY_SNAPSHOT, settledBy: 'closed' };
    }
    const { answered } = await this.postQuery(paths, 'api');
    return await answered;
  }

  /** The last answer, when it answered exactly [paths]. */
  private cachedFor(paths: readonly string[]): annotate.SignalValueSnapshot | undefined {
    const snapshot = this.snapshot;
    return snapshot !== undefined && sameOrder(paths, this.queryPaths) ? snapshot : undefined;
  }

  /**
   * The pending query's answer when a reader of the other kind is waiting on
   * it, else `undefined` (so a read with nothing to wait for posts in the
   * same tick). Awaited once per read: the wait is bounded by that query's
   * timeout, and a stream of the other kind cannot starve the caller.
   */
  private pendingReadOtherThan(kind: ValueReadKind): Promise<ValueQueryAnswer> | undefined {
    if (this.pending === undefined || this.pendingKind === kind) return undefined;
    return this.pendingAnswer;
  }

  /** Replace the standing query with [paths]; resolves once the frame is posted. */
  private async postQuery(
    paths: readonly string[],
    kind: ValueReadKind,
  ): Promise<{ readonly answered: Promise<ValueQueryAnswer> }> {
    const queryId = `wsh-${(this.nextQuery += 1)}`;
    this.queryId = queryId;
    this.queryPaths = [...paths].slice(0, MAX_VALUE_QUERY_PATHS);
    this.snapshot = undefined;
    if (kind === 'annotation') {
      // A new annotation read renders on its own answer: nothing is owed.
      this.annotationOwed = false;
    } else if (this.pending !== undefined && this.pendingKind === 'annotation') {
      this.annotationOwed = true;
    }
    this.settle(EMPTY_SNAPSHOT, 'superseded');

    const answered = new Promise<ValueQueryAnswer>((resolve) => {
      this.pending = resolve;
    });
    this.pendingKind = kind;
    this.pendingAnswer = answered;
    this.cancelTimeout = (this.options.schedule ?? defaultSchedule)(() => {
      // A silent app is not an error worth surfacing: the editor stays
      // responsive and the decorations simply do not appear.
      this.settle(EMPTY_SNAPSHOT, 'timeout');
      if (this.takeAnnotationOwed()) this.options.onCursorMoved?.();
    }, this.options.timeoutMs ?? VALUE_QUERY_TIMEOUT_MS);

    await this.options.post(valueQueryFrame({ queryId, paths: this.queryPaths }));
    return { answered };
  }

  /**
   * Route one inbound CXP envelope. Returns whether it was a value response.
   *
   * A response to a superseded query is ignored: the host has already moved
   * on, and rendering it would paint the previous viewport's values.
   */
  accept(envelope: unknown): boolean {
    const response = parseValueResponse(envelope);
    if (response === undefined) return false;
    if (response.queryId !== this.queryId) return true;
    const snapshot: annotate.SignalValueSnapshot = {
      values: response.values,
      ...(response.cursorLabel !== undefined ? { cursorLabel: response.cursorLabel } : {}),
    };
    this.snapshot = snapshot;
    const wasPending = this.pending !== undefined;
    this.settle(snapshot, 'answer');
    // Unsolicited: the cursor moved. Nothing is waiting, so the host has to
    // be told to re-render. Also when this answered an API read that
    // replaced an annotation read: the annotations went blank.
    const owed = this.takeAnnotationOwed();
    if (!wasPending || owed) this.options.onCursorMoved?.();
    return true;
  }

  private takeAnnotationOwed(): boolean {
    const owed = this.annotationOwed;
    this.annotationOwed = false;
    return owed;
  }

  private settle(snapshot: annotate.SignalValueSnapshot, settledBy: ValueQuerySettledBy): void {
    this.cancelTimeout?.();
    this.cancelTimeout = undefined;
    const pending = this.pending;
    this.pending = undefined;
    this.pendingKind = undefined;
    this.pendingAnswer = undefined;
    pending?.({ snapshot, settledBy });
  }
}

/** Same paths in the same order — the cheap identity the loop-break needs. */
function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

const defaultSchedule = (run: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  return () => {
    clearTimeout(timer);
  };
};
