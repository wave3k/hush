// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from 'bun:test';
import { SIGNAL, colorSeq, colorValue, supportsTruecolor } from '../src/palette.ts';

describe('palette Signal', () => {
  test('24 bits si le terminal l’annonce, sinon 256 couleurs', () => {
    expect(supportsTruecolor({ COLORTERM: 'truecolor' })).toBe(true);
    expect(supportsTruecolor({ COLORTERM: '24bit' })).toBe(true);
    expect(supportsTruecolor({})).toBe(false);
  });

  test('séquences ANSI', () => {
    expect(colorSeq(colorValue(SIGNAL.accent, false), 'fg')).toBe('\x1b[38;5;220m');
    expect(colorSeq(colorValue(SIGNAL.accent, true), 'fg')).toBe('\x1b[38;2;245;211;40m');
    expect(colorSeq(colorValue(SIGNAL.bgSel, true), 'bg')).toBe('\x1b[48;2;51;51;47m');
    expect(colorSeq(colorValue(SIGNAL.bgSel, false), 'bg')).toBe('\x1b[48;5;236m');
  });

  test('chaque teinte a un code xterm valide et un hex à 6 chiffres', () => {
    for (const swatch of Object.values(SIGNAL)) {
      expect(swatch.hex).toMatch(/^[0-9a-f]{6}$/);
      expect(swatch.code).toBeGreaterThanOrEqual(16);
      expect(swatch.code).toBeLessThanOrEqual(255);
    }
  });
});
