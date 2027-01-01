/**
 * The custom editor's choice between the backend and bytes, and the tab's
 * backend lifecycle, through the real provider with a fake panel and a fake
 * backend process. No GUI and no real process: the relay's own rules are
 * `relay.test.ts`'s, a real process is `spawn.test.ts`'s.
 */
import { describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import type { telemetry } from '@crux-vscode/host-core';
import { BufferByteSource } from '../../src/editor/byte-source';
import {
  WaveformDocument,
  WaveformEditorProvider,
  type WaveformBackendLauncher,
} from '../../src/editor/waveform-editor';
import { waveformFormatFor } from '../../src/formats';
import { DIAGNOSTIC_MESSAGE_TYPE } from '../../src/webview/html';
import {
  OPEN_WAVEFORM_BACKEND_KIND,
  OPEN_WAVEFORM_KIND,
  planWaveformTransfer,
} from '../../src/webview/open-waveform';
import type * as panelModule from '../../src/webview/panel';
import type * as byteSourceModule from '../../src/editor/byte-source';
import type { BackendEndReason, BackendExit, BackendProcess } from '../../src/backend/relay';
import type { BackendLocation } from '../../src/backend/spawn';

const sizes = vi.hoisted(() => ({ byPath: new Map<string, number>() }));

// The staged Flutter payload is not in a test checkout.
vi.mock('../../src/webview/panel', async (importOriginal) => {
  const actual = await importOriginal<typeof panelModule>();
  return { ...actual, renderWaveCruxWebview: () => Promise.resolve(true) };
});

// `workspace.fs` is the stand-in's; sizes and sources come from here.
vi.mock('../../src/editor/byte-source', async (importOriginal) => {
  const actual = await importOriginal<typeof byteSourceModule>();
  return {
    ...actual,
    waveformSizeBytes: (uri: vscode.Uri) => Promise.resolve(sizes.byPath.get(uri.path) ?? 0),
    openWaveformByteSource: (_uri: vscode.Uri, size: number) =>
      Promise.resolve(new actual.BufferByteSource(new Uint8Array(Math.min(size, 64)))),
  };
});

const EXECUTABLE = '/ext/wavecrux/bin/linux-x64/bin/wavecrux';
const GiB = 1024 * 1024 * 1024;

/** `WCXB`, NUL, major 1, CR LF: spec/remote-backend/protocol.md §2.1. */
const PREAMBLE = [0x57, 0x43, 0x58, 0x42, 0x00, 0x01, 0x0d, 0x0a];

class FakeProcess implements BackendProcess {
  readonly written: Uint8Array[] = [];
  killed = 0;
  private out: ((chunk: Uint8Array) => void)[] = [];
  private exits: ((exit: BackendExit) => void)[] = [];
  write(bytes: Uint8Array): void {
    this.written.push(bytes);
  }
  onStdout(listener: (chunk: Uint8Array) => void): void {
    this.out.push(listener);
  }
  onStderr(): void {}
  onExit(listener: (exit: BackendExit) => void): void {
    this.exits.push(listener);
  }
  kill(): void {
    this.killed += 1;
  }
  emit(bytes: number[]): void {
    for (const l of this.out) l(new Uint8Array(bytes));
  }
  exit(how: BackendExit): void {
    for (const l of this.exits) l(how);
  }
}

function launcher(location: BackendLocation = { available: true, executable: EXECUTABLE }): WaveformBackendLauncher & {
  started: string[];
  processes: FakeProcess[];
} {
  const started: string[] = [];
  const processes: FakeProcess[] = [];
  return {
    started,
    processes,
    locate: () => location,
    start: (executable) => {
      started.push(executable);
      const p = new FakeProcess();
      processes.push(p);
      return p;
    },
  };
}

function uriFor(path: string, scheme = 'file'): vscode.Uri {
  return { scheme, path, fsPath: path, toString: () => `${scheme}://${path}` } as unknown as vscode.Uri;
}

/** The funnel's side of the provider: events recorded and the persisted first-open flag. */
interface Funnel {
  readonly events: telemetry.TelemetryEvent[];
  openedBefore: boolean;
  marks: number;
}

function funnel(): Funnel {
  return { events: [], openedBefore: false, marks: 0 };
}

function provider(
  backend?: WaveformBackendLauncher,
  watch: { log?: string[]; ended?: [string, BackendEndReason][]; funnel?: Funnel } = {},
): WaveformEditorProvider {
  const counted = watch.funnel;
  return new WaveformEditorProvider({
    extensionUri: uriFor('/ext/wavecrux'),
    sink: { append: (line: string) => watch.log?.push(line) },
    onBackendEnded: (name, reason) => watch.ended?.push([name, reason]),
    ...(backend !== undefined ? { backend } : {}),
    ...(counted !== undefined
      ? {
          recordTelemetry: (event: telemetry.TelemetryEvent) => counted.events.push(event),
          hasOpenedBefore: () => counted.openedBefore,
          markOpened: () => {
            counted.openedBefore = true;
            counted.marks += 1;
          },
        }
      : {}),
  });
}

interface Posted {
  readonly type?: string;
  readonly envelope?: { readonly kind: string; readonly payload: Record<string, unknown> };
  readonly frame?: Uint8Array;
}

function fakePanel(): {
  panel: vscode.WebviewPanel;
  receive: (message: unknown) => void;
  posted: Posted[];
  dispose: () => void;
} {
  let listener: (message: unknown) => void = () => undefined;
  const posted: Posted[] = [];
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
      postMessage: (frame: Posted) => {
        posted.push(frame);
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

function firstFrame(remoteBackend?: number): unknown {
  return {
    type: DIAGNOSTIC_MESSAGE_TYPE,
    kind: 'first-frame',
    atMs: 1,
    detail: remoteBackend === undefined ? { coldStartMs: 1 } : { coldStartMs: 1, remoteBackend },
  };
}

function documentFor(name: string, sizeBytes: number, backendExecutable: string | undefined): WaveformDocument {
  return new WaveformDocument(
    uriFor(`/data/${name}`),
    waveformFormatFor(name),
    sizeBytes,
    planWaveformTransfer(sizeBytes),
    new BufferByteSource(new Uint8Array(Math.min(sizeBytes, 64))),
    backendExecutable,
  );
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function kinds(posted: Posted[]): string[] {
  return posted.flatMap((p) => (p.envelope !== undefined ? [p.envelope.kind] : []));
}

describe('openCustomDocument chooses the backend', () => {
  it('for an FST, VCD or GHW on the extension host’s disk, whatever its size', async () => {
    for (const [name, size] of [
      ['a.fst', 20 * GiB],
      ['b.vcd', 1024],
      ['c.ghw', 300 * 1024 * 1024],
    ] as const) {
      sizes.byPath.set(`/data/${name}`, size);
      const document = await provider(launcher()).openCustomDocument(uriFor(`/data/${name}`));
      expect(document.backendExecutable, name).toBe(EXECUTABLE);
      expect(document.byteSource, name).toBeDefined();
    }
  });

  it('never for LXT, LXT2, FSDB, an empty file, another scheme, or an install without one', async () => {
    const cases: [vscode.Uri, number, WaveformBackendLauncher | undefined][] = [
      [uriFor('/data/d.lxt'), 1024, launcher()],
      [uriFor('/data/e.lxt2'), 1024, launcher()],
      [uriFor('/data/f.fsdb'), 1024, launcher()],
      [uriFor('/data/g.fst'), 0, launcher()],
      [uriFor('/data/h.fst', 'vscode-remote'), 1024, launcher()],
      [uriFor('/data/i.fst'), 1024, undefined],
      [uriFor('/data/j.fst'), 1024, launcher({ available: false, reason: 'not_packaged' })],
      [uriFor('/data/k.fst'), 1024, launcher({ available: false, reason: 'platform' })],
    ];
    for (const [uri, size, backend] of cases) {
      sizes.byPath.set(uri.path, size);
      const document = await provider(backend).openCustomDocument(uri);
      expect(document.backendExecutable, uri.path).toBeUndefined();
    }
  });

  it('opens a file too large for bytes when the backend serves it, and refuses it otherwise', async () => {
    sizes.byPath.set('/data/huge.fst', 20 * GiB);
    const served = await provider(launcher()).openCustomDocument(uriFor('/data/huge.fst'));
    expect(served.plan.mode).toBe('refused');
    expect(served.byteSource).toBeDefined();
    const refused = await provider().openCustomDocument(uriFor('/data/huge.fst'));
    expect(refused.byteSource).toBeUndefined();
  });
});

describe('a tab the backend serves', () => {
  it('starts one process, posts the open envelope instead of bytes once it starts, and relays frames both ways', async () => {
    const backend = launcher();
    const { panel, receive, posted, dispose } = fakePanel();
    provider(backend).resolveCustomEditor(documentFor('huge.fst', 20 * GiB, EXECUTABLE), panel);
    expect(panel.webview.html).toBe('');
    receive(firstFrame(1));
    await settle();
    expect(backend.started).toEqual([EXECUTABLE]);
    // Nothing is announced until the process has printed its preamble.
    expect(kinds(posted)).not.toContain(OPEN_WAVEFORM_BACKEND_KIND);
    const process = backend.processes[0];
    process?.emit(PREAMBLE);
    await settle();
    expect(kinds(posted)).toContain(OPEN_WAVEFORM_BACKEND_KIND);
    expect(kinds(posted)).not.toContain(OPEN_WAVEFORM_KIND);
    expect(posted.some((p) => p.envelope?.kind === 'crux.open_waveform_chunk')).toBe(false);
    const open = posted.find((p) => p.envelope?.kind === OPEN_WAVEFORM_BACKEND_KIND);
    expect(open?.envelope?.payload).toEqual({ path: '/data/huge.fst', display_name: 'huge.fst' });

    // The app's `open` of this file goes to the process…
    const json = new TextEncoder().encode(JSON.stringify({ id: 1, op: 'open', path: '/data/huge.fst' }));
    const frame = new Uint8Array([json.length, 0, 0, 0, ...json]);
    receive({ type: 'crux.backend', protocol: 1, frame });
    expect(process?.written).toHaveLength(1);
    // …and the process's frames come back to the app.
    process?.emit([3, 0, 0, 0, 7, 8, 9]);
    expect(posted.at(-1)).toEqual({ type: 'crux.backend', protocol: 1, frame: new Uint8Array([7, 8, 9]) });

    dispose();
    expect(process?.killed).toBe(1);
  });

  it('sends bytes, with no open envelope and no warning, when the process exits before its preamble', async () => {
    const backend = launcher();
    const log: string[] = [];
    const ended: [string, BackendEndReason][] = [];
    const { panel, receive, posted, dispose } = fakePanel();
    provider(backend, { log, ended }).resolveCustomEditor(documentFor('small.vcd', 64, EXECUTABLE), panel);
    receive(firstFrame(1));
    await settle();
    expect(backend.started).toEqual([EXECUTABLE]);
    backend.processes[0]?.exit({ kind: 'exit', code: 127 });
    await settle();
    expect(kinds(posted)).not.toContain(OPEN_WAVEFORM_BACKEND_KIND);
    expect(kinds(posted)).toContain(OPEN_WAVEFORM_KIND);
    expect(log).toContain('   small.vcd: the backend did not start (the backend exited with code 127); sending bytes');
    expect(ended).toEqual([]);
    dispose();
  });

  it('sends bytes when the process prints something other than the preamble', async () => {
    const backend = launcher();
    const { panel, receive, posted, dispose } = fakePanel();
    provider(backend).resolveCustomEditor(documentFor('small.fst', 64, EXECUTABLE), panel);
    receive(firstFrame(1));
    await settle();
    const process = backend.processes[0];
    process?.emit([...new TextEncoder().encode('error while loading shared libraries\n'), ...PREAMBLE]);
    await settle();
    expect(process?.killed).toBeGreaterThan(0);
    expect(kinds(posted)).not.toContain(OPEN_WAVEFORM_BACKEND_KIND);
    expect(kinds(posted)).toContain(OPEN_WAVEFORM_KIND);
    dispose();
  });

  it('shows the too-large notice when the backend for a file too large for bytes does not start', async () => {
    const backend = launcher();
    const { panel, receive, posted, dispose } = fakePanel();
    provider(backend).resolveCustomEditor(documentFor('huge.fst', 20 * GiB, EXECUTABLE), panel);
    receive(firstFrame(1));
    await settle();
    backend.processes[0]?.exit({ kind: 'error', message: 'spawn EACCES' });
    await settle();
    expect(kinds(posted)).not.toContain(OPEN_WAVEFORM_BACKEND_KIND);
    expect(kinds(posted)).not.toContain(OPEN_WAVEFORM_KIND);
    expect(panel.webview.html).toContain('too large');
    dispose();
  });

  it('warns when the process stops after the tab opened through it', async () => {
    const backend = launcher();
    const ended: [string, BackendEndReason][] = [];
    const { panel, receive, dispose } = fakePanel();
    provider(backend, { ended }).resolveCustomEditor(documentFor('huge.fst', 20 * GiB, EXECUTABLE), panel);
    receive(firstFrame(1));
    await settle();
    backend.processes[0]?.emit(PREAMBLE);
    await settle();
    backend.processes[0]?.exit({ kind: 'exit', code: 3 });
    expect(ended).toEqual([['huge.fst', { kind: 'exit', code: 3 }]]);
    dispose();
  });

  it('sends bytes to an app that does not report the backend', async () => {
    const backend = launcher();
    const { panel, receive, posted, dispose } = fakePanel();
    provider(backend).resolveCustomEditor(documentFor('small.vcd', 64, EXECUTABLE), panel);
    receive(firstFrame());
    await settle();
    expect(backend.started).toEqual([]);
    expect(kinds(posted)).toContain(OPEN_WAVEFORM_KIND);
    expect(kinds(posted)).not.toContain(OPEN_WAVEFORM_BACKEND_KIND);
    dispose();
  });

  it('sends bytes to an app that reports another protocol major', async () => {
    const backend = launcher();
    const { panel, receive, posted, dispose } = fakePanel();
    provider(backend).resolveCustomEditor(documentFor('small.vcd', 64, EXECUTABLE), panel);
    receive(firstFrame(2));
    await settle();
    expect(backend.started).toEqual([]);
    expect(kinds(posted)).toContain(OPEN_WAVEFORM_KIND);
    dispose();
  });

  it('shows the too-large notice when a file too large for bytes meets an app without the backend', async () => {
    const backend = launcher();
    const { panel, receive, posted, dispose } = fakePanel();
    provider(backend).resolveCustomEditor(documentFor('huge.fst', 20 * GiB, EXECUTABLE), panel);
    receive(firstFrame(0));
    await settle();
    expect(backend.started).toEqual([]);
    expect(kinds(posted)).not.toContain(OPEN_WAVEFORM_KIND);
    expect(panel.webview.html).toContain('too large');
    dispose();
  });

  it('keeps today’s byte path, and no process, where the install carries no backend', async () => {
    const { panel, receive, posted, dispose } = fakePanel();
    provider().resolveCustomEditor(documentFor('small.fst', 64, undefined), panel);
    receive(firstFrame(1));
    await settle();
    expect(kinds(posted)).toContain(OPEN_WAVEFORM_KIND);
    expect(kinds(posted)).not.toContain(OPEN_WAVEFORM_BACKEND_KIND);
    dispose();
  });
});

describe('the funnel for a file too large for bytes that the backend is planned to serve', () => {
  function names(events: readonly telemetry.TelemetryEvent[]): string[] {
    return events.map((event) => event.name);
  }

  it('counts a refusal, not a first activation, when the app does not speak the backend', async () => {
    const counted = funnel();
    const { panel, receive, dispose } = fakePanel();
    provider(launcher(), { funnel: counted }).resolveCustomEditor(documentFor('huge.fst', 20 * GiB, EXECUTABLE), panel);
    // Nothing is known at resolve time: the outcome waits on the app and the process.
    expect(counted.events).toEqual([]);
    receive(firstFrame(0));
    await settle();
    expect(panel.webview.html).toContain('too large');
    expect(names(counted.events)).toEqual(['file.opened']);
    expect(counted.events[0]?.properties).toMatchObject({ format: 'fst', delivered: false, reason: 'too_large' });
    expect(counted.marks).toBe(0);
    expect(counted.openedBefore).toBe(false);
    dispose();
  });

  it('counts a refusal when the backend process does not start', async () => {
    const backend = launcher();
    const counted = funnel();
    const { panel, receive, dispose } = fakePanel();
    provider(backend, { funnel: counted }).resolveCustomEditor(documentFor('huge.fst', 20 * GiB, EXECUTABLE), panel);
    receive(firstFrame(1));
    await settle();
    expect(counted.events).toEqual([]);
    backend.processes[0]?.exit({ kind: 'error', message: 'spawn EACCES' });
    await settle();
    expect(names(counted.events)).toEqual(['file.opened']);
    expect(counted.events[0]?.properties).toMatchObject({ delivered: false, reason: 'too_large' });
    expect(counted.marks).toBe(0);
    dispose();
  });

  it('counts a delivered first open once the tab opened through the backend', async () => {
    const backend = launcher();
    const counted = funnel();
    const { panel, receive, dispose } = fakePanel();
    provider(backend, { funnel: counted }).resolveCustomEditor(documentFor('huge.fst', 20 * GiB, EXECUTABLE), panel);
    receive(firstFrame(1));
    await settle();
    expect(counted.events).toEqual([]);
    backend.processes[0]?.emit(PREAMBLE);
    await settle();
    expect(names(counted.events)).toEqual(['file.opened', 'file.first_opened']);
    expect(counted.events[0]?.properties).toMatchObject({ delivered: true });
    expect(counted.events[0]?.properties).not.toHaveProperty('reason');
    expect(counted.marks).toBe(1);
    dispose();
  });

  it('still counts a byte-planned file as delivered at resolve time', () => {
    const counted = funnel();
    const { panel, dispose } = fakePanel();
    provider(launcher(), { funnel: counted }).resolveCustomEditor(documentFor('small.vcd', 64, EXECUTABLE), panel);
    expect(names(counted.events)).toEqual(['file.opened', 'file.first_opened']);
    expect(counted.events[0]?.properties).toMatchObject({ delivered: true });
    expect(counted.marks).toBe(1);
    dispose();
  });
});
