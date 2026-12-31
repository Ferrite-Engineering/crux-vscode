/**
 * "Open Schematic Preview" on Verilog, SystemVerilog, VHDL, a `.f` filelist or
 * a `.crux-project` manifest: the environment around `session.ts` and
 * `elaborate.ts`.
 *
 * - **Trust.** Nothing runs in a restricted workspace: the command says the
 *   folder must be trusted and offers Workspace Trust, as SimCrux does.
 * - **Engines.** Yosys from `netcrux.yosysPath` (a machine setting, read on
 *   every run) or the search path; GHDL beside it (`locate.ts`).
 * - **Output.** The target's own folder in the extension's workspace storage
 *   (its global storage with no workspace), `<target name>.json`. The preview
 *   is opened on that file, and its own watcher reloads it when a later run
 *   replaces it.
 * - **Problems.** One `DiagnosticCollection`; each run replaces the files it
 *   reported last time.
 * - **Reload.** Once its preview is shown, a save of a file of the design (or
 *   of a file inside one of its include folders) re-elaborates after a quiet
 *   period. A session ends when its preview tab closes, or when its first open
 *   is cancelled or refused; a first open that failed keeps its problems in
 *   the panel but reloads nothing until the command is run again.
 * - **Working files.** Slang's command file goes in a folder each run makes
 *   with `mkdtemp` and removes afterwards; a file operation that fails is
 *   reported, never thrown into a save.
 */
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import * as hostCore from '@crux-vscode/host-core';
import { NETLIST_VIEW_TYPE } from '../preview/editor';
import { resolveDesign, type ContainResult, type DesignDeps } from './design';
import { groupByFile, type ToolMessage } from './diagnostics';
import { elaborate, type ElaborationDeps } from './elaborate';
import { locateGhdl, locateYosys, type LocateDeps } from './locate';
import { SLANG_PROBE_ARGUMENTS, slangProbeSucceeded } from './script';
import { RtlPreviewSession, type SessionRunResult } from './session';
import { nodeSpawner, type Spawner } from './spawn';
import { invalidRequestMessage, refusalMessage, strings } from './strings';

/** The setting naming Yosys. */
export const YOSYS_PATH_SETTING = 'netcrux.yosysPath';

/** The `feature.used` token for an RTL preview that opened. */
export const RTL_PREVIEW_FEATURE = 'netcrux_schematic_from_rtl';

/** How long the slang probe may take. */
const SLANG_PROBE_TIMEOUT_MS = 10_000;

/** Whether paths compare without case on this platform. */
const FOLDS_CASE = process.platform === 'darwin' || process.platform === 'win32';

/** What the controller needs from `activate()`. */
export interface RtlPreviewRegistration {
  readonly context: vscode.ExtensionContext;
  readonly log: (line: string) => void;
  readonly recordFeature: (feature: string) => void;
  /** Replaceable in tests; the real one runs `child_process.spawn`. */
  readonly spawn?: Spawner;
}

function workspaceFolderPaths(): readonly string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
}

/** host-core's containment check, as the design resolver asks it. */
async function contain(fsPath: string): Promise<ContainResult> {
  const resolved = await hostCore.editor.resolveWorkspacePath(fsPath, { workspaceFolders: workspaceFolderPaths() });
  if (resolved.ok) return { kind: 'inside', real: resolved.fsPath };
  switch (resolved.reason) {
    case 'no-workspace':
      return { kind: 'no-workspace' };
    case 'not-found':
      return { kind: 'missing' };
    case 'outside-workspace':
    case 'empty-path':
      return { kind: 'outside' };
  }
}

const designDeps: DesignDeps = {
  readFile: (fsPath) => readFile(fsPath, 'utf8'),
  exists: async (fsPath) => {
    try {
      return (await stat(fsPath)).isFile();
    } catch {
      return false;
    }
  },
  env: process.env,
  foldsCase: FOLDS_CASE,
  contain,
};

const locateDeps: LocateDeps = {
  platform: process.platform,
  env: process.env,
  home: os.homedir(),
  exists: (fsPath) => {
    try {
      return existsSync(fsPath) && statSync(fsPath).isFile();
    } catch {
      return false;
    }
  },
  join: (...segments) => path.join(...segments),
  dirname: (fsPath) => path.dirname(fsPath),
  pathDelimiter: path.delimiter,
};

/** A short, stable folder name for [target]. */
function outputFolderName(target: string): string {
  const key = FOLDS_CASE ? target.toLowerCase() : target;
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/** Whether the preview of [jsonPath] is open in a tab. */
function previewOpen(jsonPath: string): boolean {
  const wanted = FOLDS_CASE ? jsonPath.toLowerCase() : jsonPath;
  return vscode.window.tabGroups.all.some((group) =>
    group.tabs.some((tab) => {
      const input = tab.input;
      if (!(input instanceof vscode.TabInputCustom) || input.viewType !== NETLIST_VIEW_TYPE) return false;
      const fsPath = FOLDS_CASE ? input.uri.fsPath.toLowerCase() : input.uri.fsPath;
      return fsPath === wanted;
    }),
  );
}

interface LiveSession {
  /** The key in the controller's map. */
  readonly key: string;
  /** Whether its preview has been opened (`session.shown`) decides whether a save reloads and a closed tab ends it. */
  readonly session: RtlPreviewSession;
  readonly jsonPath: string;
  /** Files this session put in the Problems panel last time. */
  reported: string[];
}

/** The RTL preview: one per window. */
export class RtlPreviewController implements vscode.Disposable {
  private readonly sessions = new Map<string, LiveSession>();
  private readonly collection = vscode.languages.createDiagnosticCollection('NetCrux');
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly slangProbes = new Map<string, Promise<boolean>>();
  private readonly spawn: Spawner;

  constructor(private readonly registration: RtlPreviewRegistration) {
    this.spawn = registration.spawn ?? nodeSpawner;
    this.subscriptions.push(
      this.collection,
      vscode.workspace.onDidSaveTextDocument((document) => void this.onSaved(document)),
      vscode.window.tabGroups.onDidChangeTabs(() => this.dropClosed()),
    );
  }

  /** The command, on an RTL target. */
  async open(uri: vscode.Uri): Promise<void> {
    if (uri.scheme !== 'file') {
      void vscode.window.showInformationMessage(strings.notLocalFile());
      return;
    }
    if (!vscode.workspace.isTrusted) {
      const manage = strings.manageTrust();
      const answer = await vscode.window.showWarningMessage(strings.trustRequired(), manage);
      if (answer === manage) await vscode.commands.executeCommand('workbench.trust.manage');
      return;
    }
    const target = uri.fsPath;
    const live = this.sessionFor(target);
    // Asked for again: a top chosen earlier may no longer be what the user wants.
    live.session.forgetTop();
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: strings.progressTitle(path.basename(target)),
        cancellable: true,
      },
      async (_progress, token) => {
        const cancel = token.onCancellationRequested(() => live.session.cancel());
        try {
          await live.session.run('open');
        } finally {
          cancel.dispose();
        }
      },
    );
  }

  private sessionFor(target: string): LiveSession {
    const key = FOLDS_CASE ? target.toLowerCase() : target;
    const existing = this.sessions.get(key);
    if (existing !== undefined) return existing;
    const storage = this.registration.context.storageUri ?? this.registration.context.globalStorageUri;
    const outputDir = path.join(storage.fsPath, 'schematic', outputFolderName(target));
    const jsonName = `${path.basename(target)}.json`;
    const live: LiveSession = {
      key,
      jsonPath: path.join(outputDir, jsonName),
      reported: [],
      session: new RtlPreviewSession(target, {
        resolve: (t) => resolveDesign(t, designDeps),
        elaborate: async (design, chosen, signal) => {
          const configured = (vscode.workspace.getConfiguration().get<string>(YOSYS_PATH_SETTING) ?? '').trim();
          const yosys = locateYosys(configured, locateDeps);
          if (yosys.kind !== 'found') {
            return { kind: 'yosys-missing', setting: yosys.kind === 'setting-missing' ? yosys.path : undefined };
          }
          this.registration.log(`   rtl preview: ${path.basename(design.target)} with ${yosys.path}`);
          const deps: ElaborationDeps = {
            spawn: this.spawn,
            yosys: yosys.path,
            ghdl: locateGhdl(yosys.path, locateDeps),
            outputDir,
            jsonName,
            slangDir: [outputDir, os.tmpdir()].find((dir) => !/\s/.test(dir)),
            probeSlang: () => this.probeSlang(yosys.path),
            fs: {
              readFile: (fsPath) => readFile(fsPath, 'utf8'),
              writeFile: (fsPath, text) => writeFile(fsPath, text, 'utf8'),
              rename: (from, to) => rename(from, to),
              remove: (fsPath) => rm(fsPath, { force: true, recursive: true }),
              size: async (fsPath) => {
                try {
                  return (await stat(fsPath)).size;
                } catch {
                  return 0;
                }
              },
              mkdir: async (fsPath) => {
                await mkdir(fsPath, { recursive: true });
              },
              mkdtemp: (prefix) => mkdtemp(prefix),
              symlink: (target, linkPath) => symlink(target, linkPath, 'junction'),
            },
            pickTop: async (candidates, tool) => {
              const name = path.basename(design.target);
              return await vscode.window.showQuickPick([...candidates], {
                placeHolder: tool === 'GHDL' ? strings.pickEntity(name) : strings.pickModule(name),
                ignoreFocusOut: true,
              });
            },
            signal,
          };
          return await elaborate(design, chosen, deps);
        },
        report: (result, reason) => this.report(live, result, reason),
        setTimer: (callback, ms) => setTimeout(callback, ms),
        clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      }),
    };
    this.sessions.set(key, live);
    return live;
  }

  private probeSlang(yosys: string): Promise<boolean> {
    let probe = this.slangProbes.get(yosys);
    if (probe === undefined) {
      probe = this.spawn({
        command: yosys,
        args: SLANG_PROBE_ARGUMENTS,
        cwd: os.tmpdir(),
        timeoutMs: SLANG_PROBE_TIMEOUT_MS,
        signal: new AbortController().signal,
      }).then((result) =>
        result.kind === 'exited' ? slangProbeSucceeded(result.code, `${result.stdout}\n${result.stderr}`) : false,
      );
      this.slangProbes.set(yosys, probe);
    }
    return probe;
  }

  /** Put [messages] in the Problems panel, replacing what [live] reported last time. */
  private setDiagnostics(live: LiveSession, messages: readonly ToolMessage[]): void {
    for (const file of live.reported) this.collection.delete(vscode.Uri.file(file));
    const byFile = groupByFile(messages);
    for (const [file, list] of byFile) {
      this.collection.set(
        vscode.Uri.file(file),
        list.map((message) => {
          const line = message.line - 1;
          const column = (message.column ?? 1) - 1;
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(line, column, line, Number.MAX_SAFE_INTEGER),
            message.message,
            message.severity === 'error'
              ? vscode.DiagnosticSeverity.Error
              : message.severity === 'warning'
                ? vscode.DiagnosticSeverity.Warning
                : vscode.DiagnosticSeverity.Information,
          );
          diagnostic.source = message.tool;
          return diagnostic;
        }),
      );
    }
    live.reported = [...byFile.keys()];
  }

  private async openPreview(live: LiveSession, jsonPath: string): Promise<void> {
    const uri = vscode.Uri.file(jsonPath);
    const fromEditor = vscode.window.activeTextEditor?.document.uri.fsPath === live.session.target;
    await vscode.commands.executeCommand('vscode.openWith', uri, NETLIST_VIEW_TYPE, {
      viewColumn: fromEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
    });
    live.session.markShown();
  }

  /** End [live]: no more runs, its problems cleared, forgotten. */
  private endSession(live: LiveSession): void {
    live.session.dispose();
    this.setDiagnostics(live, []);
    if (this.sessions.get(live.key) === live) this.sessions.delete(live.key);
  }

  private async report(live: LiveSession, result: SessionRunResult, reason: 'open' | 'save'): Promise<void> {
    const { log } = this.registration;
    switch (result.kind) {
      case 'refused':
        log(`   rtl preview refused: ${result.resolution.refusal.kind}`);
        if (live.session.shown) this.setDiagnostics(live, []);
        else this.endSession(live);
        void vscode.window.showErrorMessage(refusalMessage(result.resolution.refusal));
        return;
      case 'netlist':
        // A manifest naming a netlist: opened as it is, as NetCrux does.
        if (reason === 'open') {
          await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(result.netlist), NETLIST_VIEW_TYPE);
        }
        return;
      case 'elaborated':
        break;
    }
    const outcome = result.outcome;
    log(`   rtl preview: ${outcome.kind}`);
    switch (outcome.kind) {
      case 'ok':
        this.setDiagnostics(live, outcome.messages);
        if (reason === 'open' || !live.session.shown) {
          this.registration.recordFeature(RTL_PREVIEW_FEATURE);
          await this.openPreview(live, outcome.jsonPath);
        }
        return;
      case 'failed': {
        this.setDiagnostics(live, outcome.messages);
        const lastGood = live.session.shown && previewOpen(live.jsonPath);
        const headline =
          outcome.summary !== undefined && outcome.summary.length > 0
            ? strings.failed(outcome.tool, outcome.summary)
            : strings.failedNoSummary(outcome.tool);
        const text = lastGood ? `${headline} ${strings.lastGood()}` : headline;
        if (reason === 'save' && lastGood) {
          // Saving while editing: the errors are underlined in the file and in
          // the Problems panel; a notification on every save would be noise.
          vscode.window.setStatusBarMessage(text, 8000);
          return;
        }
        // Not awaited: the progress notification closes with the run, not
        // when this message is dismissed.
        const showProblems = strings.showProblems();
        void vscode.window.showErrorMessage(text, showProblems).then((answer) => {
          if (answer === showProblems) void vscode.commands.executeCommand('workbench.actions.view.problems');
        });
        return;
      }
      case 'no-output':
        this.setDiagnostics(live, outcome.messages);
        void vscode.window.showErrorMessage(strings.noOutput(outcome.tool));
        return;
      case 'yosys-missing': {
        const settings = strings.openSettings();
        void vscode.window
          .showErrorMessage(
            outcome.setting === undefined ? strings.yosysNotFound() : strings.yosysSettingMissing(outcome.setting),
            settings,
          )
          .then((answer) => {
            if (answer === settings) {
              void vscode.commands.executeCommand('workbench.action.openSettings', YOSYS_PATH_SETTING);
            }
          });
        return;
      }
      case 'ghdl-missing':
        void vscode.window.showErrorMessage(strings.ghdlNotFound());
        return;
      case 'launch-failed':
        void vscode.window.showErrorMessage(strings.launchFailed(outcome.tool, outcome.message));
        return;
      case 'timeout':
        void vscode.window.showErrorMessage(strings.timedOut(outcome.tool, outcome.seconds));
        return;
      case 'invalid':
        void vscode.window.showErrorMessage(invalidRequestMessage(outcome.error));
        return;
      case 'io-failed':
        log(`   rtl preview: ${outcome.message}`);
        void vscode.window.showErrorMessage(strings.ioFailed(outcome.message));
        return;
      case 'cancelled':
        // The user said no to a first open: nothing is kept for later saves.
        if (!live.session.shown) this.endSession(live);
        return;
    }
  }

  private async onSaved(document: vscode.TextDocument): Promise<void> {
    if (document.uri.scheme !== 'file' || this.sessions.size === 0) return;
    if (!vscode.workspace.isTrusted) return;
    let real = document.uri.fsPath;
    try {
      real = await realpath(real);
    } catch {
      // A file that vanished after its save: its own path is the best key.
    }
    for (const live of this.sessions.values()) {
      if (live.session.covers(real, FOLDS_CASE) || live.session.covers(document.uri.fsPath, FOLDS_CASE)) {
        live.session.saved();
      }
    }
  }

  /** End every session whose preview was shown and is no longer open. */
  private dropClosed(): void {
    for (const live of [...this.sessions.values()]) {
      if (!live.session.shown || previewOpen(live.jsonPath)) continue;
      this.endSession(live);
    }
  }

  dispose(): void {
    for (const live of this.sessions.values()) live.session.dispose();
    this.sessions.clear();
    for (const subscription of this.subscriptions) subscription.dispose();
  }
}
