import { describe, expect, it } from 'vitest';
import {
  runTerminalAction,
  WaveformTerminalTab,
  WaveformTerminalTargets,
  type WaveformTerminalTarget,
} from '../../src/links/terminal-targets';
import type { WebviewHighlightAnswer, WebviewHighlightRequest } from '../../src/webview/highlight-bridge';
import type { WaveformLoadState } from '../../src/links/waveform-panels';
import type { WcpRelayAnswer, WcpRelayRequest } from '../../src/webview/wcp-relay';

function fakeTarget(options: {
  readonly name?: string;
  readonly answer?: WebviewHighlightAnswer;
  readonly load?: WaveformLoadState;
  readonly selected?: { kind: string; path: string };
  readonly requests?: WebviewHighlightRequest[];
  readonly wcpAnswer?: WcpRelayAnswer;
  readonly relayed?: WcpRelayRequest[];
}): WaveformTerminalTarget {
  return {
    fileName: options.name ?? 'a.vcd',
    highlights: {
      request: (request) => {
        options.requests?.push(request);
        return Promise.resolve(options.answer ?? { outcome: 'honored' });
      },
    },
    load: { wait: () => Promise.resolve(options.load ?? 'loaded') },
    wcp: {
      request: (request) => {
        options.relayed?.push(request);
        return Promise.resolve(options.wcpAnswer ?? { outcome: 'ok', result: {} });
      },
    },
    hierarchy: () => Promise.resolve(undefined),
    lookupNames: () => Promise.resolve(undefined),
    selectedSignal: () => options.selected,
    noteSelected: () => {},
    reveal: () => {},
  };
}

function tabFor(
  answer: WebviewHighlightAnswer = { outcome: 'honored' },
  options: { formatToken?: string | undefined; source?: string } = {},
): WaveformTerminalTab {
  const bytes = new TextEncoder().encode(options.source ?? '$scope module top $end $var wire 1 ! clk $end $upscope $end $enddefinitions $end\n');
  return new WaveformTerminalTab({
    fileName: 'a.vcd',
    formatToken: 'formatToken' in options ? options.formatToken : 'vcd',
    headerSource: { totalBytes: bytes.byteLength, read: (o, l) => Promise.resolve(bytes.subarray(o, o + l)) },
    highlights: { request: () => Promise.resolve(answer) },
    load: { wait: () => Promise.resolve('loaded') },
    wcp: { request: () => Promise.resolve({ outcome: 'ok', result: {} }) },
    reveal: () => {},
  });
}

describe('WaveformTerminalTab', () => {
  it('reads names from a VCD and from nothing else', async () => {
    expect((await tabFor().target.hierarchy())?.entry('top.clk')).toBe('variable');
    expect(await tabFor(undefined, { formatToken: 'fst' }).target.hierarchy()).toBeUndefined();
    expect(await tabFor(undefined, { formatToken: undefined }).target.hierarchy()).toBeUndefined();
  });

  it('reads the header once, however many lines ask', async () => {
    const tab = tabFor();
    expect(await tab.target.hierarchy()).toBe(await tab.target.hierarchy());
  });

  it('follows the selection the viewer announces, and a cleared one', () => {
    const tab = tabFor();
    expect(tab.target.selectedSignal()).toBeUndefined();
    tab.selectionChanged({ kind: 'net', path: 'top.clk' });
    expect(tab.target.selectedSignal()).toEqual({ kind: 'net', path: 'top.clk' });
    tab.selectionChanged(undefined);
    expect(tab.target.selectedSignal()).toBeUndefined();
  });
});

/** A tab whose app answers name lookups from [names]. */
function appTab(options: {
  readonly formatToken?: string | undefined;
  readonly names?: Record<string, string>;
  readonly answer?: WcpRelayAnswer;
  readonly load?: WaveformLoadState;
  readonly relayed?: WcpRelayRequest[];
}): WaveformTerminalTab {
  return new WaveformTerminalTab({
    fileName: 'a.fst',
    formatToken: 'formatToken' in options ? options.formatToken : 'fst',
    headerSource: { totalBytes: 0, read: () => Promise.resolve(new Uint8Array()) },
    highlights: { request: () => Promise.resolve({ outcome: 'honored' }) },
    load: { wait: () => Promise.resolve(options.load ?? 'loaded') },
    wcp: {
      request: (request) => {
        options.relayed?.push(request);
        return Promise.resolve(options.answer ?? { outcome: 'ok', result: { names: options.names ?? {} } });
      },
    },
    reveal: () => {},
  });
}

describe('names of a dump the host cannot read', () => {
  it('asks the app which of the names the waveform has', async () => {
    const relayed: WcpRelayRequest[] = [];
    const tab = appTab({ relayed, names: { 'top.clk': 'variable', 'top.u': 'scope', 'top.odd': 'thing' } });
    const found = await tab.target.lookupNames(['top.clk', 'top.u', 'top.odd', 'top.nope']);
    expect(relayed).toEqual([
      { command: 'wavecrux.lookupNames', data: { names: ['top.clk', 'top.u', 'top.odd', 'top.nope'] } },
    ]);
    expect(found?.entry('top.clk')).toBe('variable');
    expect(found?.entry('top.u')).toBe('scope');
    expect(found?.entry('top.odd')).toBeUndefined();
    expect(found?.entry('top.nope')).toBeUndefined();
  });

  it('asks nothing of a waveform still loading, and says nothing when the app cannot', async () => {
    const relayed: WcpRelayRequest[] = [];
    expect(await appTab({ relayed, load: 'timeout' }).target.lookupNames(['top.clk'])).toBeUndefined();
    expect(relayed).toEqual([]);
    for (const answer of [
      { outcome: 'refused', code: 2, detail: 'older viewer' },
      { outcome: 'unsupported', detail: 'older viewer' },
      { outcome: 'timeout' },
      { outcome: 'ok', result: {} },
    ] as const) {
      expect(await appTab({ answer }).target.lookupNames(['top.clk'])).toBeUndefined();
    }
  });

  it('reads a VCD header itself and asks the app nothing', async () => {
    const relayed: WcpRelayRequest[] = [];
    const bytes = new TextEncoder().encode('$scope module top $end $var wire 1 ! clk $end $upscope $end $enddefinitions $end\n');
    const tab = new WaveformTerminalTab({
      fileName: 'a.vcd',
      formatToken: 'vcd',
      headerSource: { totalBytes: bytes.byteLength, read: (o, l) => Promise.resolve(bytes.subarray(o, o + l)) },
      highlights: { request: () => Promise.resolve({ outcome: 'honored' }) },
      load: { wait: () => Promise.resolve('loaded') },
      wcp: {
        request: (request) => {
          relayed.push(request);
          return Promise.resolve({ outcome: 'ok', result: {} });
        },
      },
      reveal: () => {},
    });
    expect((await tab.target.lookupNames(['top.clk']))?.entry('top.clk')).toBe('variable');
    expect(relayed).toEqual([]);
  });
});

describe('a scope click', () => {
  const action = { kind: 'scope', path: 'top.u_core' } as const;

  it('reveals the scope and sends no highlight', async () => {
    const requests: WebviewHighlightRequest[] = [];
    const relayed: WcpRelayRequest[] = [];
    expect(await runTerminalAction(action, fakeTarget({ requests, relayed }))).toEqual({ kind: 'revealed' });
    expect(relayed).toEqual([{ command: 'wavecrux.revealScope', data: { scope_path: 'top.u_core' } }]);
    expect(requests).toEqual([]);
  });

  it('says a scope the app does not have, and a viewer that cannot reveal one', async () => {
    const outcome = (wcpAnswer: WcpRelayAnswer) => runTerminalAction(action, fakeTarget({ wcpAnswer }));
    expect(await outcome({ outcome: 'refused', code: 6, detail: 'Scope not found' })).toEqual({ kind: 'not-found' });
    expect(await outcome({ outcome: 'refused', code: 2, detail: 'not relayed' })).toEqual({
      kind: 'not-answered',
      detail: 'not relayed',
    });
    expect(await outcome({ outcome: 'timeout' })).toEqual({ kind: 'not-answered' });
  });
});

describe('WaveformTerminalTargets', () => {
  it('offers nothing while no waveform is open', () => {
    expect(new WaveformTerminalTargets().current()).toBeUndefined();
  });

  it('acts on the last active tab, and on the last opened before any is active', () => {
    const targets = new WaveformTerminalTargets();
    const a = fakeTarget({ name: 'a.vcd' });
    const b = fakeTarget({ name: 'b.vcd' });
    const handleA = targets.adopt(a);
    const handleB = targets.adopt(b);
    expect(targets.current()).toBe(b);
    handleA.activate();
    expect(targets.current()).toBe(a);
    handleB.activate();
    expect(targets.current()).toBe(b);
  });

  it('falls back to the other tab when the active one closes, and to nothing when all close', () => {
    const targets = new WaveformTerminalTargets();
    const a = fakeTarget({ name: 'a.vcd' });
    const b = fakeTarget({ name: 'b.vcd' });
    const handleA = targets.adopt(a);
    const handleB = targets.adopt(b);
    handleB.release();
    expect(targets.current()).toBe(a);
    handleA.release();
    expect(targets.current()).toBeUndefined();
    handleA.activate();
    expect(targets.current()).toBeUndefined();
  });
});

describe('runTerminalAction', () => {
  it('adds and selects a variable through a signal highlight', async () => {
    const requests: WebviewHighlightRequest[] = [];
    const outcome = await runTerminalAction(
      { kind: 'name', path: 'top.u_core.alu.result' },
      fakeTarget({ requests }),
    );
    expect(outcome).toEqual({ kind: 'selected' });
    expect(requests).toEqual([{ element: { kind: 'signal', path: 'top.u_core.alu.result' }, metadata: {} }]);
  });

  it('records a name click as the selected signal', async () => {
    const tab = tabFor();
    tab.selectionChanged({ kind: 'signal', path: 'top.a' });
    await runTerminalAction({ kind: 'name', path: 'top.u_core.alu.result' }, tab.target);
    expect(tab.target.selectedSignal()).toEqual({ kind: 'signal', path: 'top.u_core.alu.result' });
  });

  it('does not record a name the app refused', async () => {
    const tab = tabFor({ outcome: 'refused' });
    await runTerminalAction({ kind: 'name', path: 'top.nope' }, tab.target);
    expect(tab.target.selectedSignal()).toBeUndefined();
  });

  it('moves the cursor on its own with the app\'s set_cursor, with nothing selected and no highlight', async () => {
    const requests: WebviewHighlightRequest[] = [];
    const relayed: WcpRelayRequest[] = [];
    const outcome = await runTerminalAction({ kind: 'time', time: '50000ns' }, fakeTarget({ requests, relayed }));
    expect(outcome).toEqual({ kind: 'placed' });
    expect(relayed).toEqual([{ command: 'set_cursor', time: '50000ns' }]);
    expect(requests).toEqual([]);
  });

  it('leaves the selected signal as it is', async () => {
    const tab = tabFor();
    tab.selectionChanged({ kind: 'net', path: 'top.clk' });
    expect(await runTerminalAction({ kind: 'time', time: '42' }, tab.target)).toEqual({ kind: 'placed' });
    expect(tab.target.selectedSignal()).toEqual({ kind: 'net', path: 'top.clk' });
  });

  it('says where the app put a cursor it could not place exactly, or why it did not place it', async () => {
    const clamped = await runTerminalAction(
      { kind: 'time', time: '999999ns' },
      fakeTarget({ wcpAnswer: { outcome: 'ok', result: {}, tick: 1000, timeReason: 'clamped to the end' } }),
    );
    expect(clamped).toEqual({ kind: 'time-not-exact', detail: 'clamped to the end' });
    const refused = await runTerminalAction(
      { kind: 'time', time: '5ns' },
      fakeTarget({ wcpAnswer: { outcome: 'refused', code: 3, detail: 'the waveform has no timescale' } }),
    );
    expect(refused).toEqual({ kind: 'time-not-exact', detail: 'the waveform has no timescale' });
  });

  it('reports a viewer that does not take the frame as not answered, with its reason', async () => {
    const action = { kind: 'time', time: '5' } as const;
    expect(await runTerminalAction(action, fakeTarget({ wcpAnswer: { outcome: 'unsupported', detail: 'older viewer' } }))).toEqual({
      kind: 'not-answered',
      detail: 'older viewer',
    });
    expect(await runTerminalAction(action, fakeTarget({ wcpAnswer: { outcome: 'timeout' } }))).toEqual({ kind: 'not-answered' });
    const relayed: WcpRelayRequest[] = [];
    expect(await runTerminalAction(action, fakeTarget({ load: 'failed', relayed }))).toEqual({ kind: 'load-failed' });
    expect(relayed).toEqual([]);
  });

  it('reports a name the app does not have, a failed load and silence', async () => {
    const action = { kind: 'name', path: 'top.x' } as const;
    expect(await runTerminalAction(action, fakeTarget({ answer: { outcome: 'refused' } }))).toEqual({ kind: 'not-found' });
    expect(await runTerminalAction(action, fakeTarget({ load: 'failed' }))).toEqual({ kind: 'load-failed' });
    expect(await runTerminalAction(action, fakeTarget({ load: 'timeout' }))).toEqual({ kind: 'not-answered' });
    expect(await runTerminalAction(action, fakeTarget({ answer: { outcome: 'timeout' } }))).toEqual({
      kind: 'not-answered',
    });
  });
});
