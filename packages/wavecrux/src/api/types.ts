/**
 * The public API other extensions use to drive the WaveCrux viewer: the
 * shapes of `exports.viewer` and of the `wavecrux.*` API commands.
 *
 * Version 1. Additive only: a field or a method is added, never removed or
 * changed in meaning, so a caller written against version 1 keeps working.
 * A caller detects an operation by `typeof api.viewer.<name> === 'function'`.
 *
 * Every call answers with an outcome and none throws: a bad argument is
 * `invalid-argument` with the reason, because an exception would cross into
 * another extension's `await`. Every result is plain data and `Uri`, so a
 * command's result also crosses between extension hosts (a UI extension
 * calling into a Remote SSH window).
 *
 * No `vscode` import: `U` is `vscode.Uri` in the extension and a plain
 * object in the tests.
 */

/** The version of [WaveCruxViewerApi]. */
export const WAVECRUX_VIEWER_API_VERSION = 1;

/** The most paths one call takes: the value query's own bound. */
export const WAVECRUX_API_MAX_PATHS = 256;

/**
 * The most displayed signals one `loadViewerState` puts back: the bound past
 * which the viewer stops reporting its displayed list.
 */
export const WAVECRUX_API_MAX_STATE_SIGNALS = 4096;

/** The `wavecrux.*` command for each API call that takes or returns data. */
export const WAVECRUX_API_COMMANDS = {
  openDocument: 'wavecrux.openDocument',
  getOpenDocuments: 'wavecrux.getOpenDocuments',
  addSignals: 'wavecrux.addSignals',
  setCursor: 'wavecrux.setCursor',
  getValuesAtCursor: 'wavecrux.getValuesAtCursor',
  getViewerState: 'wavecrux.getViewerState',
  removeSignals: 'wavecrux.removeSignals',
  getValuesAtTime: 'wavecrux.getValuesAtTime',
  loadViewerState: 'wavecrux.loadViewerState',
} as const;

/** A registration that can be undone. Shaped like `vscode.Disposable`. */
export interface ApiDisposable {
  dispose(): void;
}

/**
 * A waveform named by a caller: a `vscode.Uri`, a URI string (`file:///…`)
 * or an absolute path on the machine WaveCrux runs on. Across extension hosts
 * (a UI-side caller in a Remote SSH window) pass a `Uri`, which VS Code
 * translates between the hosts; a `vscode-remote` URI given as a string or a
 * plain object is not translated, and is answered `invalid-argument`.
 */
export type WaveformReference<U> = U | string;

/** The argument was not one this call takes; [detail] says which and why. */
export interface InvalidArgument {
  readonly outcome: 'invalid-argument';
  readonly detail: string;
}

/** No open waveform matches the `uri` given, or none is open at all. */
export interface NoDocument {
  readonly outcome: 'no-document';
}

export interface OpenDocumentArgs<U> {
  readonly uri: WaveformReference<U>;
  /** Keep focus where it is (the default) or move it into the waveform tab. */
  readonly preserveFocus?: boolean;
}

export type OpenDocumentResult<U> =
  /** The app has opened the waveform. */
  | { readonly outcome: 'loaded'; readonly uri: U }
  /** The tab shows why it could not (unsupported format, empty, too large, unreadable). */
  | { readonly outcome: 'load-failed'; readonly uri: U }
  /** No tab, or no answer from the app in time. */
  | { readonly outcome: 'not-answered'; readonly uri: U }
  | InvalidArgument;

export interface OpenDocuments<U> {
  readonly documents: readonly U[];
  /** The waveform calls without a `uri` act on. */
  readonly lastActiveDocument: U | undefined;
}

export interface AddSignalsArgs<U> {
  readonly uri?: WaveformReference<U>;
  /** Full hierarchical names, dot separated (`top.u_core.alu.result`). */
  readonly paths: readonly string[];
  /** The paths are scopes: add every variable beneath each, at any depth. */
  readonly scope?: boolean;
}

/** What happened to one path of [AddSignalsArgs]. */
export interface AddSignalOutcome {
  readonly path: string;
  /**
   * `shown`: in the viewer and selected (added when it was not shown; for a
   * scope, every variable beneath it added). `not-found`: the waveform has no
   * such name. `not-answered`: the app did not answer in time.
   */
  readonly outcome: 'shown' | 'not-found' | 'not-answered';
  /**
   * Whether the name is known to be exactly the dump's own. `true` when the
   * host checked it against the dump's names (a `.vcd`) or for a scope (the
   * app matches a scope by its exact prefix). `false` when the app resolved
   * a signal it could not check here (`.fst`, `.ghw`, `.lxt`): it tries the
   * exact name first and then a signal with the same last segment.
   */
  readonly exact: boolean;
  /** The app's or the host's reason, when there is one. */
  readonly detail?: string;
}

export type AddSignalsResult<U> =
  | { readonly outcome: 'done'; readonly uri: U; readonly results: readonly AddSignalOutcome[] }
  /** The tab shows why the waveform could not be opened. */
  | { readonly outcome: 'load-failed'; readonly uri: U }
  /** The waveform did not finish opening in time. */
  | { readonly outcome: 'not-answered'; readonly uri: U }
  | NoDocument
  | InvalidArgument;

/**
 * Not answered: the waveform did not finish opening in time, the app did not
 * answer in time, or (with [detail]) the viewer in the panel could not take
 * the request, such as one from before the operation existed.
 */
export interface NotAnswered<U> {
  readonly outcome: 'not-answered';
  readonly uri: U;
  /** Why, when the viewer said. */
  readonly detail?: string;
}

/** The primary cursor (the default) or the secondary, measurement cursor. */
export type CursorWhich = 'primary' | 'secondary';

export interface SetCursorArgs<U> {
  readonly uri?: WaveformReference<U>;
  /**
   * In the link `t` grammar: whole ticks of the dump's timescale (`50000`),
   * or a number with fs, ps, ns, us, µs, ms or s (`50ns`, `1.5us`).
   */
  readonly time: string;
  /**
   * A signal to place the primary cursor through, which is also added,
   * selected and brought into view. Without one the cursor is placed on its
   * own and nothing is selected.
   */
  readonly signal?: string;
  /** Which cursor. Default `primary`. The secondary cursor takes no `signal`. */
  readonly which?: CursorWhich;
}

export type SetCursorResult<U> =
  /**
   * The cursor is at [SetCursorArgs.time]. [signal] is the signal it was
   * placed through, absent when none was named.
   */
  | { readonly outcome: 'placed'; readonly uri: U; readonly which: CursorWhich; readonly signal?: string }
  /** The app placed the cursor elsewhere (clamped to the waveform) or not at all; [detail] is its reason. */
  | {
      readonly outcome: 'placed-elsewhere';
      readonly uri: U;
      readonly which: CursorWhich;
      readonly signal?: string;
      readonly detail: string;
    }
  /** Not answered by this version: a cursor with no signal is placed on its own. Kept for callers that handle it. */
  | { readonly outcome: 'needs-signal'; readonly uri: U }
  | { readonly outcome: 'signal-not-found'; readonly uri: U; readonly signal: string }
  | { readonly outcome: 'load-failed'; readonly uri: U }
  | NotAnswered<U>
  | NoDocument
  | InvalidArgument;

export interface RemoveSignalsArgs<U> {
  readonly uri?: WaveformReference<U>;
  /** Full hierarchical names of displayed signals. Every row showing one is removed. */
  readonly paths: readonly string[];
}

/** What happened to one path of [RemoveSignalsArgs]. */
export interface RemoveSignalOutcome {
  readonly path: string;
  /** `removed`: [rows] rows showing it are gone. `not-shown`: no row showed it. */
  readonly outcome: 'removed' | 'not-shown';
  readonly rows: number;
}

export type RemoveSignalsResult<U> =
  | { readonly outcome: 'done'; readonly uri: U; readonly results: readonly RemoveSignalOutcome[] }
  | { readonly outcome: 'load-failed'; readonly uri: U }
  | NotAnswered<U>
  | NoDocument
  | InvalidArgument;

export interface GetValuesAtTimeArgs<U> {
  readonly uri?: WaveformReference<U>;
  /** In the link `t` grammar, as [SetCursorArgs.time]. */
  readonly time: string;
  /** Exact full names as the dump spells them. */
  readonly paths: readonly string[];
}

export type GetValuesAtTimeResult<U> =
  | {
      readonly outcome: 'answered';
      readonly uri: U;
      /**
       * [GetValuesAtTimeArgs.time] in whole ticks of the dump's timescale
       * (link `t` grammar); as given when no path was found.
       */
      readonly time: string;
      /**
       * The value of each path that has one at that time, as the dump stores
       * it (the bits, most significant first, with `x` and `z`; not formatted
       * as the viewer shows it). A path is absent when it has no value there.
       */
      readonly values: Readonly<Record<string, string>>;
      /** The paths the dump does not hold (exact names; no last-segment match). */
      readonly notFound: readonly string[];
    }
  | { readonly outcome: 'load-failed'; readonly uri: U }
  | NotAnswered<U>
  | NoDocument
  | InvalidArgument;

/** A displayed list to put back: [ViewerState] as [WaveCruxViewerApi.getViewerState] returns it will do. */
export interface SavedViewerState {
  /** Full names, in display order. */
  readonly displayedSignals: readonly string[];
  /** Where the primary cursor goes, in the link `t` grammar. */
  readonly cursor?: { readonly time: string };
}

export interface LoadViewerStateArgs<U> {
  readonly uri?: WaveformReference<U>;
  readonly state: SavedViewerState;
}

export type LoadViewerStateResult<U> =
  | {
      readonly outcome: 'done';
      readonly uri: U;
      /** What happened to each displayed signal, in order: `shown`, or `not-found` when the dump has no such name. */
      readonly results: readonly AddSignalOutcome[];
      /** The cursor's outcome, when the state gave one. */
      readonly cursor?: 'placed' | 'placed-elsewhere' | 'not-answered';
      /** The app's reason, when the cursor is not exactly where the state put it. */
      readonly cursorDetail?: string;
    }
  | { readonly outcome: 'load-failed'; readonly uri: U }
  | NotAnswered<U>
  | NoDocument
  | InvalidArgument;

/** Signals added to or removed from the viewer: by the user, a link, this API or a template. */
export interface SignalListEvent<U> {
  readonly uri: U;
  /** The paths of the rows added or removed, in display order (at most 4096). */
  readonly paths: readonly string[];
  /** How many rows; more than `paths` holds only past that bound. */
  readonly count: number;
}

export interface GetValuesArgs<U> {
  readonly uri?: WaveformReference<U>;
  /** Exact full names as the dump spells them. */
  readonly paths: readonly string[];
}

export type GetValuesResult<U> =
  | {
      readonly outcome: 'answered';
      readonly uri: U;
      /**
       * The value at the primary cursor as it is when the call is made (or
       * the start of the dump when no cursor is placed) for each path that
       * has one, formatted as the viewer shows it. A path is absent only
       * when the dump has no such name or it has no value there: an app that
       * did not answer is `not-answered`, never an empty `values`.
       */
      readonly values: Readonly<Record<string, string>>;
      /** The cursor's time as the viewer labels it (`1.25 us`), when the app gave one. */
      readonly cursorLabel?: string;
    }
  | { readonly outcome: 'load-failed'; readonly uri: U }
  /**
   * The waveform did not finish opening in time, or the app did not answer
   * the query (in time, or before another query on the tab replaced it).
   */
  | { readonly outcome: 'not-answered'; readonly uri: U }
  | NoDocument
  | InvalidArgument;

export interface ViewerStateArgs<U> {
  readonly uri?: WaveformReference<U>;
}

/** A signal-like element as the viewer named it. */
export interface ViewerElement {
  /** `signal`, `net`, `port`, `instance`, `scope` or `marker`. */
  readonly kind: string;
  readonly path: string;
}

/** What the host knows about one waveform tab. */
export interface ViewerState<U> {
  readonly uri: U;
  readonly fileName: string;
  /** `vcd`, `fst`, `ghw`, `lxt`, `lxt2`, `fsdb`, or `unknown`. */
  readonly format: string;
  /** Whether the app has opened the waveform. */
  readonly loaded: boolean;
  /** The signal the user last selected, or the last one this API placed the cursor through. */
  readonly selectedSignal?: ViewerElement;
  /** The primary cursor as last announced, in the link `t` grammar; absent when unknown. */
  readonly cursor?: { readonly time: string };
  /**
   * Every displayed signal's full name, one per row, in display order, as of
   * the last signal the viewer added or removed (a reorder alone is not
   * reported). Absent before the viewer first reports its list, and while it
   * shows more than 4096 rows.
   */
  readonly displayedSignals?: readonly string[];
}

export interface SelectionEvent<U> {
  readonly uri: U;
  /**
   * The selected elements, primary first. The viewer does not announce a
   * selection being cleared, so no event says so: a listener hears the next
   * selection, not the clearing.
   */
  readonly elements: readonly ViewerElement[];
  /** Always `viewer` in version 1: the user selected in the waveform tab. */
  readonly source: 'viewer';
}

/**
 * The viewer reported a primary cursor time other than the one it last
 * reported for the tab. That is the user moving the cursor, or the viewer's
 * first report of where the cursor is: on a tab's first announcement that
 * carries a cursor time, and on the first after a `setCursor` (the viewer
 * does not announce a cursor placed at a caller's request, so the next
 * announcement is the first word on where it is, moved or not).
 */
export interface CursorEvent<U> {
  readonly uri: U;
  /** Whole ticks of the dump's timescale, in the link `t` grammar (`setCursor` takes it back). */
  readonly time: string;
  /** Always `viewer` in version 1: reported by the waveform tab, never by this API. */
  readonly source: 'viewer';
}

export interface DocumentEvent<U> {
  readonly uri: U;
}

/** `exports.viewer` of the WaveCrux extension. */
export interface WaveCruxViewerApi<U> {
  readonly apiVersion: number;
  /** Open [args.uri] in the WaveCrux waveform editor (its tab comes forward when open) and wait for the app. */
  openDocument(args: OpenDocumentArgs<U>): Promise<OpenDocumentResult<U>>;
  getOpenDocuments(): OpenDocuments<U>;
  /** Add signals (or scopes) to the viewer; each is also selected and brought into view. */
  addSignals(args: AddSignalsArgs<U>): Promise<AddSignalsResult<U>>;
  /** Move the primary cursor (through a signal, or on its own) or the secondary cursor. */
  setCursor(args: SetCursorArgs<U>): Promise<SetCursorResult<U>>;
  /** Read values at the primary cursor; each call asks the app afresh, and calls on one tab run in turn. */
  getValuesAtCursor(args: GetValuesArgs<U>): Promise<GetValuesResult<U>>;
  getViewerState(args?: ViewerStateArgs<U>): ViewerState<U> | undefined;
  /** Remove every row showing each path. */
  removeSignals(args: RemoveSignalsArgs<U>): Promise<RemoveSignalsResult<U>>;
  /** Read values at any time, as the dump stores them. */
  getValuesAtTime(args: GetValuesAtTimeArgs<U>): Promise<GetValuesAtTimeResult<U>>;
  /** Replace the displayed signals with a saved list, and place the cursor where it says. */
  loadViewerState(args: LoadViewerStateArgs<U>): Promise<LoadViewerStateResult<U>>;
  onDidChangeSelection(listener: (event: SelectionEvent<U>) => void): ApiDisposable;
  onDidMoveCursor(listener: (event: CursorEvent<U>) => void): ApiDisposable;
  onDidOpenDocument(listener: (event: DocumentEvent<U>) => void): ApiDisposable;
  onDidCloseDocument(listener: (event: DocumentEvent<U>) => void): ApiDisposable;
  onDidAddSignal(listener: (event: SignalListEvent<U>) => void): ApiDisposable;
  onDidRemoveSignal(listener: (event: SignalListEvent<U>) => void): ApiDisposable;
}
