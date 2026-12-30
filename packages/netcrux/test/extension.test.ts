import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { SHOW_IN_SCHEMATIC_COMMAND, WHAT_DRIVES_THIS_COMMAND, activate, deactivate } from '../src/extension';

describe('netcrux extension entry points', () => {
  it('exports activate and deactivate', () => {
    expect(typeof activate).toBe('function');
    expect(typeof deactivate).toBe('function');
  });
});

describe('command ids', () => {
  it('namespaces the product command under `netcrux.`', () => {
    expect(WHAT_DRIVES_THIS_COMMAND).toBe('netcrux.whatDrivesThis');
    expect(SHOW_IN_SCHEMATIC_COMMAND).toBe('netcrux.showInSchematic');
  });
});

describe('Show in Schematic manifest entry', () => {
  const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as {
    contributes: {
      commands: { command: string; title: string }[];
      menus: { 'editor/context': { command: string; when: string }[] };
    };
  };

  it('is a command with a localized title', () => {
    const entry = manifest.contributes.commands.find((c) => c.command === SHOW_IN_SCHEMATIC_COMMAND);
    expect(entry?.title).toBe('%crux.command.netcrux.showInSchematic.title%');
  });

  it('sits on the editor context menu for exactly the languages What Drives This does', () => {
    const menu = manifest.contributes.menus['editor/context'];
    const showIn = menu.find((m) => m.command === SHOW_IN_SCHEMATIC_COMMAND);
    const drives = menu.find((m) => m.command === WHAT_DRIVES_THIS_COMMAND);
    expect(showIn?.when).toBeDefined();
    expect(showIn?.when).toBe(drives?.when);
  });
});
