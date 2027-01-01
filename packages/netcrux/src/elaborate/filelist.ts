/**
 * Reading a Vivado-style `.f` filelist, as NetCrux reads one.
 *
 * A port of NetCrux's `lib/services/filelist/filelist_reader.dart`, rule for
 * rule, so a filelist names the same design in the desktop app, on its command
 * line and here:
 *
 * - a bare token is a source path, relative to the filelist's folder; one
 *   ending in `.lib` or `.liberty` is a Liberty cell library instead;
 * - `-f <other.f>` reads a nested filelist (relative to the one naming it); a
 *   filelist entered twice on one chain is a cycle, and one reached again by
 *   another branch (two filelists sharing a third) is read once;
 * - `-v <file>` names a Verilog cell model (not elaborated);
 * - `+define+NAME[=VALUE]` and `+incdir+DIR`, several per token;
 * - `//` and `#` end a line; tokens split on white space (no quoting, as in
 *   Vivado);
 * - `$VAR` and `${VAR}` expand from the environment, an unset one to nothing;
 * - any other `-flag` is skipped.
 *
 * [FilelistDeps.refuse] is asked before any filelist is opened, the first and
 * every nested one, so a filelist outside the workspace is never read (the
 * check NetCrux's server makes through `FilelistReader.refuse`).
 */
import path from 'node:path';

/** What a filelist names, every nested filelist expanded. */
export interface FilelistContents {
  /** HDL sources, absolute, in the order named. */
  readonly sourceFiles: readonly string[];
  /** `+define+` entries; an empty value is a bare define. Later entries win. */
  readonly defines: ReadonlyMap<string, string>;
  /** `+incdir+` folders, absolute, in the order named. */
  readonly includeDirs: readonly string[];
  /** Liberty libraries, absolute. */
  readonly libertyFiles: readonly string[];
  /** `-v` cell models, absolute. */
  readonly cellModelFiles: readonly string[];
  /** Every filelist read, the first one included, absolute. */
  readonly filelists: readonly string[];
}

/** Why a filelist could not be read. */
export type FilelistProblem =
  | { readonly kind: 'cycle'; readonly chain: readonly string[] }
  | { readonly kind: 'nested-missing'; readonly referenced: string; readonly parent: string }
  | { readonly kind: 'unreadable'; readonly path: string; readonly message: string }
  | { readonly kind: 'refused'; readonly path: string; readonly message: string };

/** Thrown by [readFilelist]. */
export class FilelistError extends Error {
  constructor(readonly problem: FilelistProblem) {
    super(problem.kind);
    this.name = 'FilelistError';
  }
}

/** The environment a filelist is read in. */
export interface FilelistDeps {
  readonly readFile: (fsPath: string) => Promise<string>;
  readonly exists: (fsPath: string) => Promise<boolean>;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Folds case when comparing filelists for a cycle (macOS, Windows). */
  readonly foldsCase: boolean;
  /** Asked before a filelist is opened: a reason to refuse it, or `undefined`. */
  readonly refuse?: (fsPath: string) => Promise<string | undefined>;
}

/** Absolute and normalized, its case kept. */
function normalize(fsPath: string): string {
  return path.normalize(path.resolve(fsPath));
}

function resolveRelative(baseDir: string, token: string): string {
  return path.isAbsolute(token) ? normalize(token) : normalize(path.join(baseDir, token));
}

/** The line without its `//` or `#` comment, whichever comes first. */
function stripComment(line: string): string {
  const slash = line.indexOf('//');
  const hash = line.indexOf('#');
  const cuts = [slash, hash].filter((index) => index >= 0);
  return cuts.length === 0 ? line : line.slice(0, Math.min(...cuts));
}

function expandEnv(token: string, env: FilelistDeps['env']): string {
  return token
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => env[name] ?? '')
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_match, name: string) => env[name] ?? '');
}

/** True for a Liberty library by name, as `NetcruxProject.isLibertyPath`. */
function isLiberty(fsPath: string): boolean {
  const lower = fsPath.toLowerCase();
  return lower.endsWith('.lib') || lower.endsWith('.liberty');
}

interface Accumulator {
  readonly sources: string[];
  readonly defines: Map<string, string>;
  readonly includes: string[];
  readonly liberty: string[];
  readonly cellModels: string[];
  readonly filelists: string[];
}

/** Read the filelist at [fsPath]. Throws [FilelistError]. */
export async function readFilelist(fsPath: string, deps: FilelistDeps): Promise<FilelistContents> {
  const out: Accumulator = {
    sources: [],
    defines: new Map(),
    includes: [],
    liberty: [],
    cellModels: [],
    filelists: [],
  };
  await readInto(fsPath, deps, out, { onChain: new Set(), done: new Set() }, []);
  return {
    sourceFiles: out.sources,
    defines: out.defines,
    includeDirs: out.includes,
    libertyFiles: out.liberty,
    cellModelFiles: out.cellModels,
    filelists: out.filelists,
  };
}

/** The filelists of one read, by comparison key. */
interface Visits {
  /** On the current chain: entering one again is a cycle. */
  readonly onChain: Set<string>;
  /** Read to the end: reached again by another branch, skipped. */
  readonly done: Set<string>;
}

async function readInto(
  requested: string,
  deps: FilelistDeps,
  out: Accumulator,
  visits: Visits,
  stack: string[],
): Promise<void> {
  const resolved = normalize(requested);
  const refusal = await deps.refuse?.(resolved);
  if (refusal !== undefined) throw new FilelistError({ kind: 'refused', path: resolved, message: refusal });
  const key = deps.foldsCase ? resolved.toLowerCase() : resolved;
  if (visits.onChain.has(key)) throw new FilelistError({ kind: 'cycle', chain: [...stack, resolved] });
  // A second read would name its sources twice, and Yosys refuses a module
  // defined twice.
  if (visits.done.has(key)) return;
  visits.onChain.add(key);
  stack.push(resolved);
  if (!(await deps.exists(resolved))) {
    const parent = stack.length > 1 ? stack[stack.length - 2] : undefined;
    if (parent !== undefined) {
      throw new FilelistError({ kind: 'nested-missing', referenced: requested, parent });
    }
    throw new FilelistError({ kind: 'unreadable', path: resolved, message: 'not found' });
  }
  let text: string;
  try {
    text = await deps.readFile(resolved);
  } catch (error) {
    throw new FilelistError({ kind: 'unreadable', path: resolved, message: String(error) });
  }
  out.filelists.push(resolved);
  const dir = path.dirname(resolved);
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (line.length === 0) continue;
    const tokens = line.split(/\s+/).filter((token) => token.length > 0);
    for (let i = 0; i < tokens.length; i++) {
      const token = expandEnv(tokens[i] ?? '', deps.env);
      if (token.length === 0) continue;
      if (token === '-f' || token === '-v') {
        const next = tokens[i + 1];
        i++;
        if (next === undefined) continue;
        const operand = expandEnv(next, deps.env);
        if (operand.length === 0) continue;
        if (token === '-f') await readInto(resolveRelative(dir, operand), deps, out, visits, stack);
        else out.cellModels.push(resolveRelative(dir, operand));
        continue;
      }
      if (token.startsWith('+define+')) {
        for (const segment of token.slice('+define+'.length).split('+define+')) {
          if (segment.length === 0) continue;
          const eq = segment.indexOf('=');
          if (eq < 0) out.defines.set(segment, '');
          else out.defines.set(segment.slice(0, eq), segment.slice(eq + 1));
        }
        continue;
      }
      if (token.startsWith('+incdir+')) {
        for (const segment of token.slice('+incdir+'.length).split('+incdir+')) {
          if (segment.length > 0) out.includes.push(resolveRelative(dir, segment));
        }
        continue;
      }
      if (token.startsWith('-')) continue;
      const resolvedPath = resolveRelative(dir, token);
      if (isLiberty(resolvedPath)) out.liberty.push(resolvedPath);
      else out.sources.push(resolvedPath);
    }
  }
  stack.pop();
  visits.onChain.delete(key);
  visits.done.add(key);
}
