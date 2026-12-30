/**
 * [StemsHostFs] over VS Code: the host's own dialogs and `workspace.fs`.
 *
 * `workspace.fs`, never `node:fs`: on Remote WSL, SSH and containers the
 * extension host runs beside the workspace, and `workspace.fs` reads and
 * writes there, through whichever filesystem provider owns the URI. The
 * dialogs are VS Code's, so on a remote window they browse the remote
 * filesystem as well. Thin on purpose; the rules live in `stems-host.ts`.
 */
import * as vscode from 'vscode';
import { HDL_SOURCE_EXTENSIONS, type StemsDirEntry, type StemsHostFs } from './stems-host';

/** The save dialog's starting folder: the first workspace folder, if one is open. */
function defaultSaveUri(suggestedName: string): vscode.Uri | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder === undefined ? undefined : vscode.Uri.joinPath(folder.uri, suggestedName);
}

function entryKind(type: vscode.FileType): StemsDirEntry<vscode.Uri>['kind'] {
  // A symbolic link carries its target's bit as well. A linked file is read
  // like any file the user pointed at; a linked folder is never walked,
  // which is what keeps a link cycle from walking forever.
  if ((type & vscode.FileType.SymbolicLink) !== 0 && (type & vscode.FileType.Directory) !== 0) return 'other';
  if ((type & vscode.FileType.Directory) !== 0) return 'directory';
  if ((type & vscode.FileType.File) !== 0) return 'file';
  return 'other';
}

export const vscodeStemsHostFs: StemsHostFs<vscode.Uri> = {
  async pickSources(mode) {
    const folder = mode === 'folder';
    const start = vscode.workspace.workspaceFolders?.[0]?.uri;
    return await vscode.window.showOpenDialog({
      canSelectFiles: !folder,
      canSelectFolders: folder,
      canSelectMany: !folder,
      ...(start !== undefined ? { defaultUri: start } : {}),
      title: folder ? vscode.l10n.t('Pick HDL Source Folder') : vscode.l10n.t('Pick HDL Source Files'),
      ...(folder ? {} : { filters: { [vscode.l10n.t('HDL sources')]: [...HDL_SOURCE_EXTENSIONS] } }),
    });
  },
  async pickSaveTarget(suggestedName) {
    const start = defaultSaveUri(suggestedName);
    return await vscode.window.showSaveDialog({
      ...(start !== undefined ? { defaultUri: start } : {}),
      filters: { [vscode.l10n.t('Stems files')]: ['stems'] },
      title: vscode.l10n.t('Save Stems File As'),
    });
  },
  async readDirectory(dir) {
    const entries = await vscode.workspace.fs.readDirectory(dir);
    return entries.map(([name, type]) => ({ uri: vscode.Uri.joinPath(dir, name), kind: entryKind(type) }));
  },
  async readFile(uri) {
    return await vscode.workspace.fs.readFile(uri);
  },
  async writeFile(uri, bytes) {
    await vscode.workspace.fs.writeFile(uri, bytes);
  },
  pathOf(uri) {
    return uri.fsPath;
  },
};
