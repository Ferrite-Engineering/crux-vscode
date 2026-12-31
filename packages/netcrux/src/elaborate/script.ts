/**
 * The argument lists the preview runs Yosys and GHDL with.
 *
 * The request is NetCrux's (`elaboration_request.dart` and crux_yosys's
 * `YosysRunner`), so a design elaborates to the same netlist here as in the
 * desktop app:
 *
 * - `read_verilog` for Verilog sources and `read_verilog -sv` for
 *   SystemVerilog ones, each with every `-I <dir>` and `-D <NAME[=VALUE]>`;
 *   or, when the built-in reader stops at a SystemVerilog construct it lacks,
 *   one `read_slang -f <command file>` for all of them;
 * - VHDL lowered beforehand by a standalone `ghdl --synth --out=verilog
 *   <files> -e [<top>]` (never the GHDL plugin), its output read with the
 *   Verilog sources;
 * - `hierarchy -check -top <top>`, or `-auto-top`; `proc`; `write_json`.
 *
 * Every program is started with an argument array and no shell, so nothing in
 * a path is ever interpreted by one. The Yosys script itself is one argument
 * Yosys splits at `;`, and it quotes file names, so a path or define holding a
 * double quote, a semicolon or a line break is refused before anything runs,
 * and a define holding white space too (Yosys takes those bare). An include
 * folder holding white space is refused here too; `elaborate.ts` reaches it
 * through a temporary link before building the script. [ScriptError] carries
 * what was refused.
 */
import type { SourceLanguage } from './design-kind';

/** A request Yosys cannot be given. */
export class ScriptError extends Error {
  constructor(
    readonly what: 'path' | 'define' | 'include' | 'include-link' | 'top',
    readonly value: string,
  ) {
    super(`${what}: ${value}`);
    this.name = 'ScriptError';
  }
}

/** The Yosys frontend reading the Verilog and SystemVerilog sources. */
export type YosysFrontend = 'verilog' | 'slang';

/** One source to read. */
export interface ScriptSource {
  readonly path: string;
  readonly language: SourceLanguage;
}

/** What one Yosys run elaborates. */
export interface YosysScriptRequest {
  /** Verilog and SystemVerilog sources, in order. VHDL sources are not read here: see [loweredVerilog]. */
  readonly sources: readonly ScriptSource[];
  /** GHDL's output for the design's VHDL sources, read last as Verilog. */
  readonly loweredVerilog: string | undefined;
  readonly defines: ReadonlyMap<string, string>;
  readonly includeDirs: readonly string[];
  /** `-top`; undefined for `-auto-top`. */
  readonly top: string | undefined;
  readonly frontend: YosysFrontend;
  /** The `read_slang -f` command file, for the slang frontend. */
  readonly slangCommandFile: string | undefined;
  /** Where `write_json` writes. */
  readonly jsonPath: string;
  /** Where Yosys writes its log (`-l`): the roots `-auto-top` considered are read from it. */
  readonly logPath: string;
}

const FORBIDDEN = /["\n\r;]/;
const WHITESPACE = /\s/;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$.]*$/;

function quoted(fsPath: string): string {
  if (FORBIDDEN.test(fsPath)) throw new ScriptError('path', fsPath);
  return `"${fsPath}"`;
}

function bare(value: string, what: 'define' | 'include'): string {
  if (FORBIDDEN.test(value) || WHITESPACE.test(value)) throw new ScriptError(what, value);
  return value;
}

/** A module or entity name, emitted bare. */
export function checkedTop(top: string): string {
  if (!IDENTIFIER.test(top)) throw new ScriptError('top', top);
  return top;
}

/** `NAME` for an empty value, else `NAME=VALUE`. */
function defineText(name: string, value: string): string {
  return value.length === 0 ? name : `${name}=${value}`;
}

function readVerilog(paths: readonly string[], systemVerilog: boolean, request: YosysScriptRequest): string {
  const parts = ['read_verilog'];
  if (systemVerilog) parts.push('-sv');
  for (const dir of request.includeDirs) parts.push(`-I ${bare(dir, 'include')}`);
  for (const [name, value] of request.defines) parts.push(`-D ${bare(defineText(name, value), 'define')}`);
  for (const fsPath of paths) parts.push(quoted(fsPath));
  return parts.join(' ');
}

/** The script passed to `yosys -p`. Throws [ScriptError]. */
export function buildYosysScript(request: YosysScriptRequest): string {
  const statements: string[] = [];
  const verilog = request.sources.filter((s) => s.language === 'verilog').map((s) => s.path);
  const systemVerilog = request.sources.filter((s) => s.language === 'systemverilog').map((s) => s.path);
  if (request.loweredVerilog !== undefined) verilog.push(request.loweredVerilog);
  if (request.frontend === 'slang') {
    const commandFile = request.slangCommandFile;
    if (commandFile === undefined || FORBIDDEN.test(commandFile) || WHITESPACE.test(commandFile)) {
      throw new ScriptError('path', commandFile ?? '');
    }
    statements.push(`read_slang -f ${commandFile}`);
  } else {
    if (verilog.length > 0) statements.push(readVerilog(verilog, false, request));
    if (systemVerilog.length > 0) statements.push(readVerilog(systemVerilog, true, request));
  }
  statements.push(
    request.top === undefined ? 'hierarchy -check -auto-top' : `hierarchy -check -top ${checkedTop(request.top)}`,
  );
  statements.push('proc');
  statements.push(`write_json ${quoted(request.jsonPath)}`);
  return statements.join('; ');
}

/** The full `yosys` argument list: quiet (warnings and errors on stderr), a log file, the script. */
export function buildYosysArguments(request: YosysScriptRequest): string[] {
  return ['-q', '-l', request.logPath, '-p', buildYosysScript(request)];
}

/**
 * The `read_slang -f` command file: `--single-unit` (macros cross files, as in
 * one `read_verilog`), `--top` when known, `-I "<dir>"`, `-D <define>`, then
 * every Verilog and SystemVerilog source and the lowered VHDL, quoted.
 */
export function buildSlangCommandFile(request: Omit<YosysScriptRequest, 'frontend' | 'slangCommandFile'>): string {
  const lines = ['--single-unit'];
  if (request.top !== undefined) lines.push(`--top ${checkedTop(request.top)}`);
  for (const dir of request.includeDirs) lines.push(`-I ${quoted(dir)}`);
  for (const [name, value] of request.defines) lines.push(`-D ${bare(defineText(name, value), 'define')}`);
  for (const source of request.sources) {
    if (source.language !== 'vhdl') lines.push(quoted(source.path));
  }
  if (request.loweredVerilog !== undefined) lines.push(quoted(request.loweredVerilog));
  lines.push('');
  return lines.join('\n');
}

/** `yosys -Q -T -p "help read_slang"`: whether this Yosys has yosys-slang. */
export const SLANG_PROBE_ARGUMENTS: readonly string[] = ['-Q', '-T', '-p', 'help read_slang'];

/** Whether the slang probe's output says the frontend is there (its usage line, and no "No such command"). */
export function slangProbeSucceeded(exitCode: number | null, output: string): boolean {
  return exitCode === 0 && output.includes('read_slang [') && !output.includes('No such command');
}

/**
 * The `ghdl` arguments lowering [vhdlFiles] to Verilog on stdout:
 * `--synth --out=verilog <files> -e [<top>]`. With no [top], GHDL picks the
 * root entity itself, and says `no top unit found` when there are several.
 */
export function buildGhdlArguments(vhdlFiles: readonly string[], top: string | undefined): string[] {
  const args = ['--synth', '--out=verilog', ...vhdlFiles, '-e'];
  if (top !== undefined) args.push(checkedTop(top));
  return args;
}
