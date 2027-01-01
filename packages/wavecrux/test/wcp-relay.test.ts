/**
 * The host's half of `crux.wcp_command`. The answers are shaped as the Dart
 * side shapes them (`HostBridgeWcpResult.toJson` in the WaveCrux app's
 * `host_bridge_messages.dart`, and the `error_response` with
 * `unknown_kind` that `EditorHostBridge._dispatch` posts for a kind it does
 * not act on), not read back from the code under test.
 */
import { describe, expect, it } from 'vitest';
import {
  ITEM_ADDED_KIND,
  ITEM_REMOVED_KIND,
  WCP_COMMAND_KIND,
  WCP_RELAY_TIMEOUT_MS,
  WCP_RESULT_KIND,
  WebviewWcpRelay,
  errorAnswerOf,
  parseItemNotice,
  resultAnswerOf,
  type WcpRelayAnswer,
} from '../src/webview/wcp-relay';
import { CXP_FRAME_TYPE, HOST_BRIDGE_PROTOCOL_VERSION, type HostBridgeFrame } from '../src/webview/open-waveform';

function relay(options: { post?: (frame: HostBridgeFrame) => boolean } = {}): {
  readonly it: WebviewWcpRelay;
  readonly posted: HostBridgeFrame[];
  readonly delays: number[];
  fire(): void;
} {
  const posted: HostBridgeFrame[] = [];
  const delays: number[] = [];
  const expiries = new Set<() => void>();
  const built = new WebviewWcpRelay({
    post:
      options.post ??
      ((frame) => {
        posted.push(frame);
        return true;
      }),
    schedule: (run, delayMs) => {
      delays.push(delayMs);
      expiries.add(run);
      return () => expiries.delete(run);
    },
  });
  built.open();
  return {
    it: built,
    posted,
    delays,
    fire: () => {
      for (const run of [...expiries]) run();
    },
  };
}

const idOf = (frame: HostBridgeFrame | undefined): string => frame?.envelope.message_id ?? '';

/** `HostBridgeWcpResult.ok(...).toJson()`, as an envelope. */
function okResult(inReplyTo: string, command: string, result: Record<string, unknown>, extra: Record<string, unknown> = {}): unknown {
  return { kind: WCP_RESULT_KIND, payload: { in_reply_to: inReplyTo, command, ok: true, result, ...extra } };
}

describe('posting a WCP command into the webview', () => {
  it('posts a bridge frame carrying the command, its data and its time', async () => {
    const t = relay();
    const pending = t.it.request({ command: 'set_cursor', data: { cursor: 'secondary' }, time: '50ns' });
    const frame = t.posted[0];
    expect(frame?.type).toBe(CXP_FRAME_TYPE);
    expect(frame?.protocol).toBe(HOST_BRIDGE_PROTOCOL_VERSION);
    expect(frame?.envelope.kind).toBe(WCP_COMMAND_KIND);
    expect(frame?.envelope.payload).toEqual({ command: 'set_cursor', data: { cursor: 'secondary' }, time: '50ns' });
    expect(t.it.accept(okResult(idOf(frame), 'set_cursor', {}, { tick: 50 }))).toBe(true);
    await expect(pending).resolves.toEqual({ outcome: 'ok', result: {}, tick: 50 });
    expect(t.it.pendingCount).toBe(0);
  });

  it('leaves out empty data and an absent time', () => {
    const t = relay();
    void t.it.request({ command: 'get_item_list', data: {} });
    expect(t.posted[0]?.envelope.payload).toEqual({ command: 'get_item_list' });
  });

  it('carries the clamp reason the app gives', async () => {
    const t = relay();
    const pending = t.it.request({ command: 'set_cursor', time: '9s' });
    t.it.accept(okResult(idOf(t.posted[0]), 'set_cursor', {}, { tick: 1000, time_reason: 'past the end' }));
    await expect(pending).resolves.toEqual({ outcome: 'ok', result: {}, tick: 1000, timeReason: 'past the end' });
  });

  it('reads a WCP refusal with its code and message', async () => {
    const t = relay();
    const pending = t.it.request({ command: 'wavecrux.getValueAt', data: { signal_path: 'top.x' }, time: '5' });
    t.it.accept({
      kind: WCP_RESULT_KIND,
      payload: { in_reply_to: idOf(t.posted[0]), command: 'wavecrux.getValueAt', ok: false, code: 6, message: 'Item not found: top.x' },
    });
    await expect(pending).resolves.toEqual({ outcome: 'refused', code: 6, detail: 'Item not found: top.x' });
  });

  it('reads an older viewer\'s unknown_kind as unsupported, with its reason', async () => {
    const t = relay();
    const pending = t.it.request({ command: 'set_cursor', time: '5' });
    t.it.accept({
      kind: 'error_response',
      payload: { in_reply_to: idOf(t.posted[0]), code: 'unknown_kind', message: 'WaveCrux does not act on "crux.wcp_command"' },
    });
    await expect(pending).resolves.toEqual({ outcome: 'unsupported', detail: 'WaveCrux does not act on "crux.wcp_command"' });
  });

  it('claims only answers to its own requests', async () => {
    const t = relay();
    const pending = t.it.request({ command: 'clear' });
    expect(t.it.accept(okResult('someone-else', 'clear', {}))).toBe(false);
    expect(t.it.accept({ kind: 'request_highlight_ack', payload: { in_reply_to: idOf(t.posted[0]), honored: true } })).toBe(false);
    expect(t.it.accept(null)).toBe(false);
    expect(t.it.accept({ kind: WCP_RESULT_KIND, payload: 'x' })).toBe(false);
    expect(t.it.pendingCount).toBe(1);
    t.it.accept(okResult(idOf(t.posted[0]), 'clear', {}));
    await pending;
    // A second answer to the same request is not ours any more.
    expect(t.it.accept(okResult(idOf(t.posted[0]), 'clear', {}))).toBe(false);
  });

  it('times out after the relay timeout, and answers unavailable before open, after close, and on a failed post', async () => {
    const t = relay();
    const slow = t.it.request({ command: 'clear' });
    expect(t.delays).toEqual([WCP_RELAY_TIMEOUT_MS]);
    t.fire();
    await expect(slow).resolves.toEqual({ outcome: 'timeout' });

    const inFlight = t.it.request({ command: 'clear' });
    t.it.close();
    await expect(inFlight).resolves.toEqual({ outcome: 'unavailable' });
    await expect(t.it.request({ command: 'clear' })).resolves.toEqual({ outcome: 'unavailable' });
    await expect(new WebviewWcpRelay({ post: () => true }).request({ command: 'clear' })).resolves.toEqual({
      outcome: 'unavailable',
    });

    const broken = relay({
      post: () => {
        throw new Error('webview disposed');
      },
    });
    await expect(broken.it.request({ command: 'clear' })).resolves.toEqual({ outcome: 'unavailable' });
    expect(broken.it.pendingCount).toBe(0);
  });
});

describe('item notices', () => {
  it('reads an added and a removed notice, with the displayed list when the app sent it', () => {
    expect(
      parseItemNotice({ kind: ITEM_ADDED_KIND, payload: { paths: ['top.a', 'top.b'], count: 2, displayed: ['top.a', 'top.b'] } }),
    ).toEqual({ added: true, paths: ['top.a', 'top.b'], count: 2, displayed: ['top.a', 'top.b'] });
    expect(parseItemNotice({ kind: ITEM_REMOVED_KIND, payload: { paths: ['top.a'], count: 9000 } })).toEqual({
      added: false,
      paths: ['top.a'],
      count: 9000,
    });
  });

  it('never reports a count smaller than the paths it carries, and drops what is not a name', () => {
    expect(parseItemNotice({ kind: ITEM_ADDED_KIND, payload: { paths: ['a', 7, 'b'], count: 1 } })).toEqual({
      added: true,
      paths: ['a', 'b'],
      count: 2,
    });
  });

  it('is not a notice without a list of paths, or of another kind', () => {
    expect(parseItemNotice({ kind: ITEM_ADDED_KIND, payload: { count: 1 } })).toBeUndefined();
    expect(parseItemNotice({ kind: ITEM_ADDED_KIND })).toBeUndefined();
    expect(parseItemNotice({ kind: 'selection_changed', payload: { paths: [] } })).toBeUndefined();
    expect(parseItemNotice('crux.item_added')).toBeUndefined();
  });
});

/**
 * Rule 8: the two functions that read the app's answer are decision code.
 * The oracle is the Dart side's shapes (see the file header); each
 * deliberately broken reader must disagree with it somewhere.
 */
describe('mutation proof: answer readers', () => {
  const errors: Record<string, unknown>[] = [
    { code: 'unknown_kind', message: 'WaveCrux does not act on "crux.wcp_command"' },
    { code: 'unknown_kind' },
    { code: 'invalid_payload', message: 'bad frame' },
    { code: 'internal' },
  ];
  const errorOracle: WcpRelayAnswer[] = [
    { outcome: 'unsupported', detail: 'WaveCrux does not act on "crux.wcp_command"' },
    { outcome: 'unsupported', detail: 'the WaveCrux viewer in this panel does not take WCP commands' },
    { outcome: 'error', detail: 'bad frame' },
    { outcome: 'error' },
  ];
  const results: Record<string, unknown>[] = [
    { ok: true, result: { items: [] }, tick: 5 },
    { ok: true, result: [1], time_reason: 'clamped' },
    { ok: true, tick: 1.5, time_reason: '' },
    { ok: false, code: 6, message: 'Item not found: x' },
    { ok: false, code: 3 },
    { ok: false, code: '6' },
    {},
  ];
  const resultOracle: WcpRelayAnswer[] = [
    { outcome: 'ok', result: { items: [] }, tick: 5 },
    { outcome: 'ok', result: {}, timeReason: 'clamped' },
    { outcome: 'ok', result: {} },
    { outcome: 'refused', code: 6, detail: 'Item not found: x' },
    { outcome: 'refused', code: 3, detail: '' },
    { outcome: 'error' },
    { outcome: 'error' },
  ];
  const disagreements = <T>(inputs: T[], oracle: WcpRelayAnswer[], reader: (input: T) => WcpRelayAnswer): number =>
    inputs.filter((input, index) => JSON.stringify(reader(input)) !== JSON.stringify(oracle[index])).length;

  it('the shipped readers agree with the oracle', () => {
    expect(disagreements(errors, errorOracle, errorAnswerOf)).toBe(0);
    expect(disagreements(results, resultOracle, resultAnswerOf)).toBe(0);
  });

  it('every broken error reader is caught', () => {
    const mutants: ((payload: Record<string, unknown>) => WcpRelayAnswer)[] = [
      // unknown_kind read as the command failing: the caller would not say "older viewer".
      (payload) => ({ outcome: 'error', ...(typeof payload.message === 'string' ? { detail: payload.message } : {}) }),
      // Every error read as an older viewer.
      (payload) => ({ outcome: 'unsupported', detail: typeof payload.message === 'string' ? payload.message : '' }),
      // The viewer's own reason dropped.
      (payload) => (payload.code === 'unknown_kind' ? { outcome: 'unsupported', detail: 'unsupported' } : errorAnswerOf(payload)),
    ];
    for (const mutant of mutants) expect(disagreements(errors, errorOracle, mutant)).toBeGreaterThan(0);
  });

  it('every broken result reader is caught', () => {
    const mutants: ((payload: Record<string, unknown>) => WcpRelayAnswer)[] = [
      // A refusal read as success.
      (payload) => (payload.ok === false ? { outcome: 'ok', result: {} } : resultAnswerOf(payload)),
      // The clamp reason dropped.
      (payload) => {
        const answer = resultAnswerOf(payload);
        return answer.outcome === 'ok' ? { outcome: 'ok', result: answer.result, ...(answer.tick !== undefined ? { tick: answer.tick } : {}) } : answer;
      },
      // A malformed answer read as a refusal.
      (payload) => (payload.ok === true ? resultAnswerOf(payload) : { outcome: 'refused', code: Number(payload.code ?? 4), detail: '' }),
    ];
    for (const mutant of mutants) expect(disagreements(results, resultOracle, mutant)).toBeGreaterThan(0);
  });
});
