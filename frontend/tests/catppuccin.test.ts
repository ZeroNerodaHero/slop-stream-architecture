import assert from 'node:assert/strict';
import { test } from 'node:test';

import { contrast, hex, isDark, PRESET_LABELS, PRESET_NAMES, PRESETS, RETIRED_PRESETS } from '../src/infra/theme.ts';

const FLAVORS = {
  latte: { base: '#eff1f5', mantle: '#e6e9ef', text: '#4c4f69', primary: '#8839ef', dark: false },
  frappe: { base: '#303446', mantle: '#292c3c', text: '#c6d0f5', primary: '#8caaee', dark: true },
  macchiato: { base: '#24273a', mantle: '#1e2030', text: '#cad3f5', primary: '#8aadf4', dark: true },
  mocha: { base: '#1e1e2e', mantle: '#181825', text: '#cdd6f4', primary: '#89b4fa', dark: true }
} as const;

test('the four catppuccin flavors replace bsod', () => {
  assert.ok(!(PRESET_NAMES as string[]).includes('bsod'));
  for (const name of Object.keys(FLAVORS)) assert.ok((PRESET_NAMES as string[]).includes(name), name);
  assert.equal(PRESET_LABELS.frappe, 'frappé');
});

test('each flavor keeps its official base, mantle, text and accent', () => {
  for (const [name, f] of Object.entries(FLAVORS)) {
    const p = PRESETS[name as keyof typeof FLAVORS];
    assert.equal(hex(p.background), f.base, name);
    assert.equal(hex(p.backgroundSecondary), f.mantle, name);
    assert.equal(hex(p.textPrimary), f.text, name);
    assert.equal(hex(p.primaryColor), f.primary, name);
    assert.equal(isDark(p.background), f.dark, name);
  }
});

test('each flavor accent and text pass AA on the page', () => {
  for (const name of Object.keys(FLAVORS)) {
    const p = PRESETS[name as keyof typeof FLAVORS];
    assert.ok(contrast(p.primaryColor, p.background) >= 4.5, `${name} accent ${contrast(p.primaryColor, p.background).toFixed(2)}`);
    assert.ok(contrast(p.textPrimary, p.background) >= 4.5, `${name} text`);
    assert.ok(contrast(p.textSecondary, p.backgroundTertiary) >= 4.5, `${name} secondary text`);
    assert.ok(contrast(p.increase, p.backgroundTertiary) >= 3, `${name} increase`);
    assert.ok(contrast(p.decrease, p.backgroundTertiary) >= 3, `${name} decrease`);
  }
});

test('a saved bsod falls back to mocha', () => {
  assert.equal(RETIRED_PRESETS.bsod, 'mocha');
});
