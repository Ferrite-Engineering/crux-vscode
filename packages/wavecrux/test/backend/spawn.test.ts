import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findBackend, startBackend, BACKEND_ARGUMENTS } from '../../src/backend/spawn';
import { BackendRelay, type BackendEndReason, type BackendMessage } from '../../src/backend/relay';

// A stand-in for `wavecrux serve --stdio`: writes the preamble, then answers
// each frame with `{id, ok: true, op, argv}` and exits at the end of its
// input. Written with mode 0644 so the test also covers the executable bit
// being restored.
const FAKE_BACKEND = `#!/usr/bin/env node
process.stdout.write(Buffer.from([0x57, 0x43, 0x58, 0x42, 0x00, 0x01, 0x0d, 0x0a]));
let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const n = buf.readUInt32LE(0);
    if (buf.length < 4 + n) break;
    const frame = buf.subarray(4, 4 + n);
    buf = buf.subarray(4 + n);
    const h = frame.readUInt32LE(0);
    const req = JSON.parse(frame.subarray(4, 4 + h).toString('utf8'));
    if (req.op === 'crash') { process.stderr.write('fatal: asked to crash\\n'); process.exit(3); }
    const json = Buffer.from(JSON.stringify({ id: req.id, ok: true, op: req.op, argv: process.argv.slice(2) }));
    const reply = Buffer.alloc(8 + json.length);
    reply.writeUInt32LE(4 + json.length, 0);
    reply.writeUInt32LE(json.length, 4);
    json.copy(reply, 8);
    process.stdout.write(reply);
  }
});
process.stdin.on('end', () => process.exit(0));
`;

const made: string[] = [];

function stageFake(): { extensionPath: string; executable: string } {
  const extensionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wavecrux-backend-'));
  made.push(extensionPath);
  const executable = path.join(extensionPath, 'bin', 'linux-x64', 'bin', 'wavecrux');
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, FAKE_BACKEND, { mode: 0o644 });
  return { extensionPath, executable };
}

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function payload(header: Record<string, unknown>): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + json.length);
  new DataView(out.buffer).setUint32(0, json.length, true);
  out.set(json, 4);
  return out;
}

function headerOf(p: Uint8Array): Record<string, unknown> {
  const h = new DataView(p.buffer, p.byteOffset).getUint32(0, true);
  return JSON.parse(new TextDecoder().decode(p.subarray(4, 4 + h))) as Record<string, unknown>;
}

function until(check: () => boolean, ms = 5000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = (): void => {
      if (check()) return resolve();
      if (Date.now() - started > ms) return reject(new Error('timed out'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

describe('findBackend', () => {
  it('finds the bundle on linux-x64 when the package carries it', () => {
    const { extensionPath, executable } = stageFake();
    expect(findBackend(extensionPath, { platform: 'linux', arch: 'x64' })).toEqual({ available: true, executable });
  });

  it('is not packaged in the universal package', () => {
    const extensionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wavecrux-universal-'));
    made.push(extensionPath);
    expect(findBackend(extensionPath, { platform: 'linux', arch: 'x64' })).toEqual({
      available: false,
      reason: 'not_packaged',
    });
  });

  it('is never used off linux-x64, whatever is on disk', () => {
    const { extensionPath } = stageFake();
    for (const [platform, arch] of [
      ['darwin', 'arm64'],
      ['darwin', 'x64'],
      ['win32', 'x64'],
      ['linux', 'arm64'],
    ] as const) {
      expect(findBackend(extensionPath, { platform, arch })).toEqual({ available: false, reason: 'platform' });
    }
  });
});

describe('startBackend with a fake backend', () => {
  it('starts `serve --stdio`, restores the executable bit, and relays both ways', async () => {
    const { executable } = stageFake();
    const posted: BackendMessage[] = [];
    const relay = new BackendRelay({
      process: startBackend(executable),
      allowedPath: '/data/dump.fst',
      post: (m) => {
        posted.push(m);
        return true;
      },
      log: () => undefined,
    });
    expect(fs.statSync(executable).mode & 0o111).not.toBe(0);
    relay.acceptFromWebview({ type: 'crux.backend', frame: payload({ id: 1, op: 'hello' }) });
    relay.acceptFromWebview({ type: 'crux.backend', frame: payload({ id: 2, op: 'open', path: '/data/dump.fst' }) });
    await until(() => posted.length >= 2);
    const replies = posted.flatMap((m) => ('frame' in m ? [headerOf(m.frame)] : []));
    expect(replies).toEqual([
      { id: 1, ok: true, op: 'hello', argv: [...BACKEND_ARGUMENTS] },
      { id: 2, ok: true, op: 'open', argv: [...BACKEND_ARGUMENTS] },
    ]);
    relay.dispose();
  });

  it('reports a crash to the webview with the last stderr line', async () => {
    const { executable } = stageFake();
    const posted: BackendMessage[] = [];
    const ended: BackendEndReason[] = [];
    const relay = new BackendRelay({
      process: startBackend(executable),
      allowedPath: '/data/dump.fst',
      post: (m) => {
        posted.push(m);
        return true;
      },
      log: () => undefined,
      onEnded: (reason) => ended.push(reason),
    });
    relay.acceptFromWebview({ type: 'crux.backend', frame: payload({ id: 1, op: 'crash' }) });
    await until(() => ended.length === 1);
    expect(ended).toEqual([{ kind: 'exit', code: 3 }]);
    expect(posted.at(-1)).toMatchObject({
      ended: true,
      detail: 'the backend exited with code 3: fatal: asked to crash',
    });
  });

  it('reports a backend that cannot start', async () => {
    const ended: BackendEndReason[] = [];
    const posted: BackendMessage[] = [];
    const relay = new BackendRelay({
      process: startBackend(path.join(os.tmpdir(), 'no-such-dir-wavecrux', 'wavecrux')),
      allowedPath: '/data/dump.fst',
      post: (m) => {
        posted.push(m);
        return true;
      },
      log: () => undefined,
      onEnded: (reason) => ended.push(reason),
    });
    await until(() => ended.length === 1);
    expect(ended).toEqual([{ kind: 'start' }]);
    const last = posted.at(-1);
    expect(last !== undefined && 'detail' in last ? last.detail : undefined).toContain('did not start');
    expect(relay.isEnded).toBe(true);
  });
});
