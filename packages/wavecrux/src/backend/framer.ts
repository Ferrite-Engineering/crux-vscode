/**
 * The remote backend protocol's framing, as far as the relay needs it.
 *
 * WaveCrux's `wavecrux serve --stdio` speaks the remote backend protocol on
 * its stdio (the open core's `spec/remote-backend/protocol.md`, §2): an 8-byte
 * preamble, then frames of `u32 N` (little-endian) followed by `N` bytes, each
 * a `u32 H` header length, `H` bytes of UTF-8 JSON and a binary body. The
 * webview's client speaks the same frames over `postMessage`, one frame per
 * message and no length prefix (§2.2, "On a message channel"); this module is
 * the host's half of that: check the preamble, split stdout into frame
 * payloads, prefix payloads going the other way, and read a payload's header
 * so the relay can refuse what it must. It parses nothing else.
 *
 * No `vscode` import, so every byte rule here is testable without an
 * extension host.
 */

/** `WCXB`, NUL, protocol major 1, CR LF. */
export const BACKEND_PREAMBLE: readonly number[] = [0x57, 0x43, 0x58, 0x42, 0x00, 0x01, 0x0d, 0x0a];

/** The protocol major this relay was written against. */
export const BACKEND_PROTOCOL_MAJOR = 1;

/** The largest frame either end sends or accepts, length prefix excluded. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** How much text before the preamble is kept to quote. */
export const MAX_BANNER_BYTES = 4096;

/** The process printed something other than the preamble first. */
export class BackendBannerError extends Error {
  constructor(readonly banner: string) {
    super(`The backend printed text before it started: ${banner}`);
    this.name = 'BackendBannerError';
  }
}

/** The process speaks another protocol major. */
export class BackendVersionError extends Error {
  constructor(readonly serverMajor: number) {
    super(`The backend speaks protocol ${serverMajor}; this extension speaks ${BACKEND_PROTOCOL_MAJOR}`);
    this.name = 'BackendVersionError';
  }
}

/** A frame longer than [MAX_FRAME_BYTES], or otherwise not a frame. */
export class BackendFramingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackendFramingError';
  }
}

/**
 * Reads the process's stdout: the preamble first, then frame payloads.
 *
 * Feed it chunks as they arrive; each call returns the payloads that chunk
 * completed. Throws [BackendBannerError] or [BackendVersionError] when the
 * output does not start with the preamble (once it is sure), and
 * [BackendFramingError] on a length over the limit. After a throw the reader
 * is finished; the relay stops the process.
 */
export class BackendStdoutReader {
  private preambleSeen = false;
  private buffer: Uint8Array = new Uint8Array(0);

  /** True once the preamble has been read: the process speaks the protocol. */
  get started(): boolean {
    return this.preambleSeen;
  }

  push(chunk: Uint8Array): Uint8Array[] {
    this.buffer = concat(this.buffer, chunk);
    if (!this.preambleSeen) {
      if (!this.checkPreamble()) return [];
    }
    const out: Uint8Array[] = [];
    let at = 0;
    while (this.buffer.length - at >= 4) {
      const n = readU32(this.buffer, at);
      if (n > MAX_FRAME_BYTES) {
        throw new BackendFramingError(`A frame of ${n} bytes is over the ${MAX_FRAME_BYTES}-byte limit`);
      }
      if (this.buffer.length - at - 4 < n) break;
      out.push(this.buffer.slice(at + 4, at + 4 + n));
      at += 4 + n;
    }
    this.buffer = at === 0 ? this.buffer : this.buffer.slice(at);
    return out;
  }

  /** The output ended: text that never became the preamble is a banner. */
  end(): void {
    if (!this.preambleSeen && this.buffer.length > 0) {
      throw new BackendBannerError(bannerText(this.buffer));
    }
  }

  /** True once the preamble is consumed; false while it may still arrive. */
  private checkPreamble(): boolean {
    const b = this.buffer;
    const n = Math.min(b.length, BACKEND_PREAMBLE.length);
    for (let i = 0; i < n; i += 1) {
      if (b[i] === BACKEND_PREAMBLE[i]) continue;
      if (i === 5 && b.length >= BACKEND_PREAMBLE.length && isPreambleExceptMajor(b)) {
        throw new BackendVersionError(b[5] ?? 0);
      }
      const at = preambleIndex(b);
      if (at > 0) throw new BackendBannerError(bannerText(b.subarray(0, at)));
      if (b.length >= MAX_BANNER_BYTES) throw new BackendBannerError(bannerText(b));
      return false;
    }
    if (b.length < BACKEND_PREAMBLE.length) return false;
    this.preambleSeen = true;
    this.buffer = b.slice(BACKEND_PREAMBLE.length);
    return true;
  }
}

/** `u32 N` then [payload]: what goes to the process's stdin. */
export function lengthPrefixed(payload: Uint8Array): Uint8Array {
  if (payload.length > MAX_FRAME_BYTES) {
    throw new BackendFramingError(`A frame of ${payload.length} bytes is over the limit`);
  }
  const out = new Uint8Array(4 + payload.length);
  new DataView(out.buffer).setUint32(0, payload.length, true);
  out.set(payload, 4);
  return out;
}

/**
 * The JSON header of a frame payload, or `undefined` when [payload] is not a
 * frame: shorter than its header length, a header that is not UTF-8 JSON, or
 * JSON that is not an object.
 */
export function frameHeader(payload: Uint8Array): Record<string, unknown> | undefined {
  if (payload.length < 4) return undefined;
  const h = readU32(payload, 0);
  if (4 + h > payload.length) return undefined;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(4, 4 + h));
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** A header-only frame payload: how the relay answers a request it refuses. */
export function headerOnlyPayload(header: Record<string, unknown>): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + json.length);
  new DataView(out.buffer).setUint32(0, json.length, true);
  out.set(json, 4);
  return out;
}

function readU32(bytes: Uint8Array, at: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0, true);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b.slice();
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function isPreambleExceptMajor(b: Uint8Array): boolean {
  return (
    b[0] === 0x57 && b[1] === 0x43 && b[2] === 0x58 && b[3] === 0x42 && b[4] === 0x00 && b[6] === 0x0d && b[7] === 0x0a
  );
}

/**
 * Where the preamble starts after a banner, or -1. A banner followed by the
 * preamble is quoted at once, without the preamble: the process started after it.
 */
function preambleIndex(b: Uint8Array): number {
  outer: for (let i = 1; i + BACKEND_PREAMBLE.length <= b.length; i += 1) {
    for (let j = 0; j < BACKEND_PREAMBLE.length; j += 1) {
      if (b[i + j] !== BACKEND_PREAMBLE[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function bannerText(b: Uint8Array): string {
  const kept = b.length > MAX_BANNER_BYTES ? b.subarray(0, MAX_BANNER_BYTES) : b;
  return new TextDecoder('utf-8').decode(kept).trimEnd();
}
