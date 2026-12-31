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
import { Uri } from 'vscode';
import { activate, type WaveCruxExports } from '../../src/extension';
import { WAVECRUX_API_COMMANDS } from '../../src/api/types';
import { WaveformDocument, type WaveformEditorProvider } from '../../src/editor/waveform-editor';
import { FSDB_FORMAT, SUPPORTED_WAVEFORM_FORMATS, WAVEFORM_VIEW_TYPE } from '../../src/formats';
import { CXP_MESSAGE_TYPE } from '../../src/webview/panel';
import type * as panelModule from '../../src/webview/panel';
import { DIAGNOSTIC_MESSAGE_TYPE } from '../../src/webview/html';
import { OPEN_WAVEFORM_KIND } from '../../src/webview/open-waveform';
import { REMOTE_TEXT_REFUSAL, toWaveformUri } from '../../src/api/register';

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

// The staged Flutter payload is not in a test checkout; with it "staged", a
// resolved tab streams its bytes and opens its bridges as a real one does.
vi.mock('../../src/webview/panel', async (importOriginal) => {
  const actual = await importOriginal<typeof panelModule>();
  return { ...actual, renderWaveCruxWebview: () => Promise.resolve(true) };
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

/** A frame the host posted into the webview. */
interface PostedFrame {
  readonly type?: string;
  readonly envelope?: { readonly kind: string; readonly message_id: string; readonly payload: Record<string, unknown> };
}

/** A webview panel the provider can resolve into, with the webview's side scripted. */
function fakePanel(app?: (frame: PostedFrame, reply: (message: unknown) => void) => void): {
  panel: vscode.WebviewPanel;
  receive: (message: unknown) => void;
  posted: PostedFrame[];
  dispose: () => void;
} {
  let listener: (message: unknown) => void = () => undefined;
  const posted: PostedFrame[] = [];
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
      postMessage: (frame: PostedFrame) => {
        posted.push(frame);
        // The app answers a macrotask later, as a webview's message does.
        if (app !== undefined) app(frame, (message) => setImmediate(() => listener(message)));
        return Promise.resolve(true);
      },
      onDidReceiveMessage: (callback: (message: unknown) => void) => {
        listener = callback;
        return { dispose: () => undefined };
      },
    },
  } as unknown as vscode.WebviewPanel;
  return {
    panel,
    receive: (message) => listener(message),
    posted,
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

  it('adds a signal, moves the cursor and reads values through the real highlight and value bridges', async () => {
    // The app's side, scripted from the bridge contract: a request_highlight
    // is acknowledged with its message_id and a time moves the cursor
    // (`_applyTimeMetadata`); a value query is answered at once with the
    // values at the cursor as it is then (`HostAnnotationValueService.accept`).
    // Like the app, it re-answers a standing query only after its cursor
    // debounce, which never comes here.
    const valuesAtCursor: Record<string, Record<string, string>> = {
      '10ns': { 'top.cpu.pc': "8'h10" },
      '20ns': { 'top.cpu.pc': "8'h20" },
    };
    let cursor = '0';
    const app = (frame: PostedFrame, reply: (message: unknown) => void): void => {
      const envelope = frame.envelope;
      if (envelope === undefined) return;
      if (envelope.kind === 'request_highlight') {
        if (typeof envelope.payload['time'] === 'string') cursor = envelope.payload['time'];
        reply(cxpFrame('request_highlight_ack', { in_reply_to: envelope.message_id, honored: true }));
      } else if (envelope.kind === 'crux.value_query') {
        const at = valuesAtCursor[cursor] ?? {};
        const paths = envelope.payload['paths'] as string[];
        const values = Object.fromEntries(paths.filter((path) => path in at).map((path) => [path, at[path]]));
        reply(cxpFrame('crux.value_response', { query_id: envelope.payload['query_id'], values }));
      }
    };

    const header = new TextEncoder().encode(
      '$timescale 1ns $end $scope module top $end $var wire 1 ! clk $end $scope module cpu $end ' +
        '$var wire 8 " pc $end $upscope $end $upscope $end $enddefinitions $end\n#0\n',
    );
    const source = {
      totalBytes: header.byteLength,
      read: (offset: number, length: number) => Promise.resolve(header.subarray(offset, offset + length)),
      dispose: () => undefined,
    };
    const vcd = SUPPORTED_WAVEFORM_FORMATS.find((format) => format.token === 'vcd');
    const uri = { scheme: 'file', path: '/w/sim.vcd', fsPath: '/w/sim.vcd', toString: () => 'file:///w/sim.vcd' };
    const document = new WaveformDocument(
      uri as unknown as vscode.Uri,
      vcd,
      header.byteLength,
      { mode: 'single', totalBytes: header.byteLength },
      source,
    );
    const { panel, receive, posted, dispose } = fakePanel(app);
    provider.resolveCustomEditor(document, panel);
    receive({ type: DIAGNOSTIC_MESSAGE_TYPE, kind: 'first-frame', atMs: 5, detail: {} });
    // The bytes go out, and the tab's bridges open right after them.
    for (let turn = 0; turn < 50 && !posted.some((frame) => frame.envelope?.kind === OPEN_WAVEFORM_KIND); turn++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
    receive(cxpFrame('request_open_artifact_ack', { in_reply_to: 'x', honored: true }));

    const kinds = (kind: string): number => posted.filter((frame) => frame.envelope?.kind === kind).length;
    const viewer = exports.viewer;
    expect(await viewer.addSignals({ uri: '/w/sim.vcd', paths: ['top.cpu.pc', 'top.cpu.nope'] })).toEqual({
      outcome: 'done',
      uri,
      results: [
        { path: 'top.cpu.pc', outcome: 'shown', exact: true },
        { path: 'top.cpu.nope', outcome: 'not-found', exact: true },
      ],
    });
    expect(kinds('request_highlight')).toBe(1);

    // Through the signal just added, which the app selected.
    expect(await viewer.setCursor({ uri: '/w/sim.vcd', time: '10ns' })).toEqual({
      outcome: 'placed',
      uri,
      signal: 'top.cpu.pc',
    });
    expect(await viewer.getValuesAtCursor({ uri: '/w/sim.vcd', paths: ['top.cpu.pc'] })).toEqual({
      outcome: 'answered',
      uri,
      values: { 'top.cpu.pc': "8'h10" },
    });
    // The same paths again after another move: a new query, the new value.
    expect(await viewer.setCursor({ uri: '/w/sim.vcd', time: '20ns' })).toMatchObject({ outcome: 'placed' });
    expect(await viewer.getValuesAtCursor({ uri: '/w/sim.vcd', paths: ['top.cpu.pc'] })).toEqual({
      outcome: 'answered',
      uri,
      values: { 'top.cpu.pc': "8'h20" },
    });
    expect(kinds('crux.value_query')).toBe(2);
    expect(viewer.getViewerState({ uri: '/w/sim.vcd' })).toMatchObject({
      loaded: true,
      selectedSignal: { kind: 'signal', path: 'top.cpu.pc' },
      cursor: { time: '20ns' },
    });

    dispose();
    expect(viewer.getOpenDocuments().documents).toEqual([]);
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

/**
 * A UI-side caller in a Remote SSH window: VS Code rewrites a `Uri` object
 * between extension hosts but passes text as written, so this host (on the
 * remote, where the tab is `file:///w/run.vcd`) would receive the UI side's
 * `vscode-remote://ssh-remote+build/w/run.vcd`, which names no tab it has.
 */
describe('a vscode-remote URI given as text', () => {
  const remote = 'vscode-remote://ssh-remote+build/w/run.vcd';

  it('is refused with the reason, before anything opens', async () => {
    expect(toWaveformUri(remote)).toEqual(REMOTE_TEXT_REFUSAL);
    expect(toWaveformUri({ scheme: 'vscode-remote', authority: 'ssh-remote+build', path: '/w/run.vcd' })).toEqual(
      REMOTE_TEXT_REFUSAL,
    );
    const opens = captured.executed.length;
    expect(await exports.viewer.openDocument({ uri: remote })).toEqual(REMOTE_TEXT_REFUSAL);
    expect(captured.executed).toHaveLength(opens);
    expect(await captured.commands.get(WAVECRUX_API_COMMANDS.addSignals)?.({ uri: remote, paths: ['top.a'] })).toEqual(
      REMOTE_TEXT_REFUSAL,
    );
  });

  it('leaves a Uri object, a file URI string, another scheme and a path as they are', () => {
    const asUri = Uri.parse(remote);
    expect(toWaveformUri(asUri)).toBe(asUri);
    expect((toWaveformUri('file:///w/run.vcd') as vscode.Uri).scheme).toBe('file');
    expect((toWaveformUri('untitled:/w/run.vcd') as vscode.Uri).scheme).toBe('untitled');
    expect((toWaveformUri('/w/run.vcd') as vscode.Uri).path).toBe('/w/run.vcd');
  });

  it('is refused only as the oracle says: every broken rule is caught', () => {
    // Rule 8: what a reference names is decision code. The oracle: refused
    // exactly when it is vscode-remote text (a string or a plain object),
    // since only a Uri object is translated between extension hosts.
    const rows: [unknown, boolean][] = [
      [remote, true],
      ['VSCODE-REMOTE://ssh-remote+build/w/run.vcd', true],
      [{ scheme: 'vscode-remote', authority: 'ssh-remote+build', path: '/w/run.vcd' }, true],
      [Uri.parse(remote), false],
      ['file:///w/run.vcd', false],
      ['/w/run.vcd', false],
    ];
    const refusedBy = (rule: (reference: unknown) => unknown): number =>
      rows.filter(([reference, refused]) => (rule(reference) === REMOTE_TEXT_REFUSAL) !== refused).length;
    expect(refusedBy(toWaveformUri)).toBe(0);
    const schemeOf = (reference: unknown): string =>
      typeof reference === 'string' ? reference.split(':')[0]! : String((reference as { scheme?: unknown }).scheme);
    const mutants: ((reference: unknown) => unknown)[] = [
      // A Uri object refused too.
      (reference) => (schemeOf(reference).toLowerCase() === 'vscode-remote' ? REMOTE_TEXT_REFUSAL : undefined),
      // Strings only: a plain object slips through to no-document.
      (reference) =>
        typeof reference === 'string' && schemeOf(reference).toLowerCase() === 'vscode-remote' ? REMOTE_TEXT_REFUSAL : undefined,
      // The scheme compared case-sensitively.
      (reference) =>
        !(reference instanceof Uri) && schemeOf(reference) === 'vscode-remote' ? REMOTE_TEXT_REFUSAL : undefined,
    ];
    for (const mutant of mutants) expect(refusedBy(mutant)).toBeGreaterThan(0);
  });
});

