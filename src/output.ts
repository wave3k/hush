// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import { SIGNAL, colorSeq, colorValue, type Swatch } from './palette.ts';
import { safeText } from './text.ts';

const useColor =
  Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== 'dumb';

/**
 * Mêmes teintes que la TUI (palette Signal). Le texte est nettoyé avant d'être
 * coloré : un nom ou un libellé ne peut pas piloter le terminal. Les
 * valeurs de secrets ne passent jamais par ici (« get » les écrit telles quelles).
 */
const paint = (swatch: Swatch, raw: string, bold = false): string => {
  const text = safeText(raw);
  return useColor ? `${bold ? '\u001b[1m' : ''}${colorSeq(colorValue(swatch), 'fg')}${text}\u001b[0m` : text;
};

export const ok = (s: string) => paint(SIGNAL.green, s);
export const bad = (s: string) => paint(SIGNAL.red, s);
export const dim = (s: string) => paint(SIGNAL.dim, s);
export const accent = (s: string) => paint(SIGNAL.accent, s);
export const bright = (s: string) => paint(SIGNAL.bright, s, true);
export const warn = (s: string) => paint(SIGNAL.amber, s);

export function out(line = ''): void {
  process.stdout.write(`${line}\n`);
}

export function err(line = ''): void {
  process.stderr.write(`${line}\n`);
}

/** JSON stable : un objet par ligne, pas d'espaces inutiles. */
export function json(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export function jsonLines(values: unknown[]): void {
  for (const value of values) json(value);
}

/**
 * Tableau aligné, sans dépendance. Chaque cellule est nettoyée (noms, raisons,
 * détails peuvent venir d'un agent) ; la couleur se pose après, par `paint`,
 * jamais en passant du texte déjà coloré.
 */
export function table(
  rawRows: string[][],
  headers: string[],
  paint?: (row: number, column: number, cell: string) => string,
): void {
  const rows = rawRows.map((row) => row.map((cell) => safeText(cell)));
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)),
  );
  const format = (cells: string[], index: number | null) =>
    cells
      .map((cell, i) => {
        const padded = i === cells.length - 1 ? cell : cell.padEnd(widths[i]);
        return index !== null && paint ? paint(index, i, padded) : padded;
      })
      .join('  ')
      .trimEnd();

  out(dim(format(headers, null)));
  rows.forEach((row, index) => out(format(row, index)));
}

export const relativeTime = (timestamp: number): string => {
  const diff = Date.now() - timestamp;
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;

  if (diff < minute) return t('à l\'instant');
  if (diff < hour) return t('il y a {n} min', { n: Math.floor(diff / minute) });
  if (diff < day) return t('il y a {n} h', { n: Math.floor(diff / hour) });
  if (diff < 30 * day) return t('il y a {n} j', { n: Math.floor(diff / day) });
  return new Date(timestamp).toISOString().slice(0, 10);
};

/** 2026-11-04 14:32, en heure locale. */
export const formatDate = (timestamp: number): string => {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
};
