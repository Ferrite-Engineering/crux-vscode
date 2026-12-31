import { describe, expect, it } from 'vitest';
import {
  runTerminalAction,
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
    reveal: () => {},
  };
}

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
      { kind: 'name', path: 'top.u_core.alu.result', entry: 'variable' },
      fakeTarget({ requests }),
    );
    expect(outcome).toEqual({ kind: 'selected' });
    expect(requests).toEqual([{ element: { kind: 'signal', path: 'top.u_core.alu.result' }, metadata: {} }]);
  });

  it('reveals a scope through a scope highlight', async () => {
    const requests: WebviewHighlightRequest[] = [];
    const outcome = await runTerminalAction(
      { kind: 'name', path: 'top.u_core', entry: 'scope' },
      fakeTarget({ requests }),
    );
    expect(outcome).toEqual({ kind: 'revealed' });
    expect(requests[0]?.element).toEqual({ kind: 'scope', path: 'top.u_core' });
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
    const action = { kind: 'name', path: 'top.x', entry: 'variable' } as const;
    expect(await runTerminalAction(action, fakeTarget({ answer: { outcome: 'refused' } }))).toEqual({ kind: 'not-found' });
    expect(await runTerminalAction(action, fakeTarget({ load: 'failed' }))).toEqual({ kind: 'load-failed' });
    expect(await runTerminalAction(action, fakeTarget({ load: 'timeout' }))).toEqual({ kind: 'not-answered' });
    expect(await runTerminalAction(action, fakeTarget({ answer: { outcome: 'timeout' } }))).toEqual({
      kind: 'not-answered',
    });
  });
});
