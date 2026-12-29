/**
 * Whether a failed `read_verilog -sv` stopped at a SystemVerilog construct
 * Yosys's own reader lacks, which yosys-slang reads.
 *
 * A port of NetCrux's `lib/services/yosys/sv_frontend_gap.dart`: the first
 * `<file>:<line>: ERROR:` line decides. A non-constant static cast and a
 * package import are recognised from the message; a `return` statement only
 * from the source line, because Yosys reports it as a plain `unexpected
 * TOK_ID`. NetCrux reads the design again with `read_slang` in exactly these
 * cases, and so does the preview.
 */

/** A construct the built-in reader refuses although SystemVerilog allows it. */
export type SvFrontendGap = 'return-statement' | 'package-import' | 'non-constant-cast';

/** Reads line [line] (1-based) of [file], or `undefined`. */
export type SourceLineReader = (file: string, line: number) => Promise<string | undefined>;

const ERROR_LINE = /^(.+?):(\d+): ERROR: (.*)$/m;

/** The gap the first error in [stderr] comes from, or `undefined` when it is anything else. */
export async function svFrontendGapIn(
  stderr: string,
  readLine: SourceLineReader,
  resolveFile: (file: string) => string = (file) => file,
): Promise<SvFrontendGap | undefined> {
  const match = ERROR_LINE.exec(stderr);
  if (match === null) return undefined;
  const message = match[3] ?? '';
  if (message.startsWith('Static cast with non constant expression')) return 'non-constant-cast';
  if (message.includes('unexpected TOK_IMPORT')) return 'package-import';
  if (message.includes('unexpected TOK_ID')) {
    const source = await readLine(resolveFile(match[1] ?? ''), Number(match[2]));
    if (source !== undefined && /^\s*return\b/.test(source)) return 'return-statement';
  }
  return undefined;
}
