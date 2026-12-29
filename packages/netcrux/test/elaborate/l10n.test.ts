import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every `vscode.l10n.t('…')` sentence the RTL preview says is in the bundle
 * of every locale the extension ships, translated (not the English copied).
 */
const root = path.resolve(__dirname, '../..');
const sourceDir = path.join(root, 'src', 'elaborate');

function sentences(): string[] {
  const found = new Set<string>();
  for (const file of readdirSync(sourceDir)) {
    if (!file.endsWith('.ts')) continue;
    const text = readFileSync(path.join(sourceDir, file), 'utf8');
    for (const match of text.matchAll(/l10n\.t\(\s*'((?:[^'\\]|\\.)*)'/g)) {
      found.add((match[1] ?? '').replace(/\\'/g, "'"));
    }
  }
  return [...found];
}

function bundle(locale: string): Record<string, string> {
  const name = locale === '' ? 'bundle.l10n.json' : `bundle.l10n.${locale}.json`;
  return JSON.parse(readFileSync(path.join(root, 'l10n', name), 'utf8')) as Record<string, string>;
}

describe('the RTL preview strings', () => {
  const all = sentences();

  it('are found in the sources', () => {
    expect(all.length).toBeGreaterThan(30);
  });

  it('are in the English bundle as themselves', () => {
    const english = bundle('');
    for (const sentence of all) expect(english[sentence], sentence).toBe(sentence);
  });

  it('are translated in zh-hans, ja and ko', () => {
    for (const locale of ['zh-hans', 'ja', 'ko']) {
      const translated = bundle(locale);
      for (const sentence of all) {
        const value = translated[sentence];
        expect(value, `${locale}: ${sentence}`).toBeTruthy();
        // Short labels may coincide; a sentence copied in English may not.
        if (sentence.length > 20) expect(value, `${locale}: ${sentence}`).not.toBe(sentence);
        // Every placeholder survives translation.
        for (const placeholder of sentence.match(/\{\d\}/g) ?? []) {
          expect(value, `${locale}: ${sentence}`).toContain(placeholder);
        }
      }
    }
  });

  it('carry no em dash', () => {
    for (const locale of ['', 'zh-hans', 'ja', 'ko']) {
      const strings = bundle(locale);
      for (const sentence of all) expect(strings[sentence] ?? '', `${locale}: ${sentence}`).not.toContain('—');
    }
  });
});
