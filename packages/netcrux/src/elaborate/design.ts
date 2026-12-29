/**
 * The design a right-clicked file names, every file checked against the
 * workspace, before anything runs.
 *
 * NetCrux's rules (`lib/headless/net_design.dart`, `resolveNetDesign`):
 *
 * - an HDL source is a design of one file;
 * - a `.f` filelist expands to its sources, defines and include folders
 *   (`filelist.ts`); a Liberty library in it is refused;
 * - a `.crux-project` manifest names `artifacts.netlist`, which is opened as
 *   it is (a named netlist that is missing is refused rather than silently
 *   elaborating the sources instead), or `design.sources` and `design.top`;
 * - a `.json` netlist is opened as it is;
 * - a Liberty library, and a NetCrux project, session or workspace file, are
 *   refused.
 *
 * And the check NetCrux's server makes (`checkNetDesignNamedFiles`): every file
 * the design names, the target itself, each source, include folder and cell
 * model, the manifest's netlist and every nested filelist (checked before it
 * is opened), must lie inside a folder the user has opened. The check follows
 * symbolic links first ([ContainFn] is host-core's `resolveWorkspacePath`), and
 * the real path it returns is the one Yosys is given.
 */
import { designFileKind, isLibertyPath, sourceLanguage, type SourceLanguage } from './design-kind';
import { FilelistError, readFilelist } from './filelist';
import { ManifestFormatError, parseCruxProject, resolveManifestPath } from './manifest';

/** Where a path stands against the open workspace folders. */
export type ContainResult =
  | { readonly kind: 'inside'; readonly real: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'outside' }
  | { readonly kind: 'no-workspace' };

/** Checks one path against the workspace; replaceable for the mutation proof only. */
export type ContainFn = (fsPath: string) => Promise<ContainResult>;

/** One source to elaborate. */
export interface RtlSource {
  readonly path: string;
  readonly language: SourceLanguage;
}

/** HDL to elaborate. */
export interface RtlDesign {
  readonly kind: 'rtl';
  /** The file the preview was opened on. */
  readonly target: string;
  readonly sources: readonly RtlSource[];
  readonly defines: ReadonlyMap<string, string>;
  readonly includeDirs: readonly string[];
  /** The manifest's `design.top`, when it names one. */
  readonly top: string | undefined;
  /** Every file whose save re-elaborates: the sources, filelists, manifest and cell models. */
  readonly designFiles: readonly string[];
}

/** A netlist to open as it is (a `.json`, or the one a manifest names). */
export interface NetlistDesign {
  readonly kind: 'netlist';
  readonly target: string;
  readonly netlist: string;
}

/** Why there is nothing to preview. */
export type DesignRefusal =
  | { readonly kind: 'no-workspace' }
  | { readonly kind: 'outside-workspace'; readonly path: string; readonly namedBy: string }
  | { readonly kind: 'missing'; readonly path: string; readonly namedBy: string }
  | { readonly kind: 'netcrux-file'; readonly path: string }
  | { readonly kind: 'liberty'; readonly path: string }
  | { readonly kind: 'manifest-invalid'; readonly path: string; readonly detail: string }
  | { readonly kind: 'manifest-netlist-missing'; readonly path: string; readonly netlist: string }
  | { readonly kind: 'manifest-empty'; readonly path: string }
  | { readonly kind: 'filelist-cycle'; readonly chain: readonly string[] }
  | { readonly kind: 'filelist-nested-missing'; readonly referenced: string; readonly parent: string }
  | { readonly kind: 'unreadable'; readonly path: string; readonly detail: string }
  | { readonly kind: 'no-sources'; readonly path: string };

/** What [resolveDesign] found. */
export type DesignResolution = RtlDesign | NetlistDesign | { readonly kind: 'refused'; readonly refusal: DesignRefusal };

/** The environment the design is resolved in. */
export interface DesignDeps {
  readonly readFile: (fsPath: string) => Promise<string>;
  readonly exists: (fsPath: string) => Promise<boolean>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly foldsCase: boolean;
  readonly contain: ContainFn;
}

class Refused extends Error {
  constructor(readonly refusal: DesignRefusal) {
    super(refusal.kind);
  }
}

/** The real path of [fsPath] inside the workspace, or a refusal naming it. */
async function inside(
  fsPath: string,
  namedBy: string,
  deps: DesignDeps,
  { mayBeMissing }: { mayBeMissing: boolean } = { mayBeMissing: false },
): Promise<string> {
  const result = await deps.contain(fsPath);
  switch (result.kind) {
    case 'inside':
      return result.real;
    case 'no-workspace':
      throw new Refused({ kind: 'no-workspace' });
    case 'outside':
      throw new Refused({ kind: 'outside-workspace', path: fsPath, namedBy });
    case 'missing':
      if (mayBeMissing) return fsPath;
      throw new Refused({ kind: 'missing', path: fsPath, namedBy });
  }
}

/** Resolve the design [target] names. Never throws. */
export async function resolveDesign(target: string, deps: DesignDeps): Promise<DesignResolution> {
  try {
    return await resolve(target, deps);
  } catch (error) {
    if (error instanceof Refused) return { kind: 'refused', refusal: error.refusal };
    throw error;
  }
}

async function resolve(target: string, deps: DesignDeps): Promise<RtlDesign | NetlistDesign> {
  const realTarget = await inside(target, target, deps);
  switch (designFileKind(target)) {
    case 'netcrux-file':
      throw new Refused({ kind: 'netcrux-file', path: target });
    case 'liberty':
      throw new Refused({ kind: 'liberty', path: target });
    case 'netlist':
      return { kind: 'netlist', target: realTarget, netlist: realTarget };
    case 'manifest':
      return await fromManifest(target, realTarget, deps);
    case 'filelist':
      return await fromFilelist(target, realTarget, deps);
    case 'source':
      return {
        kind: 'rtl',
        target: realTarget,
        sources: [{ path: realTarget, language: sourceLanguage(target) }],
        defines: new Map(),
        includeDirs: [],
        top: undefined,
        designFiles: [realTarget],
      };
  }
}

async function fromManifest(target: string, realTarget: string, deps: DesignDeps): Promise<RtlDesign | NetlistDesign> {
  let text: string;
  try {
    text = await deps.readFile(realTarget);
  } catch (error) {
    throw new Refused({ kind: 'unreadable', path: target, detail: String(error) });
  }
  let manifest;
  try {
    manifest = parseCruxProject(text);
  } catch (error) {
    if (error instanceof ManifestFormatError) {
      throw new Refused({ kind: 'manifest-invalid', path: target, detail: error.detail });
    }
    throw error;
  }
  const rawNetlist = manifest.rawArtifacts.get('netlist');
  if (rawNetlist !== undefined) {
    const netlist = resolveManifestPath(realTarget, rawNetlist);
    const contained = await deps.contain(netlist);
    if (contained.kind === 'missing') {
      throw new Refused({ kind: 'manifest-netlist-missing', path: target, netlist: rawNetlist });
    }
    return { kind: 'netlist', target: realTarget, netlist: await inside(netlist, target, deps) };
  }
  const sources = manifest.rawSources.map((raw) => resolveManifestPath(realTarget, raw));
  if (sources.length === 0) throw new Refused({ kind: 'manifest-empty', path: target });
  const liberty = sources.find(isLibertyPath);
  if (liberty !== undefined) throw new Refused({ kind: 'liberty', path: liberty });
  const real: RtlSource[] = [];
  for (const source of sources) {
    real.push({ path: await inside(source, target, deps), language: sourceLanguage(source) });
  }
  return {
    kind: 'rtl',
    target: realTarget,
    sources: real,
    defines: new Map(),
    includeDirs: [],
    top: manifest.top,
    designFiles: [realTarget, ...real.map((s) => s.path)],
  };
}

async function fromFilelist(target: string, realTarget: string, deps: DesignDeps): Promise<RtlDesign> {
  let contents;
  try {
    contents = await readFilelist(realTarget, {
      readFile: deps.readFile,
      exists: deps.exists,
      env: deps.env,
      foldsCase: deps.foldsCase,
      refuse: async (fsPath) => {
        const result = await deps.contain(fsPath);
        // A missing nested filelist is the reader's own refusal, which names
        // the filelist that asked for it.
        return result.kind === 'outside' || result.kind === 'no-workspace' ? 'outside' : undefined;
      },
    });
  } catch (error) {
    if (!(error instanceof FilelistError)) throw error;
    const problem = error.problem;
    switch (problem.kind) {
      case 'refused':
        throw new Refused({ kind: 'outside-workspace', path: problem.path, namedBy: target });
      case 'cycle':
        throw new Refused({ kind: 'filelist-cycle', chain: problem.chain });
      case 'nested-missing':
        throw new Refused({ kind: 'filelist-nested-missing', referenced: problem.referenced, parent: problem.parent });
      case 'unreadable':
        throw new Refused({ kind: 'unreadable', path: problem.path, detail: problem.message });
    }
  }
  const liberty = contents.libertyFiles[0];
  if (liberty !== undefined) throw new Refused({ kind: 'liberty', path: liberty });
  if (contents.sourceFiles.length === 0) throw new Refused({ kind: 'no-sources', path: target });
  const sources: RtlSource[] = [];
  for (const source of contents.sourceFiles) {
    sources.push({ path: await inside(source, target, deps), language: sourceLanguage(source) });
  }
  const includeDirs: string[] = [];
  for (const dir of contents.includeDirs) {
    // A missing include folder is Yosys's to ignore, as it does; outside is refused.
    includeDirs.push(await inside(dir, target, deps, { mayBeMissing: true }));
  }
  const cellModels: string[] = [];
  for (const model of contents.cellModelFiles) {
    cellModels.push(await inside(model, target, deps, { mayBeMissing: true }));
  }
  return {
    kind: 'rtl',
    target: realTarget,
    sources,
    defines: contents.defines,
    includeDirs,
    top: undefined,
    designFiles: [...contents.filelists, ...sources.map((s) => s.path), ...cellModels],
  };
}
