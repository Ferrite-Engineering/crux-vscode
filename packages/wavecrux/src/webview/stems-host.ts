/**
 * Generate RTL Stems from a WaveCrux panel: the extension host's half.
 *
 * The app's Generate RTL Stems dialog parses HDL sources and writes a
 * `.stems` file. A webview can do neither (the app's own file reads failed
 * with `Unsupported operation: _Namespace`), so under this extension the
 * dialog asks the host, and the host does them with `workspace.fs`, which is
 * what makes it work on Remote WSL, SSH and containers too: there the
 * extension host runs beside the files and `node:fs` on the UI side would
 * read the wrong machine.
 *
 * ### The webview never names a path
 *
 * A pick request carries a request id and a mode (`files` or `folder`), and
 * nothing else. A save request carries a request id, a bare suggested file
 * name and the stems text. Any other field, a path above all, is refused
 * before a dialog is shown. The host reads only the URIs its own open dialog
 * returned (and, for a folder, the HDL files under it), and writes only to
 * the URI its own save dialog returned. So nothing a webview can post can
 * steer a read or a write to a place the user did not choose in the host's
 * own UI.
 *
 * ### Bounds
 *
 * At most [MAX_STEMS_SOURCE_FILES] files and [MAX_STEMS_SOURCE_BYTES] of
 * source per pick, refused with a stated reason before the excess is read;
 * at most [MAX_STEMS_SAVE_BYTES] of stems per save, which is the size the
 * stems index parses, so a saved file is always one annotation can read. One
 * host dialog per panel at a time. The app decodes the same caps on its side
 * (`host_bridge_messages.dart`), and a test on each side pins every literal.
 *
 * No `vscode` import: the dialogs and the filesystem arrive through
 * [StemsHostFs], so every rule above is testable without an extension host.
 * `stems-host-vscode.ts` is the thin adapter.
 */
import { hostBridgeFrame, type HostBridgeFrame } from './open-waveform';

/** Host to app: open the Generate RTL Stems dialog. Mirrors `kHostBridgeStemsOpenDialogKind`. */
export const STEMS_OPEN_DIALOG_KIND = 'crux.stems_open_dialog';
/** App to host: show the open dialog. Mirrors `kHostBridgeStemsPickSourcesKind`. */
export const STEMS_PICK_SOURCES_KIND = 'crux.stems_pick_sources';
/** Host to app: what was picked. Mirrors `kHostBridgeStemsPickSourcesResultKind`. */
export const STEMS_PICK_SOURCES_RESULT_KIND = 'crux.stems_pick_sources_result';
/** App to host: save this text. Mirrors `kHostBridgeStemsSaveKind`. */
export const STEMS_SAVE_KIND = 'crux.stems_save';
/** Host to app: where it was saved. Mirrors `kHostBridgeStemsSaveResultKind`. */
export const STEMS_SAVE_RESULT_KIND = 'crux.stems_save_result';

/** Most files one pick may carry. Mirrors `kHostBridgeMaxStemsSourceFiles`. */
export const MAX_STEMS_SOURCE_FILES = 4096;
/** Most UTF-8 bytes of source one pick may carry. Mirrors `kHostBridgeMaxStemsSourceBytes`. */
export const MAX_STEMS_SOURCE_BYTES = 32 * 1024 * 1024;
/** Most UTF-8 bytes of stems one save may write. Mirrors `kHostBridgeMaxStemsSaveBytes`. */
export const MAX_STEMS_SAVE_BYTES = 16 * 1024 * 1024;
/** Longest request id accepted. Mirrors `kHostBridgeMaxStemsRequestIdLength`. */
export const MAX_STEMS_REQUEST_ID_LENGTH = 64;
/**
 * Most directory entries one folder walk visits, files and folders together.
 * Bounds a walk over a tree with few HDL files and very many other entries
 * (a checked-in build directory), which the file cap alone would not.
 */
export const MAX_STEMS_WALK_ENTRIES = 65_536;

/**
 * The HDL extensions a folder walk collects, and the open dialog's filter.
 * Mirrors `kHdlSourceExtensions` in the app's `generate_stems_dialog.dart`.
 */
export const HDL_SOURCE_EXTENSIONS: readonly string[] = ['v', 'sv', 'vh', 'svh', 'vhd', 'vhdl'];

/** Why a request was refused. The first three mirror the app's `kHostBridgeStemsReason*`. */
export type StemsRefusal = 'too_many_files' | 'too_large' | 'malformed' | 'busy' | 'unreadable' | 'unwritable';

/** One directory entry, as [StemsHostFs.readDirectory] reports it. */
export interface StemsDirEntry<U> {
  readonly uri: U;
  /** `other` covers symbolic links to folders, which a walk never follows. */
  readonly kind: 'file' | 'directory' | 'other';
}

/** What [StemsHostBridge] needs from VS Code. `U` is `vscode.Uri` in the extension. */
export interface StemsHostFs<U> {
  /** `showOpenDialog`: several HDL files, or one folder. `undefined` or empty when dismissed. */
  pickSources(mode: 'files' | 'folder'): Promise<readonly U[] | undefined>;
  /** `showSaveDialog`, pre-filled with [suggestedName]. `undefined` when dismissed. */
  pickSaveTarget(suggestedName: string): Promise<U | undefined>;
  /** `workspace.fs.readDirectory`. */
  readDirectory(dir: U): Promise<readonly StemsDirEntry<U>[]>;
  /** `workspace.fs.readFile`. */
  readFile(uri: U): Promise<Uint8Array>;
  /** `workspace.fs.writeFile`. */
  writeFile(uri: U, bytes: Uint8Array): Promise<void>;
  /** The path the stems file records and the app shows: `Uri.fsPath`. */
  pathOf(uri: U): string;
}

/** What [StemsHostBridge] needs from the panel it speaks for. */
export interface StemsHostBridgeOptions<U> {
  /** `Webview.postMessage`. */
  readonly post: (frame: HostBridgeFrame) => PromiseLike<boolean> | boolean;
  readonly fs: StemsHostFs<U>;
  /** Told the URI of every stems file written, so the stems index can load it at once. */
  readonly onSaved?: (uri: U) => void;
}

/** The frame the `EDACrux: Generate RTL Stems` command posts to a panel. */
export function stemsOpenDialogFrame(): HostBridgeFrame {
  return hostBridgeFrame({ kind: STEMS_OPEN_DIALOG_KIND, payload: {} });
}

/** Whether [path]'s extension is one [HDL_SOURCE_EXTENSIONS] names, ignoring case. */
export function isHdlSourcePath(path: string): boolean {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  return HDL_SOURCE_EXTENSIONS.includes(name.slice(dot + 1).toLowerCase());
}

type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly requestId?: string };

function requestIdOf(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= MAX_STEMS_REQUEST_ID_LENGTH ? raw : undefined;
}

/** True when [payload] has exactly the keys in [allowed] and no others. */
function hasOnlyKeys(payload: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(payload).every((key) => allowed.includes(key));
}

/** Decodes a pick request strictly: exactly `request_id` and `mode`. */
export function parsePickRequest(payload: unknown): Parsed<{ requestId: string; mode: 'files' | 'folder' }> {
  if (typeof payload !== 'object' || payload === null) return { ok: false };
  const fields = payload as Record<string, unknown>;
  const requestId = requestIdOf(fields.request_id);
  if (requestId === undefined) return { ok: false };
  const mode = fields.mode;
  if (!hasOnlyKeys(fields, ['request_id', 'mode']) || (mode !== 'files' && mode !== 'folder')) {
    return { ok: false, requestId };
  }
  return { ok: true, value: { requestId, mode } };
}

/**
 * A suggested file name, or `undefined` when it is not a bare name.
 *
 * A separator, a NUL, `.` or `..` would make the name a path, and the
 * webview never names a path. A name without the `.stems` suffix gets it, so
 * the stems index's `**\/*.stems` watcher sees the file.
 */
export function bareStemsName(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 255) return undefined;
  if (/[/\\\0]/.test(raw) || raw === '.' || raw === '..') return undefined;
  return raw.toLowerCase().endsWith('.stems') ? raw : `${raw}.stems`;
}

/** Decodes a save request strictly: exactly `request_id`, `suggested_name` and `text`. */
export function parseSaveRequest(payload: unknown): Parsed<{ requestId: string; name: string; text: string }> {
  if (typeof payload !== 'object' || payload === null) return { ok: false };
  const fields = payload as Record<string, unknown>;
  const requestId = requestIdOf(fields.request_id);
  if (requestId === undefined) return { ok: false };
  const name = bareStemsName(fields.suggested_name);
  const text = fields.text;
  if (!hasOnlyKeys(fields, ['request_id', 'suggested_name', 'text']) || name === undefined || typeof text !== 'string') {
    return { ok: false, requestId };
  }
  return { ok: true, value: { requestId, name, text } };
}

class Refused extends Error {
  constructor(readonly reason: StemsRefusal) {
    super(reason);
  }
}

/**
 * One waveform panel's Generate RTL Stems requests.
 *
 * One per panel, beside its `WebviewValueSource` and `WebviewHighlightTarget`,
 * and routed the same way: [accept] is one more claimant on the panel's single
 * CXP router. Closed with the panel; an answer that completes after that is
 * not posted.
 */
export class StemsHostBridge<U> {
  private busy = false;
  private closed = false;
  private readonly work = new Set<Promise<void>>();

  constructor(private readonly options: StemsHostBridgeOptions<U>) {}

  /** Stop answering. Called when the panel is disposed. */
  close(): void {
    this.closed = true;
  }

  /** Resolves once every request in flight has been answered. Test observability. */
  async idle(): Promise<void> {
    while (this.work.size > 0) await Promise.all([...this.work]);
  }

  /**
   * Route one inbound CXP envelope. Returns whether it was ours.
   *
   * A pick or save request is always claimed, even one this refuses or one
   * with no usable request id (answered with nothing, since there is no id
   * to answer): an unclaimed request would be logged as an unexplained frame.
   */
  accept(envelope: unknown): boolean {
    if (typeof envelope !== 'object' || envelope === null) return false;
    const { kind, payload } = envelope as { kind?: unknown; payload?: unknown };
    if (kind !== STEMS_PICK_SOURCES_KIND && kind !== STEMS_SAVE_KIND) return false;
    const job = kind === STEMS_PICK_SOURCES_KIND ? this.pick(payload) : this.save(payload);
    this.work.add(job);
    void job.finally(() => this.work.delete(job));
    return true;
  }

  private async pick(payload: unknown): Promise<void> {
    const parsed = parsePickRequest(payload);
    if (!parsed.ok) {
      if (parsed.requestId !== undefined) this.refusePick(parsed.requestId, 'malformed');
      return;
    }
    const { requestId, mode } = parsed.value;
    if (this.busy) {
      this.refusePick(requestId, 'busy');
      return;
    }
    this.busy = true;
    try {
      const picked = await this.options.fs.pickSources(mode);
      if (picked === undefined || picked.length === 0) {
        this.answer(STEMS_PICK_SOURCES_RESULT_KIND, { request_id: requestId, outcome: 'cancelled' });
        return;
      }
      const files = mode === 'folder' ? await this.walk(picked[0]!) : picked;
      if (files.length > MAX_STEMS_SOURCE_FILES) throw new Refused('too_many_files');
      const sources = await this.read(files);
      this.answer(STEMS_PICK_SOURCES_RESULT_KIND, { request_id: requestId, outcome: 'picked', sources });
    } catch (error) {
      this.refusePick(requestId, error instanceof Refused ? error.reason : 'unreadable');
    } finally {
      this.busy = false;
    }
  }

  /**
   * Every HDL file under [root], depth first, sorted by name at each level so
   * the order does not depend on the filesystem. Symbolic links to folders
   * are not followed, which is what keeps a link cycle finite. A subfolder
   * that cannot be read is skipped; the root failing is a refusal.
   */
  private async walk(root: U): Promise<U[]> {
    const found: U[] = [];
    let visited = 0;
    const visit = async (dir: U, isRoot: boolean): Promise<void> => {
      let entries: readonly StemsDirEntry<U>[];
      try {
        entries = await this.options.fs.readDirectory(dir);
      } catch (error) {
        if (isRoot) throw error;
        return;
      }
      const fs = this.options.fs;
      const sorted = [...entries].sort((a, b) => (fs.pathOf(a.uri) < fs.pathOf(b.uri) ? -1 : 1));
      for (const entry of sorted) {
        visited++;
        if (visited > MAX_STEMS_WALK_ENTRIES) throw new Refused('too_many_files');
        if (entry.kind === 'directory') {
          await visit(entry.uri, false);
        } else if (entry.kind === 'file' && isHdlSourcePath(fs.pathOf(entry.uri))) {
          found.push(entry.uri);
          // One past the cap is enough to refuse; there is no need to find the rest.
          if (found.length > MAX_STEMS_SOURCE_FILES) throw new Refused('too_many_files');
        }
      }
    };
    await visit(root, true);
    return found;
  }

  /** Reads [files] in order, refusing as soon as the running total passes the byte cap. */
  private async read(files: readonly U[]): Promise<{ path: string; text: string }[]> {
    const decoder = new TextDecoder('utf-8');
    const sources: { path: string; text: string }[] = [];
    let total = 0;
    for (const uri of files) {
      const bytes = await this.options.fs.readFile(uri);
      total += bytes.byteLength;
      if (total > MAX_STEMS_SOURCE_BYTES) throw new Refused('too_large');
      sources.push({ path: this.options.fs.pathOf(uri), text: decoder.decode(bytes) });
    }
    return sources;
  }

  private async save(payload: unknown): Promise<void> {
    const parsed = parseSaveRequest(payload);
    if (!parsed.ok) {
      if (parsed.requestId !== undefined) this.refuseSave(parsed.requestId, 'malformed');
      return;
    }
    const { requestId, name, text } = parsed.value;
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > MAX_STEMS_SAVE_BYTES) {
      this.refuseSave(requestId, 'too_large');
      return;
    }
    if (this.busy) {
      this.refuseSave(requestId, 'busy');
      return;
    }
    this.busy = true;
    try {
      const target = await this.options.fs.pickSaveTarget(name);
      if (target === undefined) {
        this.answer(STEMS_SAVE_RESULT_KIND, { request_id: requestId, outcome: 'cancelled' });
        return;
      }
      try {
        await this.options.fs.writeFile(target, bytes);
      } catch {
        this.refuseSave(requestId, 'unwritable');
        return;
      }
      this.options.onSaved?.(target);
      this.answer(STEMS_SAVE_RESULT_KIND, {
        request_id: requestId,
        outcome: 'saved',
        path: this.options.fs.pathOf(target),
      });
    } catch {
      this.refuseSave(requestId, 'unwritable');
    } finally {
      this.busy = false;
    }
  }

  private refusePick(requestId: string, reason: StemsRefusal): void {
    this.answer(STEMS_PICK_SOURCES_RESULT_KIND, { request_id: requestId, outcome: 'refused', reason });
  }

  private refuseSave(requestId: string, reason: StemsRefusal): void {
    this.answer(STEMS_SAVE_RESULT_KIND, { request_id: requestId, outcome: 'refused', reason });
  }

  private answer(kind: string, payload: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      void Promise.resolve(this.options.post(hostBridgeFrame({ kind, payload }))).catch(() => {});
    } catch {
      // A disposed webview's post can throw; there is nobody left to answer.
    }
  }
}

/** One waveform panel, as the Generate RTL Stems command sees it. */
export interface StemsDialogTarget {
  /** Whether the panel is the active editor tab: `WebviewPanel.active`. */
  isActive(): boolean;
  /** Post [stemsOpenDialogFrame] to the panel. */
  openDialog(): void;
}

/**
 * The waveform panels the command can open the dialog in.
 *
 * A panel is adopted once its waveform is on its way (the app is listening by
 * then) and released when it is disposed or its context is released. The
 * command prefers the active tab; with none active (the focus is in the
 * terminal, say) it uses the most recently adopted, the same rule the
 * inbound-highlight stack in `extension.ts` uses.
 */
export class StemsDialogTargets {
  private readonly targets: StemsDialogTarget[] = [];

  adopt(target: StemsDialogTarget): () => void {
    this.targets.push(target);
    return () => {
      const index = this.targets.indexOf(target);
      if (index >= 0) this.targets.splice(index, 1);
    };
  }

  /** The panel the command should use, or `undefined` when none is open. */
  current(): StemsDialogTarget | undefined {
    for (let i = this.targets.length - 1; i >= 0; i--) {
      if (this.targets[i]!.isActive()) return this.targets[i];
    }
    return this.targets[this.targets.length - 1];
  }
}

/** What `EDACrux: Generate RTL Stems` did. */
export type GenerateStemsCommandOutcome = 'opened' | 'no-panel';

/**
 * The `wavecrux.generateRtlStems` command: open the dialog in the current
 * waveform panel, or, with none open, say how to get one.
 */
export function runGenerateRtlStems(
  targets: StemsDialogTargets,
  showInfo: (message: string) => void,
  noPanelMessage: string,
): GenerateStemsCommandOutcome {
  const target = targets.current();
  if (target === undefined) {
    showInfo(noPanelMessage);
    return 'no-panel';
  }
  target.openDialog();
  return 'opened';
}
