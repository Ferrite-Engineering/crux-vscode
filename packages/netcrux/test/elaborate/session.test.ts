import { describe, expect, it } from 'vitest';
import type { DesignResolution } from '../../src/elaborate/design';
import { elaborate } from '../../src/elaborate/elaborate';
import { RtlPreviewSession, SAVE_DEBOUNCE_MS, type SessionRunResult } from '../../src/elaborate/session';
import { elaborationDeps, exited, FakeFs, FakeSpawner, rtlDesign, yosysOk } from './fakes';

// Homebrew Yosys 0.70+post, `hierarchy -check -auto-top` over two_tops.v (verbatim).
const TIE_LOG = `root of   0 design levels: lonely
root of   1 design levels: beta
root of   1 design levels: alpha
root of   0 design levels: leaf
Automatically selected beta as design top module.
`;

/** Timers the test fires by hand. */
class ManualTimers {
  private next = 1;
  readonly pending = new Map<number, () => void>();
  set = (callback: () => void, ms: number): unknown => {
    expect(ms).toBe(SAVE_DEBOUNCE_MS);
    const id = this.next++;
    this.pending.set(id, callback);
    return id;
  };
  clear = (handle: unknown): void => {
    this.pending.delete(handle as number);
  };
  fireAll(): void {
    const callbacks = [...this.pending.values()];
    this.pending.clear();
    for (const callback of callbacks) callback();
  }
}

function setup(resolution: DesignResolution, picks: (string | undefined)[] = []) {
  const fs = new FakeFs();
  const spawner = new FakeSpawner(fs, (request) => yosysOk(request, TIE_LOG));
  const deps = elaborationDeps(fs, spawner, { picks });
  const timers = new ManualTimers();
  const reports: [SessionRunResult, 'open' | 'save'][] = [];
  let settle: () => void = () => undefined;
  let reported = new Promise<void>((resolve) => (settle = resolve));
  const session: RtlPreviewSession = new RtlPreviewSession('/w/two_tops.v', {
    resolve: () => Promise.resolve(resolution),
    elaborate: (design, chosen, signal) => elaborate(design, chosen, { ...deps, signal }),
    report: (result, reason) => {
      reports.push([result, reason]);
      // As the controller does: a netlist that elaborated is opened in the preview.
      if (result.kind === 'elaborated' && result.outcome.kind === 'ok') session.markShown();
      settle();
      reported = new Promise<void>((resolve) => (settle = resolve));
      return Promise.resolve();
    },
    setTimer: timers.set,
    clearTimer: timers.clear,
  });
  return { session, spawner, deps, timers, reports, nextReport: () => reported };
}

describe('a preview session', () => {
  it('keeps the top chosen on open, so a save does not ask again', async () => {
    const { session, spawner, deps, timers, reports, nextReport } = setup(rtlDesign([{ path: '/w/two_tops.v', language: 'verilog' }]), [
      'alpha',
    ]);
    await session.run('open');
    expect(deps.asked).toEqual([['alpha', 'beta']]);
    expect(session.topChoice.top).toBe('alpha');

    const report = nextReport();
    session.saved();
    timers.fireAll();
    await report;
    expect(deps.asked).toHaveLength(1);
    expect(spawner.scripts().at(-1)).toContain('hierarchy -check -top alpha');
    expect(reports.map(([result, reason]) => [result.kind, reason])).toEqual([
      ['elaborated', 'open'],
      ['elaborated', 'save'],
    ]);
  });

  it('asks again once the kept top is forgotten (the command run again)', async () => {
    const { session, deps } = setup(rtlDesign([{ path: '/w/two_tops.v', language: 'verilog' }]), ['alpha', 'beta']);
    await session.run('open');
    session.forgetTop();
    await session.run('open');
    expect(deps.asked).toHaveLength(2);
    expect(session.topChoice.top).toBe('beta');
  });

  it('runs once for a burst of saves', async () => {
    const { session, spawner, timers, nextReport } = setup(rtlDesign([{ path: '/w/two_tops.v', language: 'verilog' }]), [
      'alpha',
    ]);
    await session.run('open');
    const before = spawner.requests.length;
    const report = nextReport();
    session.saved();
    session.saved();
    session.saved();
    expect(timers.pending.size).toBe(1);
    timers.fireAll();
    await report;
    expect(spawner.requests.length - before).toBe(1);
  });

  it('does not run again on save, or ask again, after the top question on the first open was dismissed', async () => {
    const { session, spawner, deps, timers, reports } = setup(rtlDesign([{ path: '/w/two_tops.v', language: 'verilog' }]), [
      undefined,
      'alpha',
    ]);
    await session.run('open');
    expect(reports.map(([result]) => result.kind === 'elaborated' && result.outcome.kind)).toEqual(['cancelled']);
    expect(session.shown).toBe(false);
    const spawned = spawner.requests.length;

    session.saved();
    expect(timers.pending.size).toBe(0);
    timers.fireAll();
    await Promise.resolve();
    expect(spawner.requests).toHaveLength(spawned);
    expect(deps.asked).toHaveLength(1);
    expect(reports).toHaveLength(1);
  });

  it('does not run again on save after a first open that failed', async () => {
    const fs = new FakeFs();
    const spawner = new FakeSpawner(fs, () => ({ result: exited(1, "/w/bad.v:8: ERROR: syntax error, unexpected ';'\n") }));
    const deps = elaborationDeps(fs, spawner);
    const timers = new ManualTimers();
    const session = new RtlPreviewSession('/w/bad.v', {
      resolve: () => Promise.resolve(rtlDesign([{ path: '/w/bad.v', language: 'verilog' }])),
      elaborate: (design, chosen, signal) => elaborate(design, chosen, { ...deps, signal }),
      report: () => Promise.resolve(),
      setTimer: timers.set,
      clearTimer: timers.clear,
    });
    await session.run('open');
    session.saved();
    expect(timers.pending.size).toBe(0);
    expect(spawner.requests).toHaveLength(1);
  });

  it('reports a refused design and runs nothing', async () => {
    const { session, spawner, reports } = setup({ kind: 'refused', refusal: { kind: 'no-workspace' } });
    await session.run('open');
    expect(spawner.requests).toEqual([]);
    expect(reports[0]?.[0]).toEqual({ kind: 'refused', resolution: { kind: 'refused', refusal: { kind: 'no-workspace' } } });
  });

  it('covers the files of the design and files inside its include folders', async () => {
    const { session } = setup(
      rtlDesign([{ path: '/w/rtl/top.sv', language: 'systemverilog' }], {
        designFiles: ['/w/top.f', '/w/rtl/top.sv'],
        includeDirs: ['/w/inc'],
      }),
    );
    expect(session.covers('/w/rtl/top.sv', false)).toBe(false);
    await session.run('open');
    expect(session.covers('/w/rtl/top.sv', false)).toBe(true);
    expect(session.covers('/w/top.f', false)).toBe(true);
    expect(session.covers('/w/inc/defs.svh', false)).toBe(true);
    expect(session.covers('/w/incx/defs.svh', false)).toBe(false);
    expect(session.covers('/W/RTL/TOP.SV', true)).toBe(true);
    expect(session.covers('/W/RTL/TOP.SV', false)).toBe(false);
  });

  it('stops after dispose', async () => {
    const { session, spawner, timers } = setup(rtlDesign([{ path: '/w/two_tops.v', language: 'verilog' }]), ['alpha']);
    session.dispose();
    session.saved();
    expect(timers.pending.size).toBe(0);
    expect(await session.run('open')).toBeUndefined();
    expect(spawner.requests).toEqual([]);
  });
});
