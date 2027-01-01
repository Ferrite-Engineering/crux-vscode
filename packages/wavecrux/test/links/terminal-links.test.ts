import { describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import {
  registerWaveformTerminalLinks,
  terminalOutcomeMessage,
  waveformTerminalStrings,
} from '../../src/links/terminal-links';
import { WaveformTerminalTab, WaveformTerminalTargets } from '../../src/links/terminal-targets';

// The shared mock auto-mocks `window`, which cannot hand a registered provider
// back, so this file supplies the three pieces the provider module touches.
const registered = vi.hoisted((): { provider: unknown } => ({ provider: undefined }));
vi.mock('vscode', () => ({
  l10n: {
    t: (message: string, ...args: unknown[]) => message.replace(/\{(\d+)\}/g, (_m, i) => String(args[Number(i)])),
  },
  TerminalLink: class {
    constructor(
      public startIndex: number,
      public length: number,
      public tooltip: string,
    ) {}
  },
  window: {
    registerTerminalLinkProvider: (p: unknown) => {
      registered.provider = p;
      return { dispose: () => {} };
    },
    showInformationMessage: () => Promise.resolve(undefined),
    showErrorMessage: () => Promise.resolve(undefined),
  },
}));

type Provider = vscode.TerminalLinkProvider<vscode.TerminalLink>;

function register(targets: WaveformTerminalTargets, lines: string[] = []): Provider {
  registered.provider = undefined;
  registerWaveformTerminalLinks({
    context: { subscriptions: [] } as unknown as vscode.ExtensionContext,
    targets,
    log: (line) => lines.push(line),
  });
  return registered.provider as Provider;
}

const VCD = '$scope module top $end $scope module u $end $var wire 1 ! clk $end $upscope $end $upscope $end $enddefinitions $end\n';

function adoptTab(targets: WaveformTerminalTargets, formatToken = 'vcd', asked: unknown[] = []): void {
  const bytes = new TextEncoder().encode(VCD);
  const tab = new WaveformTerminalTab({
    fileName: 'a.vcd',
    formatToken,
    headerSource: { totalBytes: bytes.byteLength, read: (o, l) => Promise.resolve(bytes.subarray(o, o + l)) },
    highlights: { request: () => Promise.resolve({ outcome: 'honored' }) },
    load: { wait: () => Promise.resolve('loaded') },
    // A time click is the app's set_cursor; this app clamps it.
    wcp: {
      request: (request) => {
        if (request.command === 'wavecrux.lookupNames') {
          asked.push(request);
          return Promise.resolve({ outcome: 'ok', result: { names: { 'top.u.clk': 'variable' } } });
        }
        return Promise.resolve({ outcome: 'ok', result: {}, tick: 0, timeReason: 'clamped' });
      },
    },
    reveal: () => {},
  });
  targets.adopt(tab.target);
}

const context = (line: string): vscode.TerminalLinkContext => ({ line }) as unknown as vscode.TerminalLinkContext;

describe('the terminal link provider', () => {
  it('offers nothing while no waveform is open', async () => {
    const provider = register(new WaveformTerminalTargets());
    expect(await provider.provideTerminalLinks(context('@ 50000 top.u.clk'), undefined as never)).toEqual([]);
  });

  it('offers a time, a variable and a scope', async () => {
    const targets = new WaveformTerminalTargets();
    adoptTab(targets);
    const provider = register(targets);
    const links = (await provider.provideTerminalLinks(context('@ 50000 top.u.clk in top.u'), undefined as never)) ?? [];
    const tooltips = links.map((link) => link.tooltip);
    expect(tooltips).toEqual([
      waveformTerminalStrings.timeTooltip('50000'),
      waveformTerminalStrings.variableTooltip('top.u.clk'),
      waveformTerminalStrings.scopeTooltip('top.u'),
    ]);
  });

  // The app's answer for an FST: it has `top.u.clk` and no `top.u.gone`.
  it('links the names the app says an FST dump has, and no others', async () => {
    const targets = new WaveformTerminalTargets();
    const asked: unknown[] = [];
    adoptTab(targets, 'fst', asked);
    const links =
      (await register(targets).provideTerminalLinks(context('@ 50000 top.u.clk top.u.gone'), undefined as never)) ?? [];
    expect(links.map((link) => link.tooltip)).toEqual([
      waveformTerminalStrings.timeTooltip('50000'),
      waveformTerminalStrings.variableTooltip('top.u.clk'),
    ]);
    expect(asked).toEqual([{ command: 'wavecrux.lookupNames', data: { names: ['top.u.clk', 'top.u.gone'] } }]);
    await register(targets).provideTerminalLinks(context('@ 5 no dotted name'), undefined as never);
    expect(asked).toHaveLength(1);
  });

  it('writes the app\'s reason to the log when the cursor is not at the time', async () => {
    const targets = new WaveformTerminalTargets();
    adoptTab(targets);
    const lines: string[] = [];
    const provider = register(targets, lines);
    const link = ((await provider.provideTerminalLinks(context('top.u.clk'), undefined as never)) ?? [])[0]!;
    await provider.handleTerminalLink(link);
    expect(lines.join('\n')).toContain('terminal link: name selected');
    const time = ((await provider.provideTerminalLinks(context('@ 5'), undefined as never)) ?? [])[0]!;
    await provider.handleTerminalLink(time);
    expect(lines.join('\n')).toContain('terminal link: time time-not-exact (clamped)');
  });
});

describe('terminalOutcomeMessage', () => {
  it('is silent for a click that worked', () => {
    expect(terminalOutcomeMessage({ kind: 'placed' }, 'a.vcd', '5')).toBeUndefined();
    expect(terminalOutcomeMessage({ kind: 'selected' }, 'a.vcd', 'x')).toBeUndefined();
  });

  it('says a panel did not answer, whatever the reason the log carries', () => {
    expect(terminalOutcomeMessage({ kind: 'not-answered', detail: 'older viewer' }, 'a.vcd', '5')).toBe(
      'The waveform panel for a.vcd did not answer.',
    );
  });
});
