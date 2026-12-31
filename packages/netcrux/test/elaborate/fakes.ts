/**
 * A fake spawner and file system for the elaboration tests: each run is
 * recorded, and a scenario decides what the "tool" printed and wrote.
 */
import type { RtlDesign } from '../../src/elaborate/design';
import type { ElaborationDeps, ElaborationFs } from '../../src/elaborate/elaborate';
import type { SpawnRequest, SpawnResult } from '../../src/elaborate/spawn';

export class FakeFs implements ElaborationFs {
  readonly files = new Map<string, string>();
  readonly renamed: [string, string][] = [];
  /** Every writeFile, in order, kept after the file is removed. */
  readonly written: [string, string][] = [];
  /** Folders made by mkdtemp and not yet removed. */
  readonly tempDirs = new Set<string>();
  /** Every symlink made, as [target, link], kept after removal. */
  readonly links: [string, string][] = [];
  /** Links made and not yet removed. */
  readonly liveLinks = new Set<string>();
  symlinkFails = false;
  private tempCount = 0;

  readFile = (fsPath: string): Promise<string> => {
    const text = this.files.get(fsPath);
    return text === undefined ? Promise.reject(new Error(`ENOENT ${fsPath}`)) : Promise.resolve(text);
  };
  writeFile = (fsPath: string, text: string): Promise<void> => {
    this.files.set(fsPath, text);
    this.written.push([fsPath, text]);
    return Promise.resolve();
  };
  mkdtemp = (prefix: string): Promise<string> => {
    const dir = `${prefix}${String(++this.tempCount).padStart(6, '0')}`;
    this.tempDirs.add(dir);
    return Promise.resolve(dir);
  };
  symlink = (target: string, linkPath: string): Promise<void> => {
    if (this.symlinkFails) return Promise.reject(new Error('EPERM'));
    this.links.push([target, linkPath]);
    this.liveLinks.add(linkPath);
    return Promise.resolve();
  };
  rename = (from: string, to: string): Promise<void> => {
    const text = this.files.get(from);
    if (text === undefined) return Promise.reject(new Error(`ENOENT ${from}`));
    this.files.delete(from);
    this.files.set(to, text);
    this.renamed.push([from, to]);
    return Promise.resolve();
  };
  /** A file, or a folder and every file under it. */
  remove = (fsPath: string): Promise<void> => {
    this.files.delete(fsPath);
    for (const file of [...this.files.keys()]) if (file.startsWith(`${fsPath}/`)) this.files.delete(file);
    this.tempDirs.delete(fsPath);
    for (const link of [...this.liveLinks]) if (link.startsWith(`${fsPath}/`)) this.liveLinks.delete(link);
    return Promise.resolve();
  };
  size = (fsPath: string): Promise<number> => Promise.resolve(this.files.get(fsPath)?.length ?? 0);
  mkdir = (): Promise<void> => Promise.resolve();
}

/** What one fake run does: its result, and the files it writes. */
export interface FakeRun {
  readonly result: SpawnResult;
  readonly writes?: Readonly<Record<string, string>>;
}

/** The `write_json` target of a Yosys request, or undefined. */
export function jsonTarget(request: SpawnRequest): string | undefined {
  const script = request.args[request.args.indexOf('-p') + 1] ?? '';
  return /write_json "([^"]+)"/.exec(script)?.[1];
}

export function exited(code: number, stderr = '', stdout = ''): SpawnResult {
  return { kind: 'exited', code, stdout, stderr };
}

/** A Yosys run that succeeded and wrote [log] as its log and a netlist. */
export function yosysOk(request: SpawnRequest, log = '', stderr = ''): FakeRun {
  const json = jsonTarget(request) ?? '';
  const logPath = request.args[request.args.indexOf('-l') + 1] ?? '';
  return { result: exited(0, stderr), writes: { [json]: '{"modules":{}}', [logPath]: log } };
}

export class FakeSpawner {
  readonly requests: SpawnRequest[] = [];
  constructor(
    private readonly fs: FakeFs,
    private readonly scenario: (request: SpawnRequest, index: number) => FakeRun,
  ) {}

  spawn = (request: SpawnRequest): Promise<SpawnResult> => {
    const index = this.requests.length;
    this.requests.push(request);
    const run = this.scenario(request, index);
    for (const [file, text] of Object.entries(run.writes ?? {})) this.fs.files.set(file, text);
    if (request.stdoutFile !== undefined && run.result.kind === 'exited') {
      this.fs.files.set(request.stdoutFile, run.result.stdout);
    }
    return Promise.resolve(run.result);
  };

  /** The Yosys scripts run, in order. */
  scripts(): string[] {
    return this.requests
      .filter((r) => r.args.includes('-p'))
      .map((r) => r.args[r.args.indexOf('-p') + 1] ?? '');
  }
}

export function rtlDesign(sources: RtlDesign['sources'], overrides: Partial<RtlDesign> = {}): RtlDesign {
  return {
    kind: 'rtl',
    target: sources[0]?.path ?? '/w/top.v',
    sources,
    defines: new Map(),
    includeDirs: [],
    top: undefined,
    designFiles: sources.map((s) => s.path),
    ...overrides,
  };
}

export interface DepsOptions {
  readonly ghdl?: string | undefined;
  readonly slangDir?: string | undefined;
  readonly slang?: boolean;
  readonly picks?: (string | undefined)[];
}

export function elaborationDeps(
  fs: FakeFs,
  spawner: FakeSpawner,
  options: DepsOptions = {},
): ElaborationDeps & { readonly asked: (readonly string[])[] } {
  const asked: (readonly string[])[] = [];
  const picks = [...(options.picks ?? [])];
  return {
    spawn: spawner.spawn,
    yosys: '/tools/yosys',
    ghdl: 'ghdl' in options ? options.ghdl : '/tools/ghdl',
    outputDir: '/store/abc',
    jsonName: 'top.v.json',
    slangDir: 'slangDir' in options ? options.slangDir : '/tmp/slang',
    probeSlang: () => Promise.resolve(options.slang ?? false),
    fs,
    pickTop: (candidates) => {
      asked.push(candidates);
      return Promise.resolve(picks.shift());
    },
    signal: new AbortController().signal,
    asked,
  };
}
