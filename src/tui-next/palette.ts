// SPDX-License-Identifier: AGPL-3.0-or-later
/** Les couleurs de la nouvelle TUI : la palette « Signal » du projet, en 24 bits. */
import { SIGNAL } from '../palette.ts';

const hex = (name: keyof typeof SIGNAL): string => `#${SIGNAL[name].hex}`;

export const THEME = {
  bg: hex('black'),
  panel: hex('bgModal'),
  sel: hex('bgSel'),
  text: hex('text'),
  bright: hex('bright'),
  dim: hex('dim'),
  border: hex('border'),
  accent: hex('accent'),
  green: hex('green'),
  red: hex('red'),
  amber: hex('amber'),
} as const;
