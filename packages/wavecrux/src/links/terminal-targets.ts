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
import { LINK_LOAD_TIMEOUT_MS } from './waveform-panels';
import type { HierarchyLookup } from './sim-text';
import { readVcdHierarchy, type HeaderByteSource } from './vcd-hierarchy';

/** One open waveform, as a terminal link sees it. */
export interface WaveformTerminalTarget extends WaveformLinkPanel {
  /** The tab's file name, for the sentences a click can show. */
  readonly fileName: string;
  /**
   * The names of the dump, or `undefined` when they cannot be known (a format
   * whose header the host does not read, or one that failed to read).
   */
  readonly hierarchy: () => Promise<HierarchyLookup | undefined>;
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
      readonly reveal: () => void;
    },
  ) {
    this.target = {
      fileName: options.fileName,
      highlights: options.highlights,
      load: options.load,
      // Only VCD: the other formats keep their hierarchy inside the app, which
      // the bridge cannot be asked, so for them no name is offered.
      hierarchy: () => {
        if (options.formatToken !== 'vcd' || options.headerSource === undefined) {
          return Promise.resolve(undefined);
        }
        this.hierarchyRead ??= readVcdHierarchy(options.headerSource);
        return this.hierarchyRead;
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
  | { readonly kind: 'time'; readonly time: string; readonly timePs?: number }
  | { readonly kind: 'name'; readonly path: string };

/** What a click did. */
export type TerminalOutcome =
  /** The cursor is at the time. */
  | { readonly kind: 'placed' }
  /** The app placed the cursor somewhere else; [detail] is its reason. */
  | { readonly kind: 'time-not-exact'; readonly detail: string }
  /** A time, with no signal selected to place it through. */
  | { readonly kind: 'needs-selection' }
  /** The variable is added and selected. */
  | { readonly kind: 'selected' }
  /** The app did not find the name. */
  | { readonly kind: 'not-found' }
  | { readonly kind: 'load-failed' }
  | { readonly kind: 'not-answered' };

/**
 * Do [action] in [target].
 *
 * A time moves the cursor the only way the app offers, through a signal: the
 * signal the user has selected there. A variable is added and selected (a
 * scope is not offered: see NEXT-crux-vscode-21-5). Both are the same
 * `request_highlight` a peer sends, so the app resolves and places exactly as
 * it does for one.
 */
export async function runTerminalAction(
  action: TerminalAction,
  target: WaveformTerminalTarget,
  timeoutMs: number = LINK_LOAD_TIMEOUT_MS,
): Promise<TerminalOutcome> {
  let element: { readonly kind: string; readonly path: string };
  if (action.kind === 'time') {
    const selected = target.selectedSignal();
    if (selected === undefined) return { kind: 'needs-selection' };
    element = selected;
  } else {
    element = { kind: 'signal', path: action.path };
  }
  const load = await target.load.wait(timeoutMs);
  if (load === 'failed') return { kind: 'load-failed' };
  if (load !== 'loaded') return { kind: 'not-answered' };
  const answer = await target.highlights.request({
    element,
    metadata: action.kind === 'time' && action.timePs !== undefined ? { 'crux.time_ps': action.timePs } : {},
    ...(action.kind === 'time' ? { time: action.time } : {}),
  });
  switch (answer.outcome) {
    case 'honored':
      if (action.kind === 'name') {
        // The viewer now has this signal selected without having said so.
        target.noteSelected(element);
        return { kind: 'selected' };
      }
      return answer.detail !== undefined ? { kind: 'time-not-exact', detail: answer.detail } : { kind: 'placed' };
    case 'refused':
      return { kind: 'not-found' };
    default:
      return { kind: 'not-answered' };
  }
}
