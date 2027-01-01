/**
 * The waveform a terminal link acts on, and what a click does there.
 *
 * With several waveforms open, a time or a name in the terminal goes to the
 * one the user used last: the last tab that was active, and before any tab
 * was active, the last one opened. A tab is registered only once it is a
 * real viewer, so with no waveform open no terminal link is offered at all.
 *
 * No `vscode` import: everything here is driven by tests.
 */
import type { WaveformLinkPanel } from './waveform-panels';
import { LINK_LOAD_TIMEOUT_MS, cursorPlacementOf } from './waveform-panels';
import type { HierarchyEntry, HierarchyLookup } from './sim-text';
import { readVcdHierarchy, type HeaderByteSource } from './vcd-hierarchy';

/** Mirrors `kHostBridgeLookupNamesCommand`: which names the app's waveform has. */
export const LOOKUP_NAMES_COMMAND = 'wavecrux.lookupNames';

/** Mirrors `kHostBridgeRevealScopeCommand`: reveal and select a scope in the signal tree. */
export const REVEAL_SCOPE_COMMAND = 'wavecrux.revealScope';

/** WCP's code for an item the waveform does not have. */
const WCP_NOT_FOUND = 6;

/** One open waveform, as a terminal link sees it. */
export interface WaveformTerminalTarget extends WaveformLinkPanel {
  /** The tab's file name, for the sentences a click can show. */
  readonly fileName: string;
  /**
   * The names of the dump, or `undefined` when they cannot be known (a format
   * whose header the host does not read, or one that failed to read).
   */
  readonly hierarchy: () => Promise<HierarchyLookup | undefined>;
  /**
   * What [names] are in the dump: from the VCD header where the host reads
   * it, and otherwise by asking the app. `undefined` when neither can say
   * (the waveform is still loading, or the viewer does not take the question).
   */
  readonly lookupNames: (names: readonly string[]) => Promise<HierarchyLookup | undefined>;
  /** The signal the user last selected in this tab, if any. */
  readonly selectedSignal: () => { readonly kind: string; readonly path: string } | undefined;
  /**
   * Record [element] as the tab's selected signal. The app does not announce a
   * selection it made because a peer asked, so the host notes it itself.
   */
  readonly noteSelected: (element: { readonly kind: string; readonly path: string }) => void;
  /** Bring the tab to the front. */
  readonly reveal: () => void;
}

/**
 * One waveform tab's side of a terminal link: its names (read from the VCD
 * header, once, on the first line that asks), and the signal it last had
 * selected. Kept apart from the editor so the rules are tested without one.
 */
export class WaveformTerminalTab {
  private hierarchyRead: Promise<HierarchyLookup | undefined> | undefined;
  private selected: { readonly kind: string; readonly path: string } | undefined;

  readonly target: WaveformTerminalTarget;

  constructor(
    options: {
      readonly fileName: string;
      /** The format token (`vcd`, `fst`, ...), or `undefined` when unknown. */
      readonly formatToken: string | undefined;
      readonly headerSource: HeaderByteSource | undefined;
      readonly highlights: WaveformLinkPanel['highlights'];
      readonly load: WaveformLinkPanel['load'];
      readonly wcp: WaveformLinkPanel['wcp'];
      readonly reveal: () => void;
    },
  ) {
    // Only VCD: the other formats keep their hierarchy inside the app.
    const header = (): Promise<HierarchyLookup | undefined> => {
      if (options.formatToken !== 'vcd' || options.headerSource === undefined) {
        return Promise.resolve(undefined);
      }
      this.hierarchyRead ??= readVcdHierarchy(options.headerSource);
      return this.hierarchyRead;
    };
    this.target = {
      fileName: options.fileName,
      highlights: options.highlights,
      load: options.load,
      wcp: options.wcp,
      hierarchy: header,
      lookupNames: async (names) => {
        const read = await header();
        if (read !== undefined) return read;
        // A line is not held back for a waveform that is still loading.
        if ((await options.load.wait(0)) !== 'loaded') return undefined;
        return lookupNamesInApp(options.wcp, names);
      },
      selectedSignal: () => this.selected,
      noteSelected: (element) => {
        this.selected = element;
      },
      reveal: () => options.reveal(),
    };
  }

  /** The signal the viewer announced as selected (or none, when cleared). */
  selectionChanged(signal: { readonly kind: string; readonly path: string } | undefined): void {
    this.selected = signal;
  }
}

/** The app's answer about [names], or `undefined` when it gave none. */
async function lookupNamesInApp(
  wcp: WaveformLinkPanel['wcp'],
  names: readonly string[],
): Promise<HierarchyLookup | undefined> {
  const answer = await wcp.request({ command: LOOKUP_NAMES_COMMAND, data: { names: [...names] } });
  if (answer.outcome !== 'ok') return undefined;
  const found = answer.result['names'];
  if (typeof found !== 'object' || found === null || Array.isArray(found)) return undefined;
  const entries = new Map<string, HierarchyEntry>();
  for (const [name, entry] of Object.entries(found)) {
    if (entry === 'variable' || entry === 'scope') entries.set(name, entry);
  }
  return { entry: (path) => entries.get(path) };
}

/** Handed back on adoption. */
export interface WaveformTerminalHandle {
  /** This tab is now the last active one. */
  activate(): void;
  /** The tab closed. */
  release(): void;
}

/** The open waveform tabs of the window. */
export class WaveformTerminalTargets {
  private readonly targets: WaveformTerminalTarget[] = [];

  adopt(target: WaveformTerminalTarget): WaveformTerminalHandle {
    this.targets.push(target);
    return {
      activate: () => {
        const index = this.targets.indexOf(target);
        if (index < 0) return;
        this.targets.splice(index, 1);
        this.targets.push(target);
      },
      release: () => {
        const index = this.targets.indexOf(target);
        if (index >= 0) this.targets.splice(index, 1);
      },
    };
  }

  /** The tab links act on, or `undefined` when no waveform is open. */
  current(): WaveformTerminalTarget | undefined {
    return this.targets[this.targets.length - 1];
  }
}

/** What a click asks for. */
export type TerminalAction =
  | { readonly kind: 'time'; readonly time: string }
  | { readonly kind: 'name'; readonly path: string }
  | { readonly kind: 'scope'; readonly path: string };

/** What a click did. */
export type TerminalOutcome =
  /** The cursor is at the time. */
  | { readonly kind: 'placed' }
  /** The app placed the cursor somewhere else; [detail] is its reason. */
  | { readonly kind: 'time-not-exact'; readonly detail: string }
  /** The variable is added and selected. */
  | { readonly kind: 'selected' }
  /** The scope is shown and selected in the signal tree. */
  | { readonly kind: 'revealed' }
  /** The app did not find the name. */
  | { readonly kind: 'not-found' }
  | { readonly kind: 'load-failed' }
  /** No answer in time, or ([detail]) a viewer that could not take the request. */
  | { readonly kind: 'not-answered'; readonly detail?: string };

/**
 * Do [action] in [target].
 *
 * A time moves the primary cursor on its own, with the app's WCP
 * `set_cursor` (relayed, `crux.wcp_command`): nothing needs to be selected
 * first and the selection is left as it is. A variable is added and selected
 * with the same `request_highlight` a peer sends, so the app resolves it
 * exactly as it does for one. A scope is revealed in the signal tree and adds
 * nothing (a peer's scope highlight would add every signal under it).
 */
export async function runTerminalAction(
  action: TerminalAction,
  target: WaveformTerminalTarget,
  timeoutMs: number = LINK_LOAD_TIMEOUT_MS,
): Promise<TerminalOutcome> {
  const load = await target.load.wait(timeoutMs);
  if (load === 'failed') return { kind: 'load-failed' };
  if (load !== 'loaded') return { kind: 'not-answered' };
  if (action.kind === 'time') {
    const placement = cursorPlacementOf(await target.wcp.request({ command: 'set_cursor', time: action.time }));
    switch (placement.kind) {
      case 'cursor-placed':
        return { kind: 'placed' };
      case 'time-not-exact':
        return placement;
      default:
        return 'detail' in placement && placement.detail !== undefined
          ? { kind: 'not-answered', detail: placement.detail }
          : { kind: 'not-answered' };
    }
  }
  if (action.kind === 'scope') {
    const revealed = await target.wcp.request({ command: REVEAL_SCOPE_COMMAND, data: { scope_path: action.path } });
    if (revealed.outcome === 'ok') return { kind: 'revealed' };
    if (revealed.outcome === 'refused' && revealed.code === WCP_NOT_FOUND) return { kind: 'not-found' };
    return 'detail' in revealed && revealed.detail !== undefined
      ? { kind: 'not-answered', detail: revealed.detail }
      : { kind: 'not-answered' };
  }
  const element = { kind: 'signal', path: action.path };
  const answer = await target.highlights.request({ element, metadata: {} });
  switch (answer.outcome) {
    case 'honored':
      // The viewer now has this signal selected without having said so.
      target.noteSelected(element);
      return { kind: 'selected' };
    case 'refused':
      return { kind: 'not-found' };
    default:
      return { kind: 'not-answered' };
  }
}
