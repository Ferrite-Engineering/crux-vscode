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
import type { HierarchyEntry, HierarchyLookup } from './sim-text';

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
  /** Bring the tab to the front. */
  readonly reveal: () => void;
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
  | { readonly kind: 'name'; readonly path: string; readonly entry: HierarchyEntry };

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
  /** The scope is revealed in the signal tree. */
  | { readonly kind: 'revealed' }
  /** The app did not find the name. */
  | { readonly kind: 'not-found' }
  | { readonly kind: 'load-failed' }
  | { readonly kind: 'not-answered' };

/**
 * Do [action] in [target].
 *
 * A time moves the cursor the only way the app offers, through a signal: the
 * signal the user has selected there. A variable is added and selected; a
 * scope is revealed in the signal tree. All three are the same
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
    element = { kind: action.entry === 'scope' ? 'scope' : 'signal', path: action.path };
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
      if (action.kind === 'name') return { kind: action.entry === 'scope' ? 'revealed' : 'selected' };
      return answer.detail !== undefined ? { kind: 'time-not-exact', detail: answer.detail } : { kind: 'placed' };
    case 'refused':
      return { kind: 'not-found' };
    default:
      return { kind: 'not-answered' };
  }
}
