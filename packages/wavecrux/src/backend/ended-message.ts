/**
 * The warning shown when a tab's backend stops while the tab is open.
 *
 * Each reason has one whole sentence in the l10n bundles, so a Japanese,
 * Korean or Chinese user reads no English clause inside a translated one.
 * The only arguments are the file's name, an exit code and a signal name;
 * the relay's English words and the stderr tail stay in the output channel.
 */
import * as vscode from 'vscode';
import type { BackendEndReason } from './relay';

export function backendEndedMessage(displayName: string, reason: BackendEndReason): string {
  switch (reason.kind) {
    case 'exit':
      return vscode.l10n.t(
        'The WaveCrux backend for {0} exited with code {1}. Close the tab and open the file again to restart it.',
        displayName,
        reason.code,
      );
    case 'signal':
      return vscode.l10n.t(
        'The WaveCrux backend for {0} was stopped by signal {1}. Close the tab and open the file again to restart it.',
        displayName,
        reason.signal,
      );
    case 'protocol':
    case 'start':
      return vscode.l10n.t(
        'The WaveCrux backend for {0} stopped unexpectedly. The WaveCrux output says why. Close the tab and open the file again to restart it.',
        displayName,
      );
  }
}
