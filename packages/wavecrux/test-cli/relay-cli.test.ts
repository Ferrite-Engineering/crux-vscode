/**
 * The relay against a real `wavecrux serve --stdio`: the process is started
 * by `startBackend` and every frame goes through `BackendRelay`, as in an
 * editor tab.
 *
 * Not part of the package's `test` script: it needs a built CLI and a WaveCrux
 * checkout, so it has its own config and CI job, and it fails rather than
 * skips without them.
 *
 *   CRUX_WAVECRUX_CLI=<bundle>/bin/wavecrux CRUX_WAVECRUX_REPO=<checkout> \
 *     pnpm --filter wavecrux exec vitest run --config vitest.cli.config.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { frameHeader, headerOnlyPayload } from '../src/backend/framer';
import { BACKEND_FRAME_TYPE, BackendRelay, type BackendMessage } from '../src/backend/relay';
import { startBackend } from '../src/backend/spawn';

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set; see the top of this file`);
  return path.resolve(value);
}

type Reply = Record<string, unknown>;

describe('the relay and a real wavecrux serve --stdio', () => {
  let scratch: string;
  let given: string;
  let foreign: string;
  let relay: BackendRelay;
  const waiting = new Map<number, (reply: Reply) => void>();
  const ended: string[] = [];
  const log: string[] = [];
  let nextId = 1;

  const request = (op: string, fields: Record<string, unknown> = {}): Promise<Reply> => {
    const id = nextId++;
    const reply = new Promise<Reply>((resolve) => waiting.set(id, resolve));
    relay.acceptFromWebview({
      type: BACKEND_FRAME_TYPE,
      protocol: 1,
      frame: headerOnlyPayload({ id, op, ...fields }),
    });
    return reply;
  };

  const post = (message: BackendMessage): boolean => {
    if ('ended' in message) {
      ended.push(message.detail);
      return true;
    }
    const header = frameHeader(message.frame);
    const id = header?.['id'];
    if (header !== undefined && typeof id === 'number') waiting.get(id)?.(header);
    return true;
  };

  beforeAll(async () => {
    const executable = required('CRUX_WAVECRUX_CLI');
    const fixture = path.join(required('CRUX_WAVECRUX_REPO'), 'spec', 'fixtures', 'handshake.vcd');
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wavecrux-relay-cli-'));
    // Two real, readable dumps: only the relay stands between the webview and
    // the second one.
    given = path.join(scratch, 'given.vcd');
    foreign = path.join(scratch, 'foreign.vcd');
    fs.copyFileSync(fixture, given);
    fs.copyFileSync(fixture, foreign);
    relay = new BackendRelay({
      process: startBackend(executable),
      allowedPath: given,
      post,
      log: (line) => log.push(line),
    });
    await relay.ready;
  }, 30_000);

  afterAll(() => {
    relay?.dispose();
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  // One session, in order, as a viewer tab runs it.
  it('serves hello, open, ping and close, and refuses a foreign open and list', async () => {
    const hello = await request('hello', { protocol: 1, minor: 1, product: 'relay-cli-test', caps: [], z: ['none'] });
    expect(hello).toMatchObject({ ok: true, protocol: 1, z: 'none' });
    expect(hello['caps']).toEqual(expect.arrayContaining(['open', 'close', 'ping', 'list']));

    // Read off the fixture's text: a 1 ns timescale, last change at #40, the
    // scopes top and top.u_sink, and six variables.
    const opened = await request('open', { path: given });
    expect(opened).toMatchObject({
      ok: true,
      timescale: { factor: 1, unit: 'nanoSeconds' },
      start: 0,
      end: 40,
      scopes: 2,
      vars: 6,
    });

    expect(await request('open', { path: foreign })).toMatchObject({
      ok: false,
      error: { code: 'bad_request', message: 'This editor opens only the file it was given.' },
    });
    expect(await request('list', { dir: scratch })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
    // The server holds the one file: the refused open never reached it.
    expect(await request('status')).toMatchObject({ ok: true, files: 1 });

    expect(await request('ping')).toMatchObject({ ok: true, pong: true });

    expect(await request('close', { file: opened['file'] })).toMatchObject({ ok: true });
    expect(await request('status')).toMatchObject({ ok: true, files: 0 });

    expect(ended, log.join('\n')).toEqual([]);
    relay.acceptFromWebview({ type: BACKEND_FRAME_TYPE, protocol: 1, close: true });
    expect(relay.isEnded).toBe(true);
  }, 30_000);
});
