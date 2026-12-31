/**
 * Every sentence the RTL preview shows, through `vscode.l10n.t` (the bundles
 * in `l10n/` carry each in all four locales).
 */
import path from 'node:path';
import * as vscode from 'vscode';
import type { DesignRefusal } from './design';
import type { ScriptError } from './script';

/** The one line a refusal is said in. */
export function refusalMessage(refusal: DesignRefusal): string {
  const base = (fsPath: string): string => path.basename(fsPath);
  switch (refusal.kind) {
    case 'no-workspace':
      return vscode.l10n.t(
        'Open the folder that holds the design first: the schematic preview elaborates only files inside the folders you have opened.',
      );
    case 'outside-workspace':
      return refusal.path === refusal.namedBy
        ? vscode.l10n.t(
            'The schematic preview elaborates only files inside the folders you have opened, and {0} is not inside one.',
            refusal.path,
          )
        : vscode.l10n.t(
            '{0}, named by {1}, is outside the folders you have opened, so nothing was elaborated.',
            refusal.path,
            base(refusal.namedBy),
          );
    case 'missing':
      return vscode.l10n.t('{0}, named by {1}, is not on disk.', refusal.path, base(refusal.namedBy));
    case 'netcrux-file':
      return vscode.l10n.t(
        '{0} is a NetCrux project, session or workspace file. Open it in NetCrux Desktop, or preview its sources, a .f filelist or a .crux-project manifest.',
        base(refusal.path),
      );
    case 'liberty':
      return vscode.l10n.t(
        '{0} is a Liberty cell library, which the schematic preview does not elaborate. Open the design in NetCrux Desktop.',
        base(refusal.path),
      );
    case 'manifest-invalid':
      return vscode.l10n.t('{0} is not a manifest the preview can read: {1}', base(refusal.path), refusal.detail);
    case 'manifest-netlist-missing':
      return vscode.l10n.t('{0} names the netlist {1}, which is not on disk.', base(refusal.path), refusal.netlist);
    case 'manifest-empty':
      return vscode.l10n.t('{0} names neither design sources nor a netlist.', base(refusal.path));
    case 'filelist-cycle':
      return vscode.l10n.t('The filelists include each other: {0}', refusal.chain.map(base).join(' > '));
    case 'filelist-nested-missing':
      return vscode.l10n.t(
        '{0} names the filelist {1}, which is not on disk.',
        base(refusal.parent),
        refusal.referenced,
      );
    case 'unreadable':
      return vscode.l10n.t('{0} could not be read: {1}', base(refusal.path), refusal.detail);
    case 'no-sources':
      return vscode.l10n.t('{0} names no source file.', base(refusal.path));
  }
}

/** Why a request could not be passed to Yosys. */
export function invalidRequestMessage(error: ScriptError): string {
  switch (error.what) {
    case 'path':
      return vscode.l10n.t(
        'Yosys cannot be given the path {0}: it holds a double quote, a semicolon or a line break.',
        error.value,
      );
    case 'define':
      return vscode.l10n.t(
        'Yosys cannot be given the define {0}: it holds white space, a double quote, a semicolon or a line break.',
        error.value,
      );
    case 'include':
      return vscode.l10n.t(
        'Yosys cannot be given the include folder {0}: it holds white space, a double quote, a semicolon or a line break.',
        error.value,
      );
    case 'include-link':
      return vscode.l10n.t(
        'A temporary link to the include folder {0} could not be made, and Yosys cannot be given a folder holding white space.',
        error.value,
      );
    case 'top':
      return vscode.l10n.t('{0} is not a module name Yosys can be given.', error.value);
  }
}

export const strings = {
  notATarget: (): string =>
    vscode.l10n.t(
      'Select a Yosys JSON netlist, a Verilog, SystemVerilog or VHDL file, a .f filelist or a .crux-project manifest to preview.',
    ),
  trustRequired: (): string =>
    vscode.l10n.t(
      'The schematic preview runs Yosys on your RTL, so it needs a trusted folder. This folder is not trusted: a netlist you open still previews, but RTL is not elaborated until you trust it.',
    ),
  manageTrust: (): string => vscode.l10n.t('Manage Workspace Trust'),
  notLocalFile: (): string =>
    vscode.l10n.t('The schematic preview elaborates files on this computer, and this file is not one.'),
  yosysNotFound: (): string =>
    vscode.l10n.t(
      'Yosys was not found. Install it (the OSS CAD Suite includes it) and put it on PATH, or set netcrux.yosysPath.',
    ),
  yosysSettingMissing: (configured: string): string =>
    vscode.l10n.t('The Yosys that netcrux.yosysPath names was not found: {0}', configured),
  ghdlNotFound: (): string =>
    vscode.l10n.t('GHDL was not found beside Yosys or on PATH. The preview lowers VHDL with GHDL before Yosys reads it.'),
  openSettings: (): string => vscode.l10n.t('Open Settings'),
  launchFailed: (tool: string, message: string): string =>
    vscode.l10n.t('{0} could not be started: {1}', tool, message),
  timedOut: (tool: string, seconds: number): string =>
    vscode.l10n.t('{0} did not finish in {1} s, so it was stopped.', tool, seconds),
  failed: (tool: string, summary: string): string => vscode.l10n.t('{0} stopped with errors: {1}', tool, summary),
  failedNoSummary: (tool: string): string =>
    vscode.l10n.t('{0} stopped with errors. They are in the Problems panel.', tool),
  lastGood: (): string => vscode.l10n.t('The preview shows the last design that elaborated.'),
  noOutput: (tool: string): string => vscode.l10n.t('{0} finished without writing a netlist.', tool),
  showProblems: (): string => vscode.l10n.t('Show Problems'),
  progressTitle: (name: string): string => vscode.l10n.t('Elaborating {0} with Yosys', name),
  pickModule: (name: string): string => vscode.l10n.t('Several modules could be the top of {0}. Which one?', name),
  pickEntity: (name: string): string => vscode.l10n.t('Several entities could be the top of {0}. Which one?', name),
  ioFailed: (message: string): string =>
    vscode.l10n.t('The schematic preview could not read or write its working files: {0}', message),
};
