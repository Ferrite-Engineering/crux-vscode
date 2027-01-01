/**
 * The viewer API's behaviour, against fake waveform tabs whose app answers
 * are scripted.
 *
 * The expected outcomes come from the app's side of the bridge, not from the
 * code under test: a `request_highlight_ack` with `honored: true` means the
 * element is shown and selected, `honored: false` means the app looked and
 * it is not there (CXP specification §9.5); a time the app could not place
 * comes back as the reason on an otherwise honoured ack (`_applyTimeMetadata`
 * in the WaveCrux app's `cxp_inbound_handlers.dart`).
 */
import { describe, expect, it } from 'vitest';
import type { annotate } from '@crux-vscode/host-core';
import {
  WaveCruxViewerService,
  addOutcomeOf,
  cursorOutcomeOf,
  cursorTicksOf,
  relayCursorOutcomeOf,
  rowIdsShowing,
  valuesOutcomeOf,
  type ViewerTab,
} from '../../src/api/viewer-service';
import { WAVECRUX_API_MAX_PATHS, WAVECRUX_VIEWER_API_VERSION, type ViewerElement } from '../../src/api/types';
import type { WebviewHighlightAnswer, WebviewHighlightRequest } from '../../src/webview/highlight-bridge';
import {
  VALUE_QUERY_KIND,
  VALUE_RESPONSE_KIND,
  WebviewValueSource,
  type ValueQuerySettledBy,
} from '../../src/webview/value-query';
import type { HierarchyEntry, HierarchyLookup } from '../../src/links/sim-text';
import { readVcdHierarchy } from '../../src/links/vcd-hierarchy';
import type { WaveformLoadState } from '../../src/links/waveform-panels';
import type { WebviewSelection } from '../../src/webview/selection-navigation';
import type { WcpRelayAnswer, WcpRelayRequest } from '../../src/webview/wcp-relay';

interface FakeUri {
  readonly scheme: string;
  readonly path: string;
}

const uriOf = (path: string): FakeUri => ({ scheme: 'file', path });

function lookup(names: Record<string, HierarchyEntry>): HierarchyLookup {
  return { entry: (path) => names[path] };
}

/** The host's index of a GHDL-style header, whose `$var` has the range attached to the name. */
async function ghdlHierarchy(): Promise<HierarchyLookup> {
  const bytes = new TextEncoder().encode('$scope module top $end\n$var reg 8 # data[7:0] $end\n$upscope $end\n$enddefinitions $end\n');
  const hierarchy = await readVcdHierarchy({
    totalBytes: bytes.byteLength,
    read: (offset, length) => Promise.resolve(bytes.subarray(offset, offset + length)),
  });
  if (hierarchy === undefined) throw new Error('the header did not read');
  return hierarchy;
}

interface FakeTab {
  readonly tab: ViewerTab<FakeUri>;
  readonly requests: WebviewHighlightRequest[];
  readonly valueQueries: (readonly string[])[];
  answers: WebviewHighlightAnswer[];
  /** The WCP commands relayed, in order. */
  readonly relayed: WcpRelayRequest[];
  /** The app's scripted answers to them, in order; `timeout` once they run out. */
  wcpAnswers: WcpRelayAnswer[];
  loadState: WaveformLoadState;
  snapshot: annotate.SignalValueSnapshot;
  settledBy: ValueQuerySettledBy;
  selected: ViewerElement | undefined;
}

function fakeTab(
  path: string,
  options: { format?: string; hierarchy?: HierarchyLookup } = {},
): FakeTab {
  const state: FakeTab = {
    requests: [],
    valueQueries: [],
    answers: [],
    relayed: [],
    wcpAnswers: [],
    loadState: 'loaded',
    snapshot: { values: new Map() },
    settledBy: 'answer',
    selected: undefined,
    tab: undefined as unknown as ViewerTab<FakeUri>,
  };
  (state as { tab: ViewerTab<FakeUri> }).tab = {
    uri: uriOf(path),
    fileName: path.split('/').pop() ?? path,
    formatToken: options.format ?? 'fst',
    highlights: {
      request: (request) => {
        state.requests.push(request);
        return Promise.resolve(state.answers.shift() ?? { outcome: 'timeout' });
      },
    },
    load: { wait: () => Promise.resolve(state.loadState) },
    values: {
      freshValuesAt: (paths) => {
        state.valueQueries.push(paths);
        return Promise.resolve({ snapshot: state.snapshot, settledBy: state.settledBy });
      },
    },
    hierarchy: () => Promise.resolve(options.hierarchy),
    selectedSignal: () => state.selected,
    noteSelected: (element) => {
      state.selected = element;
    },
    wcp: {
      request: (request) => {
        state.relayed.push(request);
        return Promise.resolve(state.wcpAnswers.shift() ?? { outcome: 'timeout' });
      },
    },
  };
  return state;
}

function service(open?: (uri: FakeUri) => void): WaveCruxViewerService<FakeUri> {
  return new WaveCruxViewerService<FakeUri>({
    keyOf: (uri) => uri.path,
    toUri: (reference) => {
      if (typeof reference === 'string') return reference.startsWith('/') ? uriOf(reference) : undefined;
      if (typeof reference === 'object' && reference !== null && typeof (reference as FakeUri).path === 'string') {
        return reference as FakeUri;
      }
      return undefined;
    },
    open: (uri) => {
      open?.(uri);
      return Promise.resolve();
    },
    loadTimeoutMs: 20,
  });
}

function selection(elements: ViewerElement[], cursor?: number): WebviewSelection {
  return {
    elements,
    metadata: cursor === undefined ? {} : { 'wavecrux.cursor_time_fs': cursor },
  };
}

describe('which waveform a call acts on', () => {
  it('lists open waveforms with the one used last', () => {
    const viewer = service();
    const api = viewer.api();
    expect(api.apiVersion).toBe(WAVECRUX_VIEWER_API_VERSION);
    expect(api.getOpenDocuments()).toEqual({ documents: [], lastActiveDocument: undefined });
    const a = viewer.adopt(fakeTab('/w/a.vcd').tab);
    viewer.adopt(fakeTab('/w/b.fst').tab);
    expect(api.getOpenDocuments().lastActiveDocument).toEqual(uriOf('/w/b.fst'));
    a.activate();
    expect(api.getOpenDocuments()).toEqual({
      documents: [uriOf('/w/b.fst'), uriOf('/w/a.vcd')],
      lastActiveDocument: uriOf('/w/a.vcd'),
    });
    a.release();
    expect(api.getOpenDocuments().documents).toEqual([uriOf('/w/b.fst')]);
  });

  it('answers no-document for no waveform, or a uri that is not open, and invalid-argument for a relative path', async () => {
    const viewer = service();
    const api = viewer.api();
    expect(await api.addSignals({ paths: ['top.a'] })).toEqual({ outcome: 'no-document' });
    viewer.adopt(fakeTab('/w/a.fst').tab);
    expect(await api.addSignals({ uri: '/w/other.fst', paths: ['top.a'] })).toEqual({ outcome: 'no-document' });
    expect(await api.addSignals({ uri: 'a.fst', paths: ['top.a'] })).toMatchObject({ outcome: 'invalid-argument' });
    expect(api.getViewerState({ uri: '/w/other.fst' })).toBeUndefined();
  });

  it('acts on the tab the uri names, not the last used one', async () => {
    const viewer = service();
    const a = fakeTab('/w/a.fst');
    const b = fakeTab('/w/b.fst');
    viewer.adopt(a.tab);
    viewer.adopt(b.tab);
    a.answers.push({ outcome: 'honored' });
    await viewer.api().addSignals({ uri: '/w/a.fst', paths: ['top.x'] });
    expect(a.requests).toHaveLength(1);
    expect(b.requests).toHaveLength(0);
  });
});

describe('openDocument', () => {
  it('opens through the editor and answers when the app has opened it', async () => {
    const opened: FakeUri[] = [];
    const tab = fakeTab('/w/a.vcd');
    const viewer = service((uri) => {
      opened.push(uri);
      // The editor adopts the tab while the open is still running.
      viewer.adopt(tab.tab);
    });
    expect(await viewer.api().openDocument({ uri: '/w/a.vcd' })).toEqual({ outcome: 'loaded', uri: uriOf('/w/a.vcd') });
    expect(opened).toEqual([uriOf('/w/a.vcd')]);
  });

  it('says load-failed when the tab shows a notice, and not-answered when no tab appears', async () => {
    const tab = fakeTab('/w/a.fsdb');
    tab.loadState = 'failed';
    const viewer = service((uri) => {
      if (uri.path === '/w/a.fsdb') viewer.adopt(tab.tab);
    });
    expect(await viewer.api().openDocument({ uri: '/w/a.fsdb' })).toMatchObject({ outcome: 'load-failed' });
    expect(await viewer.api().openDocument({ uri: '/w/never.vcd' })).toEqual({
      outcome: 'not-answered',
      uri: uriOf('/w/never.vcd'),
    });
  });

  it('refuses an argument that names no file, without opening anything', async () => {
    const opened: FakeUri[] = [];
    const api = service((uri) => opened.push(uri)).api();
    for (const bad of [undefined, null, 'relative.vcd', 42, { uri: 'relative.vcd' }, {}]) {
      expect(await api.openDocument(bad as never)).toMatchObject({ outcome: 'invalid-argument' });
    }
    expect(opened).toEqual([]);
  });
});

describe('addSignals', () => {
  const vcdNames = lookup({ top: 'scope', 'top.cpu': 'scope', 'top.cpu.pc': 'variable', 'top.clk': 'variable' });

  it('checks a .vcd name against the dump and never lets the app match a missing one by leaf', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.vcd', { format: 'vcd', hierarchy: vcdNames });
    viewer.adopt(tab.tab);
    tab.answers.push({ outcome: 'honored' });
    const result = await viewer.api().addSignals({ paths: ['top.cpu.pc', 'tb.dut.cpu.pc'] });
    expect(result).toEqual({
      outcome: 'done',
      uri: uriOf('/w/a.vcd'),
      results: [
        { path: 'top.cpu.pc', outcome: 'shown', exact: true },
        { path: 'tb.dut.cpu.pc', outcome: 'not-found', exact: true },
      ],
    });
    expect(tab.requests).toEqual([{ element: { kind: 'signal', path: 'top.cpu.pc' }, metadata: {} }]);
    // The app selects what it shows and does not announce it: the tab now
    // has it as its selected signal (the next setCursor goes through it).
    expect(tab.selected).toEqual({ kind: 'signal', path: 'top.cpu.pc' });
  });

  it('asks the app for a .vcd variable the dump declared with its range attached (GHDL)', async () => {
    const viewer = service();
    const tab = fakeTab('/w/ghdl.vcd', { format: 'vcd', hierarchy: await ghdlHierarchy() });
    viewer.adopt(tab.tab);
    tab.answers.push({ outcome: 'honored' });
    expect(await viewer.api().addSignals({ paths: ['top.data', 'top.data[7:0]'] })).toMatchObject({
      outcome: 'done',
      results: [
        { path: 'top.data', outcome: 'shown', exact: true },
        { path: 'top.data[7:0]', outcome: 'not-found', exact: true },
      ],
    });
    expect(tab.requests).toEqual([{ element: { kind: 'signal', path: 'top.data' }, metadata: {} }]);
  });

  it('adds a scope as a scope, and refuses a scope given as a signal or a signal given as a scope', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.vcd', { format: 'vcd', hierarchy: vcdNames });
    viewer.adopt(tab.tab);
    tab.answers.push({ outcome: 'honored' });
    const scoped = await viewer.api().addSignals({ paths: ['top.cpu', 'top.clk'], scope: true });
    expect(scoped).toMatchObject({
      results: [
        { path: 'top.cpu', outcome: 'shown', exact: true },
        { path: 'top.clk', outcome: 'not-found', exact: true, detail: 'not a scope' },
      ],
    });
    expect(tab.requests).toEqual([{ element: { kind: 'scope', path: 'top.cpu' }, metadata: {} }]);
    // A scope add selects nothing in the app.
    expect(tab.selected).toBeUndefined();
    const unscoped = await viewer.api().addSignals({ paths: ['top.cpu'] });
    expect(unscoped).toMatchObject({ results: [{ path: 'top.cpu', outcome: 'not-found', exact: true }] });
    expect(tab.requests).toHaveLength(1);
  });

  it('lets the app resolve where the host has no names, and says the match is not known to be exact', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst', { format: 'fst' });
    viewer.adopt(tab.tab);
    tab.answers.push({ outcome: 'honored' }, { outcome: 'refused', detail: 'element not found' }, { outcome: 'timeout' });
    const result = await viewer.api().addSignals({ paths: ['top.a', 'top.b', 'top.c'] });
    expect(result).toMatchObject({
      outcome: 'done',
      results: [
        { path: 'top.a', outcome: 'shown', exact: false },
        { path: 'top.b', outcome: 'not-found', exact: false, detail: 'element not found' },
        { path: 'top.c', outcome: 'not-answered', exact: false },
      ],
    });
  });

  it('waits for the waveform and asks nothing when it did not open', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    tab.loadState = 'failed';
    viewer.adopt(tab.tab);
    expect(await viewer.api().addSignals({ paths: ['top.a'] })).toEqual({ outcome: 'load-failed', uri: uriOf('/w/a.fst') });
    tab.loadState = 'timeout';
    expect(await viewer.api().addSignals({ paths: ['top.a'] })).toEqual({ outcome: 'not-answered', uri: uriOf('/w/a.fst') });
    expect(tab.requests).toHaveLength(0);
  });

  it('refuses arguments it does not take before asking anything', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    const api = viewer.api();
    const tooMany = Array.from({ length: WAVECRUX_API_MAX_PATHS + 1 }, (_, i) => `top.s${i}`);
    for (const bad of [
      undefined,
      'top.a',
      { paths: 'top.a' },
      { paths: [] },
      { paths: [''] },
      { paths: [7] },
      { paths: tooMany },
      { paths: ['top.a'], scope: 'yes' },
    ]) {
      expect(await api.addSignals(bad as never), JSON.stringify(bad)?.slice(0, 40)).toMatchObject({
        outcome: 'invalid-argument',
      });
    }
    expect(tab.requests).toHaveLength(0);
  });
});

describe('setCursor', () => {
  it('moves the cursor through a named signal, carrying the time and its picoseconds', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    tab.selected = { kind: 'net', path: 'top.u.q' };
    viewer.adopt(tab.tab);
    tab.answers.push({ outcome: 'honored' });
    expect(await viewer.api().setCursor({ time: '50ns', signal: 'top.clk' })).toEqual({
      outcome: 'placed',
      uri: uriOf('/w/a.fst'),
      which: 'primary',
      signal: 'top.clk',
    });
    expect(tab.requests).toEqual([
      { element: { kind: 'signal', path: 'top.clk' }, metadata: { 'crux.time_ps': 50_000 }, time: '50ns' },
    ]);
    expect(tab.relayed).toHaveLength(0);
    expect(viewer.api().getViewerState()).toMatchObject({ cursor: { time: '50ns' } });
  });

  it('carries ticks as ticks, with no picoseconds', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.answers.push({ outcome: 'honored' });
    await viewer.api().setCursor({ time: '1200', signal: 'top.clk' });
    expect(tab.requests).toEqual([{ element: { kind: 'signal', path: 'top.clk' }, metadata: {}, time: '1200' }]);
    expect(tab.selected).toEqual({ kind: 'signal', path: 'top.clk' });
  });

  it('says load-failed on a waveform that did not open, and asks nothing', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fsdb');
    tab.loadState = 'failed';
    viewer.adopt(tab.tab);
    expect(await viewer.api().setCursor({ time: '10ns' })).toEqual({ outcome: 'load-failed', uri: uriOf('/w/a.fsdb') });
    tab.loadState = 'timeout';
    expect(await viewer.api().setCursor({ time: '10ns' })).toEqual({ outcome: 'not-answered', uri: uriOf('/w/a.fsdb') });
    expect(tab.requests).toHaveLength(0);
    expect(tab.relayed).toHaveLength(0);
  });

  it('reports a time the app could not place with its reason, and forgets where the cursor is', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    tab.selected = { kind: 'signal', path: 'top.clk' };
    viewer.adopt(tab.tab);
    tab.answers.push({ outcome: 'honored' }, { outcome: 'honored', detail: 'time is past the end of the trace' });
    await viewer.api().setCursor({ time: '10ns', signal: 'top.clk' });
    expect(await viewer.api().setCursor({ time: '99s', signal: 'top.clk' })).toEqual({
      outcome: 'placed-elsewhere',
      uri: uriOf('/w/a.fst'),
      which: 'primary',
      signal: 'top.clk',
      detail: 'time is past the end of the trace',
    });
    expect(viewer.api().getViewerState()?.cursor).toBeUndefined();
  });

  it('refuses a named signal a .vcd does not hold, and a refused one the app does not find', async () => {
    const viewer = service();
    const vcd = fakeTab('/w/a.vcd', { format: 'vcd', hierarchy: lookup({ 'top.clk': 'variable', top: 'scope' }) });
    viewer.adopt(vcd.tab);
    expect(await viewer.api().setCursor({ time: '5', signal: 'top' })).toMatchObject({ outcome: 'signal-not-found' });
    expect(vcd.requests).toHaveLength(0);
    const fst = fakeTab('/w/b.fst');
    viewer.adopt(fst.tab);
    fst.answers.push({ outcome: 'refused' });
    expect(await viewer.api().setCursor({ time: '5', signal: 'top.zz' })).toEqual({
      outcome: 'signal-not-found',
      uri: uriOf('/w/b.fst'),
      signal: 'top.zz',
    });
  });

  it('refuses a time outside the link grammar before asking anything', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    tab.selected = { kind: 'signal', path: 'top.clk' };
    viewer.adopt(tab.tab);
    for (const time of ['5ks', '1.5', '-3ns', 'soon', '', 12]) {
      expect(await viewer.api().setCursor({ time } as never), String(time)).toMatchObject({ outcome: 'invalid-argument' });
    }
    expect(await viewer.api().setCursor({ time: '5ns', signal: '' })).toMatchObject({ outcome: 'invalid-argument' });
    expect(await viewer.api().setCursor({ time: '5ns', which: 'tertiary' } as never)).toMatchObject({
      outcome: 'invalid-argument',
    });
    expect(await viewer.api().setCursor({ time: '5ns', which: 'secondary', signal: 'top.clk' })).toMatchObject({
      outcome: 'invalid-argument',
    });
    expect(tab.requests).toHaveLength(0);
    expect(tab.relayed).toHaveLength(0);
  });
});

/**
 * A cursor with no signal, and the secondary cursor, are the app's own WCP
 * `set_cursor`, relayed. The answers are the Dart relay's
 * (`EditorHostBridge._relayWcp`): `ok` with the converted tick, a
 * `time_reason` when it clamped the time to the waveform, a WCP refusal
 * (code 3) when the time cannot be converted, and `unknown_kind` from a
 * viewer older than the relay.
 */
describe('setCursor with no signal', () => {
  it('places the primary cursor on its own, selecting nothing', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    tab.selected = { kind: 'net', path: 'top.u.q' };
    viewer.adopt(tab.tab);
    tab.wcpAnswers.push({ outcome: 'ok', result: {}, tick: 50 });
    expect(await viewer.api().setCursor({ time: '50ns' })).toEqual({
      outcome: 'placed',
      uri: uriOf('/w/a.fst'),
      which: 'primary',
    });
    expect(tab.relayed).toEqual([{ command: 'set_cursor', time: '50ns' }]);
    expect(tab.requests).toHaveLength(0);
    expect(tab.selected).toEqual({ kind: 'net', path: 'top.u.q' });
    expect(viewer.api().getViewerState()).toMatchObject({ cursor: { time: '50ns' } });
  });

  it('places the secondary cursor with the WaveCrux cursor parameter, leaving the primary in the state', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.wcpAnswers.push({ outcome: 'ok', result: {}, tick: 10 }, { outcome: 'ok', result: {}, tick: 70 });
    await viewer.api().setCursor({ time: '10' });
    expect(await viewer.api().setCursor({ time: '70', which: 'secondary' })).toEqual({
      outcome: 'placed',
      uri: uriOf('/w/a.fst'),
      which: 'secondary',
    });
    expect(tab.relayed[1]).toEqual({ command: 'set_cursor', data: { cursor: 'secondary' }, time: '70' });
    expect(viewer.api().getViewerState()).toMatchObject({ cursor: { time: '10' } });
  });

  it('reports a clamped time with the reason, and keeps the tick the app placed it at', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.wcpAnswers.push({ outcome: 'ok', result: {}, tick: 1000, timeReason: 'clamped to the end of the waveform' });
    expect(await viewer.api().setCursor({ time: '99s' })).toEqual({
      outcome: 'placed-elsewhere',
      uri: uriOf('/w/a.fst'),
      which: 'primary',
      detail: 'clamped to the end of the waveform',
    });
    expect(viewer.api().getViewerState()).toMatchObject({ cursor: { time: '1000' } });
  });

  it('reports a refused time as placed elsewhere with the reason, and keeps the cursor it had', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.wcpAnswers.push(
      { outcome: 'ok', result: {}, tick: 5 },
      { outcome: 'refused', code: 3, detail: 'the waveform has no timescale' },
    );
    await viewer.api().setCursor({ time: '5' });
    expect(await viewer.api().setCursor({ time: '5ns' })).toEqual({
      outcome: 'placed-elsewhere',
      uri: uriOf('/w/a.fst'),
      which: 'primary',
      detail: 'the waveform has no timescale',
    });
    expect(viewer.api().getViewerState()).toMatchObject({ cursor: { time: '5' } });
  });

  it('reports a viewer that does not take the frame as not-answered, with its reason', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.wcpAnswers.push({ outcome: 'unsupported', detail: 'WaveCrux does not act on "crux.wcp_command"' });
    expect(await viewer.api().setCursor({ time: '5' })).toEqual({
      outcome: 'not-answered',
      uri: uriOf('/w/a.fst'),
      detail: 'WaveCrux does not act on "crux.wcp_command"',
    });
    expect(await viewer.api().setCursor({ time: '5' })).toEqual({ outcome: 'not-answered', uri: uriOf('/w/a.fst') });
    expect(viewer.api().getViewerState()?.cursor).toBeUndefined();
  });
});

/** `get_item_list` and `remove_items` answers, shaped as the app's WCP handlers shape them. */
const itemList = (...items: { id: number; path: string; type?: string }[]): WcpRelayAnswer => ({
  outcome: 'ok',
  result: {
    items: items.map((item) => ({ id: item.id, name: item.path.split('.').pop() ?? '', path: item.path, type: item.type ?? 'Variable' })),
  },
});

describe('removeSignals', () => {
  it('removes every row showing each path in one remove_items, and says which were not shown', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.wcpAnswers.push(
      itemList({ id: 1, path: 'top.a' }, { id: 2, path: 'top.b' }, { id: 3, path: 'top.a' }, { id: 4, path: 'top.a', type: 'Marker' }),
      { outcome: 'ok', result: {} },
    );
    expect(await viewer.api().removeSignals({ paths: ['top.a', 'top.zz', 'top.a'] })).toEqual({
      outcome: 'done',
      uri: uriOf('/w/a.fst'),
      results: [
        { path: 'top.a', outcome: 'removed', rows: 2 },
        { path: 'top.zz', outcome: 'not-shown', rows: 0 },
        { path: 'top.a', outcome: 'not-shown', rows: 0 },
      ],
    });
    expect(tab.relayed).toEqual([{ command: 'get_item_list' }, { command: 'remove_items', data: { ids: [1, 3] } }]);
  });

  it('asks nothing more when no path is shown', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.wcpAnswers.push(itemList({ id: 1, path: 'top.a' }));
    expect(await viewer.api().removeSignals({ paths: ['top.b'] })).toMatchObject({
      outcome: 'done',
      results: [{ path: 'top.b', outcome: 'not-shown', rows: 0 }],
    });
    expect(tab.relayed).toHaveLength(1);
  });

  it('reports a viewer that does not take the frame, or no answer to the removal, as not-answered', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.wcpAnswers.push({ outcome: 'unsupported', detail: 'older viewer' });
    expect(await viewer.api().removeSignals({ paths: ['top.a'] })).toEqual({
      outcome: 'not-answered',
      uri: uriOf('/w/a.fst'),
      detail: 'older viewer',
    });
    tab.wcpAnswers.push(itemList({ id: 1, path: 'top.a' }), { outcome: 'timeout' });
    expect(await viewer.api().removeSignals({ paths: ['top.a'] })).toEqual({ outcome: 'not-answered', uri: uriOf('/w/a.fst') });
  });

  it('refuses bad paths and a tab that did not load before asking anything', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    expect(await viewer.api().removeSignals({ paths: [] })).toMatchObject({ outcome: 'invalid-argument' });
    expect(await viewer.api().removeSignals(null as never)).toMatchObject({ outcome: 'invalid-argument' });
    tab.loadState = 'failed';
    expect(await viewer.api().removeSignals({ paths: ['top.a'] })).toEqual({ outcome: 'load-failed', uri: uriOf('/w/a.fst') });
    expect(tab.relayed).toHaveLength(0);
  });
});

describe('getValuesAtTime', () => {
  it('reads each path at the time, as the dump stores it, with the time in ticks', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.wcpAnswers.push(
      { outcome: 'ok', result: { signal_path: 'top.a', time: 20, value: '1010' }, tick: 20 },
      { outcome: 'refused', code: 6, detail: 'Item not found: top.zz' },
      { outcome: 'ok', result: { signal_path: 'top.b', time: 20, value: null }, tick: 20 },
    );
    expect(await viewer.api().getValuesAtTime({ time: '20ns', paths: ['top.a', 'top.zz', 'top.b'] })).toEqual({
      outcome: 'answered',
      uri: uriOf('/w/a.fst'),
      time: '20',
      values: { 'top.a': '1010' },
      notFound: ['top.zz'],
    });
    expect(tab.relayed).toEqual([
      { command: 'wavecrux.getValueAt', data: { signal_path: 'top.a' }, time: '20ns' },
      { command: 'wavecrux.getValueAt', data: { signal_path: 'top.zz' }, time: '20ns' },
      { command: 'wavecrux.getValueAt', data: { signal_path: 'top.b' }, time: '20ns' },
    ]);
  });

  it('gives the time back as written when no path was found', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.wcpAnswers.push({ outcome: 'refused', code: 6, detail: 'Item not found: top.zz' });
    expect(await viewer.api().getValuesAtTime({ time: '20ns', paths: ['top.zz'] })).toMatchObject({
      time: '20ns',
      values: {},
      notFound: ['top.zz'],
    });
  });

  it('answers a time the dump cannot take invalid-argument, and an older viewer not-answered', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.wcpAnswers.push({ outcome: 'refused', code: 3, detail: 'the waveform has no timescale' });
    expect(await viewer.api().getValuesAtTime({ time: '20ns', paths: ['top.a', 'top.b'] })).toEqual({
      outcome: 'invalid-argument',
      detail: 'the waveform has no timescale',
    });
    expect(tab.relayed).toHaveLength(1);
    tab.wcpAnswers.push({ outcome: 'unsupported', detail: 'older viewer' });
    expect(await viewer.api().getValuesAtTime({ time: '20', paths: ['top.a'] })).toEqual({
      outcome: 'not-answered',
      uri: uriOf('/w/a.fst'),
      detail: 'older viewer',
    });
  });

  it('refuses a bad time or bad paths before asking anything', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    expect(await viewer.api().getValuesAtTime({ time: 'soon', paths: ['top.a'] })).toMatchObject({ outcome: 'invalid-argument' });
    expect(await viewer.api().getValuesAtTime({ time: '5', paths: [] })).toMatchObject({ outcome: 'invalid-argument' });
    expect(tab.relayed).toHaveLength(0);
  });
});

describe('loadViewerState', () => {
  it('clears the viewer, adds each signal back in order, and places the cursor', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.wcpAnswers.push(
      { outcome: 'ok', result: {} },
      { outcome: 'ok', result: { items: [{ id: 1, name: 'a', path: 'top.a', type: 'Variable' }] } },
      { outcome: 'refused', code: 6, detail: 'Item not found: top.gone' },
      { outcome: 'ok', result: { items: [{ id: 2, name: 'a', path: 'top.a', type: 'Variable' }] } },
      { outcome: 'ok', result: {}, tick: 40 },
    );
    const state = { displayedSignals: ['top.a', 'top.gone', 'top.a'], cursor: { time: '40' } };
    expect(await viewer.api().loadViewerState({ state })).toEqual({
      outcome: 'done',
      uri: uriOf('/w/a.fst'),
      results: [
        { path: 'top.a', outcome: 'shown', exact: true },
        { path: 'top.gone', outcome: 'not-found', exact: true },
        { path: 'top.a', outcome: 'shown', exact: true },
      ],
      cursor: 'placed',
    });
    expect(tab.relayed).toEqual([
      { command: 'clear' },
      { command: 'add_items', data: { items: ['top.a'] } },
      { command: 'add_items', data: { items: ['top.gone'] } },
      { command: 'add_items', data: { items: ['top.a'] } },
      { command: 'set_cursor', time: '40' },
    ]);
    expect(viewer.api().getViewerState()).toMatchObject({ cursor: { time: '40' } });
  });

  it('checks a .vcd name against the dump, and says a scope added its variables', async () => {
    const viewer = service();
    const vcd = fakeTab('/w/a.vcd', { format: 'vcd', hierarchy: lookup({ 'top.a': 'variable', top: 'scope' }) });
    viewer.adopt(vcd.tab);
    vcd.wcpAnswers.push({ outcome: 'ok', result: {} }, { outcome: 'ok', result: { items: [{ id: 1, path: 'top.a' }] } });
    expect(await viewer.api().loadViewerState({ state: { displayedSignals: ['top', 'top.a'] } })).toMatchObject({
      results: [
        { path: 'top', outcome: 'not-found', exact: true },
        { path: 'top.a', outcome: 'shown', exact: true },
      ],
    });
    const fst = fakeTab('/w/b.fst');
    viewer.adopt(fst.tab);
    fst.wcpAnswers.push(
      { outcome: 'ok', result: {} },
      { outcome: 'ok', result: { items: [{ id: 1, path: 'top.a' }, { id: 2, path: 'top.b' }] } },
    );
    expect(await viewer.api().loadViewerState({ state: { displayedSignals: ['top'] } })).toMatchObject({
      results: [{ path: 'top', outcome: 'shown', exact: true, detail: 'a scope: the variables in it were added' }],
    });
  });

  it('reports a clamped cursor with the reason, and an older viewer as not-answered before anything changed', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.wcpAnswers.push({ outcome: 'ok', result: {} }, { outcome: 'ok', result: {}, tick: 1000, timeReason: 'clamped' });
    expect(await viewer.api().loadViewerState({ state: { displayedSignals: [], cursor: { time: '9s' } } })).toEqual({
      outcome: 'done',
      uri: uriOf('/w/a.fst'),
      results: [],
      cursor: 'placed-elsewhere',
      cursorDetail: 'clamped',
    });
    tab.wcpAnswers.push({ outcome: 'unsupported', detail: 'older viewer' });
    expect(await viewer.api().loadViewerState({ state: { displayedSignals: ['top.a'] } })).toEqual({
      outcome: 'not-answered',
      uri: uriOf('/w/a.fst'),
      detail: 'older viewer',
    });
    expect(tab.relayed.at(-1)).toEqual({ command: 'clear' });
  });

  it('puts back the state getViewerState reported', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    const handle = viewer.adopt(tab.tab);
    handle.itemsChanged({ added: true, paths: ['top.a', 'top.b'], count: 2, displayed: ['top.a', 'top.b'] });
    handle.selectionChanged(selection([{ kind: 'signal', path: 'top.a' }], 30));
    const saved = viewer.api().getViewerState();
    tab.wcpAnswers.push(
      { outcome: 'ok', result: {} },
      { outcome: 'ok', result: { items: [{ id: 1, path: 'top.a' }] } },
      { outcome: 'ok', result: { items: [{ id: 2, path: 'top.b' }] } },
      { outcome: 'ok', result: {}, tick: 30 },
    );
    expect(await viewer.api().loadViewerState({ state: saved as never })).toMatchObject({ outcome: 'done', cursor: 'placed' });
    expect(tab.relayed.map((request) => request.command)).toEqual(['clear', 'add_items', 'add_items', 'set_cursor']);
  });

  it('puts back a .vcd row the app named without the range the dump attached to it (GHDL)', async () => {
    // The app reads `data[7:0]` at 8 bits as `top.data` (wellen drops the
    // range the width covers) and reports that path as displayed.
    const viewer = service();
    const tab = fakeTab('/w/ghdl.vcd', { format: 'vcd', hierarchy: await ghdlHierarchy() });
    const handle = viewer.adopt(tab.tab);
    handle.itemsChanged({ added: true, paths: ['top.data'], count: 1, displayed: ['top.data'] });
    const saved = viewer.api().getViewerState();
    expect(saved).toMatchObject({ displayedSignals: ['top.data'] });
    tab.wcpAnswers.push({ outcome: 'ok', result: {} }, { outcome: 'ok', result: { items: [{ id: 1, path: 'top.data' }] } });
    expect(await viewer.api().loadViewerState({ state: saved as never })).toMatchObject({
      outcome: 'done',
      results: [{ path: 'top.data', outcome: 'shown', exact: true }],
    });
    expect(tab.relayed).toEqual([{ command: 'clear' }, { command: 'add_items', data: { items: ['top.data'] } }]);
  });

  it('refuses a malformed state before asking anything', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    const bad: unknown[] = [
      undefined,
      [],
      { displayedSignals: 'top.a' },
      { displayedSignals: ['top.a', ''] },
      { displayedSignals: [], cursor: { time: 'soon' } },
      { displayedSignals: [], cursor: '5' },
      { displayedSignals: Array.from({ length: 4097 }, (_, index) => `top.s${index}`) },
    ];
    for (const state of bad) {
      expect(await viewer.api().loadViewerState({ state } as never), JSON.stringify(state)?.slice(0, 40)).toMatchObject({
        outcome: 'invalid-argument',
      });
    }
    expect(tab.relayed).toHaveLength(0);
  });
});

describe('getValuesAtCursor', () => {
  it('relays the value query and returns only the paths asked for that have a value', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.snapshot = { values: new Map([['top.a', "8'h2a"], ['top.other', '1']]), cursorLabel: '1.25 us' };
    expect(await viewer.api().getValuesAtCursor({ paths: ['top.a', 'top.missing'] })).toEqual({
      outcome: 'answered',
      uri: uriOf('/w/a.fst'),
      values: { 'top.a': "8'h2a" },
      cursorLabel: '1.25 us',
    });
    expect(tab.valueQueries).toEqual([['top.a', 'top.missing']]);
  });

  it('keeps a signal called __proto__ as an ordinary value', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    tab.snapshot = { values: new Map([['__proto__', '1']]) };
    const result = await viewer.api().getValuesAtCursor({ paths: ['__proto__'] });
    expect(result.outcome).toBe('answered');
    const values = (result as { values: Record<string, string> }).values;
    expect(Object.keys(values)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(values)).toBe(Object.prototype);
  });

  it('refuses bad paths and asks nothing', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    expect(await viewer.api().getValuesAtCursor({ paths: [] })).toMatchObject({ outcome: 'invalid-argument' });
    expect(tab.valueQueries).toHaveLength(0);
  });

  it('answers not-answered, never an empty answered, for a query the app did not answer', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    viewer.adopt(tab.tab);
    for (const settledBy of ['superseded', 'timeout', 'closed'] as const) {
      tab.settledBy = settledBy;
      expect(await viewer.api().getValuesAtCursor({ paths: ['top.a'] }), settledBy).toEqual({
        outcome: 'not-answered',
        uri: uriOf('/w/a.fst'),
      });
    }
  });
});

/**
 * The API against the real [WebviewValueSource], with a scripted app that
 * answers each value query from its cursor at the moment the query arrives
 * (`HostAnnotationValueService.accept` answers at once) and, like the app,
 * re-answers a standing query only after its cursor debounce, which this
 * app never reaches. Replies come a macrotask later, as a webview's would.
 */
describe('getValuesAtCursor against the real value source', () => {
  interface App {
    readonly viewer: WaveCruxViewerService<FakeUri>;
    readonly source: WebviewValueSource;
    readonly queries: { readonly queryId: string; readonly paths: readonly string[] }[];
    cursor: string;
    readonly valuesAt: Record<string, Record<string, string>>;
    /** Replies held back until [release]; `undefined` replies a macrotask later. */
    held: (() => void)[] | undefined;
  }

  function release(state: App): void {
    const held = state.held ?? [];
    state.held = undefined;
    for (const reply of held) reply();
  }

  function app(): App {
    const viewer = service();
    const values: WebviewValueSource = new WebviewValueSource({
      post: (frame) => {
        if (frame.envelope.kind !== VALUE_QUERY_KIND) return true;
        const { query_id: queryId, paths } = frame.envelope.payload as { query_id: string; paths: string[] };
        state.queries.push({ queryId, paths });
        const atCursor = state.valuesAt[state.cursor] ?? {};
        const answer = Object.fromEntries(paths.filter((path) => path in atCursor).map((path) => [path, atCursor[path]]));
        const reply = (): void => {
          values.accept({ kind: VALUE_RESPONSE_KIND, payload: { query_id: queryId, values: answer } });
        };
        if (state.held !== undefined) state.held.push(reply);
        else setImmediate(reply);
        return true;
      },
    });
    const state: App = { viewer, source: values, queries: [], cursor: '0', valuesAt: {}, held: undefined };
    values.open();
    const tab = fakeTab('/w/a.fst');
    tab.selected = { kind: 'signal', path: 'top.a' };
    (tab.tab as { values: ViewerTab<FakeUri>['values'] }).values = values;
    (tab.tab as { highlights: ViewerTab<FakeUri>['highlights'] }).highlights = {
      // The app moves its cursor and acknowledges at once.
      request: (request) => {
        if (request.time !== undefined) state.cursor = request.time;
        return Promise.resolve({ outcome: 'honored' });
      },
    };
    (tab.tab as { wcp: ViewerTab<FakeUri>['wcp'] }).wcp = {
      // A cursor with no signal: the app's set_cursor, relayed.
      request: (request) => {
        if (request.command === 'set_cursor' && request.time !== undefined) state.cursor = request.time;
        return Promise.resolve({ outcome: 'ok', result: {} });
      },
    };
    viewer.adopt(tab.tab);
    return state;
  }

  it('reads the cursor where setCursor put it, posting a new query for the same paths', async () => {
    const state = app();
    state.valuesAt['10ns'] = { 'top.a': "8'h10" };
    state.valuesAt['20ns'] = { 'top.a': "8'h20" };
    const api = state.viewer.api();
    expect(await api.setCursor({ time: '10ns' })).toMatchObject({ outcome: 'placed' });
    expect(await api.getValuesAtCursor({ paths: ['top.a'] })).toMatchObject({ outcome: 'answered', values: { 'top.a': "8'h10" } });
    expect(await api.setCursor({ time: '20ns' })).toMatchObject({ outcome: 'placed' });
    expect(await api.getValuesAtCursor({ paths: ['top.a'] })).toMatchObject({ outcome: 'answered', values: { 'top.a': "8'h20" } });
    expect(state.queries.map((query) => query.paths)).toEqual([['top.a'], ['top.a']]);
  });

  it('runs two overlapping reads on one tab in turn, each answered with its own values', async () => {
    const state = app();
    state.valuesAt['0'] = { 'top.a': '1', 'top.b': '0' };
    const api = state.viewer.api();
    const [a, b] = await Promise.all([
      api.getValuesAtCursor({ paths: ['top.a'] }),
      api.getValuesAtCursor({ paths: ['top.b'] }),
    ]);
    expect(a).toMatchObject({ outcome: 'answered', values: { 'top.a': '1' } });
    expect(b).toMatchObject({ outcome: 'answered', values: { 'top.b': '0' } });
    expect(state.queries.map((query) => query.paths)).toEqual([['top.a'], ['top.b']]);
  });

  it('is not replaced by an RTL annotation read that starts before the app answered', async () => {
    const state = app();
    state.valuesAt['0'] = { 'top.a': '1', 'top.x': '0' };
    state.held = [];
    const read = state.viewer.api().getValuesAtCursor({ paths: ['top.a'] });
    while (state.queries.length === 0) await new Promise((resolve) => setImmediate(resolve));
    // RTL annotation re-renders and asks for its own viewport meanwhile: it
    // waits for the API read instead of replacing it.
    const annotation = state.source.valuesAt(['top.x'], { isCancelled: () => false });
    release(state);
    expect(await read).toMatchObject({ outcome: 'answered', values: { 'top.a': '1' } });
    expect((await annotation).values.get('top.x')).toBe('0');
    expect(state.queries.map((query) => query.paths)).toEqual([['top.a'], ['top.x']]);
  });

  it('does not blank a pending RTL annotation read, and answers both', async () => {
    const state = app();
    state.valuesAt['0'] = { 'top.a': '1', 'top.x': '0' };
    state.held = [];
    const annotation = state.source.valuesAt(['top.x'], { isCancelled: () => false });
    while (state.queries.length === 0) await new Promise((resolve) => setImmediate(resolve));
    const read = state.viewer.api().getValuesAtCursor({ paths: ['top.a'] });
    // Let the API read reach the value source while the annotation query is held.
    for (let tick = 0; tick < 3; tick++) await new Promise((resolve) => setImmediate(resolve));
    expect(state.queries).toHaveLength(1);
    release(state);
    expect((await annotation).values.get('top.x')).toBe('0');
    expect(await read).toMatchObject({ outcome: 'answered', values: { 'top.a': '1' } });
    expect(state.queries.map((query) => query.paths)).toEqual([['top.x'], ['top.a']]);
  });
});

describe('events', () => {
  it('reports a viewer selection once, and a cursor move only when the cursor moved', () => {
    const viewer = service();
    const handle = viewer.adopt(fakeTab('/w/a.fst').tab);
    const selections: unknown[] = [];
    const cursors: unknown[] = [];
    viewer.api().onDidChangeSelection((event) => selections.push(event));
    viewer.api().onDidMoveCursor((event) => cursors.push(event));

    handle.selectionChanged(selection([{ kind: 'signal', path: 'top.a' }], 100));
    handle.selectionChanged(selection([{ kind: 'signal', path: 'top.a' }], 250));
    handle.selectionChanged(selection([{ kind: 'signal', path: 'top.a' }], 250));
    handle.selectionChanged(selection([], undefined));

    expect(selections).toEqual([
      { uri: uriOf('/w/a.fst'), elements: [{ kind: 'signal', path: 'top.a' }], source: 'viewer' },
      { uri: uriOf('/w/a.fst'), elements: [], source: 'viewer' },
    ]);
    expect(cursors).toEqual([
      { uri: uriOf('/w/a.fst'), time: '100', source: 'viewer' },
      { uri: uriOf('/w/a.fst'), time: '250', source: 'viewer' },
    ]);
    expect(viewer.api().getViewerState()).toMatchObject({ cursor: { time: '250' } });
  });

  it('does not report a marker placement as a selection or a cursor move', () => {
    const viewer = service();
    const handle = viewer.adopt(fakeTab('/w/a.fst').tab);
    const events: unknown[] = [];
    viewer.api().onDidChangeSelection((event) => events.push(event));
    viewer.api().onDidMoveCursor((event) => events.push(event));
    handle.selectionChanged(selection([{ kind: 'marker', path: 'a' }], 9000));
    expect(events).toEqual([]);
  });

  it('does not report a selection this API made, and reports the user returning to the previous one', async () => {
    const viewer = service();
    const tab = fakeTab('/w/a.fst');
    const handle = viewer.adopt(tab.tab);
    const selections: { elements: readonly ViewerElement[] }[] = [];
    viewer.api().onDidChangeSelection((event) => selections.push(event));
    handle.selectionChanged(selection([{ kind: 'signal', path: 'top.a' }]));
    tab.answers.push({ outcome: 'honored' });
    await viewer.api().addSignals({ paths: ['top.b'] });
    // A cursor broadcast carries the selection the app holds: top.b, which is
    // ours, so nothing new.
    handle.selectionChanged(selection([{ kind: 'signal', path: 'top.b' }], 40));
    handle.selectionChanged(selection([{ kind: 'signal', path: 'top.a' }], 40));
    expect(selections.map((event) => event.elements[0]?.path)).toEqual(['top.a', 'top.a']);
  });

  it('reports an open once per tab and a close only for a tab that opened', () => {
    const viewer = service();
    const opens: unknown[] = [];
    const closes: unknown[] = [];
    viewer.api().onDidOpenDocument((event) => opens.push(event));
    viewer.api().onDidCloseDocument((event) => closes.push(event));
    const loaded = viewer.adopt(fakeTab('/w/a.fst').tab);
    const refused = viewer.adopt(fakeTab('/w/b.fsdb').tab);
    loaded.loaded(true);
    // A context release reloads and the app answers again.
    loaded.loaded(true);
    refused.loaded(false);
    loaded.release();
    refused.release();
    loaded.release();
    expect(opens).toEqual([{ uri: uriOf('/w/a.fst') }]);
    expect(closes).toEqual([{ uri: uriOf('/w/a.fst') }]);
  });

  it('reports signals added and removed, and keeps the displayed list for the state', () => {
    const viewer = service();
    const handle = viewer.adopt(fakeTab('/w/a.fst').tab);
    const added: unknown[] = [];
    const removed: unknown[] = [];
    viewer.api().onDidAddSignal((event) => added.push(event));
    viewer.api().onDidRemoveSignal((event) => removed.push(event));
    expect(viewer.api().getViewerState()?.displayedSignals).toBeUndefined();
    handle.itemsChanged({ added: true, paths: ['top.a', 'top.b'], count: 2, displayed: ['top.a', 'top.b'] });
    handle.itemsChanged({ added: false, paths: ['top.a'], count: 1, displayed: ['top.b'] });
    expect(added).toEqual([{ uri: uriOf('/w/a.fst'), paths: ['top.a', 'top.b'], count: 2 }]);
    expect(removed).toEqual([{ uri: uriOf('/w/a.fst'), paths: ['top.a'], count: 1 }]);
    expect(viewer.api().getViewerState()?.displayedSignals).toEqual(['top.b']);
    // Past the app's bound the list is not reported, and the state says nothing rather than something stale.
    handle.itemsChanged({ added: true, paths: ['top.c'], count: 5000 });
    expect(viewer.api().getViewerState()?.displayedSignals).toBeUndefined();
    handle.itemsChanged({ added: true, paths: ['top.c'], count: 1, displayed: ['top.c'] });
    expect(viewer.api().getViewerState()?.displayedSignals).toEqual(['top.c']);
    // A context release: no list until the rebuilt viewer reports one, and no event.
    handle.contextReleased();
    expect(viewer.api().getViewerState()?.displayedSignals).toBeUndefined();
    expect(removed).toHaveLength(1);
    expect(added).toHaveLength(3);
    viewer.dispose();
    handle.itemsChanged({ added: true, paths: ['top.d'], count: 1, displayed: ['top.d'] });
    expect(added).toHaveLength(3);
  });

  it('forgets what a released context held, without events, and hears the rebuilt viewer afresh', () => {
    const viewer = service();
    const tab = fakeTab('/w/big.fst');
    const handle = viewer.adopt(tab.tab);
    const events: string[] = [];
    viewer.api().onDidOpenDocument(() => events.push('open'));
    viewer.api().onDidChangeSelection(() => events.push('selection'));
    viewer.api().onDidMoveCursor((event) => events.push(`cursor ${event.time}`));
    viewer.api().onDidRemoveSignal(() => events.push('removed'));
    handle.loaded(true);
    handle.selectionChanged(selection([{ kind: 'signal', path: 'top.a' }], 12345));
    handle.itemsChanged({ added: true, paths: ['top.a'], count: 1, displayed: ['top.a'] });
    // The terminal tab's selection, which the editor shares with the API.
    tab.selected = { kind: 'signal', path: 'top.a' };
    expect(viewer.api().getViewerState()).toMatchObject({ loaded: true, cursor: { time: '12345' } });
    events.length = 0;

    // The webview is torn down; the editor clears the shared selection with it.
    handle.contextReleased();
    tab.selected = undefined;
    expect(viewer.api().getViewerState()).toEqual({
      uri: uriOf('/w/big.fst'),
      fileName: 'big.fst',
      format: 'fst',
      loaded: false,
    });
    expect(events).toEqual([]);

    // The rebuilt app answers the open again: no second open event.
    handle.loaded(true);
    expect(events).toEqual([]);
    expect(viewer.api().getViewerState()?.loaded).toBe(true);
    // Its cursor starts over, so a report of the old ticks is a real move,
    // and the same selection as before is a new one.
    handle.selectionChanged(selection([{ kind: 'signal', path: 'top.a' }], 12345));
    expect(events).toEqual(['selection', 'cursor 12345']);
  });

  it('keeps one throwing listener from stopping the others, ignores a non-function, and stops on dispose', () => {
    const viewer = service();
    const handle = viewer.adopt(fakeTab('/w/a.fst').tab);
    const heard: string[] = [];
    viewer.api().onDidChangeSelection(() => {
      throw new Error('caller bug');
    });
    const subscription = viewer.api().onDidChangeSelection((event) => heard.push(event.elements[0]?.path ?? ''));
    expect(() => viewer.api().onDidChangeSelection(42 as never).dispose()).not.toThrow();
    handle.selectionChanged(selection([{ kind: 'signal', path: 'top.a' }]));
    subscription.dispose();
    handle.selectionChanged(selection([{ kind: 'signal', path: 'top.b' }]));
    expect(heard).toEqual(['top.a']);
  });
});

describe('a tab whose context was released', () => {
  /**
   * A tab whose webview is torn down while hidden: its load watch answers
   * only once the tab is shown again and the rebuilt app acknowledges the
   * open, as `WaveformLoadWatch` after `reset()` does; otherwise the wait
   * runs out.
   */
  function releasedTab(): { fake: FakeTab; tab: ViewerTab<FakeUri>; reveals: number[]; hide: () => void } {
    const fake = fakeTab('/w/big.fst');
    const reveals: number[] = [];
    let shown: (() => void) | undefined;
    let visible = true;
    const tab: ViewerTab<FakeUri> = {
      ...fake.tab,
      load: {
        wait: (timeoutMs) =>
          visible
            ? Promise.resolve('loaded')
            : new Promise<WaveformLoadState>((resolve) => {
                const timer = setTimeout(() => resolve('timeout'), timeoutMs ?? 0);
                shown = () => {
                  clearTimeout(timer);
                  resolve('loaded');
                };
              }),
      },
      // Shown again, the tab rebuilds and the app acknowledges the open.
      reveal: () => {
        reveals.push(1);
        visible = true;
        shown?.();
      },
    };
    return { fake, tab, reveals, hide: () => (visible = false) };
  }

  it('brings the tab forward to reload it, and answers from the rebuilt viewer', async () => {
    const viewer = service();
    const { fake, tab, reveals, hide } = releasedTab();
    const handle = viewer.adopt(tab);
    handle.loaded(true);
    fake.answers.push({ outcome: 'honored' });
    expect(await viewer.api().addSignals({ paths: ['top.a'] })).toMatchObject({ outcome: 'done' });
    // A loaded tab is not brought forward.
    expect(reveals).toEqual([]);

    hide();
    handle.contextReleased();
    expect(viewer.api().getViewerState()?.loaded).toBe(false);
    fake.answers.push({ outcome: 'honored' });
    const added = viewer.api().addSignals({ paths: ['top.b'] });
    expect(reveals).toEqual([1]);
    handle.loaded(true);
    expect(await added).toEqual({
      outcome: 'done',
      uri: uriOf('/w/big.fst'),
      results: [{ path: 'top.b', outcome: 'shown', exact: false }],
    });
    // Shown again and loaded: the next call does not bring it forward.
    fake.answers.push({ outcome: 'honored' });
    await viewer.api().addSignals({ paths: ['top.c'] });
    expect(reveals).toEqual([1]);
  });

  it('brings it forward for every call that waits on the waveform', async () => {
    const calls: [string, (api: ReturnType<WaveCruxViewerService<FakeUri>['api']>) => Promise<unknown>][] = [
      ['addSignals', (api) => api.addSignals({ paths: ['top.a'] })],
      ['setCursor', (api) => api.setCursor({ time: '5' })],
      ['getValuesAtCursor', (api) => api.getValuesAtCursor({ paths: ['top.a'] })],
      ['removeSignals', (api) => api.removeSignals({ paths: ['top.a'] })],
      ['getValuesAtTime', (api) => api.getValuesAtTime({ time: '5', paths: ['top.a'] })],
      ['loadViewerState', (api) => api.loadViewerState({ state: { displayedSignals: [] } })],
    ];
    for (const [name, call] of calls) {
      const viewer = service();
      const { tab, reveals, hide } = releasedTab();
      const handle = viewer.adopt(tab);
      handle.loaded(true);
      hide();
      handle.contextReleased();
      await call(viewer.api());
      expect(reveals, name).toEqual([1]);
    }
  });
});

describe('getViewerState', () => {
  it('reports what the host knows about the tab', () => {
    const viewer = service();
    const tab = fakeTab('/w/a.vcd', { format: 'vcd' });
    tab.selected = { kind: 'signal', path: 'top.a' };
    const handle = viewer.adopt(tab.tab);
    expect(viewer.api().getViewerState()).toEqual({
      uri: uriOf('/w/a.vcd'),
      fileName: 'a.vcd',
      format: 'vcd',
      loaded: false,
      selectedSignal: { kind: 'signal', path: 'top.a' },
    });
    handle.loaded(true);
    expect(viewer.api().getViewerState({ uri: '/w/a.vcd' })?.loaded).toBe(true);
  });
});

describe('cursorTicksOf', () => {
  it('reads whole non-negative ticks from a selection that is not a marker', () => {
    expect(cursorTicksOf(selection([{ kind: 'signal', path: 'a' }], 0))).toBe('0');
    expect(cursorTicksOf(selection([{ kind: 'signal', path: 'a' }], 1200))).toBe('1200');
    expect(cursorTicksOf(selection([{ kind: 'signal', path: 'a' }], -1))).toBeUndefined();
    expect(cursorTicksOf(selection([{ kind: 'signal', path: 'a' }], 1.5))).toBeUndefined();
    expect(cursorTicksOf(selection([{ kind: 'marker', path: 'a' }], 1200))).toBeUndefined();
    expect(cursorTicksOf({ elements: [], metadata: { 'wavecrux.cursor_time_fs': '1200' } })).toBeUndefined();
  });
});

/**
 * Rule 8: the two functions that turn an app answer into an outcome are
 * decision code. The oracle is the table below, from §9.5 and the app's
 * `_applyTimeMetadata` (see the file header), and each deliberately broken
 * mapper must disagree with it somewhere.
 */
describe('mutation proof: answer to outcome', () => {
  const answers: WebviewHighlightAnswer[] = [
    { outcome: 'honored' },
    { outcome: 'honored', detail: 'time is past the end of the trace' },
    { outcome: 'refused' },
    { outcome: 'refused', detail: 'element not found' },
    { outcome: 'error', detail: 'malformed' },
    { outcome: 'timeout' },
    { outcome: 'unavailable' },
  ];
  const addOracle = ['shown', 'shown', 'not-found', 'not-found', 'not-answered', 'not-answered', 'not-answered'];
  const cursorOracle = [
    'placed',
    'placed-elsewhere',
    'signal-not-found',
    'signal-not-found',
    'not-answered',
    'not-answered',
    'not-answered',
  ];

  const disagreements = (mapper: (answer: WebviewHighlightAnswer) => string, oracle: string[]): number =>
    answers.filter((answer, index) => mapper(answer) !== oracle[index]).length;

  it('the shipped mappers agree with the oracle', () => {
    expect(disagreements(addOutcomeOf, addOracle)).toBe(0);
    expect(disagreements(cursorOutcomeOf, cursorOracle)).toBe(0);
  });

  it('every broken add mapper is caught', () => {
    const mutants: ((answer: WebviewHighlightAnswer) => string)[] = [
      // A refusal read as success.
      (answer) => (answer.outcome === 'honored' || answer.outcome === 'refused' ? 'shown' : 'not-answered'),
      // Silence read as "not in the waveform".
      (answer) => (answer.outcome === 'honored' ? 'shown' : 'not-found'),
      // An app error read as success.
      (answer) => (answer.outcome === 'refused' ? 'not-found' : answer.outcome === 'timeout' ? 'not-answered' : 'shown'),
    ];
    for (const mutant of mutants) expect(disagreements(mutant, addOracle)).toBeGreaterThan(0);
  });

  it('every broken cursor mapper is caught', () => {
    const mutants: ((answer: WebviewHighlightAnswer) => string)[] = [
      // The app's reason ignored: a time it could not place reads as placed.
      (answer) => (answer.outcome === 'honored' ? 'placed' : answer.outcome === 'refused' ? 'signal-not-found' : 'not-answered'),
      // Any reason, even on a refusal, read as placed elsewhere.
      (answer) =>
        'detail' in answer && answer.detail !== undefined
          ? 'placed-elsewhere'
          : answer.outcome === 'honored'
            ? 'placed'
            : 'not-answered',
      // A timeout read as placed.
      (answer) => (answer.outcome === 'refused' ? 'signal-not-found' : answer.outcome === 'honored' && answer.detail !== undefined ? 'placed-elsewhere' : 'placed'),
    ];
    for (const mutant of mutants) expect(disagreements(mutant, cursorOracle)).toBeGreaterThan(0);
  });

  // How a value query ended, to an outcome. The oracle: only the app's own
  // response (`accept` of a matching `crux.value_response`) is an answer; the
  // empty snapshot every other ending carries is not the app's word.
  const endings: ValueQuerySettledBy[] = ['answer', 'superseded', 'timeout', 'closed'];
  const valuesOracle = ['answered', 'not-answered', 'not-answered', 'not-answered'];
  const valuesDisagreements = (mapper: (settledBy: ValueQuerySettledBy) => string): number =>
    endings.filter((settledBy, index) => mapper(settledBy) !== valuesOracle[index]).length;

  it('the shipped values mapper agrees with the oracle, and every broken one is caught', () => {
    expect(valuesDisagreements(valuesOutcomeOf)).toBe(0);
    const mutants: ((settledBy: ValueQuerySettledBy) => string)[] = [
      // The shipped bug: every ending read as an answer.
      () => 'answered',
      // A superseded query read as an answer (empty values).
      (settledBy) => (settledBy === 'timeout' || settledBy === 'closed' ? 'not-answered' : 'answered'),
      // Only a timeout counted as silence.
      (settledBy) => (settledBy === 'timeout' ? 'not-answered' : 'answered'),
    ];
    for (const mutant of mutants) expect(valuesDisagreements(mutant)).toBeGreaterThan(0);
  });
});

/**
 * Rule 8: a relayed `set_cursor`'s answer to a cursor outcome. The oracle is
 * the Dart relay's answers (see `setCursor with no signal`): an `ok` with a
 * `time_reason` is a clamped cursor, a refusal leaves it where it was, and an
 * older viewer's `unknown_kind` is not answered with its reason.
 */
describe('mutation proof: relayed set_cursor to outcome', () => {
  const answers: WcpRelayAnswer[] = [
    { outcome: 'ok', result: {} },
    { outcome: 'ok', result: {}, tick: 9, timeReason: 'clamped' },
    { outcome: 'refused', code: 3, detail: 'no timescale' },
    { outcome: 'unsupported', detail: 'older viewer' },
    { outcome: 'error', detail: 'malformed' },
    { outcome: 'error' },
    { outcome: 'timeout' },
    { outcome: 'unavailable' },
  ];
  const oracle = [
    'placed',
    'placed-elsewhere:clamped',
    'placed-elsewhere:no timescale',
    'not-answered:older viewer',
    'not-answered:malformed',
    'not-answered',
    'not-answered',
    'not-answered',
  ];
  const label = (result: { outcome: string; detail?: string }): string =>
    result.detail === undefined ? result.outcome : `${result.outcome}:${result.detail}`;
  const disagreements = (mapper: (answer: WcpRelayAnswer) => { outcome: string; detail?: string }): number =>
    answers.filter((answer, index) => label(mapper(answer)) !== oracle[index]).length;

  it('the shipped mapper agrees with the oracle', () => {
    expect(disagreements(relayCursorOutcomeOf)).toBe(0);
  });

  it('every broken mapper is caught', () => {
    const mutants: ((answer: WcpRelayAnswer) => { outcome: string; detail?: string })[] = [
      // The clamp reason ignored: a cursor at the edge reads as placed.
      (answer) => (answer.outcome === 'ok' ? { outcome: 'placed' } : relayCursorOutcomeOf(answer)),
      // A refusal read as not answered, losing the app's reason.
      (answer) => (answer.outcome === 'refused' ? { outcome: 'not-answered' } : relayCursorOutcomeOf(answer)),
      // An older viewer's reason dropped.
      (answer) => (answer.outcome === 'unsupported' ? { outcome: 'not-answered' } : relayCursorOutcomeOf(answer)),
      // Silence read as placed.
      (answer) => (answer.outcome === 'timeout' ? { outcome: 'placed' } : relayCursorOutcomeOf(answer)),
    ];
    for (const mutant of mutants) expect(disagreements(mutant)).toBeGreaterThan(0);
  });

  it('a row id is a displayed variable showing exactly the path', () => {
    const listed = {
      items: [
        { id: 1, path: 'top.a', type: 'Variable' },
        { id: 2, path: 'top.a', type: 'Marker' },
        { id: 3, path: 'top.ab', type: 'Variable' },
        { id: 4.5, path: 'top.a', type: 'Variable' },
        { id: 5, path: 'top.a', type: 'Variable' },
        null,
      ],
    };
    expect(rowIdsShowing(listed as never, 'top.a')).toEqual([1, 5]);
    expect(rowIdsShowing({}, 'top.a')).toEqual([]);
  });
});
