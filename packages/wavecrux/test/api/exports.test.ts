/**
 * The viewer API as another extension meets it: through what `activate()`
 * returns and through the commands it registers.
 *
 * `activate()` runs against the vscode stand-in with the window election,
 * telemetry, status scan and annotation loop replaced (as in
 * `window-resolver.test.ts`), and the command registry and custom-editor
 * registration recorded. A waveform tab is then resolved through the real
 * provider with a fake panel, and the app's answers are posted into it as
 * the webview would, so the calls and events below cross the same wiring a
 * real tab uses. No GUI: this is the extension's side only.
 */
import * as hostCore from '@crux-vscode/host-core';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { activate, type WaveCruxExports } from '../../src/extension';
import { WAVECRUX_API_COMMANDS } from '../../src/api/types';
import { WaveformDocument, type WaveformEditorProvider } from '../../src/editor/waveform-editor';
import { FSDB_FORMAT, SUPPORTED_WAVEFORM_FORMATS, WAVEFORM_VIEW_TYPE } from '../../src/formats';
import { CXP_MESSAGE_TYPE } from '../../src/webview/panel';

const captured = vi.hoisted(() => ({
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  executed: [] as unknown[][],
  providers: [] as unknown[],
}));

vi.mock('vscode', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const window = actual['window'] as Record<string, unknown>;
  const overrides: Record<string, unknown> = {
    commands: {
      registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
        captured.commands.set(id, handler);
        return { dispose: () => captured.commands.delete(id) };
      },
      executeCommand: (...args: unknown[]) => {
        captured.executed.push(args);
        return Promise.resolve(undefined);
      },
    },
    window: new Proxy(window, {
      get(target, prop) {
        if (prop === 'registerCustomEditorProvider') {
          return (_viewType: string, provider: unknown) => {
            captured.providers.push(provider);
            return { dispose: () => undefined };
          };
        }
        return (target as Record<string | symbol, unknown>)[prop];
      },
    }),
  };
  // Every other name resolves as the stand-in resolves it, including the
  // ones it leaves undefined (`lm`, which the MCP registration probes for):
  // a mocked module otherwise throws on any name it was not given.
  const fallback = actual['default'] as Record<string | symbol, unknown>;
  return new Proxy(overrides, {
    has: () => true,
    get(target, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      if (prop in target) return target[prop];
      if (prop in actual) return actual[prop];
      if (prop === 'lm' || prop === 'McpStdioServerDefinition') return undefined;
      return fallback[prop];
    },
  });
});

vi.mock('@crux-vscode/host-core', async (importOriginal) => {
  const actual = await importOriginal<typeof hostCore>();
  class InertTelemetryClient {
    start(): void {}
    dispose(): void {}
    record(): void {}
    recordFromWebview(): void {}
  }
  const windowApi: hostCore.window.CruxWindowApi = {
    cruxWindowApiVersion: actual.window.CRUX_WINDOW_API_VERSION,
    isWindowHost: () => false,
    hostExtensionId: () => undefined,
    join: () => ({ dispose: () => undefined }),
    peers: () => [],
    capabilities: () => ['wavecrux.signal_value'],
  };
  return {
    ...actual,
    annotate: {
      ...actual.annotate,
      registerRtlAnnotation: () => ({ refreshAll: () => undefined, dispose: () => undefined }),
    },
    telemetry: { ...actual.telemetry, TelemetryClient: InertTelemetryClient },
    status: {
      ...actual.status,
      registerProductStatusSurface: () => ({ detector: undefined, dispose: () => undefined }),
    },
    window: {
      ...actual.window,
      joinCruxWindow: () => ({
        api: windowApi,
        host: undefined,
        settled: () => new Promise(() => undefined),
        dispose: () => Promise.resolve(),
      }),
    },
  };
});

function fakeContext(): vscode.ExtensionContext {
  return {
    subscriptions: [],
    extension: { packageJSON: { version: '0.1.0' } },
    extensionUri: { scheme: 'file', path: '/ext/wavecrux', fsPath: '/ext/wavecrux' },
    globalState: { get: () => undefined, update: () => Promise.resolve() },
    extensionMode: 1,
  } as unknown as vscode.ExtensionContext;
}

/** A webview panel the provider can resolve into, with the webview's side scripted. */
function fakePanel(): {
  panel: vscode.WebviewPanel;
  receive: (message: unknown) => void;
  dispose: () => void;
} {
  let listener: (message: unknown) => void = () => undefined;
  const disposers: (() => void)[] = [];
  const panel = {
    active: true,
    visible: true,
    viewColumn: 1,
    reveal: () => undefined,
    onDidChangeViewState: () => ({ dispose: () => undefined }),
    onDidDispose: (callback: () => void) => {
      disposers.push(callback);
      return { dispose: () => undefined };
    },
    webview: {
      options: {},
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: (uri: unknown) => uri,
      postMessage: () => Promise.resolve(true),
      onDidReceiveMessage: (callback: (message: unknown) => void) => {
        listener = callback;
        return { dispose: () => undefined };
      },
    },
  } as unknown as vscode.WebviewPanel;
  return {
    panel,
    receive: (message) => listener(message),
    dispose: () => {
      for (const callback of disposers) callback();
    },
  };
}

function cxpFrame(kind: string, payload: Record<string, unknown>): unknown {
  return {
    type: CXP_MESSAGE_TYPE,
    envelope: { cxp_version: '1.1', message_id: `wc-${kind}`, from: 'wavecrux.webview', kind, payload },
  };
}

let exports: WaveCruxExports;
let provider: WaveformEditorProvider;

beforeAll(() => {
  exports = activate(fakeContext());
  provider = captured.providers[0] as WaveformEditorProvider;
});

describe('the exports other extensions read', () => {
  it('keep the EDACrux window contract and add the viewer API beside it', () => {
    expect(hostCore.window.isCruxWindowApi(exports)).toBe(true);
    expect(exports.capabilities()).toEqual(['wavecrux.signal_value']);
    expect(exports.viewer.apiVersion).toBe(1);
    expect(exports.viewer.getOpenDocuments()).toEqual({ documents: [], lastActiveDocument: undefined });
  });

  it('register every API command, and each answers a bad argument with invalid-argument rather than throwing', async () => {
    for (const id of Object.values(WAVECRUX_API_COMMANDS)) {
      expect(captured.commands.has(id), id).toBe(true);
    }
    for (const id of [
      WAVECRUX_API_COMMANDS.openDocument,
      WAVECRUX_API_COMMANDS.addSignals,
      WAVECRUX_API_COMMANDS.setCursor,
      WAVECRUX_API_COMMANDS.getValuesAtCursor,
    ]) {
      const result = await captured.commands.get(id)?.('not an object');
      expect(result, id).toMatchObject({ outcome: 'invalid-argument' });
    }
    expect(await captured.commands.get(WAVECRUX_API_COMMANDS.getOpenDocuments)?.()).toEqual(
      exports.viewer.getOpenDocuments(),
    );
  });

  it('register no waveformViewer.* command', () => {
    expect([...captured.commands.keys()].filter((id) => id.startsWith('waveformViewer.'))).toEqual([]);
  });

  it('open a file through the waveform editor', async () => {
    void exports.viewer.openDocument({ uri: '/w/never-opened.vcd' });
    await Promise.resolve();
    const openWith = captured.executed.find((args) => args[0] === 'vscode.openWith');
    expect(openWith?.[2]).toBe(WAVEFORM_VIEW_TYPE);
    expect((openWith?.[1] as vscode.Uri).path).toBe('/w/never-opened.vcd');
    expect(openWith?.[3]).toEqual({ preserveFocus: true });
  });
});

describe('a waveform tab, driven through the exports', () => {
  it('opens, reports the app opening it and the user selecting, and closes', () => {
    const vcd = SUPPORTED_WAVEFORM_FORMATS.find((format) => format.token === 'vcd');
    const uri = { scheme: 'file', path: '/w/run.vcd', fsPath: '/w/run.vcd', toString: () => 'file:///w/run.vcd' };
    const document = new WaveformDocument(
      uri as unknown as vscode.Uri,
      vcd,
      1024,
      { mode: 'single', totalBytes: 1024 } as never,
      undefined,
    );
    const { panel, receive, dispose } = fakePanel();
    const opened: unknown[] = [];
    const closed: unknown[] = [];
    const selected: unknown[] = [];
    const cursors: unknown[] = [];
    exports.viewer.onDidOpenDocument((event) => opened.push(event.uri));
    exports.viewer.onDidCloseDocument((event) => closed.push(event.uri));
    exports.viewer.onDidChangeSelection((event) => selected.push(event.elements));
    exports.viewer.onDidMoveCursor((event) => cursors.push(event.time));

    provider.resolveCustomEditor(document, panel);
    expect(exports.viewer.getOpenDocuments().lastActiveDocument).toBe(uri);
    expect(exports.viewer.getViewerState()).toMatchObject({ fileName: 'run.vcd', format: 'vcd', loaded: false });

    receive(cxpFrame('request_open_artifact_ack', { in_reply_to: 'x', honored: true }));
    expect(opened).toEqual([uri]);
    expect(exports.viewer.getViewerState()?.loaded).toBe(true);

    receive(
      cxpFrame('notify_selection', {
        elements: [{ kind: 'signal', path: 'top.cpu.pc' }],
        metadata: { 'wavecrux.cursor_time_fs': 1200 },
      }),
    );
    expect(selected).toEqual([[{ kind: 'signal', path: 'top.cpu.pc' }]]);
    expect(cursors).toEqual(['1200']);
    expect(exports.viewer.getViewerState()).toMatchObject({
      selectedSignal: { kind: 'signal', path: 'top.cpu.pc' },
      cursor: { time: '1200' },
    });

    dispose();
    expect(closed).toEqual([uri]);
    expect(exports.viewer.getOpenDocuments().documents).toEqual([]);
  });

  it('lists a tab that shows a notice, and answers a call on it load-failed', async () => {
    const uri = { scheme: 'file', path: '/w/run.fsdb', fsPath: '/w/run.fsdb', toString: () => 'file:///w/run.fsdb' };
    const document = new WaveformDocument(
      uri as unknown as vscode.Uri,
      FSDB_FORMAT,
      1024,
      { mode: 'refused', totalBytes: 1024, reason: 'too_large' },
      undefined,
    );
    const { panel, dispose } = fakePanel();
    provider.resolveCustomEditor(document, panel);
    expect(exports.viewer.getOpenDocuments().documents).toEqual([uri]);
    expect(await exports.viewer.addSignals({ paths: ['top.a'] })).toEqual({ outcome: 'load-failed', uri });
    dispose();
    expect(exports.viewer.getOpenDocuments().documents).toEqual([]);
  });
});
