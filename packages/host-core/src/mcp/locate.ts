/**
 * Finds the headless binary that serves a product's `mcp` command.
 *
 * Order: the setting, then the places the platform keeps command-line
 * tools. The Pro binary wins over the open-core one wherever both exist,
 * across every directory, so a Pro install is never shadowed by an
 * open-core binary that happens to sit earlier on `PATH`.
 *
 * Why not the desktop app: the desktop app and the headless binary are
 * different programs, and the app does not serve `mcp`; started with
 * `mcp --root ...` it opens a window and never answers. Installers put the
 * app on the search path under the CLI's names: the Linux packages link
 * `/usr/bin/<product>_pro` to the app in `/opt`, and the macOS casks link a
 * bundle's executable into the Homebrew folder. So every candidate is
 * followed to the file it really is, and skipped when that file is a desktop
 * app's executable:
 *
 * - macOS: the bundle's main executable, `<Name>.app/Contents/MacOS/<Name>`.
 *   Any other program in that folder is a CLI the app carries (SimCrux.app's
 *   hyphenated Pro CLI).
 * - Linux and Windows: a program in a Flutter bundle (`data/flutter_assets`
 *   beside it) whose name has no hyphen. The bundle's runner is named
 *   `<product>` or `<product>_pro` (its CMake `BINARY_NAME`); SimCrux stages
 *   its hyphenated Pro CLI into the same folder, and that one is the server.
 */
import type { McpProductInfo } from './products';

/** Injected environment, so the search is testable on any platform. */
export interface LocateMcpDeps {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The user's home directory. */
  readonly home: string;
  readonly exists: (path: string) => boolean;
  readonly join: (...segments: string[]) => string;
  readonly dirname: (path: string) => string;
  /**
   * The file [path] really is, with every symbolic link followed
   * (`fs.realpathSync`). May throw; the path is then taken as it is.
   */
  readonly realpath: (path: string) => string;
  readonly pathDelimiter: string;
}

/** Why a search ended where it did. */
export type McpBinaryResolution =
  | { readonly kind: 'found'; readonly path: string; readonly source: 'setting' | 'search' }
  | { readonly kind: 'setting-missing'; readonly path: string }
  | { readonly kind: 'not-found' };

/** Directories searched after `PATH`, because a GUI-launched VSCode often lacks the shell's `PATH`. */
function conventionalDirectories(deps: LocateMcpDeps): string[] {
  // Windows keeps its tools on `PATH`; there is no conventional extra place.
  if (deps.platform === 'win32') return [];
  const dirs = ['/usr/local/bin', deps.join(deps.home, '.local', 'bin')];
  if (deps.platform === 'darwin') dirs.unshift('/opt/homebrew/bin');
  return dirs;
}

function searchDirectories(deps: LocateMcpDeps): string[] {
  const fromPath = (deps.env['PATH'] ?? deps.env['Path'] ?? '')
    .split(deps.pathDelimiter)
    .filter((entry) => entry.length > 0);
  const seen = new Set<string>();
  return [...fromPath, ...conventionalDirectories(deps)].filter((dir) => {
    if (seen.has(dir)) return false;
    seen.add(dir);
    return true;
  });
}

function resolveLinks(file: string, deps: LocateMcpDeps): string {
  try {
    return deps.realpath(file);
  } catch {
    return file;
  }
}

/** `<Name>.app/Contents/MacOS/<file>`, either separator. */
const MAC_BUNDLE_EXECUTABLE = /([^\\/]+)\.app[\\/]Contents[\\/]MacOS[\\/]([^\\/]+)$/i;

/** True when [file], once its links are followed, is a desktop app's executable. */
function isDesktopApp(file: string, deps: LocateMcpDeps): boolean {
  const real = resolveLinks(file, deps);
  const mac = MAC_BUNDLE_EXECUTABLE.exec(real);
  if (mac !== null) return (mac[1] ?? '').toLowerCase() === (mac[2] ?? '').toLowerCase();
  const name = real.slice(Math.max(real.lastIndexOf('/'), real.lastIndexOf('\\')) + 1);
  if (name.includes('-')) return false;
  return deps.exists(deps.join(deps.dirname(real), 'data', 'flutter_assets'));
}

/**
 * Resolve the binary for [product].
 *
 * [configured] is the executable setting, already trimmed; empty means
 * unset. A configured path that does not exist is reported as such rather
 * than falling through to a search: a user who named a binary wants that
 * one, and silently running a different one is a wrong answer.
 */
export function locateMcpBinary(
  product: McpProductInfo,
  configured: string,
  deps: LocateMcpDeps,
): McpBinaryResolution {
  const suffix = deps.platform === 'win32' ? '.exe' : '';
  const directories = searchDirectories(deps);
  // The default value of SimCrux's existing executable setting is the bare
  // product name, which means "look it up", exactly as an empty value does.
  // Without this the Pro binary would never be preferred there.
  if (configured !== '' && configured !== product.product) {
    if (!/[\\/]/.test(configured)) {
      // A bare name the person chose: looked up on the search path.
      for (const directory of directories) {
        const candidate = deps.join(directory, `${configured}${suffix}`);
        if (deps.exists(candidate)) return { kind: 'found', path: candidate, source: 'setting' };
      }
      return { kind: 'setting-missing', path: configured };
    }
    return deps.exists(configured)
      ? { kind: 'found', path: configured, source: 'setting' }
      : { kind: 'setting-missing', path: configured };
  }
  for (const name of product.executableNames) {
    for (const directory of directories) {
      const candidate = deps.join(directory, `${name}${suffix}`);
      if (deps.exists(candidate) && !isDesktopApp(candidate, deps)) {
        return { kind: 'found', path: candidate, source: 'search' };
      }
    }
  }
  return { kind: 'not-found' };
}
