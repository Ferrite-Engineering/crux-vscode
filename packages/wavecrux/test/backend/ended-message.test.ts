import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { backendEndedMessage } from '../../src/backend/ended-message';
import type { BackendEndReason } from '../../src/backend/relay';

// The warning for a backend that stopped under an open tab. Each reason is
// one whole sentence in every shipped bundle; the only arguments are the
// file's name, an exit code and a signal name, never English words from the
// relay or the process's stderr.
const calls = vi.hoisted((): { key: string; args: unknown[] }[] => []);
vi.mock('vscode', () => ({
  l10n: {
    t: (message: string, ...args: unknown[]) => {
      calls.push({ key: message, args });
      return message.replace(/\{(\d+)\}/g, (_m, i) => String(args[Number(i)]));
    },
  },
}));

const LOCALES = ['', 'ja', 'ko', 'zh-hans'];
const L10N_DIR = fileURLToPath(new URL('../../l10n', import.meta.url));

function bundle(locale: string): Record<string, string> {
  const file = path.join(L10N_DIR, locale ? `bundle.l10n.${locale}.json` : 'bundle.l10n.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>;
}

function messageFor(reason: BackendEndReason): { text: string; key: string; args: unknown[] } {
  calls.length = 0;
  const text = backendEndedMessage('dump.vcd', reason);
  expect(calls).toHaveLength(1);
  const call = calls[0];
  if (call === undefined) throw new Error('no l10n.t call');
  return { text, ...call };
}

describe('backendEndedMessage', () => {
  it('says an exit code in one sentence, with no nested wording', () => {
    const { text, args } = messageFor({ kind: 'exit', code: 3 });
    expect(text).toBe(
      'The WaveCrux backend for dump.vcd exited with code 3. Close the tab and open the file again to restart it.',
    );
    expect(args).toEqual(['dump.vcd', 3]);
  });

  it('says a signal by its name', () => {
    const { text, args } = messageFor({ kind: 'signal', signal: 'SIGSEGV' });
    expect(text).toBe(
      'The WaveCrux backend for dump.vcd was stopped by signal SIGSEGV. Close the tab and open the file again to restart it.',
    );
    expect(args).toEqual(['dump.vcd', 'SIGSEGV']);
  });

  it('points at the output for a protocol failure, passing no words of its own', () => {
    for (const reason of [{ kind: 'protocol' }, { kind: 'start' }] as const) {
      const { text, args } = messageFor(reason);
      expect(text).toBe(
        'The WaveCrux backend for dump.vcd stopped unexpectedly. The WaveCrux output says why. Close the tab and open the file again to restart it.',
      );
      expect(args).toEqual(['dump.vcd']);
    }
  });

  it('uses only keys every shipped bundle translates, and the old nested key is gone', () => {
    const reasons: BackendEndReason[] = [
      { kind: 'exit', code: 1 },
      { kind: 'signal', signal: 'SIGKILL' },
      { kind: 'protocol' },
    ];
    const keys = reasons.map((reason) => messageFor(reason).key);
    for (const locale of LOCALES) {
      const entries = bundle(locale);
      for (const key of keys) {
        const translated = entries[key];
        expect(translated, `${locale || 'en'}: ${key}`).toBeDefined();
        // Placeholders survive translation.
        for (const placeholder of key.match(/\{\d+\}/g) ?? []) expect(translated).toContain(placeholder);
        if (locale !== '') expect(translated).not.toBe(key);
      }
      expect(Object.keys(entries).filter((k) => k.includes('stopped ({1})'))).toEqual([]);
    }
  });
});
