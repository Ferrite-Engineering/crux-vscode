/**
 * The hierarchy of a VCD dump, read from its header.
 *
 * The extension host never parses a waveform: the app does, inside the
 * webview, and the bridge has no question that returns its hierarchy. A VCD,
 * though, states its hierarchy in plain text before the first value change, so
 * the host can read that header from the open descriptor without holding the
 * file. FST, GHW and LXT headers are compressed binary and are not read here;
 * for those no name is a hit (see `terminal-links.ts`).
 *
 * No `vscode` import: tests drive it with in-memory bytes.
 */
import type { HierarchyEntry, HierarchyLookup } from './sim-text';

/** The most names kept. Past it the index is dropped rather than half used. */
export const MAX_HIERARCHY_NAMES = 2_000_000;

/** The most header bytes read before giving up on finding `$enddefinitions`. */
export const MAX_HEADER_BYTES = 64 * 1024 * 1024;

const CHUNK_BYTES = 1024 * 1024;

/** What [readVcdHierarchy] needs of a byte source. */
export interface HeaderByteSource {
  readonly totalBytes: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

/** The names of a hierarchy, in a map. */
class MapHierarchy implements HierarchyLookup {
  constructor(private readonly names: ReadonlyMap<string, HierarchyEntry>) {}

  entry(path: string): HierarchyEntry | undefined {
    return this.names.get(path);
  }
}

/**
 * Builds the hierarchy from header text pushed in pieces.
 *
 * Tokens are white-space separated. `$scope <type> <name> $end` opens a scope,
 * `$upscope $end` closes one, `$var <type> <size> <id> <name> [range] $end`
 * declares a variable, and every other `$keyword … $end` (date, version,
 * timescale, comment) is skipped whole, so a `$scope` inside a comment is
 * not a scope.
 */
export class VcdHierarchyBuilder {
  /**
   * The most names this builder keeps before it drops the index: the
   * [MAX_HIERARCHY_NAMES] default, or a smaller bound a test can reach
   * without pushing two million declarations.
   */
  readonly maxNames: number;

  constructor(options: { readonly maxNames?: number } = {}) {
    this.maxNames = options.maxNames ?? MAX_HIERARCHY_NAMES;
  }

  private readonly names = new Map<string, HierarchyEntry>();
  private readonly stack: string[] = [];
  private pending = '';
  private tokens: string[] = [];
  private skipping = false;
  private done = false;
  private overflow = false;

  /** Whether `$enddefinitions` was reached. */
  get complete(): boolean {
    return this.done;
  }

  /** Whether more text is of no use: the header ended or the index overflowed. */
  get finished(): boolean {
    return this.done || this.overflow;
  }

  push(text: string): void {
    if (this.finished) return;
    const combined = this.pending + text;
    const lastBreak = Math.max(combined.lastIndexOf(' '), combined.lastIndexOf('\n'), combined.lastIndexOf('\t'), combined.lastIndexOf('\r'));
    if (lastBreak < 0) {
      this.pending = combined;
      return;
    }
    this.pending = combined.slice(lastBreak + 1);
    for (const token of combined.slice(0, lastBreak + 1).split(/\s+/u)) {
      if (token.length > 0) this.token(token);
      if (this.finished) return;
    }
  }

  /** The hierarchy, or `undefined` when the header was never completed or held too many names. */
  finish(): HierarchyLookup | undefined {
    if (!this.finished && this.pending.length > 0) this.token(this.pending);
    this.pending = '';
    return this.done && !this.overflow ? new MapHierarchy(this.names) : undefined;
  }

  private token(token: string): void {
    if (this.skipping) {
      if (token === '$end') this.skipping = false;
      return;
    }
    if (this.tokens.length === 0) {
      if (token === '$enddefinitions') {
        this.done = true;
      } else if (token === '$scope' || token === '$var' || token === '$upscope') {
        this.tokens.push(token);
      } else if (token.startsWith('$')) {
        this.skipping = true;
      }
      return;
    }
    if (token !== '$end') {
      this.tokens.push(token);
      return;
    }
    const [keyword, ...rest] = this.tokens;
    this.tokens = [];
    if (keyword === '$scope') {
      const name = rest[1];
      if (name !== undefined) {
        this.stack.push(name);
        this.add(this.stack.join('.'), 'scope');
      }
    } else if (keyword === '$upscope') {
      this.stack.pop();
    } else if (keyword === '$var') {
      const name = rest[3];
      if (name !== undefined) this.add([...this.stack, name].join('.'), 'variable');
    }
  }

  private add(path: string, entry: HierarchyEntry): void {
    // A name that is both a scope and a variable (a VHDL record, a Verilog
    // alias) stays the variable: it is what a signal click can add.
    if (this.names.get(path) === 'variable' && entry === 'scope') return;
    this.names.set(path, entry);
    if (this.names.size > this.maxNames) this.overflow = true;
  }
}

/**
 * Reads the hierarchy of the VCD in [source], or `undefined` when the header
 * does not end within [maxBytes] or names more than [MAX_HIERARCHY_NAMES].
 * Never rejects.
 */
export async function readVcdHierarchy(
  source: HeaderByteSource,
  maxBytes: number = MAX_HEADER_BYTES,
): Promise<HierarchyLookup | undefined> {
  const builder = new VcdHierarchyBuilder();
  const decoder = new TextDecoder('utf-8');
  const limit = Math.min(source.totalBytes, maxBytes);
  try {
    for (let offset = 0; offset < limit && !builder.finished; offset += CHUNK_BYTES) {
      const bytes = await source.read(offset, Math.min(CHUNK_BYTES, limit - offset));
      if (bytes.byteLength === 0) break;
      builder.push(decoder.decode(bytes, { stream: true }));
    }
    return builder.finish();
  } catch {
    return undefined;
  }
}
