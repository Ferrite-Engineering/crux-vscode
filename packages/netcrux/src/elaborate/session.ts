/**
 * One RTL preview over its lifetime: the first elaboration, then one per save
 * of a file of the design, debounced, once the preview has been shown.
 *
 * The session keeps the tops the user chose ([TopChoice]), so a save
 * re-elaborates without asking again, and runs one elaboration at a time: a
 * save while a run is still going cancels it and starts again after the quiet
 * period. The design is resolved again on every run, so a filelist or
 * manifest edit (a source added, a top changed) takes effect on its save.
 *
 * Free of `vscode`, so the reload rules are tested directly; `rtl-preview.ts`
 * supplies the environment.
 */
import type { DesignResolution, RtlDesign } from './design';
import { NO_TOP_CHOICE, type ElaborationOutcome, type TopChoice } from './elaborate';

/** Quiet period after a save before the design is elaborated again. */
export const SAVE_DEBOUNCE_MS = 500;

/** What a session needs. */
export interface SessionDeps {
  readonly resolve: (target: string) => Promise<DesignResolution>;
  readonly elaborate: (design: RtlDesign, chosen: TopChoice, signal: AbortSignal) => Promise<ElaborationOutcome>;
  /** Called with every run's result, for the Problems panel, messages and the preview. */
  readonly report: (result: SessionRunResult, reason: 'open' | 'save') => Promise<void>;
  readonly setTimer: (callback: () => void, ms: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
}

/** One run: the design refused, or what elaborating it gave. */
export type SessionRunResult =
  | { readonly kind: 'refused'; readonly resolution: Extract<DesignResolution, { kind: 'refused' }> }
  | { readonly kind: 'netlist'; readonly netlist: string }
  | { readonly kind: 'elaborated'; readonly design: RtlDesign; readonly outcome: ElaborationOutcome };

export class RtlPreviewSession {
  private chosen: TopChoice = NO_TOP_CHOICE;
  private running: AbortController | undefined;
  private timer: unknown;
  private lastDesign: RtlDesign | undefined;
  private disposed = false;
  private previewShown = false;

  constructor(
    readonly target: string,
    private readonly deps: SessionDeps,
  ) {}

  /** The tops kept for the next run. */
  get topChoice(): TopChoice {
    return this.chosen;
  }

  /** The design of the last run that resolved one. */
  get design(): RtlDesign | undefined {
    return this.lastDesign;
  }

  /** Whether the preview has been opened on this session's netlist. */
  get shown(): boolean {
    return this.previewShown;
  }

  /** The preview is open: from now on a save of a design file elaborates again. */
  markShown(): void {
    this.previewShown = true;
  }

  /** Whether [fsPath] (a real path) is a file of the design, or lies in one of its include folders. */
  covers(fsPath: string, foldsCase: boolean): boolean {
    const design = this.lastDesign;
    if (design === undefined) return false;
    const key = (p: string): string => (foldsCase ? p.toLowerCase() : p);
    const wanted = key(fsPath);
    if (design.designFiles.some((file) => key(file) === wanted)) return true;
    return design.includeDirs.some((dir) => {
      const prefix = key(dir.endsWith('/') || dir.endsWith('\\') ? dir : `${dir}${dir.includes('\\') ? '\\' : '/'}`);
      return wanted.startsWith(prefix);
    });
  }

  /** Elaborate now, cancelling any run still going. */
  async run(reason: 'open' | 'save'): Promise<SessionRunResult | undefined> {
    if (this.disposed) return undefined;
    this.running?.abort();
    const controller = new AbortController();
    this.running = controller;
    const resolution = await this.deps.resolve(this.target);
    if (controller.signal.aborted || this.disposed) return undefined;
    let result: SessionRunResult;
    if (resolution.kind === 'refused') {
      result = { kind: 'refused', resolution };
    } else if (resolution.kind === 'netlist') {
      result = { kind: 'netlist', netlist: resolution.netlist };
    } else {
      this.lastDesign = resolution;
      const outcome = await this.deps.elaborate(resolution, this.chosen, controller.signal);
      // A newer run took over while this one was going: its result counts.
      if (this.running !== controller || this.disposed) return undefined;
      if (outcome.kind === 'ok') this.chosen = outcome.chosen;
      result = { kind: 'elaborated', design: resolution, outcome };
    }
    if (this.running === controller) this.running = undefined;
    await this.deps.report(result, reason);
    return result;
  }

  /**
   * A file of the design was saved: elaborate again after the quiet period.
   * Only once a preview has been shown: a first open that was cancelled, or
   * that failed, does not keep running Yosys (or asking for a top) on every
   * save; the command run again starts over.
   */
  saved(): void {
    if (this.disposed || !this.previewShown) return;
    if (this.timer !== undefined) this.deps.clearTimer(this.timer);
    this.timer = this.deps.setTimer(() => {
      this.timer = undefined;
      void this.run('save');
    }, SAVE_DEBOUNCE_MS);
  }

  /** Cancel the run going now, if any. */
  cancel(): void {
    this.running?.abort();
  }

  /** Forget the kept tops: the next run asks again where a choice is needed. */
  forgetTop(): void {
    this.chosen = NO_TOP_CHOICE;
  }

  dispose(): void {
    this.disposed = true;
    this.running?.abort();
    if (this.timer !== undefined) this.deps.clearTimer(this.timer);
  }
}
