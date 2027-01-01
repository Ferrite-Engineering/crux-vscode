import { describe, expect, it } from 'vitest';
import {
  BACKEND_FRAME_TYPE,
  BackendRelay,
  type BackendEndReason,
  type BackendExit,
  type BackendMessage,
  type BackendProcess,
} from '../../src/backend/relay';
import { BACKEND_PREAMBLE, MAX_FRAME_BYTES } from '../../src/backend/framer';

// The relay against a fake process. Frames are built here by hand from the
// spec's layout (`u32 H` LE, JSON header, body), so no expected value comes
// from the framer under test.

function payload(header: Record<string, unknown>, body: number[] = []): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + json.length + body.length);
  out[0] = json.length & 0xff;
  out[1] = (json.length >> 8) & 0xff;
  out[2] = (json.length >> 16) & 0xff;
  out[3] = (json.length >> 24) & 0xff;
  out.set(json, 4);
  out.set(body, 4 + json.length);
  return out;
}

function prefixed(p: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + p.length);
  new DataView(out.buffer).setUint32(0, p.length, true);
  out.set(p, 4);
  return out;
}

function headerOf(p: Uint8Array): Record<string, unknown> {
  const h = new DataView(p.buffer, p.byteOffset).getUint32(0, true);
  return JSON.parse(new TextDecoder().decode(p.subarray(4, 4 + h))) as Record<string, unknown>;
}

class FakeProcess implements BackendProcess {
  readonly written: Uint8Array[] = [];
  killed = 0;
  private stdout: ((chunk: Uint8Array) => void)[] = [];
  private stderr: ((chunk: Uint8Array) => void)[] = [];
  private exit: ((exit: BackendExit) => void)[] = [];

  write(bytes: Uint8Array): void {
    this.written.push(bytes);
  }
  onStdout(listener: (chunk: Uint8Array) => void): void {
    this.stdout.push(listener);
  }
  onStderr(listener: (chunk: Uint8Array) => void): void {
    this.stderr.push(listener);
  }
  onExit(listener: (exit: BackendExit) => void): void {
    this.exit.push(listener);
  }
  kill(): void {
    this.killed += 1;
  }
  emitStdout(bytes: Uint8Array): void {
    for (const l of this.stdout) l(bytes);
  }
  emitStderr(text: string): void {
    for (const l of this.stderr) l(new TextEncoder().encode(text));
  }
  emitExit(exit: BackendExit): void {
    for (const l of this.exit) l(exit);
  }
}

const ALLOWED = '/home/me/sim/big dump.fst';

function setup(): {
  process: FakeProcess;
  relay: BackendRelay;
  posted: BackendMessage[];
  ended: BackendEndReason[];
  log: string[];
} {
  const process = new FakeProcess();
  const posted: BackendMessage[] = [];
  const ended: BackendEndReason[] = [];
  const log: string[] = [];
  const relay = new BackendRelay({
    process,
    allowedPath: ALLOWED,
    post: (message) => {
      posted.push(message);
      return true;
    },
    log: (line) => log.push(line),
    onEnded: (reason) => ended.push(reason),
  });
  return { process, relay, posted, ended, log };
}

function fromWebview(frame: unknown): Record<string, unknown> {
  return { type: BACKEND_FRAME_TYPE, protocol: 1, frame };
}

function frames(posted: BackendMessage[]): Uint8Array[] {
  return posted.flatMap((m) => ('frame' in m ? [m.frame] : []));
}

/** The `detail` of the last `ended` message posted: the English words the log and the viewer get. */
function endedDetail(posted: BackendMessage[]): string | undefined {
  const last = posted.filter((m) => 'ended' in m).at(-1);
  return last !== undefined && 'detail' in last ? last.detail : undefined;
}

describe('webview to process', () => {
  it('writes a frame to stdin with its length prefix', () => {
    const { process, relay } = setup();
    const hello = payload({ id: 1, op: 'hello', protocol: 1, caps: [] });
    expect(relay.acceptFromWebview(fromWebview(hello))).toBe(true);
    expect(process.written).toHaveLength(1);
    expect([...(process.written[0] ?? [])]).toEqual([...prefixed(hello)]);
  });

  it('lets through an open of the file this editor holds', () => {
    const { process, relay } = setup();
    relay.acceptFromWebview(fromWebview(payload({ id: 2, op: 'open', path: ALLOWED })));
    expect(process.written).toHaveLength(1);
  });

  it('refuses an open of any other path, answering in the protocol’s error shape', () => {
    const { process, relay, posted } = setup();
    for (const path of ['/etc/passwd', `${ALLOWED} `, '/home/me/sim/big dump.FST', '~/big dump.fst', 7, undefined]) {
      relay.acceptFromWebview(fromWebview(payload({ id: 3, op: 'open', path })));
    }
    expect(process.written).toHaveLength(0);
    const replies = frames(posted).map(headerOf);
    expect(replies).toHaveLength(6);
    for (const reply of replies) {
      expect(reply['id']).toBe(3);
      expect(reply['ok']).toBe(false);
      expect((reply['error'] as Record<string, unknown>)['code']).toBe('bad_request');
    }
  });

  it('refuses list', () => {
    const { process, relay, posted } = setup();
    relay.acceptFromWebview(fromWebview(payload({ id: 4, op: 'list', dir: '/' })));
    expect(process.written).toHaveLength(0);
    const reply = headerOf(frames(posted)[0] ?? new Uint8Array());
    expect(reply).toMatchObject({ id: 4, ok: false, error: { code: 'unsupported' } });
  });

  it('drops a frame over 16 MiB, and one that is not a frame', () => {
    const { process, relay, posted, log } = setup();
    relay.acceptFromWebview(fromWebview(new Uint8Array(MAX_FRAME_BYTES + 1)));
    relay.acceptFromWebview(fromWebview('not bytes'));
    relay.acceptFromWebview(fromWebview(new Uint8Array([0x02, 0x00, 0x00, 0x00, 0x5b, 0x5d])));
    relay.acceptFromWebview(fromWebview(payload({ op: 'ping' })));
    relay.acceptFromWebview(fromWebview(payload({ id: 'x', op: 'ping' })));
    expect(process.written).toHaveLength(0);
    expect(posted).toHaveLength(0);
    expect(log.filter((l) => l.includes('refused'))).toHaveLength(5);
  });

  it('claims only backend messages', () => {
    const { relay } = setup();
    expect(relay.acceptFromWebview({ type: 'crux.cxp' })).toBe(false);
    expect(relay.acceptFromWebview(null)).toBe(false);
    expect(relay.acceptFromWebview('crux.backend')).toBe(false);
  });

  it('stops the process when the viewer closes, without reporting an end', () => {
    const { process, relay, posted, ended } = setup();
    relay.acceptFromWebview({ type: BACKEND_FRAME_TYPE, close: true });
    expect(process.killed).toBe(1);
    process.emitExit({ kind: 'signal', signal: 'SIGTERM' });
    expect(ended).toEqual([]);
    expect(posted).toEqual([]);
    relay.acceptFromWebview(fromWebview(payload({ id: 9, op: 'ping' })));
    expect(process.written).toHaveLength(0);
  });
});

describe('process to webview', () => {
  it('checks the preamble, then posts each frame without its prefix', () => {
    const { process, posted } = setup();
    const a = payload({ id: 1, ok: true });
    const b = payload({ id: 2, ok: true }, [1, 2, 3]);
    process.emitStdout(new Uint8Array([...BACKEND_PREAMBLE, ...prefixed(a).subarray(0, 5)]));
    process.emitStdout(new Uint8Array([...prefixed(a).subarray(5), ...prefixed(b)]));
    expect(frames(posted).map((f) => [...f])).toEqual([[...a], [...b]]);
    for (const m of posted) {
      expect(m.type).toBe('crux.backend');
      expect(m.protocol).toBe(1);
    }
  });

  it('ends on text before the preamble, quoting it, and stops the process', () => {
    const { process, posted, ended } = setup();
    process.emitStdout(new TextEncoder().encode(`motd: maintenance tonight\n`));
    process.emitStdout(new Uint8Array(BACKEND_PREAMBLE));
    expect(process.killed).toBe(1);
    expect(ended).toEqual([{ kind: 'protocol' }]);
    expect(endedDetail(posted)).toContain('motd: maintenance tonight');
    expect(posted.at(-1)).toMatchObject({ type: 'crux.backend', ended: true });
  });

  it('ends on an oversized frame from the process', () => {
    const { process, posted, ended } = setup();
    process.emitStdout(new Uint8Array([...BACKEND_PREAMBLE, 0x01, 0x00, 0x00, 0x01]));
    expect(ended).toEqual([{ kind: 'protocol' }]);
    expect(endedDetail(posted)).toContain('over the');
    expect(process.killed).toBe(1);
  });

  it('tells the webview when the process exits, with its last stderr line', () => {
    const { process, posted, ended, log } = setup();
    process.emitStdout(new Uint8Array(BACKEND_PREAMBLE));
    process.emitStderr('open FST in 12 ms\nfatal: out of memory\n');
    process.emitExit({ kind: 'exit', code: 3 });
    expect(ended).toEqual([{ kind: 'exit', code: 3 }]);
    expect(posted.at(-1)).toEqual({
      type: 'crux.backend',
      protocol: 1,
      ended: true,
      detail: 'the backend exited with code 3: fatal: out of memory',
    });
    expect(log).toContain('   backend: open FST in 12 ms');
  });

  it('says an exit before any preamble was a banner when there was text', () => {
    const { process, posted } = setup();
    process.emitStdout(new TextEncoder().encode('bash: wavecrux: command not found'));
    process.emitExit({ kind: 'exit', code: 127 });
    expect(endedDetail(posted)).toContain('command not found');
  });

  it('reports a signal as the signal, and words it only for the log and the viewer', () => {
    const { process, posted, ended, log } = setup();
    process.emitStdout(new Uint8Array(BACKEND_PREAMBLE));
    process.emitExit({ kind: 'signal', signal: 'SIGSEGV' });
    expect(ended).toEqual([{ kind: 'signal', signal: 'SIGSEGV' }]);
    expect(endedDetail(posted)).toBe('the backend stopped (SIGSEGV)');
    expect(log).toContain('   backend: ended (the backend stopped (SIGSEGV))');
  });

  it('hands onEnded data only: no English sentence, no stderr, no framer text', () => {
    // The notification is built from whole localized sentences in the
    // extension; any text here would land untranslated inside one.
    const crash = setup();
    crash.process.emitStdout(new Uint8Array(BACKEND_PREAMBLE));
    crash.process.emitStderr('fatal: out of memory\n');
    crash.process.emitExit({ kind: 'exit', code: 3 });
    const framing = setup();
    framing.process.emitStdout(new Uint8Array([...BACKEND_PREAMBLE, 0x01, 0x00, 0x00, 0x01]));
    const banner = setup();
    banner.process.emitStdout(new TextEncoder().encode('Welcome\n'));
    banner.process.emitExit({ kind: 'exit', code: 0 });
    const never = setup();
    never.process.emitExit({ kind: 'error', message: 'spawn EACCES' });
    const reasons = [...crash.ended, ...framing.ended, ...banner.ended, ...never.ended];
    expect(reasons).toEqual([{ kind: 'exit', code: 3 }, { kind: 'protocol' }, { kind: 'protocol' }, { kind: 'start' }]);
    for (const reason of reasons) {
      for (const value of Object.values(reason)) {
        expect(typeof value === 'number' || /^[a-z]+$|^SIG[A-Z0-9]+$/.test(String(value))).toBe(true);
      }
    }
  });

  it('answers every frame after the end with the end again, so a late client still fails', () => {
    // The first `ended` can reach the webview before its client subscribes
    // and be dropped there; the client's `hello` must not wait for good.
    const { process, relay, posted } = setup();
    process.emitExit({ kind: 'error', message: 'spawn ENOENT' });
    const first = { type: 'crux.backend', protocol: 1, ended: true, detail: 'the backend did not start: spawn ENOENT' };
    expect(posted).toEqual([first]);
    expect(relay.acceptFromWebview(fromWebview(payload({ id: 1, op: 'hello', protocol: 1 })))).toBe(true);
    expect(relay.acceptFromWebview(fromWebview(payload({ id: 2, op: 'ping' })))).toBe(true);
    expect(posted).toEqual([first, first, first]);
    expect(process.written).toHaveLength(0);
    // The viewer's own close is not answered.
    relay.acceptFromWebview({ type: BACKEND_FRAME_TYPE, close: true });
    expect(posted).toHaveLength(3);
  });
});

describe('ready', () => {
  it('resolves when the preamble arrives, whatever happens after', async () => {
    const { process, relay } = setup();
    process.emitStdout(new Uint8Array(BACKEND_PREAMBLE.slice(0, 3)));
    process.emitStdout(new Uint8Array(BACKEND_PREAMBLE.slice(3)));
    process.emitExit({ kind: 'exit', code: 3 });
    await expect(relay.ready).resolves.toBeUndefined();
  });

  it('rejects with the reason when the process exits before the preamble', async () => {
    const { process, relay } = setup();
    process.emitStderr('error while loading shared libraries: libstdc++.so.6\n');
    process.emitExit({ kind: 'exit', code: 127 });
    await expect(relay.ready).rejects.toThrow(
      'the backend exited with code 127: error while loading shared libraries: libstdc++.so.6',
    );
  });

  it('rejects on text before the preamble, and on another protocol major', async () => {
    const banner = setup();
    banner.process.emitStdout(new Uint8Array([...new TextEncoder().encode('Welcome\n'), ...BACKEND_PREAMBLE]));
    await expect(banner.relay.ready).rejects.toThrow('Welcome');
    const major = setup();
    major.process.emitStdout(new Uint8Array([0x57, 0x43, 0x58, 0x42, 0x00, 0x02, 0x0d, 0x0a]));
    await expect(major.relay.ready).rejects.toThrow('protocol 2');
  });

  it('rejects, and stops the process, when no preamble comes in time', async () => {
    const process = new FakeProcess();
    const relay = new BackendRelay({
      process,
      allowedPath: ALLOWED,
      post: () => true,
      log: () => undefined,
      startTimeoutMs: 5,
    });
    await expect(relay.ready).rejects.toThrow('did not start within');
    expect(process.killed).toBe(1);
    expect(relay.isEnded).toBe(true);
  });

  it('rejects when the relay is disposed before the process started', async () => {
    const { relay } = setup();
    relay.dispose();
    await expect(relay.ready).rejects.toThrow('stopped before it started');
  });
});

describe('dispose', () => {
  it('stops the process and posts nothing afterwards', () => {
    const { process, relay, posted, ended } = setup();
    process.emitStdout(new Uint8Array(BACKEND_PREAMBLE));
    relay.dispose();
    expect(process.killed).toBe(1);
    process.emitStdout(prefixed(payload({ id: 1, ok: true })));
    process.emitExit({ kind: 'signal', signal: 'SIGTERM' });
    relay.acceptFromWebview(fromWebview(payload({ id: 2, op: 'ping' })));
    expect(posted).toEqual([]);
    expect(ended).toEqual([]);
    expect(relay.isEnded).toBe(true);
  });
});
