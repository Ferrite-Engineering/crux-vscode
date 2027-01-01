/**
 * The custom editor: double-click a waveform in the Explorer and WaveCrux
 * opens inline.
 *
 * This is the discoverability payload of the whole extension pack. Every
 * other surface in the pack has to be *found* — a command, a status-bar item,
 * a context menu. This one is found by doing the thing the user was going to
 * do anyway.
 *
 * ### Read-only, and that is the design
 *
 * `CustomReadonlyEditorProvider`, not `CustomEditorProvider`. A waveform is a
 * simulator's output; nothing in WaveCrux writes one back, and claiming the
 * editable interface would put a dirty indicator and a Save command on a
 * document that has no edits to save.
 *
 * ### The four paths out of `resolveCustomEditor`
 *
 * 1. **Supported and deliverable** — stream the bytes across the bridge.
 * 2. **FSDB** — recognised, claimed on purpose, and refused with the reason.
 *    See `formats.ts`.
 * 3. **Too large / empty** — refused before a byte is read, because the
 *    receiver's cap (`kHostBridgeMaxOpenBytes`) would refuse it anyway and a
 *    silent refusal looks exactly like a hang.
 * 4. **Payload not staged** — a developer-only case the shared renderer
 *    already explains.
 *
 * All four record `file.opened`. A refusal is still a person bringing a
 * waveform to the editor, and a funnel that can only see the successes cannot
 * tell "nobody has FSDB" from "everybody with FSDB gave up".
 */
import * as vscode from 'vscode';
import { telemetry, type window as hostWindow } from '@crux-vscode/host-core';
import { WAVEFORM_VIEW_TYPE, baseName, waveformFormatFor, type WaveformFormat } from '../formats';
import { openWaveformByteSource, waveformSizeBytes } from './byte-source';
import { releaseContextWhenHidden } from './retention';
import { renderNoticeHtml } from '../webview/notice-html';
import {
  MAX_OPEN_BYTES,
  openWaveformBackendFrame,
  planWaveformTransfer,
  streamWaveform,
  webviewSpeaksBackend,
  type WaveformByteSource,
  type WaveformTransferPlan,
} from '../webview/open-waveform';
import { BackendRelay, type BackendEndReason, type BackendProcess } from '../backend/relay';
import type { BackendLocation } from '../backend/spawn';
import { handleWebviewMessage, renderWaveCruxWebview, type DiagnosticSink } from '../webview/panel';
import { hostSessionFrame } from '../webview/host-session';
import { WebviewValueSource } from '../webview/value-query';
import { WebviewHighlightTarget } from '../webview/highlight-bridge';
import { WebviewWcpRelay, parseItemNotice } from '../webview/wcp-relay';
import { designPathOf, parseWebviewSelection, selectedSignalOf } from '../webview/selection-navigation';
import { WebviewCrossProbeBridge } from '../webview/cross-probe';
import { StemsHostBridge, stemsOpenDialogFrame, type StemsDialogTarget, type StemsHostFs } from '../webview/stems-host';
import { WaveformLoadWatch, openArtifactAckHonored, type WaveformLinkPanel } from '../links/waveform-panels';
import { WaveformTerminalTab, type WaveformTerminalHandle, type WaveformTerminalTarget } from '../links/terminal-targets';
import type { ViewerTab, ViewerTabHandle } from '../api/viewer-service';
import type { WebviewSelection } from '../webview/selection-navigation';

/** How long to wait for the app's first frame before posting anyway. */
export const FIRST_FRAME_WAIT_MS = 30_000;

/**
 * The formats the backend reads where they are. LXT and LXT2 are converted
 * to FST by the app itself, so they keep the byte path; FSDB is refused.
 */
export const BACKEND_FORMAT_TOKENS: ReadonlySet<string> = new Set(['vcd', 'fst', 'ghw']);

/** Finding and starting the backend (`backend/spawn.ts`), as the provider sees it. */
export interface WaveformBackendLauncher {
  locate(): BackendLocation;
  start(executable: string): BackendProcess;
}

/** What the provider needs from the extension. */
export interface WaveformEditorDependencies {
  readonly extensionUri: vscode.Uri;
  readonly sink: DiagnosticSink;
  /** host-core's `TelemetryClient.recordFromWebview` — the host is the only sender. */
  readonly recordTelemetryFromWebview?: (raw: unknown) => void;
  /** host-core's `TelemetryClient.record`. */
  readonly recordTelemetry?: (event: telemetry.TelemetryEvent) => void;
  /**
   * Whether this installation has ever opened a file, and a way to say it has.
   *
   * `file.first_opened` is the acquisition-to-activation conversion moment,
   * so it must fire once per *installation* and never again — which means the
   * flag is persisted (`context.globalState`), not remembered in a field.
   */
  readonly hasOpenedBefore?: () => boolean;
  readonly markOpened?: () => void;
  /**
   * Adopt this tab's waveform as the one RTL annotation asks about,
   * and hand back a teardown for when the tab closes.
   *
   * The provider owns the panel's lifetime, so it is the only place that can
   * honestly say "this waveform is now the live one" — and the only place
   * that knows when it stops being. Optional so the provider stays testable
   * without an annotation controller.
   */
  readonly adoptValueSource?: (source: WebviewValueSource) => () => void;
  /**
   * Adopt this tab's panel as the destination for an inbound
   * `request_highlight`, and hand back a teardown for when the tab closes.
   *
   * Exactly the shape (and the adoption-stack semantics) of
   * [adoptValueSource], and for the same reason: the surface that routes
   * highlights is registered once at activation and outlives every panel,
   * so it has to read through a registry rather than hold a reference to
   * one. Optional so the provider stays testable without a surface.
   */
  readonly adoptHighlightTarget?: (target: WebviewHighlightTarget) => () => void;
  /**
   * Register this tab under its file for links (`links/waveform-panels.ts`),
   * and hand back a teardown for when the tab closes. A link has to talk to
   * the tab that holds *its* file, which the adoption stack above cannot say.
   * Optional so the provider stays testable without links.
   */
  readonly adoptLinkPanel?: (documentUri: vscode.Uri, panel: WaveformLinkPanel) => () => void;
  /**
   * Register this tab as a waveform the terminal's times and names act on
   * (`links/terminal-targets.ts`). Optional so the provider stays testable
   * without it.
   */
  readonly adoptTerminalTarget?: (target: WaveformTerminalTarget) => WaveformTerminalHandle;
  /**
   * Register this tab with the public viewer API (`api/viewer-service.ts`):
   * the calls other extensions make act on it, and its selections, cursor
   * moves, open and close become the API's events. Optional so the provider
   * stays testable without it.
   */
  readonly adoptViewerTab?: (tab: ViewerTab<vscode.Uri>) => ViewerTabHandle;
  /**
   * A signal the user selected **in the waveform**, as its design path.
   *
   * The inverse of the RTL annotation: the extension resolves it through
   * the stems index and reveals the declaration. Called on every selection
   * announcement the app makes; the opt-in check
   * (`edacrux.crossProbe.followWaveformSelection`) lives on the other side
   * of this seam, in host-core, so the provider does not have to know what
   * governs it.
   *
   * [panelColumn] is the editor group *this waveform tab* is in, which the
   * provider is the only place that knows. It is passed so the reveal can
   * land somewhere else: a waveform panel is an editor tab, so revealing
   * into the active group covers the panel the user just clicked in.
   */
  readonly onWaveformSelection?: (designPath: string, panelColumn: number | undefined) => void;
  /**
   * Re-render the RTL annotations in the visible editors.
   *
   * Called when the app answers a standing value query it was not asked —
   * i.e. the waveform cursor moved — and once when a waveform finishes
   * crossing the bridge. Both are "the values on screen may be stale", and
   * neither is a VSCode event, so nothing else can notice them.
   */
  readonly refreshAnnotations?: () => void;
  /**
   * The window's cross-probe state, for the app's Cross-Probe dock tab.
   *
   * Read as a **function**, not captured as a value: `activate()` builds this
   * provider before the window election has settled, so the accessor here is
   * called per panel rather than once at registration. `undefined` when the
   * window is hosted by a build with no cross-probe access to expose, in
   * which case the panel behaves exactly as it did before this existed.
   */
  readonly crossProbe?: () => hostWindow.CruxWindowCrossProbe | undefined;
  /**
   * The host's dialogs and `workspace.fs`, for the app's Generate RTL Stems
   * dialog (`webview/stems-host.ts`). Optional so the provider stays testable
   * without one; without it the dialog's requests are not claimed and the
   * app's dialog is never opened from here.
   */
  readonly stemsHostFs?: StemsHostFs<vscode.Uri>;
  /** Told each stems file the dialog saved, so the stems index loads it now. */
  readonly onStemsSaved?: (uri: vscode.Uri) => void;
  /**
   * The backend this install carries (the linux-x64 platform package), which
   * reads a waveform where it lies and sends the viewer only what it asks
   * for. Optional: without it, or when [WaveformBackendLauncher.locate] finds
   * none, every waveform takes the byte path.
   */
  readonly backend?: WaveformBackendLauncher;
  /**
   * Told when a tab's backend stopped while the tab was open, with the reason
   * as data (the words and the stderr tail are in the output channel).
   */
  readonly onBackendEnded?: (displayName: string, reason: BackendEndReason) => void;
  /**
   * Adopt this tab as one the `EDACrux: Generate RTL Stems` command can open
   * the dialog in, and hand back a teardown. Same adoption-stack shape as
   * [adoptHighlightTarget].
   */
  readonly adoptStemsTarget?: (target: StemsDialogTarget) => () => void;
}

/**
 * One open waveform tab.
 *
 * Holds the byte source rather than the bytes: `dispose` closes a descriptor,
 * not a 200 MB buffer. That is also what makes the re-send after a context
 * release cheap — see `retention.ts`.
 */
export class WaveformDocument implements vscode.CustomDocument {
  constructor(
    readonly uri: vscode.Uri,
    readonly format: WaveformFormat | undefined,
    readonly sizeBytes: number,
    readonly plan: WaveformTransferPlan,
    private readonly source: WaveformByteSource | undefined,
    /**
     * The backend executable that will serve this file, when this install
     * carries one and the format is one it reads. The byte [plan] is still
     * made, for an app that turns out not to speak the backend.
     */
    readonly backendExecutable?: string,
  ) {}

  /** The tab label and the name the app shows. */
  get displayName(): string {
    return baseName(this.uri.path);
  }

  /** The open byte source, or `undefined` when the document was refused. */
  get byteSource(): WaveformByteSource | undefined {
    return this.source;
  }

  dispose(): void {
    void this.source?.dispose();
  }
}

export class WaveformEditorProvider implements vscode.CustomReadonlyEditorProvider<WaveformDocument> {
  constructor(private readonly deps: WaveformEditorDependencies) {}

  /**
   * Register the provider.
   *
   * `retainContextWhenHidden` is **static per view type** — it is fixed at
   * registration and a panel cannot change it later — so it is on for every
   * waveform, and the size-dependent half of the policy is implemented as an
   * explicit teardown in `resolveCustomEditor`. See `retention.ts` for the
   * measurements behind that split.
   *
   * `supportsMultipleEditorsPerDocument` is left at its default (`false`): two
   * webviews over one document would mean two Flutter engines and two copies
   * of the parsed waveform for one file.
   */
  static register(deps: WaveformEditorDependencies): vscode.Disposable {
    return vscode.window.registerCustomEditorProvider(
      WAVEFORM_VIEW_TYPE,
      new WaveformEditorProvider(deps),
      { webviewOptions: { retainContextWhenHidden: true } },
    );
  }

  /**
   * Decide what will happen to this file, before opening anything.
   *
   * The `stat` here is the whole reason a multi-gigabyte FST is cheap to
   * refuse: the plan is made from the size, and only a plan that will actually
   * be delivered opens a descriptor.
   */
  async openCustomDocument(uri: vscode.Uri): Promise<WaveformDocument> {
    const format = waveformFormatFor(uri.path);
    let sizeBytes = 0;
    try {
      sizeBytes = await waveformSizeBytes(uri);
    } catch {
      // A file that vanished between the click and the stat. `planWaveformTransfer`
      // turns a zero size into a refusal, which is the right answer.
    }
    const plan =
      format?.supported === true
        ? planWaveformTransfer(sizeBytes)
        : ({ mode: 'refused', totalBytes: sizeBytes, reason: 'too_large' } as const);
    const backendExecutable = this.backendFor(uri, format, sizeBytes);
    const source =
      format?.supported === true && (plan.mode !== 'refused' || backendExecutable !== undefined)
        ? await openWaveformByteSource(uri, sizeBytes)
        : undefined;
    return new WaveformDocument(uri, format, sizeBytes, plan, source, backendExecutable);
  }

  /**
   * The backend executable for this file, or `undefined` for the byte path.
   *
   * Only for a file on the extension host's own disk (`file:`; under Remote
   * SSH that is the remote machine), in a format the backend reads, that is
   * not empty: an empty file keeps its notice.
   */
  private backendFor(uri: vscode.Uri, format: WaveformFormat | undefined, sizeBytes: number): string | undefined {
    if (this.deps.backend === undefined) return undefined;
    if (uri.scheme !== 'file' || sizeBytes <= 0) return undefined;
    if (format?.supported !== true || !BACKEND_FORMAT_TOKENS.has(format.token)) return undefined;
    const location = this.deps.backend.locate();
    return location.available ? location.executable : undefined;
  }

  /**
   * Synchronous on purpose — see the `void send()` comment below. The
   * interface allows `void`, and returning a promise that waits on the webview
   * is the one thing this method must never do.
   */
  resolveCustomEditor(document: WaveformDocument, panel: vscode.WebviewPanel): void {
    // Sampled BEFORE `recordOpen`, which is what marks the installation as
    // having opened a file. Read afterwards it would be `true` on the very
    // first open, and the Dart side's nudge policy would put a capability
    // nudge exactly where it must never appear. See `webview/host-session.ts`.
    const openedFileBefore = this.deps.hasOpenedBefore?.() === true;
    const notice = noticeFor(document);
    // A file too large for bytes that the backend is planned to serve is
    // delivered only if the app speaks the backend and the process starts:
    // `send` records that open once it knows. Every other open is decided now.
    const openDecided = notice !== undefined || document.plan.mode !== 'refused';
    if (openDecided) this.recordOpen(document, notice === undefined);
    this.deps.sink.append(
      `   ${document.displayName}: resolving (${document.format?.token ?? 'unknown'}, ` +
        `${document.plan.mode}${document.backendExecutable !== undefined ? ', backend available' : ''})`,
    );

    if (notice !== undefined) {
      panel.webview.options = { enableScripts: false };
      panel.webview.html = renderNoticeHtml(notice);
      this.deps.sink.append(`   ${document.displayName}: ${notice.logLine}`);
      // A link to this file is told at once that nothing will load, rather
      // than waiting out its timeout for an answer no app will send.
      const refused = new WaveformLoadWatch();
      refused.markFailed();
      const unavailable = { request: () => Promise.resolve({ outcome: 'unavailable' } as const) };
      if (this.deps.adoptLinkPanel !== undefined) {
        const release = this.deps.adoptLinkPanel(document.uri, { highlights: unavailable, load: refused, wcp: unavailable });
        panel.onDidDispose(() => release());
      }
      // The API lists this tab too, and answers a call on it `load-failed`.
      const viewerTab = this.deps.adoptViewerTab?.({
        uri: document.uri,
        fileName: document.displayName,
        formatToken: document.format?.token,
        highlights: unavailable,
        load: refused,
        values: { freshValuesAt: () => Promise.resolve({ snapshot: { values: new Map<string, string>() }, settledBy: 'closed' as const }) },
        hierarchy: () => Promise.resolve(undefined),
        selectedSignal: () => undefined,
        noteSelected: () => undefined,
        wcp: unavailable,
      });
      if (viewerTab !== undefined) {
        viewerTab.loaded(false);
        if (panel.active) viewerTab.activate();
        panel.onDidChangeViewState((event) => {
          if (event.webviewPanel.active) viewerTab.activate();
        });
        panel.onDidDispose(() => viewerTab.release());
      }
      return;
    }

    // Once per panel: `send` runs again after a context release, and an open
    // left undecided above is recorded by whichever path decides it first.
    // A panel closed (or a payload never staged) before then records nothing:
    // the file was neither delivered nor refused.
    let openRecorded = openDecided;
    const recordDecidedOpen = (delivered: boolean): void => {
      if (openRecorded) return;
      openRecorded = true;
      this.recordOpen(document, delivered);
    };

    // RTL annotation's half of the bridge. Created before the message listener because
    // the listener routes into it, and adopted as the window's live waveform
    // only once — see `adoptValueSource`.
    const values = new WebviewValueSource({
      post: (frame) => panel.webview.postMessage(frame),
      onCursorMoved: () => {
        this.deps.refreshAnnotations?.();
      },
    });
    const releaseValueSource = this.deps.adoptValueSource?.(values);

    // The inbound-highlight destination for this tab. Same lifetime and the
    // same adoption stack as the value source above — one panel, two roles,
    // both released together in `onDidDispose`.
    const highlights = new WebviewHighlightTarget({
      post: (frame) => panel.webview.postMessage(frame),
    });
    const releaseHighlightTarget = this.deps.adoptHighlightTarget?.(highlights);

    // The app's "this waveform is open" answer, which a link waits for before
    // it asks this tab to select anything. Same lifetime as the two above.
    const load = new WaveformLoadWatch();

    // The app's own WCP handlers, reached over the bridge: a cursor with no
    // signal (links, terminal times, the API), removing a signal, a value at
    // any time. Same lifetime as the highlight target.
    const wcp = new WebviewWcpRelay({
      post: (frame) => panel.webview.postMessage(frame),
    });
    const releaseLinkPanel = this.deps.adoptLinkPanel?.(document.uri, { highlights, load, wcp });

    // The terminal's times and names act on this tab. Its names come from the
    // VCD header, read once and only when a line first asks; the other
    // formats keep their hierarchy inside the app, which the bridge cannot
    // be asked, so for them no name is offered (a time still is).
    const terminalTab = new WaveformTerminalTab({
      fileName: document.displayName,
      formatToken: document.format?.token,
      headerSource: document.byteSource,
      highlights,
      load,
      wcp,
      reveal: () => panel.reveal(undefined, false),
    });
    const terminal = this.deps.adoptTerminalTarget?.(terminalTab.target);

    // The public viewer API acts on this tab through the same objects
    // (highlights, values, load, wcp) and shares the terminal tab's names and
    // selected signal, so the two never disagree about either.
    const viewerTab = this.deps.adoptViewerTab?.({
      uri: document.uri,
      fileName: document.displayName,
      formatToken: document.format?.token,
      highlights,
      load,
      values,
      hierarchy: terminalTab.target.hierarchy,
      selectedSignal: terminalTab.target.selectedSignal,
      noteSelected: terminalTab.target.noteSelected,
      wcp,
      // Focus stays where it is, as `openDocument` leaves it by default.
      reveal: () => panel.reveal(undefined, true),
    });
    if (panel.active) {
      terminal?.activate();
      viewerTab?.activate();
    }
    panel.onDidChangeViewState((event) => {
      if (event.webviewPanel.active) {
        terminal?.activate();
        viewerTab?.activate();
      }
    });

    // The Cross-Probe dock tab's state. Constructed here, before the message
    // listener that routes into it, and subscribed from construction rather
    // than from `open()`: the window's CXP peer starts on a settle delay and
    // this subscription is what carries the first real snapshot down when it
    // does. Same `open()`/`close()` lifetime as the two above.
    const crossProbeBridge = new WebviewCrossProbeBridge({
      post: (frame) => panel.webview.postMessage(frame),
      crossProbe: this.deps.crossProbe?.(),
    });

    // The app's Generate RTL Stems dialog asks this for its file reads and
    // its save. Constructed before the listener that routes into it.
    const stemsFs = this.deps.stemsHostFs;
    const stemsHost =
      stemsFs === undefined
        ? undefined
        : new StemsHostBridge<vscode.Uri>({
            post: (frame) => panel.webview.postMessage(frame),
            fs: stemsFs,
            ...(this.deps.onStemsSaved !== undefined ? { onSaved: this.deps.onStemsSaved } : {}),
          });
    // Adopted for the command once the app is listening (after the bytes are
    // posted), released whenever it stops listening.
    let releaseStemsTarget: (() => void) | undefined;
    const releaseStems = (): void => {
      releaseStemsTarget?.();
      releaseStemsTarget = undefined;
    };

    let firstFrame = deferred();
    // What the app's shim reported at first frame: whether it speaks the
    // backend. Reset with `firstFrame` when the webview is rebuilt.
    let firstFrameDetail: Record<string, unknown> | undefined;
    // The relay to this tab's backend process, while one runs. One process
    // per tab: the protocol's request ids are the webview client's own, so
    // two tabs on one process would collide, and a tab's process dies with
    // the tab.
    let relay: BackendRelay | undefined;
    const stopRelay = (): void => {
      relay?.dispose();
      relay = undefined;
    };
    // The ONE `onDidReceiveMessage` listener for this panel. A webview
    // delivers to every registered listener, so a second one would relay
    // each telemetry event twice and split CXP routing across two places.
    panel.webview.onDidReceiveMessage((message: unknown) => {
      handleWebviewMessage(message, {
        extensionUri: this.deps.extensionUri,
        sink: this.deps.sink,
        ...(this.deps.recordTelemetryFromWebview !== undefined
          ? { recordTelemetryFromWebview: this.deps.recordTelemetryFromWebview }
          : {}),
        // The ONE router for this panel's CXP frames. Each claimant is
        // asked in turn and the first to claim wins; nothing here logs a
        // claimed frame, because the standing value query answers on every
        // cursor move and a line per answer would bury the output channel.
        onCxpEnvelope: (envelope) =>
          acceptOpenAck(envelope, load, viewerTab) ||
          values.accept(envelope) ||
          highlights.accept(envelope) ||
          wcp.accept(envelope) ||
          acceptItemNotice(envelope, viewerTab) ||
          crossProbeBridge.accept(envelope) ||
          stemsHost?.accept(envelope) === true ||
          // Read at message time, not at resolve time: a tab the user drags
          // into another group keeps working, because `panel.viewColumn`
          // tracks the move.
          this.acceptSelection(envelope, panel.viewColumn, (selection) => {
            // The API's events and the terminal's selected signal both come
            // from the one announcement.
            viewerTab?.selectionChanged(selection);
            terminalTab.selectionChanged(selectedSignalOf(selection));
          }),
        onDiagnostic: (diagnostic) => {
          if (diagnostic.kind === 'first-frame') {
            firstFrameDetail = diagnostic.detail;
            firstFrame.resolve();
          }
        },
        onBackendMessage: (raw) => {
          relay?.acceptFromWebview(raw);
        },
      });
    });

    let disposed = false;
    panel.onDidDispose(() => {
      disposed = true;
      values.close();
      releaseValueSource?.();
      // Settles every in-flight highlight `unavailable` rather than leaving
      // a peer's `request_highlight` waiting out the full timeout on a
      // panel that is already gone.
      highlights.close();
      releaseHighlightTarget?.();
      wcp.close();
      load.close();
      releaseLinkPanel?.();
      terminal?.release();
      viewerTab?.release();
      // Releases the window-level cross-probe subscription, so a closed tab
      // stops costing a snapshot push on every peer change for the rest of
      // the session.
      crossProbeBridge.close();
      stemsHost?.close();
      releaseStems();
      // The backend process dies with its tab.
      stopRelay();
      this.deps.sink.append(`   ${document.displayName}: panel disposed`);
      // Unblocks a transfer that is waiting on a first frame that will now
      // never arrive, so `send` returns instead of holding the descriptor for
      // the watchdog's full 30 s.
      firstFrame.resolve();
    });

    const send = async (): Promise<void> => {
      const staged = await renderWaveCruxWebview(
        panel.webview,
        this.deps.extensionUri,
        this.deps.sink,
      );
      if (!staged) return;
      // The app installs its `window` message listener during bootstrap,
      // before `runApp`, so first frame is a *sufficient* signal that a posted
      // frame will be received — and the earliest one the shim already
      // reports. The timeout is a fallback, not a design: posting into a
      // webview that never booted is harmless, and never posting because a
      // single diagnostic went missing would not be.
      await Promise.race([firstFrame.promise, delay(FIRST_FRAME_WAIT_MS)]);
      if (disposed) {
        this.deps.sink.append(`   ${document.displayName}: transfer abandoned (panel gone)`);
        return;
      }
      // Before the bytes, not after: the app decides whether a slow parse
      // may raise a capability nudge the moment that parse finishes, and a
      // session frame arriving after the waveform would lose the race on
      // exactly the large files the nudge exists for. Re-posted after a
      // context release for the same reason — the rebuilt app has forgotten
      // everything it was told.
      await panel.webview.postMessage(hostSessionFrame({ openedFileBefore }));
      const source = document.byteSource;
      if (source === undefined) return;
      const launcher = this.deps.backend;
      const executable = document.backendExecutable;
      const speaksBackend =
        launcher !== undefined && executable !== undefined && webviewSpeaksBackend(firstFrameDetail);
      let throughBackend = false;
      if (speaksBackend) {
        // The backend path: the file stays where it is, the process beside
        // it answers what the viewer asks, and only those frames cross. The
        // app is told to use it only once the process has printed its
        // preamble: one that cannot run here (a noexec extensions directory,
        // a missing shared library) leaves the tab on the byte path below.
        stopRelay();
        let announced = false;
        const candidate = new BackendRelay({
          process: launcher.start(executable),
          allowedPath: document.uri.fsPath,
          post: (message) => panel.webview.postMessage(message),
          log: (line) => this.deps.sink.append(line),
          // A process that never started is the fallback's business, not a
          // warning: the tab opens through bytes.
          onEnded: (reason) => {
            if (announced) this.deps.onBackendEnded?.(document.displayName, reason);
          },
        });
        relay = candidate;
        let failure: string | undefined;
        try {
          await candidate.ready;
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
        }
        // Closed, or released and sent again, while the process started.
        if (disposed || relay !== candidate) {
          candidate.dispose();
          return;
        }
        if (failure === undefined && candidate.isEnded) failure = 'the backend stopped as it started';
        if (failure === undefined) {
          announced = true;
          throughBackend = true;
          recordDecidedOpen(true);
          await panel.webview.postMessage(
            openWaveformBackendFrame({ path: document.uri.fsPath, displayName: document.displayName }),
          );
          this.deps.sink.append(`   ${document.displayName}: opened through the backend (${executable})`);
        } else {
          stopRelay();
          this.deps.sink.append(`   ${document.displayName}: the backend did not start (${failure}); sending bytes`);
        }
      }
      if (!throughBackend) {
        if (executable !== undefined && !speaksBackend) {
          this.deps.sink.append(
            `   ${document.displayName}: the viewer does not report the backend; sending bytes`,
          );
        }
        if (document.plan.mode === 'refused') {
          // Only reachable when the backend was planned for a file too large
          // for bytes and the app cannot use it or the process did not start:
          // the notice the resolve step would have shown, shown now.
          const notice = noticeFor(document, { ignoreBackend: true });
          if (notice !== undefined) {
            panel.webview.options = { enableScripts: false };
            panel.webview.html = renderNoticeHtml(notice);
            this.deps.sink.append(`   ${document.displayName}: ${notice.logLine}`);
          }
          recordDecidedOpen(false);
          load.markFailed();
          return;
        }
        const frames = await streamWaveform(source, {
          displayName: document.displayName,
          plan: document.plan,
          transferId: `${document.uri.toString()}#${Date.now()}`.slice(-64),
          post: (frame) => panel.webview.postMessage(frame),
          isCancelled: () => disposed,
        });
        this.deps.sink.append(
          `   ${document.displayName}: ${document.sizeBytes} bytes in ${frames} frame(s) ` +
            `(${document.plan.mode})`,
        );
      }
      // The waveform is on its way, so this panel can now be asked what
      // signals are worth. The app answers the standing query again once its
      // parse finishes — see `HostAnnotationValueService`, which listens to
      // the waveform source as well as the cursor precisely so an annotation
      // does not wait for the user to nudge the cursor.
      values.open();
      // …and asked to bring a signal into view. Opened at the same moment
      // and not earlier: a `request_highlight` posted before the waveform
      // is on its way would be answered against an empty viewer, and
      // `honored: false` for "the bytes have not landed yet" is a worse
      // answer to a peer than "no waveform is open".
      highlights.open();
      // …and asked to run WCP commands, from the same moment for the same
      // reason.
      wcp.open();
      // …and told who this window can cross-probe with. Posted after the
      // first frame like everything else here, and again on every change:
      // the panel is a dock tab the user may open at any point, so the state
      // has to be there waiting rather than fetched when the tab is shown.
      crossProbeBridge.open();
      // …and offered to the Generate RTL Stems command. Released first, so a
      // reload after a context release does not adopt the panel twice.
      releaseStems();
      if (stemsHost !== undefined) {
        releaseStemsTarget = this.deps.adoptStemsTarget?.({
          isActive: () => panel.active,
          openDialog: () => {
            void panel.webview.postMessage(stemsOpenDialogFrame());
          },
        });
      }
      this.deps.refreshAnnotations?.();
    };

    // Deliberately NOT awaited. `resolveCustomEditor`'s promise is VSCode's
    // signal that the editor is ready; the webview's content is not created
    // until it resolves. `send` waits for the app's first frame before posting
    // bytes, so awaiting it here deadlocks: VSCode waits for the provider, the
    // provider waits for a frame from a webview VSCode has not built yet, and
    // the tab sits blank until the first-frame watchdog gives up. Measured —
    // this is what a blank waveform tab with a "resolving" line and no `boot`
    // diagnostic means.
    void send();

    // The size-dependent half of the retention policy. Above the threshold the
    // webview is torn down when the tab is hidden and rebuilt when it comes
    // back — a Flutter cold start plus a re-parse, paid only by the documents
    // whose retained context is worth more than that. See `retention.ts`.
    if (releaseContextWhenHidden(document.sizeBytes)) {
      let released = false;
      panel.onDidChangeViewState(() => {
        if (disposed) return;
        // A tab the backend serves holds only what it shows, so it keeps its
        // context: releasing it would restart the process and reopen the
        // file on every tab switch, for no memory worth having back.
        if (relay !== undefined && !relay.isEnded) return;
        if (!panel.visible && !released) {
          released = true;
          panel.webview.html = '';
          // The webview is gone until it comes back. Saying so now turns an
          // inbound highlight during the release into an immediate "no
          // waveform is open" instead of a five-second wait on a document
          // that no longer has a message listener.
          highlights.close();
          wcp.close();
          // The rebuilt app has forgotten everything it was told: its cursor
          // starts over, nothing is selected, it reports its own list, and
          // the waveform is not open in it until it answers again. The API's
          // state and the terminal's selected signal say so now, not what the
          // old webview had.
          viewerTab?.contextReleased();
          terminalTab.selectionChanged(undefined);
          // Nothing is listening for a dialog request until the rebuild.
          releaseStems();
          // The rebuilt app opens the file again, through a new process.
          stopRelay();
          // The rebuilt webview is sent the bytes again and answers again.
          load.reset();
          this.deps.sink.append(`   ${document.displayName}: context released (hidden)`);
          return;
        }
        if (panel.visible && released) {
          released = false;
          // A fresh gate: the rebuilt webview boots from scratch, so the old
          // resolved promise would let the re-send race the new listener.
          firstFrame = deferred();
          firstFrameDetail = undefined;
          this.deps.sink.append(`   ${document.displayName}: reloading from the open descriptor`);
          void send();
        }
      });
    }
  }

  /**
   * Claim an inbound envelope that is the app announcing its selection, and
   * hand its design path on for the editor to follow.
   *
   * Returns `true` for **every** `notify_selection`, including one this
   * extension does nothing with (a marker, a cleared selection). Claiming it
   * either way is the point: the emitter announces on every cursor move, so
   * an unclaimed one would be logged by `handleWebviewMessage`'s fall-through
   * and turn the output channel into a scroll of frames the moment somebody
   * drags the cursor.
   *
   * The opt-in check is deliberately *not* here — it is in host-core's
   * `revealDesignPathInEditor`, one call downstream — so that the setting is
   * read live, in one place, by everything that could navigate.
   */
  private acceptSelection(
    envelope: unknown,
    panelColumn: number | undefined,
    onSelection: (selection: WebviewSelection) => void,
  ): boolean {
    const selection = parseWebviewSelection(envelope);
    if (selection === undefined) return false;
    onSelection(selection);
    const designPath = designPathOf(selection);
    if (designPath !== undefined) this.deps.onWaveformSelection?.(designPath, panelColumn);
    return true;
  }

  /** Fire the funnel events for one open, and persist the first-open flag. */
  private recordOpen(document: WaveformDocument, delivered: boolean): void {
    const record = this.deps.recordTelemetry;
    if (record === undefined) return;
    const first = delivered && this.deps.hasOpenedBefore?.() !== true;
    for (const event of openTelemetryEvents(document, { first, delivered })) record(event);
    if (first) this.deps.markOpened?.();
  }
}

/**
 * `file.opened` — and, on the first delivered open of an installation,
 * `file.first_opened`.
 *
 * `size_bucket` is host-core's coarse bucket and **never** a byte count (file
 * sizes are never sent); the byte count is consumed by
 * `telemetrySizeBucket` here and never leaves this function.
 *
 * `delivered` and `reason` are on the event because a refusal is still a
 * person bringing a waveform to the editor. Without them a query cannot tell
 * "nobody has FSDB" from "everybody with FSDB gave up", and those two answers
 * point at opposite roadmaps. `file.first_opened` deliberately does **not**
 * fire for a refusal: nothing was opened.
 *
 * [options.delivered] is the caller's to say, not the document's byte source:
 * a file too large for bytes holds one while the backend is planned, and is
 * refused after all when the app or the process cannot use it.
 */
export function openTelemetryEvents(
  document: WaveformDocument,
  options: { readonly first: boolean; readonly delivered: boolean },
): readonly telemetry.TelemetryEvent[] {
  const { delivered } = options;
  const opened: telemetry.TelemetryEvent = {
    name: telemetry.TELEMETRY_EVENTS.fileOpened,
    properties: {
      format: document.format?.token ?? 'unknown',
      size_bucket: telemetry.telemetrySizeBucket(document.sizeBytes),
      delivered,
      ...(delivered ? {} : { reason: refusalReason(document) }),
    },
  };
  if (!delivered || !options.first) return [opened];
  return [opened, { name: telemetry.TELEMETRY_EVENTS.firstFileOpened }];
}

/** Why a document was not delivered, as a closed telemetry token. */
export function refusalReason(document: WaveformDocument): string {
  if (document.format === undefined) return 'unrecognized';
  if (!document.format.supported) return 'format_unsupported';
  if (document.plan.mode === 'refused') return document.plan.reason;
  return 'unknown';
}

/**
 * The notice to render instead of the app, or `undefined` to render the app.
 *
 * A file too large for bytes gets no notice when the backend will serve it;
 * [options.ignoreBackend] asks for the notice anyway, for the app that turned
 * out not to speak the backend.
 */
export function noticeFor(
  document: WaveformDocument,
  options: { readonly ignoreBackend?: boolean } = {},
): { title: string; message: string; logLine: string } | undefined {
  if (document.format !== undefined && !document.format.supported) {
    return {
      // Matches `fsdbWebUnsupportedTitle` / `fsdbWebUnsupportedMessage` in the
      // WaveCrux app's ARB: same limitation, same voice, one clause changed
      // because the thing that cannot run fsdb2vcd here is an editor panel and
      // not a browser tab.
      title: vscode.l10n.t('FSDB needs the desktop app'),
      message: vscode.l10n.t(
        'FSDB is a proprietary Synopsys format. WaveCrux converts it with your local Synopsys tools (fsdb2vcd), which a VSCode editor panel cannot run. Open this file in the WaveCrux desktop app, or convert it to VCD or FST first and open that here.',
      ),
      logLine: 'fsdb — refused, desktop app required',
    };
  }
  if (document.plan.mode !== 'refused') return undefined;
  if (document.backendExecutable !== undefined && options.ignoreBackend !== true) return undefined;
  if (document.plan.reason === 'empty') {
    return {
      title: vscode.l10n.t('This waveform is empty'),
      message: vscode.l10n.t(
        'The file has no contents. A simulation that failed before its first write leaves a file this size; check the simulator’s log, then reopen this file once it has data.',
      ),
      logLine: 'empty — refused',
    };
  }
  return {
    title: vscode.l10n.t('This waveform is too large for the editor panel'),
    message: vscode.l10n.t(
      'The editor panel loads a waveform entirely into memory, which caps it at {0} MB. Open this file in the WaveCrux desktop app, which streams from disk and has no such limit.',
      Math.floor(MAX_OPEN_BYTES / (1024 * 1024)),
    ),
    logLine: 'too large — refused',
  };
}

/**
 * Claim the app's answer to a delivered waveform for the panel's load watch,
 * and tell the viewer API whether it opened. Returns whether it was one.
 */
export function acceptOpenAck(
  envelope: unknown,
  load: Pick<WaveformLoadWatch, 'accept'>,
  viewerTab: Pick<ViewerTabHandle, 'loaded'> | undefined,
): boolean {
  const honored = openArtifactAckHonored(envelope);
  if (honored === undefined) return false;
  load.accept(envelope);
  viewerTab?.loaded(honored);
  return true;
}

/**
 * Claim the app's `crux.item_added` / `crux.item_removed` notice for the
 * viewer API. Returns whether it was one.
 */
export function acceptItemNotice(
  envelope: unknown,
  viewerTab: Pick<ViewerTabHandle, 'itemsChanged'> | undefined,
): boolean {
  const notice = parseItemNotice(envelope);
  if (notice === undefined) return false;
  viewerTab?.itemsChanged(notice);
  return true;
}

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve: () => resolve() };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
