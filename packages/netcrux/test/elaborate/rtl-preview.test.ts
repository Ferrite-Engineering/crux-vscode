/**
 * The environment around an RTL preview session (`rtl-preview.ts`), and the
 * command route that reaches it (`preview/register.ts`): the only NetCrux path
 * that runs a program.
 *
 * The workspace-trust gates are the point. A restricted folder must not run
 * Yosys, neither from the command nor from a save of a design file, and the
 * command must reach the gate for an RTL file. Each refusal is checked against
 * a trusted control that does spawn, so a test that never reaches the spawner
 * cannot pass for the wrong reason.
 *
 * `vscode` is mocked in this file: the shared stand-in's `workspace` is an
 * auto-mock, so `isTrusted` cannot be set on it, and its `withProgress` never
 * calls back. The design, the output folder and the fake Yosys are real files
 * in a temporary folder, so the design resolver and host-core's containment
 * check run as they do in the editor. Only the spawner is fake.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { Uri } from 'vscode';
import { RtlPreviewController } from '../../src/elaborate/rtl-preview';
import { SAVE_DEBOUNCE_MS } from '../../src/elaborate/session';
import type { SpawnRequest, SpawnResult } from '../../src/elaborate/spawn';
import { strings } from '../../src/elaborate/strings';
import { OPEN_PREVIEW_COMMAND, registerSchematicPreview } from '../../src/preview/register';
import { jsonTarget } from './fakes';

const state = vi.hoisted(() => ({
  trusted: true,
  folders: [] as { uri: unknown }[],
  yosysPath: '',
  warningAnswer: undefined as string | undefined,
  quickPicks: [] as (string | undefined)[],
  warnings: [] as unknown[][],
  infos: [] as unknown[][],
  errors: [] as unknown[][],
  quickPickCalls: [] as unknown[][],
  progressCalls: 0,
  executed: [] as unknown[][],
  saveListeners: [] as ((document: unknown) => void)[],
  commands: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock('vscode', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const disposable = { dispose: () => undefined };
  const answer = (list: unknown[][], args: unknown[], value?: unknown): Promise<unknown> => {
    list.push(args);
    return Promise.resolve(value);
  };
  class TabInputCustom {
    constructor(
      readonly uri: unknown,
      readonly viewType: string,
    ) {}
  }
  class TabInputText {
    constructor(readonly uri: unknown) {}
  }
  const overrides: Record<string, unknown> = {
    ProgressLocation: Object.freeze({ SourceControl: 1, Window: 10, Notification: 15 }),
    TabInputCustom,
    TabInputText,
    window: {
      showWarningMessage: (...args: unknown[]) => answer(state.warnings, args, state.warningAnswer),
      showInformationMessage: (...args: unknown[]) => answer(state.infos, args),
      showErrorMessage: (...args: unknown[]) => answer(state.errors, args),
      showQuickPick: (...args: unknown[]) => answer(state.quickPickCalls, args, state.quickPicks.shift()),
      setStatusBarMessage: () => disposable,
      // Runs its task, as the editor does, with a token that never cancels.
      withProgress: async (_options: unknown, task: (progress: unknown, token: unknown) => Promise<void>) => {
        state.progressCalls++;
        await task({ report: () => undefined }, { onCancellationRequested: () => disposable });
      },
      tabGroups: {
        all: [],
        activeTabGroup: { activeTab: undefined },
        onDidChangeTabs: () => disposable,
      },
      activeTextEditor: undefined,
      onDidChangeActiveTextEditor: () => disposable,
      registerCustomEditorProvider: () => disposable,
    },
    workspace: {
      get isTrusted() {
        return state.trusted;
      },
      get workspaceFolders() {
        return state.folders;
      },
      getConfiguration: (section?: string) => ({
        get: (key: string, fallback?: unknown) =>
          section === undefined && key === 'netcrux.yosysPath' ? state.yosysPath : fallback,
      }),
      onDidSaveTextDocument: (listener: (document: unknown) => void) => {
        state.saveListeners.push(listener);
        return disposable;
      },
    },
    languages: {
      createDiagnosticCollection: () => ({
        set: () => undefined,
        delete: () => undefined,
        clear: () => undefined,
        dispose: () => undefined,
      }),
    },
    commands: {
      registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
        state.commands.set(id, handler);
        return disposable;
      },
      executeCommand: (...args: unknown[]) => {
        state.executed.push(args);
        return Promise.resolve(undefined);
      },
    },
  };
  // Every other name resolves as the shared stand-in resolves it.
  const fallback = actual['default'] as Record<string | symbol, unknown>;
  return new Proxy(overrides, {
    has: () => true,
    get(target, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      if (prop in target) return target[prop];
      if (prop in actual) return actual[prop];
      return fallback[prop];
    },
  });
});

// Homebrew Yosys 0.70+post, `hierarchy -check -auto-top` over two_tops.v
// (verbatim, as in session.test.ts): alpha and beta tie.
const TIE_LOG = `root of   0 design levels: lonely
root of   1 design levels: beta
root of   1 design levels: alpha
root of   0 design levels: leaf
Automatically selected beta as design top module.
`;

/** A Yosys that succeeds: writes the netlist and [log] where the request names them. */
class FakeYosys {
  readonly requests: SpawnRequest[] = [];
  log = '';

  spawn = (request: SpawnRequest): Promise<SpawnResult> => {
    this.requests.push(request);
    const json = jsonTarget(request);
    if (json !== undefined) writeFileSync(json, '{"modules":{}}');
    const logIndex = request.args.indexOf('-l');
    if (logIndex >= 0) {
      const logPath = request.args[logIndex + 1];
      if (logPath !== undefined) writeFileSync(logPath, this.log);
    }
    return Promise.resolve({ kind: 'exited', code: 0, stdout: '', stderr: '' });
  };
}

let root = '';
let workspaceDir = '';
let storageDir = '';
let design = '';
let yosys: FakeYosys;
const controllers: RtlPreviewController[] = [];

function context(): vscode.ExtensionContext {
  return {
    storageUri: Uri.file(storageDir),
    globalStorageUri: Uri.file(storageDir),
    extensionUri: Uri.file(workspaceDir),
    subscriptions: [] as vscode.Disposable[],
  } as unknown as vscode.ExtensionContext;
}

function controller(): RtlPreviewController {
  const made = new RtlPreviewController({
    context: context(),
    log: () => undefined,
    recordFeature: () => undefined,
    spawn: yosys.spawn,
  });
  controllers.push(made);
  return made;
}

function fireSave(fsPath: string): void {
  for (const listener of state.saveListeners) listener({ uri: Uri.file(fsPath) });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(() => {
  // Real paths: macOS's temporary folder is reached through a link, and the
  // containment check compares real paths.
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'netcrux-rtl-preview-')));
  workspaceDir = path.join(root, 'work');
  storageDir = path.join(root, 'storage');
  mkdirSync(workspaceDir);
  mkdirSync(storageDir);
  mkdirSync(path.join(root, 'bin'));
  design = path.join(workspaceDir, 'top.v');
  writeFileSync(design, 'module top(input a, output y); assign y = a; endmodule\n');
  state.yosysPath = path.join(root, 'bin', 'yosys');
  writeFileSync(state.yosysPath, '');

  state.trusted = true;
  state.folders = [{ uri: Uri.file(workspaceDir) }];
  state.warningAnswer = undefined;
  state.quickPicks = [];
  state.warnings = [];
  state.infos = [];
  state.errors = [];
  state.quickPickCalls = [];
  state.progressCalls = 0;
  state.executed = [];
  state.saveListeners = [];
  state.commands.clear();
  yosys = new FakeYosys();
});

afterEach(() => {
  for (const made of controllers.splice(0)) made.dispose();
  rmSync(root, { recursive: true, force: true });
});

describe('RtlPreviewController.open', () => {
  it('runs nothing in a restricted folder, and says it needs a trusted one', async () => {
    state.trusted = false;
    await controller().open(Uri.file(design));

    expect(state.warnings).toEqual([[strings.trustRequired(), strings.manageTrust()]]);
    expect(yosys.requests).toHaveLength(0);
    expect(state.progressCalls).toBe(0);
    expect(state.executed).toEqual([]);
  });

  it('opens Workspace Trust when the user picks it', async () => {
    state.trusted = false;
    state.warningAnswer = strings.manageTrust();
    await controller().open(Uri.file(design));

    expect(state.executed).toEqual([['workbench.trust.manage']]);
    expect(yosys.requests).toHaveLength(0);
  });

  it('runs Yosys and opens the preview in a trusted folder (the control)', async () => {
    await controller().open(Uri.file(design));

    expect(state.warnings).toEqual([]);
    expect(state.progressCalls).toBe(1);
    expect(yosys.requests.length).toBeGreaterThanOrEqual(1);
    expect(yosys.requests[0]?.command).toBe(state.yosysPath);
    expect(state.errors).toEqual([]);
    expect(state.executed.some((call) => call[0] === 'vscode.openWith')).toBe(true);
  });

  it('asks for the top again when the command is run again', async () => {
    yosys.log = TIE_LOG;
    state.quickPicks = ['alpha', 'beta'];
    const preview = controller();

    await preview.open(Uri.file(design));
    expect(state.quickPickCalls).toHaveLength(1);
    expect(yosys.requests.at(-1)?.args.join(' ')).toContain('-top alpha');

    await preview.open(Uri.file(design));
    expect(state.quickPickCalls).toHaveLength(2);
    expect(yosys.requests.at(-1)?.args.join(' ')).toContain('-top beta');
  });
});

describe('a save of a design file', () => {
  it('does not elaborate again once the folder is no longer trusted', async () => {
    await controller().open(Uri.file(design));
    const before = yosys.requests.length;
    expect(before).toBeGreaterThan(0);

    state.trusted = false;
    fireSave(design);
    await sleep(SAVE_DEBOUNCE_MS + 400);

    expect(yosys.requests).toHaveLength(before);
  });

  it('elaborates again after the quiet period in a trusted folder (the control)', async () => {
    await controller().open(Uri.file(design));
    const before = yosys.requests.length;

    fireSave(design);
    await vi.waitFor(() => expect(yosys.requests.length).toBeGreaterThan(before), {
      timeout: SAVE_DEBOUNCE_MS + 2500,
      interval: 50,
    });
  });
});

describe('Open Schematic Preview', () => {
  function register(): (...args: unknown[]) => unknown {
    registerSchematicPreview({
      context: context(),
      log: () => undefined,
      recordFeature: () => undefined,
      // Never reached: neither test hands a file to the desktop app.
      handOff: () => Promise.reject(new Error('not expected')),
      peerRunning: () => Promise.resolve(false),
    });
    const handler = state.commands.get(OPEN_PREVIEW_COMMAND);
    if (handler === undefined) throw new Error(`${OPEN_PREVIEW_COMMAND} was not registered`);
    return handler;
  }

  it('routes a Verilog file to the trust gate in a restricted folder', async () => {
    state.trusted = false;
    await register()(Uri.file(design));

    expect(state.warnings).toEqual([[strings.trustRequired(), strings.manageTrust()]]);
    expect(state.progressCalls).toBe(0);
  });

  it('previews a netlist in a restricted folder without the trust gate', async () => {
    state.trusted = false;
    const netlist = path.join(workspaceDir, 'top.json');
    writeFileSync(netlist, '{"creator":"Yosys 0.70","modules":{}}');
    await register()(Uri.file(netlist));

    expect(state.warnings).toEqual([]);
    expect(state.executed.some((call) => call[0] === 'vscode.openWith')).toBe(true);
  });
});
