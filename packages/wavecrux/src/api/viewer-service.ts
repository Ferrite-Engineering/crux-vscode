/**
 * The viewer API's behaviour: which waveform tab a call acts on, what it asks
 * the app, and what the answer means.
 *
 * One implementation behind two front doors (`exports.viewer` and the
 * `wavecrux.*` commands, `register.ts`), and behind it nothing new: every
 * call is a frame the app already acts on (`request_highlight`, the value
 * query, the open acknowledgement) or host state the editor already keeps.
 * The operations the bridge cannot reach (removing a signal, the second
 * cursor, a cursor with no signal, saved state) are not in the API at all,
 * rather than present and refusing, so the API only ever grows.
 *
 * No `vscode` import: the tests drive it with fake tabs and scripted answers.
 */
import { cxp } from '@crux-vscode/host-core';
import type { WebviewHighlightAnswer, WebviewHighlightRequest } from '../webview/highlight-bridge';
import type { ValueQueryAnswer, ValueQuerySettledBy } from '../webview/value-query';
import type { WebviewSelection } from '../webview/selection-navigation';
import type { HierarchyLookup } from '../links/sim-text';
import { LINK_LOAD_TIMEOUT_MS, type WaveformLoadState } from '../links/waveform-panels';
import { parseWaveCruxLinkTime, wholePicoseconds } from '../links/wavecrux-link';
import {
  WAVECRUX_API_MAX_PATHS,
  WAVECRUX_VIEWER_API_VERSION,
  type AddSignalOutcome,
  type AddSignalsArgs,
  type AddSignalsResult,
  type ApiDisposable,
  type CursorEvent,
  type DocumentEvent,
  type GetValuesArgs,
  type GetValuesResult,
  type InvalidArgument,
  type NoDocument,
  type OpenDocumentArgs,
  type OpenDocumentResult,
  type OpenDocuments,
  type SelectionEvent,
  type SetCursorArgs,
  type SetCursorResult,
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
}

/** Handed back to the editor when it adopts a tab. */
export interface ViewerTabHandle {
  /** This tab is now the last active one. */
  activate(): void;
  /** The app answered the open: [honored] whether it opened the waveform. */
  loaded(honored: boolean): void;
  /** The app announced a selection (or a cursor move, which carries the selection). */
  selectionChanged(selection: WebviewSelection): void;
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
      lastElements: [],
      lastCursorTicks: undefined,
      cursor: undefined,
      valueQueue: Promise.resolve(),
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
        if (honored && !record.announcedOpen) {
          record.announcedOpen = true;
          this.openEvents.emit({ uri: tab.uri });
        }
      },
      selectionChanged: (selection) => this.viewerAnnounced(record, selection),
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
      onDidChangeSelection: (listener) => this.listen(this.selectionEvents, listener),
      onDidMoveCursor: (listener) => this.listen(this.cursorEvents, listener),
      onDidOpenDocument: (listener) => this.listen(this.openEvents, listener),
      onDidCloseDocument: (listener) => this.listen(this.closeEvents, listener),
    };
  }

  /** Drop every listener. */
  dispose(): void {
    this.selectionEvents.clear();
    this.cursorEvents.clear();
    this.openEvents.clear();
    this.closeEvents.clear();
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
    };
  }

  /** Wait for the tab's waveform; `undefined` when it opened. */
  private async loadedOrWhy(
    record: TabRecord<U>,
  ): Promise<{ readonly outcome: 'load-failed' | 'not-answered'; readonly uri: U } | undefined> {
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
    if (typeof object.time !== 'string') return invalid('time must be a string in the link time grammar');
    const time = object.time.trim();
    const parsed = parseWaveCruxLinkTime(time);
    if (parsed === undefined) {
      return invalid('time must be whole ticks (50000) or a number with fs, ps, ns, us, ms or s (50ns)');
    }
    if (object.signal !== undefined && (typeof object.signal !== 'string' || object.signal.trim().length === 0)) {
      return invalid('signal must be a non-empty string');
    }
    const record = this.resolve(object.uri);
    if (!('tab' in record)) return record;
    // A waveform that did not open is said first, as every other call says
    // it: on such a tab nothing can be selected, and `needs-signal` would
    // send the caller back with a signal only to hear `load-failed`.
    const notLoaded = await this.loadedOrWhy(record);
    if (notLoaded !== undefined) return notLoaded;
    const named = typeof object.signal === 'string' ? object.signal.trim() : undefined;
    const selected = record.tab.selectedSignal();
    const element: ViewerElement | undefined =
      named !== undefined ? { kind: 'signal', path: named } : selected !== undefined ? { kind: selected.kind, path: selected.path } : undefined;
    if (element === undefined) return { outcome: 'needs-signal', uri: record.tab.uri };
    if (named !== undefined) {
      const hierarchy = await record.tab.hierarchy();
      if (hierarchy !== undefined && hierarchy.entry(named) !== 'variable') {
        return { outcome: 'signal-not-found', uri: record.tab.uri, signal: named };
      }
    }
    const timePs = wholePicoseconds(parsed);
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
        return { outcome, uri, signal: element.path };
      case 'placed-elsewhere':
        this.noteSelected(record, element);
        record.cursor = undefined;
        record.lastCursorTicks = undefined;
        return {
          outcome,
          uri,
          signal: element.path,
          detail: 'detail' in answer && answer.detail !== undefined ? answer.detail : '',
        };
      case 'signal-not-found':
        return { outcome, uri, signal: element.path };
      default:
        return { outcome: 'not-answered', uri };
    }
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
