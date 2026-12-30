/**
 * "Show in Schematic" — the other direction of cross-probing.
 *
 * What Drives This asks about one identifier. This command asks what a line,
 * or a selected range of lines, of RTL became: it sends a running NetCrux
 * `request_highlight` for a `source` element whose path names the file and
 * the lines, and NetCrux selects and frames the cells whose synthesis `src`
 * attributes cover them.
 *
 * ### The path
 *
 * The form is CXP §8.2's `source` convention: `<file>:<line>[-<line>]`, the
 * file absolute here (an editor sends the file it has open), `/` separators
 * on every platform, lines 1-based and inclusive. A Windows path keeps its
 * drive letter and loses its backslashes; the receiver reads the last colon.
 *
 * ### The branches
 *
 * Discovery and the send are What Drives This's own (`discover-peer.ts`,
 * `send-request.ts`, the launch offer's `locate-desktop.ts`), and every
 * outcome is answered the same way: no file, no peer (launch or install
 * offer), an unreachable peer, no acknowledgement, a refused handshake, and a
 * decline with the peer's own reason (for example, that nothing maps).
 *
 * Every dependency is injected, so the decision tree runs without a socket or
 * an extension host. Never throws: it runs from a context-menu command where
 * an unhandled rejection is invisible.
 */
import type { cxp } from '@crux-vscode/host-core';
import type { SendHighlightResult } from './send-request';
import {
  getNetCruxLabel,
  launchNetCruxLabel,
  launchingNetCruxForSourceMessage,
  netCruxAckTimeoutMessage,
  netCruxDeclinedMessage,
  netCruxInstalledOfferLaunchForSourceMessage,
  netCruxPartialMessage,
  netCruxNotInstalledBoundaryForSourceMessage,
  netCruxUnauthorizedMessage,
  netCruxUnreachableMessage,
  saveFileFirstMessage,
} from './strings';

/** The CXP element kind that carries a source location (§8.2). */
export const NETCRUX_SOURCE_ELEMENT_KIND = 'source';

/** Where the user is: an absolute file and a 1-based, inclusive line range. */
export interface SourceRange {
  readonly fsPath: string;
  readonly startLine: number;
  readonly endLine: number;
}

/** What one invocation of "show in schematic" did. Test and telemetry observability. */
export type ShowInSchematicOutcome =
  /** The active editor is not a file on disk, so there is nothing to name. */
  | { readonly kind: 'no-file' }
  /** A peer was found and acked the request. */
  | { readonly kind: 'sent'; readonly path: string; readonly honored: boolean; readonly reason?: string }
  /** A peer was found but never acked within the timeout. */
  | { readonly kind: 'ack-timeout'; readonly path: string }
  /** A peer's manifest was found but the socket could not be reached. */
  | { readonly kind: 'unreachable'; readonly path: string }
  /** A peer answered and refused the handshake, even after a fresh manifest. */
  | { readonly kind: 'unauthorized'; readonly path: string }
  /** No peer; NetCrux is installed locally. [launched] is whether the user asked to launch it. */
  | { readonly kind: 'offered-launch'; readonly launched: boolean }
  /** No peer and NetCrux is not installed. [followed] is whether the install link was taken. */
  | { readonly kind: 'boundary'; readonly followed: boolean };

/** Injected environment for [showInSchematic]. */
export interface ShowInSchematicDeps {
  /** The selection's file and lines right now. Production: [selectionSourceRange] over the editor. */
  readonly currentRange: () => SourceRange | undefined;
  /** The live NetCrux peer manifest, if any. Production: `discoverNetCruxPeer(...)`. */
  readonly discoverPeer: () => Promise<cxp.CxpPeerManifest | undefined>;
  /** Dial, send, and await the ack. Production: `sendHighlightToNetCrux(...)`. */
  readonly sendHighlight: (
    manifest: cxp.CxpPeerManifest,
    element: cxp.ElementId,
  ) => Promise<SendHighlightResult>;
  /** Best-effort local install path. Production: `locateNetCruxExecutable(...)`. */
  readonly locateInstalled: () => string | undefined;
  /** Hand [executablePath] to the OS. Production: `vscode.env.openExternal(Uri.file(...))`. */
  readonly launch: (executablePath: string) => Promise<void>;
  /** Open the NetCrux install page. Production: `vscode.env.openExternal(Uri.parse(...))`. */
  readonly openInstallUrl: () => Promise<void>;
  /** Information toast. */
  readonly showInformation: (message: string) => void;
  /** Non-modal message with optional buttons; resolves to the chosen label. */
  readonly showMessage: (
    message: string,
    ...actions: readonly string[]
  ) => Promise<string | undefined>;
  /** Diagnostics, so a failed send is visible rather than silent. */
  readonly log: (line: string) => void;
}

/**
 * The 1-based inclusive line range of an editor selection.
 *
 * A caret (empty selection) is its own line. A selection that ends at column
 * 0 of a later line, which is what selecting whole lines leaves behind, does
 * not include that last line: nothing on it is selected.
 *
 * Lines here are VS Code's, 0-based.
 */
export function selectionLineRange(selection: {
  readonly startLine: number;
  readonly endLine: number;
  readonly endCharacter: number;
  readonly isEmpty: boolean;
}): { readonly startLine: number; readonly endLine: number } {
  const first = Math.min(selection.startLine, selection.endLine);
  const last = Math.max(selection.startLine, selection.endLine);
  const endsBeforeLine = !selection.isEmpty && last > first && selection.endCharacter === 0;
  return { startLine: first + 1, endLine: (endsBeforeLine ? last - 1 : last) + 1 };
}

/**
 * The `source` element path for [range]: `<file>:<line>` for one line,
 * `<file>:<first>-<last>` for several. `/` separators; a Windows drive or
 * UNC path is converted, and a POSIX path is left exactly as it is (a
 * backslash there is part of a file name).
 */
export function sourceRangePath(range: SourceRange): string {
  const file = isWindowsPath(range.fsPath) ? range.fsPath.replace(/\\/g, '/') : range.fsPath;
  const first = Math.min(range.startLine, range.endLine);
  const last = Math.max(range.startLine, range.endLine);
  return first === last ? `${file}:${first}` : `${file}:${first}-${last}`;
}

function isWindowsPath(fsPath: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(fsPath) || fsPath.startsWith('\\\\');
}

/** Resolve the selection's lines, find NetCrux, send, and answer every branch. */
export async function showInSchematic(deps: ShowInSchematicDeps): Promise<ShowInSchematicOutcome> {
  const range = deps.currentRange();
  if (range === undefined) {
    deps.showInformation(saveFileFirstMessage());
    return { kind: 'no-file' };
  }
  const path = sourceRangePath(range);
  const manifest = await deps.discoverPeer();
  if (manifest !== undefined) return await sendTo(manifest, path, deps);
  return await offerNetCruxDesktop(path, deps);
}

/** A peer is present: send and report what its ack said. */
async function sendTo(
  manifest: cxp.CxpPeerManifest,
  path: string,
  deps: ShowInSchematicDeps,
): Promise<ShowInSchematicOutcome> {
  const element: cxp.ElementId = { kind: NETCRUX_SOURCE_ELEMENT_KIND, path };
  const result = await deps.sendHighlight(manifest, element);
  switch (result.kind) {
    case 'acked':
      deps.log(`   show in schematic: ${path} → NetCrux (${result.honored ? 'honored' : 'declined'})`);
      if (!result.honored) {
        deps.showInformation(netCruxDeclinedMessage(path, result.reason));
      } else if (result.reason !== undefined) {
        // Honoured, but only in part (for example some cells are in other
        // modules): say so, so a partial answer is not read as complete.
        deps.showInformation(netCruxPartialMessage(path, result.reason));
      }
      return {
        kind: 'sent',
        path,
        honored: result.honored,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      };
    case 'ack-timeout':
      deps.log(`   show in schematic: ${path} → NetCrux (no ack)`);
      deps.showInformation(netCruxAckTimeoutMessage());
      return { kind: 'ack-timeout', path };
    case 'unauthorized':
      deps.log(`   show in schematic: ${path} → NetCrux refused the handshake: ${String(result.error)}`);
      deps.showInformation(netCruxUnauthorizedMessage());
      return { kind: 'unauthorized', path };
    case 'unreachable':
      deps.log(`   show in schematic: ${path} → NetCrux unreachable: ${String(result.error)}`);
      deps.showInformation(netCruxUnreachableMessage());
      return { kind: 'unreachable', path };
  }
}

/**
 * No peer is running. Offer to launch NetCrux if it is installed locally;
 * otherwise say what it is for and offer to install it.
 */
async function offerNetCruxDesktop(
  path: string,
  deps: ShowInSchematicDeps,
): Promise<ShowInSchematicOutcome> {
  const executablePath = deps.locateInstalled();
  if (executablePath !== undefined) {
    const choice = await deps.showMessage(
      netCruxInstalledOfferLaunchForSourceMessage(path),
      launchNetCruxLabel(),
    );
    if (choice !== launchNetCruxLabel()) return { kind: 'offered-launch', launched: false };
    await deps.launch(executablePath);
    deps.log(`   show in schematic: launching NetCrux (${executablePath})`);
    deps.showInformation(launchingNetCruxForSourceMessage());
    return { kind: 'offered-launch', launched: true };
  }

  const choice = await deps.showMessage(
    netCruxNotInstalledBoundaryForSourceMessage(path),
    getNetCruxLabel(),
  );
  if (choice !== getNetCruxLabel()) return { kind: 'boundary', followed: false };
  await deps.openInstallUrl();
  return { kind: 'boundary', followed: true };
}
