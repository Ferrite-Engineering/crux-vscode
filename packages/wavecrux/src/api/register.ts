/**
 * The viewer API's two front doors: `exports.viewer` (returned from
 * `activate()`) and the `wavecrux.*` API commands. Both call the one
 * [WaveCruxViewerService]; this file is only the `vscode` wiring.
 *
 * Exports are how a caller receives events, and they reach only an extension
 * in the same extension host. Commands also work across extension hosts (a
 * UI extension calling into a Remote SSH window): VS Code routes the call and
 * serialises the argument and the result, which is why every result is plain
 * data and `Uri`.
 *
 * No `waveformViewer.*` id is registered here. VS Code refuses a second
 * registration of a command id, and whether WaveCrux answers VaporView's
 * generic ids is an agreement with VaporView's author, not ours to take.
 */
import { isAbsolute } from 'node:path';
import * as vscode from 'vscode';
import { WAVEFORM_VIEW_TYPE } from '../formats';
import { waveformPanelKey } from '../links/waveform-panels';
import { WAVECRUX_API_COMMANDS, type InvalidArgument, type WaveCruxViewerApi } from './types';
import { WaveCruxViewerService } from './viewer-service';

/** A URI scheme of two characters or more, so `C:\` stays a path. */
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]+:/;

/** The refusal of a `vscode-remote` URI given as text: see [toWaveformUri]. */
export const REMOTE_TEXT_REFUSAL: InvalidArgument = {
  outcome: 'invalid-argument',
  detail:
    'a vscode-remote URI given as a string or a plain object is not translated between extension hosts: pass a vscode.Uri',
};

/**
 * A caller's reference as a `vscode.Uri`: a `Uri`, a URI string, an absolute
 * local path, or a plain `{ scheme, path }` object; otherwise `undefined`.
 *
 * A `vscode-remote` URI given as a string or a plain object is refused
 * ([REMOTE_TEXT_REFUSAL]). VS Code rewrites a `Uri` passed between extension
 * hosts but not text, so a UI-side caller's
 * `vscode-remote://ssh-remote+build/w/run.vcd` arrives here as written while
 * this host, on the remote machine, knows the tab as `file:///w/run.vcd`.
 * Read as written it would name no open waveform (`no-document` for a tab
 * that is open); the window's remote authority is not in the stable API
 * (`env.remoteAuthority` is proposed only), so it cannot be translated here
 * without guessing which remote the text names. A `Uri` object is taken as
 * given, whatever its scheme.
 */
export function toWaveformUri(reference: unknown): vscode.Uri | InvalidArgument | undefined {
  try {
    if (reference instanceof vscode.Uri) return reference;
    if (typeof reference === 'string') {
      const text = reference.trim();
      if (text.length === 0) return undefined;
      if (SCHEME.test(text)) return refuseRemoteText(vscode.Uri.parse(text, true));
      return isAbsolute(text) ? vscode.Uri.file(text) : undefined;
    }
    if (typeof reference === 'object' && reference !== null) {
      const { scheme, authority, path, query, fragment } = reference as Record<string, unknown>;
      if (typeof scheme !== 'string' || typeof path !== 'string' || scheme.length === 0) return undefined;
      if (scheme.toLowerCase() === 'vscode-remote') return REMOTE_TEXT_REFUSAL;
      return vscode.Uri.from({
        scheme,
        path,
        ...(typeof authority === 'string' ? { authority } : {}),
        ...(typeof query === 'string' ? { query } : {}),
        ...(typeof fragment === 'string' ? { fragment } : {}),
      });
    }
  } catch {
    // A malformed URI string is a bad argument, not an error to throw back.
  }
  return undefined;
}

function refuseRemoteText(uri: vscode.Uri): vscode.Uri | InvalidArgument {
  return uri.scheme.toLowerCase() === 'vscode-remote' ? REMOTE_TEXT_REFUSAL : uri;
}

/** Two references to one file share this: case folded where the filesystem folds case. */
export function waveformUriKey(uri: vscode.Uri): string {
  return uri.scheme === 'file' ? `file:${waveformPanelKey(uri.fsPath)}` : uri.toString();
}

/** The service with the editor's own open, ready for the waveform editor to adopt tabs into. */
export function createViewerService(): WaveCruxViewerService<vscode.Uri> {
  return new WaveCruxViewerService<vscode.Uri>({
    keyOf: waveformUriKey,
    toUri: toWaveformUri,
    open: async (uri, options) => {
      await vscode.commands.executeCommand('vscode.openWith', uri, WAVEFORM_VIEW_TYPE, {
        preserveFocus: options.preserveFocus,
      });
    },
  });
}

/** Register the `wavecrux.*` API commands over [api]. Dispose the result to remove them. */
export function registerViewerApiCommands(api: WaveCruxViewerApi<vscode.Uri>): vscode.Disposable {
  const registrations = [
    vscode.commands.registerCommand(WAVECRUX_API_COMMANDS.openDocument, (args: unknown) =>
      api.openDocument(args as Parameters<typeof api.openDocument>[0]),
    ),
    vscode.commands.registerCommand(WAVECRUX_API_COMMANDS.getOpenDocuments, () => api.getOpenDocuments()),
    vscode.commands.registerCommand(WAVECRUX_API_COMMANDS.addSignals, (args: unknown) =>
      api.addSignals(args as Parameters<typeof api.addSignals>[0]),
    ),
    vscode.commands.registerCommand(WAVECRUX_API_COMMANDS.setCursor, (args: unknown) =>
      api.setCursor(args as Parameters<typeof api.setCursor>[0]),
    ),
    vscode.commands.registerCommand(WAVECRUX_API_COMMANDS.getValuesAtCursor, (args: unknown) =>
      api.getValuesAtCursor(args as Parameters<typeof api.getValuesAtCursor>[0]),
    ),
    vscode.commands.registerCommand(WAVECRUX_API_COMMANDS.getViewerState, (args: unknown) =>
      api.getViewerState(args as Parameters<typeof api.getViewerState>[0]),
    ),
    vscode.commands.registerCommand(WAVECRUX_API_COMMANDS.removeSignals, (args: unknown) =>
      api.removeSignals(args as Parameters<typeof api.removeSignals>[0]),
    ),
    vscode.commands.registerCommand(WAVECRUX_API_COMMANDS.getValuesAtTime, (args: unknown) =>
      api.getValuesAtTime(args as Parameters<typeof api.getValuesAtTime>[0]),
    ),
    vscode.commands.registerCommand(WAVECRUX_API_COMMANDS.loadViewerState, (args: unknown) =>
      api.loadViewerState(args as Parameters<typeof api.loadViewerState>[0]),
    ),
  ];
  return {
    dispose: () => {
      for (const registration of registrations) registration.dispose();
    },
  };
}
