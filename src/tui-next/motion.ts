// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Les animations : courtes, calculées à partir d'une heure de départ, et jamais
 * bloquantes (les touches sont lues pendant qu'elles jouent). Le
 * réglage « Animations » ou HUSH_MOTION=0 les coupe toutes.
 */
import { envVar } from '../env.ts';

export const DURATION = {
  logo: 280,
  tab: 140,
  page: 120,
  rows: 160,
  reveal: 220,
  stamp: 160,
  toast: 140,
  shackle: 260,
} as const;

let wanted = true;
/** Le réglage enregistré. `HUSH_MOTION`, si elle est posée, l'emporte. */
export const setMotion = (on: boolean): void => {
  wanted = on;
};
const enabled = (): boolean => (envVar('MOTION') ? envVar('MOTION') !== '0' : wanted);

/** 0 au départ, 1 à la fin, avec un freinage. `null` : rien n'a commencé, donc terminé. */
export function progress(startedAt: number | null, duration: number, now: number): number {
  if (startedAt === null || !enabled()) return 1;
  const linear = Math.min(1, Math.max(0, (now - startedAt) / duration));
  return 1 - (1 - linear) ** 3;
}

export const running = (startedAt: number | null, duration: number, now: number): boolean =>
  progress(startedAt, duration, now) < 1;

export const mix = (from: number, to: number, ratio: number): number => Math.round(from + (to - from) * ratio);

export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export const spinner = (now: number): string => SPINNER[Math.floor(now / 80) % SPINNER.length]!;
