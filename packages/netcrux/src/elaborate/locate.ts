/**
 * Finding Yosys and GHDL.
 *
 * Yosys: the `netcrux.yosysPath` setting when it is set (a path, which must
 * exist, or a bare name, looked up like the default), else `yosys` on `PATH`
 * and then in the folders a GUI-launched editor's `PATH` often lacks
 * (`/opt/homebrew/bin` on macOS, `/usr/local/bin`, `~/.local/bin`). A setting
 * that names a missing program is reported as such and never replaced by
 * another Yosys: running a different one than the person chose is a wrong
 * answer. NetCrux Desktop's own Engines setting is not read.
 *
 * GHDL: beside the Yosys found (the OSS CAD Suite ships both in one `bin`
 * folder), then the same search.
 */

/** The environment the search runs in. */
export interface LocateDeps {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly exists: (fsPath: string) => boolean;
  readonly join: (...segments: string[]) => string;
  readonly dirname: (fsPath: string) => string;
  readonly pathDelimiter: string;
}

/** Where a search ended. */
export type ToolResolution =
  | { readonly kind: 'found'; readonly path: string }
  | { readonly kind: 'setting-missing'; readonly path: string }
  | { readonly kind: 'not-found' };

function searchDirectories(deps: LocateDeps): string[] {
  const fromPath = (deps.env['PATH'] ?? deps.env['Path'] ?? '')
    .split(deps.pathDelimiter)
    .filter((entry) => entry.length > 0);
  const extra =
    deps.platform === 'win32'
      ? []
      : [
          ...(deps.platform === 'darwin' ? ['/opt/homebrew/bin'] : []),
          '/usr/local/bin',
          deps.join(deps.home, '.local', 'bin'),
        ];
  return [...new Set([...fromPath, ...extra])];
}

function executableName(name: string, deps: LocateDeps): string {
  return deps.platform === 'win32' && !name.toLowerCase().endsWith('.exe') ? `${name}.exe` : name;
}

function search(name: string, deps: LocateDeps): string | undefined {
  const file = executableName(name, deps);
  for (const directory of searchDirectories(deps)) {
    const candidate = deps.join(directory, file);
    if (deps.exists(candidate)) return candidate;
  }
  return undefined;
}

/** Resolve Yosys from [configured] (the setting, trimmed; empty when unset). */
export function locateYosys(configured: string, deps: LocateDeps): ToolResolution {
  if (configured.length > 0) {
    if (!/[\\/]/.test(configured)) {
      const found = search(configured, deps);
      return found !== undefined ? { kind: 'found', path: found } : { kind: 'setting-missing', path: configured };
    }
    return deps.exists(configured)
      ? { kind: 'found', path: configured }
      : { kind: 'setting-missing', path: configured };
  }
  const found = search('yosys', deps);
  return found !== undefined ? { kind: 'found', path: found } : { kind: 'not-found' };
}

/** Resolve GHDL: beside [yosysPath] first, then the search. */
export function locateGhdl(yosysPath: string, deps: LocateDeps): string | undefined {
  const beside = deps.join(deps.dirname(yosysPath), executableName('ghdl', deps));
  if (deps.exists(beside)) return beside;
  return search('ghdl', deps);
}
