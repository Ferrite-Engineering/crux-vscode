/**
 * The viewer API's behaviour: which waveform tab a call acts on, what it asks
 * the app, and what the answer means.
 *
 * One implementation behind two front doors (`exports.viewer` and the
 * `wavecrux.*` commands, `register.ts`), and behind it nothing new: every
 * call is a frame the app already acts on (`request_highlight`, the value
 * query, the open acknowledgement, and `crux.wcp_command`, which runs the
 * app's own WCP handlers) or host state the editor already keeps. The API
 * only ever grows: an operation is added when the bridge can reach it, never
 * present and refusing.
 *
 * No `vscode` import: the tests drive it with fake tabs and scripted answers.
 */
import { cxp } from '@crux-vscode/host-core';
import type { WebviewHighlightAnswer, WebviewHighlightRequest } from '../webview/highlight-bridge';
import type { ValueQueryAnswer, ValueQuerySettledBy } from '../webview/value-query';
import type { WebviewSelection } from '../webview/selection-navigation';
import type { ItemNotice, WcpRelayAnswer, WcpRelayRequest } from '../webview/wcp-relay';
import type { HierarchyLookup } from '../links/sim-text';
import { LINK_LOAD_TIMEOUT_MS, type WaveformLoadState } from '../links/waveform-panels';
import { parseWaveCruxLinkTime, wholePicoseconds } from '../links/wavecrux-link';
import {
  WAVECRUX_API_MAX_PATHS,
  WAVECRUX_API_MAX_STATE_SIGNALS,
  WAVECRUX_VIEWER_API_VERSION,
  type AddSignalOutcome,
  type AddSignalsArgs,
  type AddSignalsResult,
  type ApiDisposable,
  type CursorEvent,
  type CursorWhich,
  type DocumentEvent,
  type GetValuesArgs,
  type GetValuesAtTimeArgs,
  type GetValuesAtTimeResult,
  type GetValuesResult,
  type InvalidArgument,
  type LoadViewerStateArgs,
  type LoadViewerStateResult,
  type NoDocument,
  type NotAnswered,
  type OpenDocumentArgs,
  type OpenDocumentResult,
  type OpenDocuments,
  type RemoveSignalOutcome,
  type RemoveSignalsArgs,
  type RemoveSignalsResult,
  type SelectionEvent,
  type SetCursorArgs,
  type SetCursorResult,
  type SignalListEvent,
  type ViewerElement,
  type ViewerState,
  type ViewerStateArgs,
  type WaveCruxViewerApi,
} from './types';

/** The metadata key the app's selection carries the primary cursor in: whole ticks, despite the name. */
export const CURSOR_TICKS_METADATA_KEY = 'wavecrux.cursor_time_fs';

/** One waveform tab, as the API sees it. Built by the waveform editor. */
export interface ViewerTab<U> {
  readonly uri: U;
  readonly fileName: string;
  /** The format token (`vcd`, `fst`, ...), or `undefined` when unknown. */
  readonly formatToken: string | undefined;
  readonly highlights: { request(request: WebviewHighlightRequest): Promise<WebviewHighlightAnswer> };
  readonly load: { wait(timeoutMs?: number): Promise<WaveformLoadState> };
  /** The tab's value source: a new query per read, never the cached snapshot. */
  readonly values: { freshValuesAt(paths: readonly string[]): Promise<ValueQueryAnswer> };
  /** The dump's own names, or `undefined` when the host cannot know them (not a `.vcd`). */
  readonly hierarchy: () => Promise<HierarchyLookup | undefined>;
  /** The signal the tab last had selected (shared with the terminal links). */
  readonly selectedSignal: () => ViewerElement | undefined;
  /** Record a selection the app made at our request: it does not announce those. */
  readonly noteSelected: (element: ViewerElement) => void;
  /** The tab's WCP relay (`crux.wcp_command`). */
  readonly wcp: { request(request: WcpRelayRequest): Promise<WcpRelayAnswer> };
  /**
   * Bring the tab forward, keeping focus where it is. A tab whose context was
   * released while hidden rebuilds only once it is shown, so a call on it
   * shows it rather than waiting out the load timeout on a webview that is
   * not there. Absent for a tab that is never released.
   */
  readonly reveal?: () => void;
}

/** Handed back to the editor when it adopts a tab. */
export interface ViewerTabHandle {
  /** This tab is now the last active one. */
  activate(): void;
  /** The app answered the open: [honored] whether it opened the waveform. */
  loaded(honored: boolean): void;
  /** The app announced a selection (or a cursor move, which carries the selection). */
  selectionChanged(selection: WebviewSelection): void;
  /** The app announced signals added to or removed from the viewer. */
  itemsChanged(notice: ItemNotice): void;
  /**
   * The tab's webview was torn down while hidden. The app rebuilt when the
   * tab is shown again starts with no cursor, selection or displayed list and
   * has not opened the waveform yet, so the state stops reporting what the
   * old one had. No event: nothing the user did changed. The tab's open is
   * still the one already reported, so the rebuilt app's answer reports none.
   */
  contextReleased(): void;
  /** The tab closed. */
  release(): void;
}

export interface WaveCruxViewerServiceOptions<U> {
  /** The identity two references to one file share. */
  readonly keyOf: (uri: U) => string;
  /**
   * A caller's reference as a URI, `undefined` when it is not one, or a
   * refusal with its own reason (a reference this host cannot read as given).
   */
  readonly toUri: (reference: unknown) => U | InvalidArgument | undefined;
  /** Open [uri] in the waveform editor (`vscode.openWith`). */
  readonly open: (uri: U, options: { readonly preserveFocus: boolean }) => Promise<void>;
  /** How long to wait for a tab to appear and its waveform to open. */
  readonly loadTimeoutMs?: number;
  /** Timer seam, for tests. */
  readonly schedule?: (run: () => void, delayMs: number) => () => void;
}

interface TabRecord<U> {
  readonly tab: ViewerTab<U>;
  readonly key: string;
  loaded: boolean;
  announcedOpen: boolean;
  /** The webview is torn down until the tab is shown again and the rebuilt app answers the open. */
  released: boolean;
  /** The elements of the last selection announced or made through the API. */
  lastElements: readonly ViewerElement[];
  /** The cursor ticks last announced by the viewer, as text. */
  lastCursorTicks: string | undefined;
  /** The cursor as the state reports it, in the link `t` grammar. */
  cursor: string | undefined;
  /**
   * The tail of this tab's API value queries. One query stands per tab and a
   * new one supersedes the last, so the API's own reads run one at a time.
   */
  valueQueue: Promise<unknown>;
  /** The displayed list the app last reported, or `undefined` when it has not (or past its bound). */
  displayed: readonly string[] | undefined;
}

const defaultSchedule = (run: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  return () => {
    clearTimeout(timer);
  };
};

/** An app answer to an add, as an outcome. Decision code: see the mutation tests. */
export function addOutcomeOf(answer: WebviewHighlightAnswer): AddSignalOutcome['outcome'] {
  switch (answer.outcome) {
    case 'honored':
      return 'shown';
    case 'refused':
      return 'not-found';
    default:
      return 'not-answered';
  }
}

/** An app answer to a timed highlight, as a cursor outcome. Decision code: see the mutation tests. */
export function cursorOutcomeOf(
  answer: WebviewHighlightAnswer,
): 'placed' | 'placed-elsewhere' | 'signal-not-found' | 'not-answered' {
  switch (answer.outcome) {
    case 'honored':
      // The app honours the element and reports a time it could not place as
      // the ack's reason (`_applyTimeMetadata`): honoured with a reason is a
      // cursor that is not where it was asked to be.
      return answer.detail === undefined ? 'placed' : 'placed-elsewhere';
    case 'refused':
      return 'signal-not-found';
    default:
      return 'not-answered';
  }
}

/**
 * How a value query ended, as an API outcome. Decision code: see the mutation
 * tests. Only the app's own answer is `answered`; a query superseded, timed
 * out or on a closed panel ended with an empty snapshot that is not the app
 * saying the names have no value.
 */
export function valuesOutcomeOf(settledBy: ValueQuerySettledBy): 'answered' | 'not-answered' {
  return settledBy === 'answer' ? 'answered' : 'not-answered';
}

/**
 * Why a relayed command was not answered, as the caller is told it: the
 * viewer's own reason when it gave one (an `unknown_kind` from a payload
 * older than the relay says so), nothing otherwise.
 */
export function unansweredDetailOf(answer: WcpRelayAnswer): string | undefined {
  switch (answer.outcome) {
    case 'unsupported':
    case 'refused':
      return answer.detail.length > 0 ? answer.detail : undefined;
    case 'error':
      return answer.detail;
    default:
      return undefined;
  }
}

/**
 * A relayed `set_cursor`'s answer, as a cursor outcome. Decision code: see
 * the mutation tests. The app places a time past the waveform at its edge
 * and says so ([timeReason]): that is a cursor placed elsewhere. A refusal
 * (a unit time on a dump with no timescale) leaves the cursor where it was,
 * which is also not where it was asked to be. A viewer that does not take
 * the frame, or no answer, is not answered.
 */
export function relayCursorOutcomeOf(
  answer: WcpRelayAnswer,
): { readonly outcome: 'placed' | 'placed-elsewhere' | 'not-answered'; readonly detail?: string } {
  switch (answer.outcome) {
    case 'ok':
      return answer.timeReason === undefined
        ? { outcome: 'placed' }
        : { outcome: 'placed-elsewhere', detail: answer.timeReason };
    case 'refused':
      return { outcome: 'placed-elsewhere', detail: answer.detail };
    default: {
      const detail = unansweredDetailOf(answer);
      return { outcome: 'not-answered', ...(detail !== undefined ? { detail } : {}) };
    }
  }
}

/** The WCP error code for a name the dump does not hold. */
export const WCP_NOT_FOUND_CODE = 6;

/** The WCP error code for a bad argument (here: a time the dump's timescale cannot take). */
export const WCP_BAD_ARGUMENT_CODE = 3;

/** The ids of the displayed rows a `get_item_list` result shows [path] in. Markers are not rows. */
export function rowIdsShowing(result: cxp.JsonObject, path: string): readonly number[] {
  const items = result.items;
  if (!Array.isArray(items)) return [];
  const ids: number[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const { id, path: itemPath, type } = item as Record<string, unknown>;
    if (type === 'Variable' && itemPath === path && typeof id === 'number' && Number.isSafeInteger(id)) ids.push(id);
  }
  return ids;
}

/** The cursor ticks a selection announcement carries, as text, or `undefined`. */
export function cursorTicksOf(selection: WebviewSelection): string | undefined {
  // A marker's announcement carries the marker's time under the same key,
  // which is not where the cursor is.
  if (selection.elements.some((element) => element.kind === 'marker')) return undefined;
  const ticks = selection.metadata[CURSOR_TICKS_METADATA_KEY];
  if (typeof ticks !== 'number' || !Number.isSafeInteger(ticks) || ticks < 0) return undefined;
  return String(ticks);
}

function invalid(detail: string): InvalidArgument {
  return { outcome: 'invalid-argument', detail };
}

const NO_DOCUMENT: NoDocument = { outcome: 'no-document' };

function sameElements(a: readonly ViewerElement[], b: readonly ViewerElement[]): boolean {
  return a.length === b.length && a.every((element, index) => element.kind === b[index]?.kind && element.path === b[index]?.path);
}

/** A caller's `paths`: a non-empty list of non-empty strings, within the bound. */
function checkPaths(paths: unknown): readonly string[] | InvalidArgument {
  if (!Array.isArray(paths)) return invalid('paths must be an array of names');
  if (paths.length === 0) return invalid('paths is empty');
  if (paths.length > WAVECRUX_API_MAX_PATHS) {
    return invalid(`paths holds ${paths.length} names; at most ${WAVECRUX_API_MAX_PATHS} are taken per call`);
  }
  const names: string[] = [];
  for (const path of paths) {
    if (typeof path !== 'string' || path.trim().length === 0) return invalid('every path must be a non-empty string');
    names.push(path.trim());
  }
  return names;
}

/** A caller's `time`: a string in the link `t` grammar, trimmed. */
function checkTime(time: unknown): string | InvalidArgument {
  if (typeof time !== 'string') return invalid('time must be a string in the link time grammar');
  const trimmed = time.trim();
  if (parseWaveCruxLinkTime(trimmed) === undefined) {
    return invalid('time must be whole ticks (50000) or a number with fs, ps, ns, us, ms or s (50ns)');
  }
  return trimmed;
}

/** A caller's saved state: a list of full names within the bound, and an optional cursor time. */
function checkSavedState(
  state: unknown,
): { readonly displayedSignals: readonly string[]; readonly cursor: string | undefined } | InvalidArgument {
  if (typeof state !== 'object' || state === null || Array.isArray(state)) return invalid('state must be an object');
  const { displayedSignals, cursor } = state as { displayedSignals?: unknown; cursor?: unknown };
  if (!Array.isArray(displayedSignals)) return invalid('state.displayedSignals must be an array of names');
  if (displayedSignals.length > WAVECRUX_API_MAX_STATE_SIGNALS) {
    return invalid(
      `state.displayedSignals holds ${displayedSignals.length} names; at most ${WAVECRUX_API_MAX_STATE_SIGNALS} are put back`,
    );
  }
  const names: string[] = [];
  for (const path of displayedSignals) {
    if (typeof path !== 'string' || path.trim().length === 0) {
      return invalid('every name in state.displayedSignals must be a non-empty string');
    }
    names.push(path.trim());
  }
  if (cursor === undefined || cursor === null) return { displayedSignals: names, cursor: undefined };
  if (typeof cursor !== 'object' || Array.isArray(cursor)) return invalid('state.cursor must be { time }');
  const time = checkTime((cursor as { time?: unknown }).time);
  if (isInvalid(time)) return invalid(`state.cursor.${time.detail}`);
  return { displayedSignals: names, cursor: time };
}

function notAnswered<U>(uri: U, detail: string | undefined): NotAnswered<U> {
  return { outcome: 'not-answered', uri, ...(detail !== undefined ? { detail } : {}) };
}

function isInvalid(value: unknown): value is InvalidArgument {
  return typeof value === 'object' && value !== null && (value as { outcome?: unknown }).outcome === 'invalid-argument';
}

function argsObject(args: unknown): Record<string, unknown> | InvalidArgument {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return invalid('the argument must be an object');
  return args as Record<string, unknown>;
}

/** The open waveform tabs of the window, and the API over them. */
export class WaveCruxViewerService<U> {
  private readonly records: TabRecord<U>[] = [];
  private readonly waiters = new Map<string, Set<(record: TabRecord<U>) => void>>();
  private readonly selectionEvents = new cxp.Emitter<SelectionEvent<U>>();
  private readonly cursorEvents = new cxp.Emitter<CursorEvent<U>>();
  private readonly openEvents = new cxp.Emitter<DocumentEvent<U>>();
  private readonly closeEvents = new cxp.Emitter<DocumentEvent<U>>();
  private readonly addEvents = new cxp.Emitter<SignalListEvent<U>>();
  private readonly removeEvents = new cxp.Emitter<SignalListEvent<U>>();

  constructor(private readonly options: WaveCruxViewerServiceOptions<U>) {}

  private get timeoutMs(): number {
    return this.options.loadTimeoutMs ?? LINK_LOAD_TIMEOUT_MS;
  }

  /** Register a waveform tab; the editor calls the handle as the tab lives. */
  adopt(tab: ViewerTab<U>): ViewerTabHandle {
    const record: TabRecord<U> = {
      tab,
      key: this.options.keyOf(tab.uri),
      loaded: false,
      announcedOpen: false,
      released: false,
      lastElements: [],
      lastCursorTicks: undefined,
      cursor: undefined,
      valueQueue: Promise.resolve(),
      displayed: undefined,
    };
    this.records.push(record);
    for (const waiter of [...(this.waiters.get(record.key) ?? [])]) waiter(record);
    return {
      activate: () => {
        const index = this.records.indexOf(record);
        if (index < 0) return;
        this.records.splice(index, 1);
        this.records.push(record);
      },
      loaded: (honored) => {
        record.loaded = honored;
        record.released = false;
        if (honored && !record.announcedOpen) {
          record.announcedOpen = true;
          this.openEvents.emit({ uri: tab.uri });
        }
      },
      selectionChanged: (selection) => this.viewerAnnounced(record, selection),
      itemsChanged: (notice) => {
        record.displayed = notice.displayed;
        if (notice.count === 0) return;
        const event = { uri: tab.uri, paths: notice.paths, count: notice.count };
        (notice.added ? this.addEvents : this.removeEvents).emit(event);
      },
      contextReleased: () => {
        record.released = true;
        record.loaded = false;
        record.cursor = undefined;
        record.lastCursorTicks = undefined;
        record.lastElements = [];
        record.displayed = undefined;
      },
      release: () => {
        const index = this.records.indexOf(record);
        if (index < 0) return;
        this.records.splice(index, 1);
        if (record.announcedOpen) this.closeEvents.emit({ uri: tab.uri });
      },
    };
  }

  /** The API object other extensions receive as `exports.viewer`. */
  api(): WaveCruxViewerApi<U> {
    return {
      apiVersion: WAVECRUX_VIEWER_API_VERSION,
      openDocument: (args) => this.openDocument(args),
      getOpenDocuments: () => this.getOpenDocuments(),
      addSignals: (args) => this.addSignals(args),
      setCursor: (args) => this.setCursor(args),
      getValuesAtCursor: (args) => this.getValuesAtCursor(args),
      getViewerState: (args) => this.getViewerState(args),
      removeSignals: (args) => this.removeSignals(args),
      getValuesAtTime: (args) => this.getValuesAtTime(args),
      loadViewerState: (args) => this.loadViewerState(args),
      onDidChangeSelection: (listener) => this.listen(this.selectionEvents, listener),
      onDidMoveCursor: (listener) => this.listen(this.cursorEvents, listener),
      onDidOpenDocument: (listener) => this.listen(this.openEvents, listener),
      onDidCloseDocument: (listener) => this.listen(this.closeEvents, listener),
      onDidAddSignal: (listener) => this.listen(this.addEvents, listener),
      onDidRemoveSignal: (listener) => this.listen(this.removeEvents, listener),
    };
  }

  /** Drop every listener. */
  dispose(): void {
    this.selectionEvents.clear();
    this.cursorEvents.clear();
    this.openEvents.clear();
    this.closeEvents.clear();
    this.addEvents.clear();
    this.removeEvents.clear();
  }

  private listen<T>(emitter: cxp.Emitter<T>, listener: unknown): ApiDisposable {
    if (typeof listener !== 'function') return { dispose: () => undefined };
    // A listener that throws must not stop the others or reach the editor.
    return emitter.listen((event) => {
      try {
        (listener as (event: T) => void)(event);
      } catch {
        // The caller's own bug, in the caller's own listener.
      }
    });
  }

  private viewerAnnounced(record: TabRecord<U>, selection: WebviewSelection): void {
    const elements = selection.elements.map((element) => ({ kind: element.kind, path: element.path }));
    const markerOnly = elements.length > 0 && elements.every((element) => element.kind === 'marker');
    if (!markerOnly && !sameElements(elements, record.lastElements)) {
      record.lastElements = elements;
      this.selectionEvents.emit({ uri: record.tab.uri, elements, source: 'viewer' });
    }
    const ticks = cursorTicksOf(selection);
    if (ticks !== undefined && ticks !== record.lastCursorTicks) {
      record.lastCursorTicks = ticks;
      record.cursor = ticks;
      this.cursorEvents.emit({ uri: record.tab.uri, time: ticks, source: 'viewer' });
    }
  }

  /** The tab [reference] names, the last used one without it, or why there is none. */
  private resolve(reference: unknown): TabRecord<U> | NoDocument | InvalidArgument {
    if (reference === undefined || reference === null) {
      return this.records[this.records.length - 1] ?? NO_DOCUMENT;
    }
    const uri = this.options.toUri(reference);
    if (uri === undefined) return invalid('uri must be a Uri, a URI string or an absolute path');
    if (isInvalid(uri)) return uri;
    const key = this.options.keyOf(uri);
    return this.records.find((record) => record.key === key) ?? NO_DOCUMENT;
  }

  private waitForRecord(key: string): Promise<TabRecord<U> | undefined> {
    const existing = this.records.find((record) => record.key === key);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const set = this.waiters.get(key) ?? new Set();
      this.waiters.set(key, set);
      let cancel = (): void => {};
      const finish = (record: TabRecord<U> | undefined): void => {
        set.delete(waiter);
        if (set.size === 0) this.waiters.delete(key);
        cancel();
        resolve(record);
      };
      const waiter = (record: TabRecord<U>): void => finish(record);
      set.add(waiter);
      cancel = (this.options.schedule ?? defaultSchedule)(() => finish(undefined), this.timeoutMs);
    });
  }

  async openDocument(args: OpenDocumentArgs<U>): Promise<OpenDocumentResult<U>> {
    const object = argsObject(args);
    if (isInvalid(object)) return object;
    const uri = this.options.toUri(object.uri);
    if (uri === undefined) return invalid('uri must be a Uri, a URI string or an absolute path');
    if (isInvalid(uri)) return uri;
    const preserveFocus = object.preserveFocus !== false;
    // Listen before opening: the editor may adopt the tab during the open.
    const appeared = this.waitForRecord(this.options.keyOf(uri));
    try {
      await this.options.open(uri, { preserveFocus });
    } catch {
      return { outcome: 'not-answered', uri };
    }
    const record = await appeared;
    if (record === undefined) return { outcome: 'not-answered', uri };
    const state = await record.tab.load.wait(this.timeoutMs);
    if (state === 'loaded') return { outcome: 'loaded', uri: record.tab.uri };
    if (state === 'failed') return { outcome: 'load-failed', uri: record.tab.uri };
    return { outcome: 'not-answered', uri: record.tab.uri };
  }

  getOpenDocuments(): OpenDocuments<U> {
    return {
      documents: this.records.map((record) => record.tab.uri),
      lastActiveDocument: this.records[this.records.length - 1]?.tab.uri,
    };
  }

  getViewerState(args?: ViewerStateArgs<U>): ViewerState<U> | undefined {
    const reference = typeof args === 'object' && args !== null ? (args as { uri?: unknown }).uri : undefined;
    const record = this.resolve(reference);
    if (!('tab' in record)) return undefined;
    const selected = record.tab.selectedSignal();
    return {
      uri: record.tab.uri,
      fileName: record.tab.fileName,
      format: record.tab.formatToken ?? 'unknown',
      loaded: record.loaded,
      ...(selected !== undefined ? { selectedSignal: { kind: selected.kind, path: selected.path } } : {}),
      ...(record.cursor !== undefined ? { cursor: { time: record.cursor } } : {}),
      ...(record.displayed !== undefined ? { displayedSignals: record.displayed } : {}),
    };
  }

  /**
   * Wait for the tab's waveform; `undefined` when it opened. A tab whose
   * context was released is brought forward first, which rebuilds it, as a
   * terminal link does before it acts.
   */
  private async loadedOrWhy(
    record: TabRecord<U>,
  ): Promise<{ readonly outcome: 'load-failed' | 'not-answered'; readonly uri: U } | undefined> {
    if (record.released) record.tab.reveal?.();
    const state = await record.tab.load.wait(this.timeoutMs);
    if (state === 'loaded') return undefined;
    return { outcome: state === 'failed' ? 'load-failed' : 'not-answered', uri: record.tab.uri };
  }

  /** The app has made [element] the selection at our request. */
  private noteSelected(record: TabRecord<U>, element: ViewerElement): void {
    record.tab.noteSelected(element);
    record.lastElements = [element];
  }

  async addSignals(args: AddSignalsArgs<U>): Promise<AddSignalsResult<U>> {
    const object = argsObject(args);
    if (isInvalid(object)) return object;
    const paths = checkPaths(object.paths);
    if (isInvalid(paths)) return paths;
    if (object.scope !== undefined && typeof object.scope !== 'boolean') return invalid('scope must be true or false');
    const scope = object.scope === true;
    const record = this.resolve(object.uri);
    if (!('tab' in record)) return record;
    const notLoaded = await this.loadedOrWhy(record);
    if (notLoaded !== undefined) return notLoaded;
    const hierarchy = await record.tab.hierarchy();
    const results: AddSignalOutcome[] = [];
    for (const path of paths) {
      results.push(await this.addOne(record, path, scope, hierarchy));
    }
    return { outcome: 'done', uri: record.tab.uri, results };
  }

  private async addOne(
    record: TabRecord<U>,
    path: string,
    scope: boolean,
    hierarchy: HierarchyLookup | undefined,
  ): Promise<AddSignalOutcome> {
    if (hierarchy !== undefined) {
      // The dump's own names are known: a name it does not hold is answered
      // here, and the app is never given the chance to match it by leaf.
      const entry = hierarchy.entry(path);
      if (entry === undefined) return { path, outcome: 'not-found', exact: true };
      if (scope && entry !== 'scope') return { path, outcome: 'not-found', exact: true, detail: 'not a scope' };
      if (!scope && entry !== 'variable') {
        return { path, outcome: 'not-found', exact: true, detail: 'a scope: add it with scope: true' };
      }
    }
    const kind = scope ? 'scope' : 'signal';
    const answer = await record.tab.highlights.request({ element: { kind, path }, metadata: {} });
    const outcome = addOutcomeOf(answer);
    if (outcome === 'shown' && !scope) this.noteSelected(record, { kind, path });
    const detail = 'detail' in answer && answer.detail !== undefined ? { detail: answer.detail } : {};
    return { path, outcome, exact: scope || hierarchy !== undefined, ...detail };
  }

  async setCursor(args: SetCursorArgs<U>): Promise<SetCursorResult<U>> {
    const object = argsObject(args);
    if (isInvalid(object)) return object;
    const time = checkTime(object.time);
    if (isInvalid(time)) return time;
    if (object.signal !== undefined && (typeof object.signal !== 'string' || object.signal.trim().length === 0)) {
      return invalid('signal must be a non-empty string');
    }
    if (object.which !== undefined && object.which !== 'primary' && object.which !== 'secondary') {
      return invalid("which must be 'primary' or 'secondary'");
    }
    const which: CursorWhich = object.which ?? 'primary';
    const named = typeof object.signal === 'string' ? object.signal.trim() : undefined;
    if (which === 'secondary' && named !== undefined) {
      return invalid('the secondary cursor is placed on its own: leave out signal');
    }
    const record = this.resolve(object.uri);
    if (!('tab' in record)) return record;
    const notLoaded = await this.loadedOrWhy(record);
    if (notLoaded !== undefined) return notLoaded;
    if (named === undefined) return this.placeCursorAlone(record, time, which);
    const hierarchy = await record.tab.hierarchy();
    if (hierarchy !== undefined && hierarchy.entry(named) !== 'variable') {
      return { outcome: 'signal-not-found', uri: record.tab.uri, signal: named };
    }
    const element: ViewerElement = { kind: 'signal', path: named };
    const parsed = parseWaveCruxLinkTime(time);
    const timePs = parsed !== undefined ? wholePicoseconds(parsed) : undefined;
    const answer = await record.tab.highlights.request({
      element,
      metadata: timePs !== undefined ? { 'crux.time_ps': timePs } : {},
      time,
    });
    const outcome = cursorOutcomeOf(answer);
    const uri = record.tab.uri;
    switch (outcome) {
      case 'placed':
        this.noteSelected(record, element);
        record.cursor = time;
        // The app does not announce a cursor it placed at our request, so the
        // next announcement is the first true word on where it is.
        record.lastCursorTicks = undefined;
        return { outcome, uri, which, signal: element.path };
      case 'placed-elsewhere':
        this.noteSelected(record, element);
        record.cursor = undefined;
        record.lastCursorTicks = undefined;
        return {
          outcome,
          uri,
          which,
          signal: element.path,
          detail: 'detail' in answer && answer.detail !== undefined ? answer.detail : '',
        };
      case 'signal-not-found':
        return { outcome, uri, signal: element.path };
      default:
        return { outcome: 'not-answered', uri };
    }
  }

  /** Relay `set_cursor` for [which] at [time], with no signal, and keep the state's cursor. */
  private async placeCursorAlone(record: TabRecord<U>, time: string, which: CursorWhich): Promise<SetCursorResult<U>> {
    const answer = await record.tab.wcp.request({
      command: 'set_cursor',
      ...(which === 'secondary' ? { data: { cursor: 'secondary' } } : {}),
      time,
    });
    const placed = relayCursorOutcomeOf(answer);
    const uri = record.tab.uri;
    if (placed.outcome === 'not-answered') return notAnswered(uri, placed.detail);
    if (which === 'primary' && answer.outcome === 'ok') {
      // Placed where asked, or at the tick the app moved it to; the app does
      // not announce a cursor placed on another program's behalf.
      record.cursor = placed.outcome === 'placed' ? time : answer.tick !== undefined ? String(answer.tick) : undefined;
      record.lastCursorTicks = undefined;
    }
    if (placed.outcome === 'placed') return { outcome: 'placed', uri, which };
    return { outcome: 'placed-elsewhere', uri, which, detail: placed.detail ?? '' };
  }

  async removeSignals(args: RemoveSignalsArgs<U>): Promise<RemoveSignalsResult<U>> {
    const object = argsObject(args);
    if (isInvalid(object)) return object;
    const paths = checkPaths(object.paths);
    if (isInvalid(paths)) return paths;
    const record = this.resolve(object.uri);
    if (!('tab' in record)) return record;
    const notLoaded = await this.loadedOrWhy(record);
    if (notLoaded !== undefined) return notLoaded;
    const uri = record.tab.uri;
    const listed = await record.tab.wcp.request({ command: 'get_item_list' });
    if (listed.outcome !== 'ok') return notAnswered(uri, unansweredDetailOf(listed));
    const results: RemoveSignalOutcome[] = [];
    const ids = new Set<number>();
    for (const path of paths) {
      // A path named twice is counted once: its rows go with the first.
      const rows = rowIdsShowing(listed.result, path).filter((id) => !ids.has(id));
      for (const id of rows) ids.add(id);
      results.push({ path, outcome: rows.length > 0 ? 'removed' : 'not-shown', rows: rows.length });
    }
    if (ids.size > 0) {
      const removed = await record.tab.wcp.request({ command: 'remove_items', data: { ids: [...ids] } });
      if (removed.outcome !== 'ok') return notAnswered(uri, unansweredDetailOf(removed));
    }
    return { outcome: 'done', uri, results };
  }

  async getValuesAtTime(args: GetValuesAtTimeArgs<U>): Promise<GetValuesAtTimeResult<U>> {
    const object = argsObject(args);
    if (isInvalid(object)) return object;
    const time = checkTime(object.time);
    if (isInvalid(time)) return time;
    const paths = checkPaths(object.paths);
    if (isInvalid(paths)) return paths;
    const record = this.resolve(object.uri);
    if (!('tab' in record)) return record;
    const notLoaded = await this.loadedOrWhy(record);
    if (notLoaded !== undefined) return notLoaded;
    const uri = record.tab.uri;
    const entries: [string, string][] = [];
    const notFound: string[] = [];
    let ticks: string | undefined;
    for (const path of paths) {
      const answer = await record.tab.wcp.request({ command: 'wavecrux.getValueAt', data: { signal_path: path }, time });
      if (answer.outcome === 'refused' && answer.code === WCP_NOT_FOUND_CODE) {
        notFound.push(path);
        continue;
      }
      if (answer.outcome === 'refused' && answer.code === WCP_BAD_ARGUMENT_CODE) return invalid(answer.detail);
      if (answer.outcome !== 'ok') return notAnswered(uri, unansweredDetailOf(answer));
      if (answer.tick !== undefined) ticks = String(answer.tick);
      const value = answer.result.value;
      if (typeof value === 'string') entries.push([path, value]);
    }
    // No name found: the app converted the time but said so only with a
    // value, so the time is given back as the caller wrote it.
    return { outcome: 'answered', uri, time: ticks ?? time, values: Object.fromEntries(entries), notFound };
  }

  async loadViewerState(args: LoadViewerStateArgs<U>): Promise<LoadViewerStateResult<U>> {
    const object = argsObject(args);
    if (isInvalid(object)) return object;
    const state = checkSavedState(object.state);
    if (isInvalid(state)) return state;
    const record = this.resolve(object.uri);
    if (!('tab' in record)) return record;
    const notLoaded = await this.loadedOrWhy(record);
    if (notLoaded !== undefined) return notLoaded;
    const uri = record.tab.uri;
    const hierarchy = await record.tab.hierarchy();
    const cleared = await record.tab.wcp.request({ command: 'clear' });
    if (cleared.outcome !== 'ok') return notAnswered(uri, unansweredDetailOf(cleared));
    const results: AddSignalOutcome[] = [];
    for (const path of state.displayedSignals) {
      results.push(await this.putBack(record, path, hierarchy));
    }
    if (state.cursor === undefined) return { outcome: 'done', uri, results };
    const placed = await this.placeCursorAlone(record, state.cursor, 'primary');
    const cursor = placed.outcome === 'placed' || placed.outcome === 'placed-elsewhere' ? placed.outcome : 'not-answered';
    const cursorDetail = 'detail' in placed && typeof placed.detail === 'string' && placed.detail.length > 0 ? placed.detail : undefined;
    return { outcome: 'done', uri, results, cursor, ...(cursorDetail !== undefined ? { cursorDetail } : {}) };
  }

  /** Add one saved row back with a relayed `add_items`: always a new row, as the saved list had it. */
  private async putBack(
    record: TabRecord<U>,
    path: string,
    hierarchy: HierarchyLookup | undefined,
  ): Promise<AddSignalOutcome> {
    if (hierarchy !== undefined && hierarchy.entry(path) !== 'variable') {
      return { path, outcome: 'not-found', exact: true };
    }
    // WCP's `add_items` takes a full name or a scope, never a last segment,
    // so what it answers is exact either way.
    const answer = await record.tab.wcp.request({ command: 'add_items', data: { items: [path] } });
    if (answer.outcome === 'ok') {
      const added = Array.isArray(answer.result.items) ? answer.result.items : [];
      const one = added.length === 1 && (added[0] as { path?: unknown } | null)?.path === path;
      return { path, outcome: 'shown', exact: true, ...(one ? {} : { detail: 'a scope: the variables in it were added' }) };
    }
    if (answer.outcome === 'refused' && answer.code === WCP_NOT_FOUND_CODE) return { path, outcome: 'not-found', exact: true };
    const detail = unansweredDetailOf(answer);
    return { path, outcome: 'not-answered', exact: true, ...(detail !== undefined ? { detail } : {}) };
  }

  /**
   * Ask [record]'s app for [paths] after every earlier API read on that tab
   * has ended, always as a new query (a cached answer may predate the last
   * cursor move). A throw from the panel is a query that ended unanswered.
   */
  private queueValueQuery(record: TabRecord<U>, paths: readonly string[]): Promise<ValueQueryAnswer> {
    const unanswered: ValueQueryAnswer = { snapshot: { values: new Map() }, settledBy: 'closed' };
    const run = record.valueQueue.then(() => record.tab.values.freshValuesAt(paths)).catch(() => unanswered);
    record.valueQueue = run;
    return run;
  }

  async getValuesAtCursor(args: GetValuesArgs<U>): Promise<GetValuesResult<U>> {
    const object = argsObject(args);
    if (isInvalid(object)) return object;
    const paths = checkPaths(object.paths);
    if (isInvalid(paths)) return paths;
    const record = this.resolve(object.uri);
    if (!('tab' in record)) return record;
    const notLoaded = await this.loadedOrWhy(record);
    if (notLoaded !== undefined) return notLoaded;
    const answer = await this.queueValueQuery(record, paths);
    const uri = record.tab.uri;
    if (valuesOutcomeOf(answer.settledBy) !== 'answered') return { outcome: 'not-answered', uri };
    const { snapshot } = answer;
    const entries: [string, string][] = [];
    for (const path of paths) {
      const value = snapshot.values.get(path);
      if (value !== undefined) entries.push([path, value]);
    }
    return {
      outcome: 'answered',
      uri,
      // `fromEntries` defines each name as an own property, so a signal
      // called `__proto__` is a value like any other.
      values: Object.fromEntries(entries),
      ...(snapshot.cursorLabel !== undefined ? { cursorLabel: snapshot.cursorLabel } : {}),
    };
  }
}
