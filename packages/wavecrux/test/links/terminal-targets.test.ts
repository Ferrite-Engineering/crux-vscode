import { describe, expect, it } from 'vitest';
import {
  runTerminalAction,
  WaveformTerminalTab,
  WaveformTerminalTargets,
  type WaveformTerminalTarget,
} from '../../src/links/terminal-targets';
import type { WebviewHighlightAnswer, WebviewHighlightRequest } from '../../src/webview/highlight-bridge';
import type { WaveformLoadState } from '../../src/links/waveform-panels';

function fakeTarget(options: {
  readonly name?: string;
  readonly answer?: WebviewHighlightAnswer;
  readonly load?: WaveformLoadState;
  readonly selected?: { kind: string; path: string };
  readonly requests?: WebviewHighlightRequest[];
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
    hierarchy: () => Promise.resolve(undefined),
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

  it('records a name click as the selected signal, so a time click after it uses that name', async () => {
    const tab = tabFor();
    const requests: WebviewHighlightRequest[] = [];
    const target = { ...tab.target, highlights: { request: (r: WebviewHighlightRequest) => { requests.push(r); return Promise.resolve<WebviewHighlightAnswer>({ outcome: 'honored' }); } } };
    // The user had selected A in the viewer; the click on B moves the viewer to B.
    tab.selectionChanged({ kind: 'signal', path: 'top.a' });
    await runTerminalAction({ kind: 'name', path: 'top.u_core.alu.result' }, target);
    await runTerminalAction({ kind: 'time', time: '50000' }, target);
    expect(requests[1]?.element).toEqual({ kind: 'signal', path: 'top.u_core.alu.result' });
  });

  it('lets a time click through a name that was clicked before any selection in the viewer', async () => {
    const tab = tabFor();
    expect(await runTerminalAction({ kind: 'time', time: '5' }, tab.target)).toEqual({ kind: 'needs-selection' });
    await runTerminalAction({ kind: 'name', path: 'top.clk' }, tab.target);
    expect(await runTerminalAction({ kind: 'time', time: '5' }, tab.target)).toEqual({ kind: 'placed' });
  });

  it('does not record a name the app refused', async () => {
    const tab = tabFor({ outcome: 'refused' });
    await runTerminalAction({ kind: 'name', path: 'top.nope' }, tab.target);
    expect(tab.target.selectedSignal()).toBeUndefined();
  });

  it('moves the cursor through the selected signal, with the time and its picoseconds', async () => {
    const requests: WebviewHighlightRequest[] = [];
    const outcome = await runTerminalAction(
      { kind: 'time', time: '50000ns', timePs: 50_000_000 },
      fakeTarget({ requests, selected: { kind: 'net', path: 'top.clk' } }),
    );
    expect(outcome).toEqual({ kind: 'placed' });
    expect(requests).toEqual([
      { element: { kind: 'net', path: 'top.clk' }, metadata: { 'crux.time_ps': 50_000_000 }, time: '50000ns' },
    ]);
  });

  it('sends a time in ticks with no picosecond form', async () => {
    const requests: WebviewHighlightRequest[] = [];
    await runTerminalAction({ kind: 'time', time: '42' }, fakeTarget({ requests, selected: { kind: 'signal', path: 's' } }));
    expect(requests[0]).toEqual({ element: { kind: 'signal', path: 's' }, metadata: {}, time: '42' });
  });

  it('asks for a selection first, and asks the app nothing, when no signal is selected', async () => {
    const requests: WebviewHighlightRequest[] = [];
    expect(await runTerminalAction({ kind: 'time', time: '5ns' }, fakeTarget({ requests }))).toEqual({
      kind: 'needs-selection',
    });
    expect(requests).toEqual([]);
  });

  it('says where the app put a cursor it could not place exactly', async () => {
    const outcome = await runTerminalAction(
      { kind: 'time', time: '999999ns' },
      fakeTarget({ selected: { kind: 'signal', path: 's' }, answer: { outcome: 'honored', detail: 'clamped to the end' } }),
    );
    expect(outcome).toEqual({ kind: 'time-not-exact', detail: 'clamped to the end' });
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
