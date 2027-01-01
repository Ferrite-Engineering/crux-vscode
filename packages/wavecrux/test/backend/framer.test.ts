import { describe, expect, it } from 'vitest';
import {
  BACKEND_PREAMBLE,
  BackendBannerError,
  BackendFramingError,
  BackendStdoutReader,
  BackendVersionError,
  MAX_BANNER_BYTES,
  MAX_FRAME_BYTES,
  frameHeader,
  headerOnlyPayload,
  lengthPrefixed,
} from '../../src/backend/framer';

// Every expected byte below is written out by hand from the open core's
// spec/remote-backend/protocol.md §2 (preamble 57 43 58 42 00 01 0D 0A; frames
// `u32 N` LE, then `u32 H` LE, H bytes of JSON, the body), never produced by
// the code under test.

const PREAMBLE = [0x57, 0x43, 0x58, 0x42, 0x00, 0x01, 0x0d, 0x0a];

/** `{"id":1}` as a payload: H = 8, then the 8 JSON bytes. */
const ID1_PAYLOAD = [0x08, 0x00, 0x00, 0x00, 0x7b, 0x22, 0x69, 0x64, 0x22, 0x3a, 0x31, 0x7d];

/** The same payload with its `u32 N` = 12. */
const ID1_FRAME = [0x0c, 0x00, 0x00, 0x00, ...ID1_PAYLOAD];

describe('the preamble and the limits mirror the spec', () => {
  it('names the 8 preamble bytes and the 16 MiB frame limit', () => {
    expect([...BACKEND_PREAMBLE]).toEqual(PREAMBLE);
    expect(MAX_FRAME_BYTES).toBe(16_777_216);
    expect(MAX_BANNER_BYTES).toBe(4096);
  });
});

describe('BackendStdoutReader', () => {
  it('consumes the preamble, then splits a frame', () => {
    const reader = new BackendStdoutReader();
    const out = reader.push(new Uint8Array([...PREAMBLE, ...ID1_FRAME]));
    expect(out.map((p) => [...p])).toEqual([ID1_PAYLOAD]);
  });

  it('accepts the preamble and the frame one byte at a time', () => {
    const reader = new BackendStdoutReader();
    const out: number[][] = [];
    for (const b of [...PREAMBLE, ...ID1_FRAME, ...ID1_FRAME]) {
      out.push(...reader.push(new Uint8Array([b])).map((p) => [...p]));
    }
    expect(out).toEqual([ID1_PAYLOAD, ID1_PAYLOAD]);
  });

  it('splits two frames that arrive in one chunk, and keeps a partial third', () => {
    const reader = new BackendStdoutReader();
    reader.push(new Uint8Array(PREAMBLE));
    const out = reader.push(new Uint8Array([...ID1_FRAME, ...ID1_FRAME, 0x0c, 0x00]));
    expect(out).toHaveLength(2);
    expect(reader.push(new Uint8Array(ID1_FRAME.slice(2))).map((p) => [...p])).toEqual([ID1_PAYLOAD]);
  });

  it('refuses a length over 16 MiB', () => {
    const reader = new BackendStdoutReader();
    reader.push(new Uint8Array(PREAMBLE));
    // N = 0x01000001 = 16,777,217.
    expect(() => reader.push(new Uint8Array([0x01, 0x00, 0x00, 0x01]))).toThrow(BackendFramingError);
  });

  it('passes a length of exactly 16 MiB (it waits for the bytes)', () => {
    const reader = new BackendStdoutReader();
    reader.push(new Uint8Array(PREAMBLE));
    expect(reader.push(new Uint8Array([0x00, 0x00, 0x00, 0x01]))).toEqual([]);
  });

  it('quotes a login banner that precedes the preamble', () => {
    const reader = new BackendStdoutReader();
    const banner = new TextEncoder().encode('Welcome to the cluster\n');
    expect(() => reader.push(new Uint8Array([...banner, ...PREAMBLE]))).toThrow(
      new BackendBannerError('Welcome to the cluster'),
    );
  });

  it('quotes text that ends before any preamble', () => {
    const reader = new BackendStdoutReader();
    expect(reader.push(new TextEncoder().encode('wavecrux: not found\n'))).toEqual([]);
    expect(() => reader.end()).toThrow(BackendBannerError);
  });

  it('names both majors for another protocol major', () => {
    const reader = new BackendStdoutReader();
    const other = [...PREAMBLE];
    other[5] = 0x02;
    expect(() => reader.push(new Uint8Array(other))).toThrow(BackendVersionError);
    try {
      new BackendStdoutReader().push(new Uint8Array(other));
    } catch (error) {
      expect((error as Error).message).toContain('protocol 2');
      expect((error as Error).message).toContain('speaks 1');
    }
  });

  it('gives up on a banner at 4 KiB, quoting at most 4 KiB', () => {
    const reader = new BackendStdoutReader();
    const text = new Uint8Array(MAX_BANNER_BYTES + 10).fill(0x61);
    let thrown: unknown;
    try {
      reader.push(text);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BackendBannerError);
    expect((thrown as BackendBannerError).banner).toHaveLength(MAX_BANNER_BYTES);
  });

  it('ends quietly when the output ends after the preamble', () => {
    const reader = new BackendStdoutReader();
    reader.push(new Uint8Array(PREAMBLE));
    expect(() => reader.end()).not.toThrow();
  });
});

describe('lengthPrefixed', () => {
  it('adds u32 N little-endian', () => {
    expect([...lengthPrefixed(new Uint8Array(ID1_PAYLOAD))]).toEqual(ID1_FRAME);
  });

  it('refuses a payload over 16 MiB', () => {
    expect(() => lengthPrefixed(new Uint8Array(MAX_FRAME_BYTES + 1))).toThrow(BackendFramingError);
  });
});

describe('frameHeader', () => {
  it('reads the JSON header', () => {
    expect(frameHeader(new Uint8Array(ID1_PAYLOAD))).toEqual({ id: 1 });
  });

  it('reads the header and ignores the body', () => {
    expect(frameHeader(new Uint8Array([...ID1_PAYLOAD, 0xff, 0x00, 0x13]))).toEqual({ id: 1 });
  });

  it('refuses a payload shorter than its header length', () => {
    expect(frameHeader(new Uint8Array([0x09, 0x00, 0x00, 0x00, 0x7b]))).toBeUndefined();
    expect(frameHeader(new Uint8Array([0x01, 0x00]))).toBeUndefined();
  });

  it('refuses a header that is not a JSON object', () => {
    // H = 2, "[]".
    expect(frameHeader(new Uint8Array([0x02, 0x00, 0x00, 0x00, 0x5b, 0x5d]))).toBeUndefined();
    // H = 1, "{".
    expect(frameHeader(new Uint8Array([0x01, 0x00, 0x00, 0x00, 0x7b]))).toBeUndefined();
    // H = 1, a lone 0xff is not UTF-8.
    expect(frameHeader(new Uint8Array([0x01, 0x00, 0x00, 0x00, 0xff]))).toBeUndefined();
  });
});

describe('headerOnlyPayload', () => {
  it('is u32 H then the JSON, with no body', () => {
    expect([...headerOnlyPayload({ id: 1 })]).toEqual(ID1_PAYLOAD);
  });
});
