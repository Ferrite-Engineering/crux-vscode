/**
 * User-facing strings for "what drives this".
 *
 * A few reuse host-core's exact source strings on purpose — matching the
 * string that already ships (and is already translated in every extension's
 * bundle, via `tool/sync-l10n.mjs`) rather than writing a near-duplicate
 * that would need its own translation and would read as a second voice for
 * the same situation.
 */
import * as vscode from 'vscode';

/** Reuses `editor/strings.ts`'s exact source string — same situation, same words. */
export function noEditorSelectionMessage(): string {
  return vscode.l10n.t('Select an identifier in the editor first.');
}

/**
 * An identifier is selected, but the workspace has no netlist index at all.
 * Says what is missing and how to make it: WaveCrux writes the `.stems`
 * file from the HDL sources, in a VS Code waveform tab (EDACrux: Generate
 * RTL Stems) or on the desktop (Tools, Generate RTL Stems).
 */
export function noStemsIndexMessage(): string {
  return vscode.l10n.t(
    'NetCrux found no netlist index (a .stems file) in this workspace, so it cannot map this name to a design path. Create one with EDACrux: Generate RTL Stems in a WaveCrux waveform tab, or in WaveCrux Desktop with Tools > Generate RTL Stems, save it inside this folder, then run this command again.',
  );
}

/** A netlist index exists, but it has no entry for [identifier]. */
export function notInStemsIndexMessage(identifier: string): string {
  return vscode.l10n.t(
    '"{0}" is not in the netlist index (.stems) found in this workspace. Check that the index was generated from the design that contains it.',
    identifier,
  );
}

/** Reuses `editor/strings.ts`'s exact source string for the same quick-pick. */
export function pickElementPlaceholder(): string {
  return vscode.l10n.t('Which element did you mean?');
}

/** NetCrux acked but declined to show [path]. [reason] is NetCrux's own explanation, if it gave one. */
export function netCruxDeclinedMessage(path: string, reason: string | undefined): string {
  return reason === undefined
    ? vscode.l10n.t('NetCrux could not show {0}.', path)
    : vscode.l10n.t('NetCrux could not show {0}: {1}', path, reason);
}

/** NetCrux honoured the request but said part of the answer is elsewhere: [reason] is its own words. */
export function netCruxPartialMessage(path: string, reason: string): string {
  return vscode.l10n.t('NetCrux showed {0}: {1}', path, reason);
}

/** The socket connected but no ack ever arrived. */
export function netCruxAckTimeoutMessage(): string {
  return vscode.l10n.t('NetCrux did not respond in time. It may be busy; try again in a moment.');
}

/**
 * NetCrux answered and refused this window's handshake, even after its
 * discovery file was read again and the dial retried. It is running, so
 * "could not reach" would be the wrong diagnosis.
 */
export function netCruxUnauthorizedMessage(): string {
  return vscode.l10n.t(
    'NetCrux is running but refused the connection from this window. Restart NetCrux and try again.',
  );
}

/** The peer's manifest was found but the socket could not be reached. */
export function netCruxUnreachableMessage(): string {
  return vscode.l10n.t('Could not reach NetCrux. It may have just closed.');
}

/**
 * No peer, but NetCrux is installed locally. This states
 * the outcome plainly rather than apologising for the missing peer, and
 * says what the user has to do: launching NetCrux does not load a design
 * or highlight anything, so the design has to be opened there and the
 * command run again.
 */
export function netCruxInstalledOfferLaunchMessage(path: string): string {
  return vscode.l10n.t(
    'NetCrux Desktop is installed but not running. Launch it, open the design that contains {0}, then run this command again to highlight it.',
    path,
  );
}

/** Label on the "installed, offer to launch" message's one button. */
export function launchNetCruxLabel(): string {
  return vscode.l10n.t('Launch NetCrux');
}

/** Shown after the user asks to launch NetCrux. */
export function launchingNetCruxMessage(): string {
  return vscode.l10n.t(
    'Launching NetCrux. Open your design there, then run this command again to highlight the net.',
  );
}

/**
 * No peer, and NetCrux is not installed. This states what NetCrux Desktop
 * is *for* rather than apologising for the editor's lack of a canvas:
 * sending the user to it is the outcome, not a consolation prize.
 */
export function netCruxNotInstalledBoundaryMessage(path: string): string {
  return vscode.l10n.t(
    'NetCrux Desktop draws the schematic and traces the cone of influence. Install it and open the design that contains {0}, and this command highlights it on the canvas.',
    path,
  );
}

/** Show in Schematic: the active editor is not a file on disk (untitled, or a virtual document). */
export function saveFileFirstMessage(): string {
  return vscode.l10n.t(
    'Save this file to disk first, then run Show in Schematic (NetCrux) again.',
  );
}

/** Show in Schematic, no peer, NetCrux installed: [path] is `<file>:<lines>`. */
export function netCruxInstalledOfferLaunchForSourceMessage(path: string): string {
  return vscode.l10n.t(
    'NetCrux Desktop is installed but not running. Launch it, open the design that contains {0}, then run Show in Schematic (NetCrux) again.',
    path,
  );
}

/** Shown after the user asks to launch NetCrux from Show in Schematic. */
export function launchingNetCruxForSourceMessage(): string {
  return vscode.l10n.t(
    'Launching NetCrux. Open your design there, then run Show in Schematic (NetCrux) again.',
  );
}

/** Show in Schematic, no peer, NetCrux not installed: [path] is `<file>:<lines>`. */
export function netCruxNotInstalledBoundaryForSourceMessage(path: string): string {
  return vscode.l10n.t(
    'NetCrux Desktop draws the schematic. Install it and open the design that contains {0}, and Show in Schematic (NetCrux) selects what those lines became.',
    path,
  );
}

/** Label on the boundary message's one button. */
export function getNetCruxLabel(): string {
  return vscode.l10n.t('Get NetCrux');
}
