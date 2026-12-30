import { describe, expect, it } from 'vitest';
import type { cxp } from '@crux-vscode/host-core';
import type { SendHighlightResult } from '../../src/highlight/send-request';
import {
  selectionLineRange,
  showInSchematic,
  sourceRangePath,
  type ShowInSchematicDeps,
} from '../../src/highlight/show-in-schematic';
import {
  netCruxAckTimeoutMessage,
  netCruxDeclinedMessage,
  netCruxPartialMessage,
  netCruxUnauthorizedMessage,
  netCruxUnreachableMessage,
  saveFileFirstMessage,
} from '../../src/highlight/strings';

const MANIFEST: cxp.CxpPeerManifest = {
  identity: { peerId: 'netcrux-4242-1', productName: 'netcrux', productVersion: '2.1.0', capabilities: [] },
  host: '127.0.0.1',
  port: 51_500,
  startedAt: Date.now(),
  manifestPath: '(test)',
};

interface Recorder {
  readonly infos: string[];
  readonly logs: string[];
  readonly launched: string[];
  readonly installUrlOpened: number[];
  readonly shown: { readonly message: string; readonly actions: readonly string[] }[];
  readonly sent: { readonly manifest: cxp.CxpPeerManifest; readonly element: cxp.ElementId }[];
}

function baseDeps(overrides: Partial<ShowInSchematicDeps> = {}): {
  deps: ShowInSchematicDeps;
  recorder: Recorder;
} {
  const recorder: Recorder = {
    infos: [],
    logs: [],
    launched: [],
    installUrlOpened: [],
    shown: [],
    sent: [],
  };
  const deps: ShowInSchematicDeps = {
    currentRange: () => ({ fsPath: '/ws/rtl/alu.sv', startLine: 12, endLine: 14 }),
    discoverPeer: () => Promise.resolve(undefined),
    sendHighlight: (manifest, element) => {
      recorder.sent.push({ manifest, element });
      return Promise.resolve<SendHighlightResult>({ kind: 'acked', honored: true });
    },
    locateInstalled: () => undefined,
    launch: (p) => {
      recorder.launched.push(p);
      return Promise.resolve();
    },
    openInstallUrl: () => {
      recorder.installUrlOpened.push(1);
      return Promise.resolve();
    },
    showInformation: (message) => recorder.infos.push(message),
    showMessage: (message, ...actions) => {
      recorder.shown.push({ message, actions });
      return Promise.resolve(undefined);
    },
    log: (line) => recorder.logs.push(line),
    ...overrides,
  };
  return { deps, recorder };
}

/** A fake peer: discovered, and answering the send with [result]. */
function withPeer(result: SendHighlightResult, recorder: Recorder): Partial<ShowInSchematicDeps> {
  return {
    discoverPeer: () => Promise.resolve(MANIFEST),
    sendHighlight: (manifest, element) => {
      recorder.sent.push({ manifest, element });
      return Promise.resolve(result);
    },
  };
}

describe('sourceRangePath: the path CXP §8.2 defines for a source line or range', () => {
  it('names a single line as <file>:<line>', () => {
    expect(sourceRangePath({ fsPath: '/ws/rtl/alu.sv', startLine: 42, endLine: 42 })).toBe(
      '/ws/rtl/alu.sv:42',
    );
  });

  it('names a multi-line range as <file>:<first>-<last>', () => {
    expect(sourceRangePath({ fsPath: '/ws/rtl/alu.sv', startLine: 12, endLine: 20 })).toBe(
      '/ws/rtl/alu.sv:12-20',
    );
  });

  it('orders a reversed range', () => {
    expect(sourceRangePath({ fsPath: '/ws/rtl/alu.sv', startLine: 20, endLine: 12 })).toBe(
      '/ws/rtl/alu.sv:12-20',
    );
  });

  it('converts a Windows drive path to / separators and keeps the drive letter', () => {
    expect(sourceRangePath({ fsPath: 'C:\\ws\\rtl\\alu.sv', startLine: 3, endLine: 5 })).toBe(
      'C:/ws/rtl/alu.sv:3-5',
    );
  });

  it('keeps the lowercase drive letter VS Code reports in fsPath', () => {
    // VS Code's Uri.fsPath lowercases the drive letter; it is sent as reported.
    expect(sourceRangePath({ fsPath: 'c:\\ws\\rtl\\alu.sv', startLine: 3, endLine: 5 })).toBe(
      'c:/ws/rtl/alu.sv:3-5',
    );
  });

  it('converts a Windows UNC path', () => {
    expect(sourceRangePath({ fsPath: '\\\\server\\share\\alu.sv', startLine: 7, endLine: 7 })).toBe(
      '//server/share/alu.sv:7',
    );
  });

  it('leaves a POSIX path alone, even one with a backslash in a name', () => {
    expect(sourceRangePath({ fsPath: '/ws/odd\\name.sv', startLine: 1, endLine: 2 })).toBe(
      '/ws/odd\\name.sv:1-2',
    );
  });
});

describe('selectionLineRange: the selection to 1-based inclusive lines', () => {
  it('reads a caret as its own line', () => {
    expect(
      selectionLineRange({ startLine: 41, endLine: 41, endCharacter: 8, isEmpty: true }),
    ).toEqual({ startLine: 42, endLine: 42 });
  });

  it('reads a selection inside one line as that line', () => {
    expect(
      selectionLineRange({ startLine: 9, endLine: 9, endCharacter: 20, isEmpty: false }),
    ).toEqual({ startLine: 10, endLine: 10 });
  });

  it('reads a multi-line selection as first to last line', () => {
    expect(
      selectionLineRange({ startLine: 11, endLine: 13, endCharacter: 6, isEmpty: false }),
    ).toEqual({ startLine: 12, endLine: 14 });
  });

  it('leaves out a last line that is selected only up to its column 0', () => {
    // Selecting whole lines 12 to 14 leaves the end at column 0 of line 15.
    expect(
      selectionLineRange({ startLine: 11, endLine: 14, endCharacter: 0, isEmpty: false }),
    ).toEqual({ startLine: 12, endLine: 14 });
  });

  it('keeps a one-line selection that ends at column 0 of the next line as one line', () => {
    expect(
      selectionLineRange({ startLine: 4, endLine: 5, endCharacter: 0, isEmpty: false }),
    ).toEqual({ startLine: 5, endLine: 5 });
  });

  it('orders a selection made backwards', () => {
    expect(
      selectionLineRange({ startLine: 13, endLine: 11, endCharacter: 2, isEmpty: false }),
    ).toEqual({ startLine: 12, endLine: 14 });
  });
});

describe('showInSchematic: what is sent', () => {
  it('sends a source element for a selection', async () => {
    const { deps, recorder } = baseDeps();
    const peer = withPeer({ kind: 'acked', honored: true }, recorder);
    const outcome = await showInSchematic({ ...deps, ...peer });
    expect(recorder.sent).toHaveLength(1);
    expect(recorder.sent[0]?.manifest).toBe(MANIFEST);
    expect(recorder.sent[0]?.element).toEqual({ kind: 'source', path: '/ws/rtl/alu.sv:12-14' });
    expect(outcome).toEqual({ kind: 'sent', path: '/ws/rtl/alu.sv:12-14', honored: true });
    expect(recorder.infos).toEqual([]);
  });

  it('sends the caret line', async () => {
    const { deps, recorder } = baseDeps({
      currentRange: () => ({ fsPath: '/ws/rtl/alu.sv', startLine: 42, endLine: 42 }),
    });
    await showInSchematic({ ...deps, ...withPeer({ kind: 'acked', honored: true }, recorder) });
    expect(recorder.sent[0]?.element).toEqual({ kind: 'source', path: '/ws/rtl/alu.sv:42' });
  });

  it('sends a multi-line range', async () => {
    const { deps, recorder } = baseDeps({
      currentRange: () => ({ fsPath: '/ws/rtl/alu.sv', startLine: 100, endLine: 180 }),
    });
    await showInSchematic({ ...deps, ...withPeer({ kind: 'acked', honored: true }, recorder) });
    expect(recorder.sent[0]?.element).toEqual({ kind: 'source', path: '/ws/rtl/alu.sv:100-180' });
  });

  it('sends a Windows path with / separators', async () => {
    const { deps, recorder } = baseDeps({
      currentRange: () => ({ fsPath: 'D:\\proj\\rtl\\alu.sv', startLine: 8, endLine: 9 }),
    });
    await showInSchematic({ ...deps, ...withPeer({ kind: 'acked', honored: true }, recorder) });
    expect(recorder.sent[0]?.element).toEqual({ kind: 'source', path: 'D:/proj/rtl/alu.sv:8-9' });
  });
});

describe('showInSchematic: every failure branch', () => {
  it('says to save the file when the editor is not a file on disk, and contacts no peer', async () => {
    let discovered = 0;
    const { deps, recorder } = baseDeps({
      currentRange: () => undefined,
      discoverPeer: () => {
        discovered++;
        return Promise.resolve(MANIFEST);
      },
    });
    const outcome = await showInSchematic(deps);
    expect(outcome).toEqual({ kind: 'no-file' });
    expect(recorder.infos).toEqual([saveFileFirstMessage()]);
    expect(discovered).toBe(0);
    expect(recorder.sent).toEqual([]);
  });

  it('relays the peer reason when it declines (nothing maps)', async () => {
    const { deps, recorder } = baseDeps();
    const reason = 'no cell of the open design comes from those lines';
    const outcome = await showInSchematic({
      ...deps,
      ...withPeer({ kind: 'acked', honored: false, reason }, recorder),
    });
    expect(outcome).toEqual({
      kind: 'sent',
      path: '/ws/rtl/alu.sv:12-14',
      honored: false,
      reason,
    });
    expect(recorder.infos).toEqual([netCruxDeclinedMessage('/ws/rtl/alu.sv:12-14', reason)]);
    expect(recorder.infos[0]).toContain(reason);
  });

  it('says it could not show the lines when it declines without a reason', async () => {
    const { deps, recorder } = baseDeps();
    await showInSchematic({ ...deps, ...withPeer({ kind: 'acked', honored: false }, recorder) });
    expect(recorder.infos).toEqual([netCruxDeclinedMessage('/ws/rtl/alu.sv:12-14', undefined)]);
  });

  it('relays the reason of an honoured request that is only a partial answer', async () => {
    // The receiver honours lines whose cells are also in other modules, with
    // this reason; the user must not read the framed cells as the whole answer.
    const reason = 'some cells from those lines are in other modules';
    const { deps, recorder } = baseDeps();
    const outcome = await showInSchematic({
      ...deps,
      ...withPeer({ kind: 'acked', honored: true, reason }, recorder),
    });
    expect(outcome).toMatchObject({ kind: 'sent', honored: true, reason });
    expect(recorder.infos).toEqual([netCruxPartialMessage('/ws/rtl/alu.sv:12-14', reason)]);
    expect(recorder.infos[0]).toContain(reason);
  });

  it('says nothing more when an honoured request carries no reason', async () => {
    const { deps, recorder } = baseDeps();
    await showInSchematic({ ...deps, ...withPeer({ kind: 'acked', honored: true }, recorder) });
    expect(recorder.infos).toEqual([]);
  });

  it('says so when the peer never acknowledges', async () => {
    const { deps, recorder } = baseDeps();
    const outcome = await showInSchematic({ ...deps, ...withPeer({ kind: 'ack-timeout' }, recorder) });
    expect(outcome).toEqual({ kind: 'ack-timeout', path: '/ws/rtl/alu.sv:12-14' });
    expect(recorder.infos).toEqual([netCruxAckTimeoutMessage()]);
  });

  it('says so when the peer is unreachable', async () => {
    const { deps, recorder } = baseDeps();
    const outcome = await showInSchematic({
      ...deps,
      ...withPeer({ kind: 'unreachable', error: new Error('ECONNREFUSED') }, recorder),
    });
    expect(outcome).toEqual({ kind: 'unreachable', path: '/ws/rtl/alu.sv:12-14' });
    expect(recorder.infos).toEqual([netCruxUnreachableMessage()]);
    expect(recorder.logs.join('\n')).toContain('ECONNREFUSED');
  });

  it('says so when the peer refuses the handshake', async () => {
    const { deps, recorder } = baseDeps();
    const outcome = await showInSchematic({
      ...deps,
      ...withPeer({ kind: 'unauthorized', error: new Error('bad token') }, recorder),
    });
    expect(outcome).toEqual({ kind: 'unauthorized', path: '/ws/rtl/alu.sv:12-14' });
    expect(recorder.infos).toEqual([netCruxUnauthorizedMessage()]);
  });
});

describe('showInSchematic: no peer', () => {
  it('offers to launch an installed NetCrux and launches it on the button', async () => {
    const { deps, recorder } = baseDeps({
      locateInstalled: () => '/Applications/NetCrux.app',
      showMessage: (message, ...actions) => {
        recorder.shown.push({ message, actions });
        return Promise.resolve(actions[0]);
      },
    });
    const outcome = await showInSchematic(deps);
    expect(outcome).toEqual({ kind: 'offered-launch', launched: true });
    expect(recorder.launched).toEqual(['/Applications/NetCrux.app']);
    expect(recorder.shown).toHaveLength(1);
    expect(recorder.shown[0]?.message).toContain('/ws/rtl/alu.sv:12-14');
    expect(recorder.sent).toEqual([]);
    expect(recorder.infos).toHaveLength(1);
  });

  it('does not launch when the offer is dismissed', async () => {
    const { deps, recorder } = baseDeps({ locateInstalled: () => '/Applications/NetCrux.app' });
    const outcome = await showInSchematic(deps);
    expect(outcome).toEqual({ kind: 'offered-launch', launched: false });
    expect(recorder.launched).toEqual([]);
  });

  it('points at the install page when NetCrux is not installed', async () => {
    const { deps, recorder } = baseDeps({
      showMessage: (message, ...actions) => {
        recorder.shown.push({ message, actions });
        return Promise.resolve(actions[0]);
      },
    });
    const outcome = await showInSchematic(deps);
    expect(outcome).toEqual({ kind: 'boundary', followed: true });
    expect(recorder.installUrlOpened).toEqual([1]);
    expect(recorder.shown[0]?.message).toContain('/ws/rtl/alu.sv:12-14');
    expect(recorder.launched).toEqual([]);
  });

  it('opens nothing when the install offer is dismissed', async () => {
    const { deps, recorder } = baseDeps();
    const outcome = await showInSchematic(deps);
    expect(outcome).toEqual({ kind: 'boundary', followed: false });
    expect(recorder.installUrlOpened).toEqual([]);
  });
});
