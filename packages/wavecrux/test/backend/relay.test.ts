import { describe, expect, it } from 'vitest';
import { BACKEND_FRAME_TYPE, BackendRelay, type BackendMessage, type BackendProcess } from '../../src/backend/relay';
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
  private exit: ((description: string) => void)[] = [];

  write(bytes: Uint8Array): void {
    this.written.push(bytes);
  }
  onStdout(listener: (chunk: Uint8Array) => void): void {
    this.stdout.push(listener);
  }
  onStderr(listener: (chunk: Uint8Array) => void): void {
    this.stderr.push(listener);
  }
  onExit(listener: (description: string) => void): void {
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
  emitExit(description: string): void {
    for (const l of this.exit) l(description);
  }
}

const ALLOWED = '/home/me/sim/big dump.fst';

function setup(): {
  process: FakeProcess;
  relay: BackendRelay;
  posted: BackendMessage[];
  ended: string[];
  log: string[];
} {
  const process = new FakeProcess();
  const posted: BackendMessage[] = [];
  const ended: string[] = [];
  const log: string[] = [];
  const relay = new BackendRelay({
    process,
    allowedPath: ALLOWED,
    post: (message) => {
      posted.push(message);
      return true;
    },
    log: (line) => log.push(line),
    onEnded: (detail) => ended.push(detail),
  });
  return { process, relay, posted, ended, log };
}

function fromWebview(frame: unknown): Record<string, unknown> {
  return { type: BACKEND_FRAME_TYPE, protocol: 1, frame };
}

function frames(posted: BackendMessage[]): Uint8Array[] {
  return posted.flatMap((m) => ('frame' in m ? [m.frame] : []));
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
    process.emitExit('the backend stopped (SIGTERM)');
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
    expect(ended).toHaveLength(1);
    expect(ended[0]).toContain('motd: maintenance tonight');
    expect(posted.at(-1)).toMatchObject({ type: 'crux.backend', ended: true });
  });

  it('ends on an oversized frame from the process', () => {
    const { process, ended } = setup();
    process.emitStdout(new Uint8Array([...BACKEND_PREAMBLE, 0x01, 0x00, 0x00, 0x01]));
    expect(ended).toHaveLength(1);
    expect(ended[0]).toContain('over the');
    expect(process.killed).toBe(1);
  });

  it('tells the webview when the process exits, with its last stderr line', () => {
    const { process, posted, ended, log } = setup();
    process.emitStdout(new Uint8Array(BACKEND_PREAMBLE));
    process.emitStderr('open FST in 12 ms\nfatal: out of memory\n');
    process.emitExit('the backend exited with code 3');
    expect(ended).toEqual(['the backend exited with code 3: fatal: out of memory']);
    expect(posted.at(-1)).toEqual({
      type: 'crux.backend',
      protocol: 1,
      ended: true,
      detail: 'the backend exited with code 3: fatal: out of memory',
    });
    expect(log).toContain('   backend: open FST in 12 ms');
  });

  it('says an exit before any preamble was a banner when there was text', () => {
    const { process, ended } = setup();
    process.emitStdout(new TextEncoder().encode('bash: wavecrux: command not found'));
    process.emitExit('the backend exited with code 127');
    expect(ended[0]).toContain('command not found');
  });
});

describe('dispose', () => {
  it('stops the process and posts nothing afterwards', () => {
    const { process, relay, posted, ended } = setup();
    process.emitStdout(new Uint8Array(BACKEND_PREAMBLE));
    relay.dispose();
    expect(process.killed).toBe(1);
    process.emitStdout(prefixed(payload({ id: 1, ok: true })));
    process.emitExit('the backend stopped (SIGTERM)');
    expect(posted).toEqual([]);
    expect(ended).toEqual([]);
    expect(relay.isEnded).toBe(true);
  });
});
