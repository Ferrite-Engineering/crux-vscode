/**
 * One elaboration of an RTL design into a Yosys JSON netlist, as NetCrux
 * elaborates it (see `script.ts` for the request).
 *
 * 1. VHDL sources are lowered to Verilog by `ghdl --synth`. With no top
 *    known, GHDL picks the root entity; when it says `no top unit found`
 *    (several roots), the user picks one of the entities the files declare.
 * 2. Yosys reads the sources (and the lowered file) and writes the netlist to
 *    a temporary file. If the built-in reader stopped at a SystemVerilog
 *    construct it lacks and this Yosys has yosys-slang, the design is read
 *    again with `read_slang`, as NetCrux does.
 * 3. With no top known, the roots `hierarchy -auto-top` logged decide it
 *    (`top.ts`); a tie asks the user, and Yosys runs again with `-top`.
 * 4. Only a run that succeeded replaces the netlist: the temporary file is
 *    renamed over it, so an open preview reloads once, and a failed run
 *    leaves the last good netlist where it was.
 *
 * Every program runs through the injected [ElaborationDeps.spawn], so each
 * branch is tested with a fake one.
 */
import path from 'node:path';
import { parseToolMessages, type ToolMessage } from './diagnostics';
import type { RtlDesign } from './design';
import {
  buildGhdlArguments,
  buildSlangCommandFile,
  buildYosysArguments,
  ScriptError,
  type YosysFrontend,
  type YosysScriptRequest,
} from './script';
import type { SpawnResult, Spawner } from './spawn';
import { svFrontendGapIn } from './sv-gap';
import { decideTop, ghdlFoundNoTop, parseHierarchyRoots, vhdlEntities, type TopDecider } from './top';

/** Throughput the time budget is computed from: NetCrux's 256 KiB of source per second. */
export const BUDGET_BYTES_PER_SECOND = 256 * 1024;
/** The least time a run is given: NetCrux's 30 s. */
export const BUDGET_FLOOR_MS = 30_000;
/** The most: NetCrux's 12 h. */
export const BUDGET_CEILING_MS = 12 * 60 * 60 * 1000;

/** NetCrux's elaboration budget for [totalSourceBytes] of source. */
export function elaborationBudgetMs(totalSourceBytes: number): number {
  const scaled = Math.round((totalSourceBytes / BUDGET_BYTES_PER_SECOND) * 1000);
  return Math.min(BUDGET_CEILING_MS, Math.max(BUDGET_FLOOR_MS, scaled));
}

/** The files the elaboration reads and writes. */
export interface ElaborationFs {
  readonly readFile: (fsPath: string) => Promise<string>;
  readonly writeFile: (fsPath: string, text: string) => Promise<void>;
  readonly rename: (from: string, to: string) => Promise<void>;
  /** Remove a file, or a folder and everything in it; nothing there is not an error. */
  readonly remove: (fsPath: string) => Promise<void>;
  /** Size in bytes, or 0 when the file cannot be read. */
  readonly size: (fsPath: string) => Promise<number>;
  readonly mkdir: (fsPath: string) => Promise<void>;
  /** Make a new folder named [prefix] plus a unique suffix, as `fs.mkdtemp`; resolves to its path. */
  readonly mkdtemp: (prefix: string) => Promise<string>;
  /**
   * Make [linkPath] a link to the folder [target] (a directory junction on
   * Windows, which needs no privilege); rejects when it cannot.
   */
  readonly symlink: (target: string, linkPath: string) => Promise<void>;
}

/** The name, before mkdtemp's suffix, of the folder each slang run's command file goes in. */
export const SLANG_FOLDER_PREFIX = 'netcrux-slang-';

/** The name, before mkdtemp's suffix, of the folder each read_verilog run's include links go in. */
export const INCLUDE_LINK_FOLDER_PREFIX = 'netcrux-inc-';

/** What one elaboration needs. */
export interface ElaborationDeps {
  readonly spawn: Spawner;
  readonly yosys: string;
  /** GHDL, when one was found. */
  readonly ghdl: string | undefined;
  /** This design's own output folder. */
  readonly outputDir: string;
  /** The netlist's file name in [outputDir]. */
  readonly jsonName: string;
  /**
   * A folder whose path has no white space, in which each slang run makes its
   * own folder for its command file, and for the links to include folders
   * holding white space; `undefined` when there is none.
   */
  readonly slangDir: string | undefined;
  /** Whether this Yosys has yosys-slang (asked only when needed; cached by the caller). */
  readonly probeSlang: () => Promise<boolean>;
  readonly fs: ElaborationFs;
  /** Ask which top to use; `undefined` when the user dismissed the question. */
  readonly pickTop: (candidates: readonly string[], tool: 'Yosys' | 'GHDL') => Promise<string | undefined>;
  readonly signal: AbortSignal;
  /** [decideTop], replaceable for the mutation proof only. */
  readonly decideTop?: TopDecider;
}

/**
 * The tops a run used: kept by the session so a save re-elaborates without
 * asking again. `undefined` members mean "let the tool pick".
 */
export interface TopChoice {
  /** Yosys's `-top`. */
  readonly top: string | undefined;
  /** GHDL's `-e` unit. */
  readonly vhdlUnit: string | undefined;
}

/** No top chosen yet. */
export const NO_TOP_CHOICE: TopChoice = { top: undefined, vhdlUnit: undefined };

/** How an elaboration ended. */
export type ElaborationOutcome =
  | {
      readonly kind: 'ok';
      readonly jsonPath: string;
      /** The tops asked for or chosen; `undefined` members where the tool's own single pick was taken. */
      readonly chosen: TopChoice;
      readonly messages: readonly ToolMessage[];
    }
  | {
      readonly kind: 'failed';
      readonly tool: 'Yosys' | 'GHDL';
      readonly exitCode: number | null;
      readonly messages: readonly ToolMessage[];
      /** The first error line, for the notification. */
      readonly summary: string | undefined;
    }
  | { readonly kind: 'no-output'; readonly tool: 'Yosys' | 'GHDL'; readonly messages: readonly ToolMessage[] }
  | { readonly kind: 'ghdl-missing' }
  /** No Yosys: [setting] is the configured value that names a missing one, `undefined` when nothing was found on the search path. */
  | { readonly kind: 'yosys-missing'; readonly setting: string | undefined }
  | { readonly kind: 'launch-failed'; readonly tool: 'Yosys' | 'GHDL'; readonly message: string }
  | { readonly kind: 'timeout'; readonly tool: 'Yosys' | 'GHDL'; readonly seconds: number }
  | { readonly kind: 'invalid'; readonly error: ScriptError }
  /** The preview's own files could not be made, written or moved (storage full or unwritable, a locked netlist). */
  | { readonly kind: 'io-failed'; readonly message: string }
  | { readonly kind: 'cancelled' };

class Stop extends Error {
  constructor(readonly outcome: ElaborationOutcome) {
    super(outcome.kind);
  }
}

/**
 * Elaborate [design], with the tops [chosen] before. Never throws: a file
 * operation that fails (the output folder, slang's command file, the rename
 * over the netlist) is an `io-failed` outcome, so a run started by a save is
 * reported like any other.
 */
export async function elaborate(
  design: RtlDesign,
  chosen: TopChoice,
  deps: ElaborationDeps,
): Promise<ElaborationOutcome> {
  try {
    return await run(design, chosen, deps);
  } catch (error) {
    if (error instanceof Stop) return error.outcome;
    if (error instanceof ScriptError) return { kind: 'invalid', error };
    return { kind: 'io-failed', message: error instanceof Error ? error.message : String(error) };
  }
}

function firstError(messages: readonly ToolMessage[]): string | undefined {
  return messages.find((m) => m.severity === 'error')?.message;
}

/** Turn a non-exit [result] into the outcome that ends the run. */
function stopUnlessExited(
  result: SpawnResult,
  tool: 'Yosys' | 'GHDL',
  budgetMs: number,
): asserts result is Extract<SpawnResult, { kind: 'exited' }> {
  switch (result.kind) {
    case 'exited':
      return;
    case 'cancelled':
      throw new Stop({ kind: 'cancelled' });
    case 'timeout':
      throw new Stop({ kind: 'timeout', tool, seconds: Math.round(budgetMs / 1000) });
    case 'launch-failed':
      throw new Stop({ kind: 'launch-failed', tool, message: result.message });
  }
}

async function run(design: RtlDesign, chosen: TopChoice, deps: ElaborationDeps): Promise<ElaborationOutcome> {
  const cwd = path.dirname(design.target);
  const context = (tool: 'Yosys' | 'GHDL') => ({ tool, cwd, fallbackFile: design.target });
  let totalBytes = 0;
  for (const source of design.sources) totalBytes += await deps.fs.size(source.path);
  const budgetMs = elaborationBudgetMs(totalBytes);
  await deps.fs.mkdir(deps.outputDir);

  let top = chosen.top ?? design.top;
  let unit: string | undefined;
  const messages: ToolMessage[] = [];

  // 1. VHDL to Verilog.
  const vhdl = design.sources.filter((s) => s.language === 'vhdl').map((s) => s.path);
  let lowered: string | undefined;
  if (vhdl.length > 0) {
    const ghdl = deps.ghdl;
    if (ghdl === undefined) return { kind: 'ghdl-missing' };
    const entities: string[] = [];
    for (const file of vhdl) entities.push(...vhdlEntities(await deps.fs.readFile(file).catch(() => '')));
    const allVhdl = vhdl.length === design.sources.length;
    // A chosen top goes to `-e` only when a VHDL file declares it; a Verilog
    // top of a mixed design leaves GHDL to find its own root.
    const declares = (name: string | undefined): boolean =>
      name !== undefined && entities.some((e) => e.toLowerCase() === name.toLowerCase());
    unit = declares(chosen.vhdlUnit) ? chosen.vhdlUnit : declares(top) ? top : undefined;
    const distinct = [...new Set(entities)].sort();
    lowered = path.join(deps.outputDir, 'lowered-vhdl.v');
    for (;;) {
      const result = await deps.spawn({
        command: ghdl,
        args: buildGhdlArguments(vhdl, unit),
        cwd,
        timeoutMs: budgetMs,
        signal: deps.signal,
        stdoutFile: lowered,
      });
      stopUnlessExited(result, 'GHDL', budgetMs);
      const ghdlMessages = parseToolMessages(result.stderr, context('GHDL'));
      if (result.code === 0) {
        if ((await deps.fs.size(lowered)) === 0) return { kind: 'no-output', tool: 'GHDL', messages: ghdlMessages };
        messages.push(...ghdlMessages);
        break;
      }
      if (unit === undefined && ghdlFoundNoTop(result.stderr) && distinct.length > 1) {
        const picked = await deps.pickTop(distinct, 'GHDL');
        if (picked === undefined) return { kind: 'cancelled' };
        unit = picked;
        if (allVhdl) top = picked;
        continue;
      }
      return {
        kind: 'failed',
        tool: 'GHDL',
        exitCode: result.code,
        messages: ghdlMessages,
        summary: firstError(ghdlMessages) ?? result.stderr.trim().split(/\r?\n/)[0],
      };
    }
  }

  // 2 and 3. Yosys.
  const jsonPath = path.join(deps.outputDir, deps.jsonName);
  const tempJson = `${jsonPath}.partial`;
  const logPath = path.join(deps.outputDir, 'yosys.log');
  const verilogSources = design.sources.filter((s) => s.language !== 'vhdl');
  const runYosys = async (frontend: YosysFrontend, withTop: string | undefined) => {
    const base: Omit<YosysScriptRequest, 'frontend' | 'slangCommandFile'> = {
      sources: verilogSources,
      loweredVerilog: lowered,
      defines: design.defines,
      includeDirs: design.includeDirs,
      top: withTop,
      jsonPath: tempJson,
      logPath,
    };
    // slang's command file goes in a folder of this run's own, made by
    // mkdtemp (a fresh name, private to this user): two runs at once, from
    // two previews or two windows, never read each other's file.
    let slangFolder: string | undefined;
    let linkFolder: string | undefined;
    // [link, the folder it stands for], so the run's own messages name the user's folder.
    const linkTargets: Array<readonly [string, string]> = [];
    let slangCommandFile: string | undefined;
    if (frontend === 'slang' && deps.slangDir !== undefined) {
      slangFolder = await deps.fs.mkdtemp(path.join(deps.slangDir, SLANG_FOLDER_PREFIX));
      slangCommandFile = path.join(slangFolder, 'read-slang.f');
    }
    try {
      // read_verilog takes `-I <dir>` bare, so a folder holding white space is
      // reached through a link in a white-space-free folder of this run's own,
      // as crux_yosys's YosysRunner does. slang's command file quotes paths.
      let includeDirs = base.includeDirs;
      if (frontend === 'verilog' && includeDirs.some((dir) => /\s/.test(dir))) {
        const parent = deps.slangDir;
        if (parent === undefined) throw new ScriptError('include-link', includeDirs.find((dir) => /\s/.test(dir)) ?? '');
        linkFolder = await deps.fs.mkdtemp(path.join(parent, INCLUDE_LINK_FOLDER_PREFIX));
        const folder = linkFolder;
        const linked: string[] = [];
        for (const [index, dir] of includeDirs.entries()) {
          if (!/\s/.test(dir)) {
            linked.push(dir);
            continue;
          }
          const link = path.join(folder, `inc${String(index)}`);
          const target = path.resolve(cwd, dir);
          try {
            await deps.fs.symlink(target, link);
          } catch {
            throw new ScriptError('include-link', dir);
          }
          linkTargets.push([link, target]);
          linked.push(link);
        }
        includeDirs = linked;
      }
      if (slangCommandFile !== undefined) await deps.fs.writeFile(slangCommandFile, buildSlangCommandFile(base));
      const args = buildYosysArguments({ ...base, includeDirs, frontend, slangCommandFile });
      await deps.fs.remove(tempJson);
      const result = await deps.spawn({ command: deps.yosys, args, cwd, timeoutMs: budgetMs, signal: deps.signal });
      stopUnlessExited(result, 'Yosys', budgetMs);
      // Yosys names an included file by the -I folder it found it through, and
      // the links are gone once this run ends: name the user's folder instead.
      let stderr = result.stderr;
      for (const [link, target] of linkTargets) {
        for (const separator of new Set([path.sep, '/'])) {
          stderr = stderr.split(`${link}${separator}`).join(`${target}${path.sep}`);
        }
      }
      return stderr === result.stderr ? result : { ...result, stderr };
    } finally {
      if (slangFolder !== undefined) await deps.fs.remove(slangFolder).catch(() => undefined);
      // Removing the folder removes the links, never the folders they name.
      if (linkFolder !== undefined) await deps.fs.remove(linkFolder).catch(() => undefined);
    }
  };

  let frontend: YosysFrontend = 'verilog';
  let result = await runYosys(frontend, top);
  if (result.code !== 0 && verilogSources.length > 0 && deps.slangDir !== undefined) {
    const gap = await svFrontendGapIn(
      result.stderr,
      async (file, line) => (await deps.fs.readFile(file).catch(() => '')).split(/\r?\n/)[line - 1],
      (file) => path.resolve(cwd, file),
    );
    if (gap !== undefined && (await deps.probeSlang())) {
      frontend = 'slang';
      result = await runYosys(frontend, top);
    }
  }
  const yosysMessages = (r: typeof result) => parseToolMessages(r.stderr, context('Yosys'));
  if (result.code !== 0) {
    const failed = yosysMessages(result);
    return {
      kind: 'failed',
      tool: 'Yosys',
      exitCode: result.code,
      messages: [...messages, ...failed],
      summary: firstError(failed) ?? result.stderr.trim().split(/\r?\n/)[0],
    };
  }
  if (top === undefined) {
    const log = await deps.fs.readFile(logPath).catch(() => '');
    const decision = (deps.decideTop ?? decideTop)(parseHierarchyRoots(log));
    if (decision.kind === 'ambiguous') {
      const picked = await deps.pickTop(decision.candidates, 'Yosys');
      if (picked === undefined) return { kind: 'cancelled' };
      top = picked;
      result = await runYosys(frontend, top);
      if (result.code !== 0) {
        const failed = yosysMessages(result);
        return {
          kind: 'failed',
          tool: 'Yosys',
          exitCode: result.code,
          messages: [...messages, ...failed],
          summary: firstError(failed) ?? result.stderr.trim().split(/\r?\n/)[0],
        };
      }
    }
  }
  if ((await deps.fs.size(tempJson)) === 0) {
    return { kind: 'no-output', tool: 'Yosys', messages: [...messages, ...yosysMessages(result)] };
  }
  await deps.fs.rename(tempJson, jsonPath);
  return { kind: 'ok', jsonPath, chosen: { top, vhdlUnit: unit }, messages: [...messages, ...yosysMessages(result)] };
}
