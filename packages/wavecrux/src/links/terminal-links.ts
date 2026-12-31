/**
 * Simulation times and hierarchical names in the terminal, as links into the
 * waveform that is open.
 *
 * VS Code asks every terminal link provider about every line. This one
 * answers only while a waveform tab is open in this window, so with none open
 * nothing is underlined and no link is dead. The matching is `sim-text.ts`;
 * what a click does is `terminal-targets.ts`; the dump's names are read from
 * the VCD header in `vcd-hierarchy.ts`.
 *
 * A Remote SSH window works the same way: the extension host runs beside the
 * terminal and the file.
 */
import * as vscode from 'vscode';
import { findHierarchyPaths, findSimulatorTimes } from './sim-text';
import {
  runTerminalAction,
  type TerminalAction,
  type TerminalOutcome,
  type WaveformTerminalTargets,
} from './terminal-targets';

/** Every sentence these links show. */
export const waveformTerminalStrings = {
  timeTooltip: (time: string): string => vscode.l10n.t('Move the WaveCrux cursor to {0}', time),
  variableTooltip: (path: string): string => vscode.l10n.t('Add {0} to WaveCrux and select it', path),
};

/** The sentence for [outcome] that needs one, or `undefined`. */
export function terminalOutcomeMessage(outcome: TerminalOutcome, fileName: string, what: string): string | undefined {
  switch (outcome.kind) {
    case 'placed':
    case 'selected':
      return undefined;
    case 'time-not-exact':
      return vscode.l10n.t(
        'The cursor in {0} is not at {1}. The WaveCrux output says why.',
        fileName,
        what,
      );
    case 'needs-selection':
      return vscode.l10n.t(
        'Select a signal in {0} first. WaveCrux moves the cursor through the selected signal.',
        fileName,
      );
    case 'not-found':
      return vscode.l10n.t('{0} has no signal or scope named {1}.', fileName, what);
    case 'load-failed':
      return vscode.l10n.t('WaveCrux could not read {0}. The tab shows why.', fileName);
    case 'not-answered':
      return vscode.l10n.t('The waveform panel for {0} did not answer.', fileName);
  }
}

/** A terminal link carrying what to do when it is clicked. */
interface WaveformTerminalLink extends vscode.TerminalLink {
  readonly action: TerminalAction;
  readonly what: string;
}

/** Register the terminal link provider over [targets]. */
export function registerWaveformTerminalLinks(options: {
  readonly context: vscode.ExtensionContext;
  readonly targets: WaveformTerminalTargets;
  readonly log: (line: string) => void;
}): void {
  const { context, targets, log } = options;
  const make = (
    startIndex: number,
    length: number,
    tooltip: string,
    action: TerminalAction,
    what: string,
  ): WaveformTerminalLink => {
    const link = new vscode.TerminalLink(startIndex, length, tooltip) as vscode.TerminalLink & {
      action: TerminalAction;
      what: string;
    };
    link.action = action;
    link.what = what;
    return link;
  };
  const provider: vscode.TerminalLinkProvider<WaveformTerminalLink> = {
    provideTerminalLinks: async (terminalContext) => {
      const target = targets.current();
      if (target === undefined) return [];
      const found: WaveformTerminalLink[] = [];
      for (const time of findSimulatorTimes(terminalContext.line)) {
        found.push(
          make(
            time.startIndex,
            time.length,
            waveformTerminalStrings.timeTooltip(time.time),
            { kind: 'time', time: time.time, ...(time.timePs !== undefined ? { timePs: time.timePs } : {}) },
            time.time,
          ),
        );
      }
      const hierarchy = await target.hierarchy();
      if (hierarchy !== undefined) {
        for (const name of findHierarchyPaths(terminalContext.line, hierarchy)) {
          // A scope is not offered: the app's scope highlight adds every
          // signal under it rather than revealing it in the tree, which a
          // click on a log line must not do. See NEXT-crux-vscode-21-5.
          if (name.entry === 'scope') continue;
          found.push(
            make(
              name.startIndex,
              name.length,
              waveformTerminalStrings.variableTooltip(name.path),
              { kind: 'name', path: name.path },
              name.path,
            ),
          );
        }
      }
      return found;
    },
    handleTerminalLink: async (link) => {
      // Read again at the click: the user may have changed tabs since the
      // line was scanned.
      const target = targets.current();
      if (target === undefined) return;
      target.reveal();
      const outcome = await runTerminalAction(link.action, target);
      log(
        `   terminal link: ${link.action.kind} ${outcome.kind}` +
          (outcome.kind === 'time-not-exact' ? ` (${outcome.detail})` : ''),
      );
      const message = terminalOutcomeMessage(outcome, target.fileName, link.what);
      if (message === undefined) return;
      if (outcome.kind === 'load-failed') {
        void vscode.window.showErrorMessage(message);
      } else {
        void vscode.window.showInformationMessage(message);
      }
    },
  };
  context.subscriptions.push(vscode.window.registerTerminalLinkProvider(provider));
}
