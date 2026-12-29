/**
 * What a file the schematic preview is asked to open is, by its name alone.
 *
 * The kinds and the order they are tested in are NetCrux's
 * (`lib/headless/net_design.dart`, `netDesignFileKind`), so a file the
 * desktop app and its command line read one way is read the same way here:
 * a NetCrux project, session or workspace file first, then a
 * `<design>.crux-project` manifest (or the legacy bare `.crux-project`), a
 * `.f` filelist, a Liberty cell library, a `.json` netlist, and anything else
 * as an HDL source.
 */
import path from 'node:path';

/** What a design file is. */
export type DesignFileKind = 'netcrux-file' | 'manifest' | 'filelist' | 'liberty' | 'netlist' | 'source';

/** The HDL an elaborated source is read as. */
export type SourceLanguage = 'verilog' | 'systemverilog' | 'vhdl';

/** The extension of a `<design>.crux-project` manifest, without its dot. */
export const CRUX_PROJECT_EXTENSION = 'crux-project';

/**
 * The files whose context menu carries "Open Schematic Preview" as an
 * elaboration, by extension (lowercase, with the dot). A `.crux-project`
 * manifest is matched by name instead: see [isRtlPreviewTarget].
 */
export const RTL_PREVIEW_EXTENSIONS: ReadonlySet<string> = new Set([
  '.v',
  '.sv',
  '.svh',
  '.vhd',
  '.vhdl',
  '.f',
]);

/** Whether [fsPath]'s base name is a manifest's: `<stem>.crux-project` or the legacy `.crux-project`. */
export function isManifestPath(fsPath: string): boolean {
  return path.basename(fsPath).toLowerCase().endsWith(`.${CRUX_PROJECT_EXTENSION}`);
}

/** Whether [fsPath] names a Liberty cell library. */
export function isLibertyPath(fsPath: string): boolean {
  const lower = fsPath.toLowerCase();
  return lower.endsWith('.lib') || lower.endsWith('.liberty');
}

/** Whether [fsPath] names a Yosys JSON netlist. */
export function isNetlistJsonPath(fsPath: string): boolean {
  return fsPath.toLowerCase().endsWith('.json');
}

/** The kind of [fsPath], by its name. */
export function designFileKind(fsPath: string): DesignFileKind {
  const lower = fsPath.toLowerCase();
  if (lower.endsWith('.netcrux-project') || lower.endsWith('.netcrux') || lower.endsWith('.netcrux-workspace')) {
    return 'netcrux-file';
  }
  if (isManifestPath(fsPath)) return 'manifest';
  if (lower.endsWith('.f')) return 'filelist';
  if (isLibertyPath(fsPath)) return 'liberty';
  if (isNetlistJsonPath(fsPath)) return 'netlist';
  return 'source';
}

/**
 * The language NetCrux reads [fsPath] as (`NetcruxProject.inferLanguageFromExtension`):
 * VHDL for `.vhd`/`.vhdl`, Verilog for `.v`/`.vh`, and SystemVerilog for
 * everything else, `.sv` and `.svh` included.
 */
export function sourceLanguage(fsPath: string): SourceLanguage {
  const lower = fsPath.toLowerCase();
  if (lower.endsWith('.vhd') || lower.endsWith('.vhdl')) return 'vhdl';
  if (lower.endsWith('.sv') || lower.endsWith('.svh')) return 'systemverilog';
  if (lower.endsWith('.v') || lower.endsWith('.vh')) return 'verilog';
  return 'systemverilog';
}

/** Whether the preview command elaborates [fsPath] (rather than opening it as a netlist). */
export function isRtlPreviewTarget(fsPath: string): boolean {
  return RTL_PREVIEW_EXTENSIONS.has(path.extname(fsPath).toLowerCase()) || isManifestPath(fsPath);
}
