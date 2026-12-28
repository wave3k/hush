// SPDX-License-Identifier: AGPL-3.0-or-later
/** Les fenêtres posées par-dessus la page. Elles s'ouvrent en se déployant. */
import { getLocale, t } from '../i18n.ts';
import { formatDate } from '../output.ts';
import { safeLines, safeText } from '../text.ts';
import { width, wrap } from '../tui/canvas.ts';
import { ALL, type Field, type Form } from './forms.ts';
import { newsUrl } from '../news.ts';
import { proposalLines } from '../proposals.ts';
import { takeWidth, windowStart, wrapHard, type Zone } from './layout.ts';
import type { Modal, State } from './model.ts';
import { DURATION, mix, progress, spinner } from './motion.ts';
import type { Color, Painter } from './painter.ts';

interface Frame {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Faux tant que la fenêtre se déploie : son contenu attend. */
  ready: boolean;
}

function frame(p: Painter, state: State, now: number, wanted: number, height: number, title: string, edge: Color = 'accent'): Frame {
  const w = Math.min(wanted, p.cols - 2);
  const h = Math.min(height, p.rows - 2);
  const open = progress(state.modalAt, DURATION.toast, now);
  const shown = Math.max(2, mix(2, h, open));
  const x = Math.floor((p.cols - w) / 2);
  const y = Math.floor((p.rows - h) / 2);
  p.box(x, y + Math.floor((h - shown) / 2), w, shown, edge);
  if (open >= 1) p.put(x + 2, y, ` ${title} `, edge, { bg: 'panel', bold: true, max: w - 4 });
  return { x, y, w, h, ready: open >= 1 };
}

const hint = (p: Painter, at: Frame, pairs: Array<[string, string]>): void => {
  let x = at.x + 2;
  for (const [key, label] of pairs) {
    if (x + width(key) + width(label) + 2 > at.x + at.w) break;
    x = p.put(x, at.y + at.h - 2, key, 'accent', { bg: 'panel', bold: true });
    x = p.put(x + 1, at.y + at.h - 2, label, 'dim', { bg: 'panel' }) + 2;
  }
};

const shownValue = (field: Field): string => {
  if (field.kind === 'choice') return `‹ ${field.value === ALL ? (field.id === 'uses' ? t('illimité') : t('tous')) : field.value} ›`;
  if (field.kind === 'secret') return '•'.repeat([...field.value].length);
  return safeText(field.value);
};

function drawForm(p: Painter, state: State, form: Form, now: number): void {
  const spaced = p.rows >= form.fields.length * 2 + 8;
  const step = spaced ? 2 : 1;
  const at = frame(p, state, now, 66, form.fields.length * step + 6, form.title);
  if (!at.ready) return;
  const room = Math.max(1, at.h - 5);
  const visible = Math.max(1, Math.floor(room / step));
  const first = windowStart(form.fields.length, form.focus, visible);
  form.fields.slice(first, first + visible).forEach((field, offset) => {
    const index = first + offset;
    const y = at.y + 2 + offset * step;
    const focused = index === form.focus;
    const bg: Color = focused ? 'sel' : 'panel';
    p.fill(at.x + 1, y, at.w - 2, 1, bg);
    if (focused) p.put(at.x + 1, y, '▎', 'accent', { bg });
    p.put(at.x + 3, y, field.label, focused ? 'bright' : 'dim', { bg, max: 14 });
    const space = at.w - 22;
    let value = shownValue(field);
    // La fin d'un texte long reste visible : c'est là que l'on tape.
    if (width(value) > space) value = `…${[...value].slice(-(space - 1)).join('')}`;
    const end = p.put(at.x + 18, y, value, focused ? 'bright' : 'text', { bg, max: space });
    if (focused && field.kind !== 'choice') p.put(end, y, '▌', 'accent', { bg });
  });
  const status = form.busy ? `${spinner(now)} ${t('en cours…')}` : (form.error ?? '');
  p.put(at.x + 3, at.y + at.h - 3, status, form.busy ? 'accent' : 'red', { bg: 'panel', max: at.w - 6 });
  hint(p, at, [
    ['↵', form.focus === form.fields.length - 1 ? t('valider') : t('suivant')],
    ['^s', t('enregistrer')],
    ...(form.forced ? [] : ([['esc', t('annuler')]] as Array<[string, string]>)),
  ]);
}

/** Dessine la fenêtre ouverte. `zones` reçoit ses boutons cliquables. */
export function drawModal(p: Painter, state: State, now: number, zones: Zone[] = []): void {
  const modal: Modal | null = state.modal;
  if (!modal) return;
  if (modal.kind === 'form') return drawForm(p, state, modal, now);

  if (modal.kind === 'confirm') {
    const lines = wrap(safeText(modal.message), Math.min(56, p.cols - 6));
    const at = frame(p, state, now, 60, lines.length + 6, modal.title, 'amber');
    if (!at.ready) return;
    lines.slice(0, at.h - 4).forEach((line, i) => p.put(at.x + 2, at.y + 2 + i, line, 'text', { bg: 'panel', max: at.w - 4 }));
    hint(p, at, [[getLocale() === 'fr' ? 'o' : 'y', t('oui')], ['n', t('non')]]);
    return;
  }

  if (modal.kind === 'recovery') {
    // Trois colonnes, neuf lignes : les 24 mots tiennent dès la taille minimale.
    const at = frame(p, state, now, 56, 13, t('Nouvelle clé de secours'), 'amber');
    if (!at.ready) return;
    p.put(at.x + 3, at.y + 2, t('Affichés une seule fois : recopie-les sur papier.'), 'amber', { bg: 'panel', max: at.w - 4 });
    modal.words.forEach((word, i) => {
      p.put(at.x + 3 + (i % 3) * 16, at.y + 3 + Math.floor(i / 3), `${String(i + 1).padStart(2)}. ${word}`, 'bright', { bg: 'panel' });
    });
    hint(p, at, [['n', t('j’ai noté les 24 mots')]]);
    return;
  }

  if (modal.kind === 'proposal') {
    const inner = Math.min(68, p.cols - 6);
    const lines = proposalLines(modal.proposal, modal.value, inner);
    const at = frame(p, state, now, inner + 4, lines.length + 6, `${t('secret proposé')} · ${modal.proposal.id}`, 'amber');
    if (!at.ready) return;
    const room = Math.max(1, at.h - 5);
    const shown = lines.length > room ? lines.slice(0, room - 1) : lines;
    if (modal.value === null && shown.length === lines.length) modal.seen = true;
    shown.forEach((line, i) => {
      p.put(at.x + 2, at.y + 2 + i, line.label, 'dim', { bg: 'panel' });
      p.put(at.x + 2 + line.indent, at.y + 2 + i, line.text, line.tone, { bg: 'panel', max: at.w - 4 - line.indent });
    });
    if (shown.length < lines.length) {
      p.put(at.x + 2, at.y + 2 + shown.length, t('… {n} de plus, dans « hush review »', { n: lines.length - shown.length }), 'amber', { bg: 'panel', max: at.w - 4 });
    }
    if (modal.error) p.put(at.x + 2, at.y + at.h - 3, modal.error, 'red', { bg: 'panel', max: at.w - 4 });
    hint(p, at, [['o', t('ajouter')], ['x', t('refuser')], ['g', modal.value === null ? t('voir') : t('masquer')], ['esc', t('plus tard')]]);
    return;
  }

  if (modal.kind === 'news') {
    const inner = Math.min(68, p.cols - 6);
    const lines: Array<{ text: string; tone: Color }> = modal.failed
      ? [
          { text: t('Le navigateur ne s’est pas ouvert. L’adresse :'), tone: 'amber' },
          ...wrapHard(newsUrl(modal.failed, modal.news.version), inner).map((text) => ({ text, tone: 'bright' as const })),
        ]
      : modal.news.lines.flatMap((line) =>
          wrap(line, inner - 2).map((text, i) => ({ text: `${i ? ' ' : '•'} ${text}`, tone: 'text' as const })),
        );
    const at = frame(p, state, now, inner + 4, lines.length + 7, t('nouveautés · {version}', { version: modal.news.version }));
    if (!at.ready) return;
    const room = Math.max(1, at.h - 7);
    const shown = lines.length > room ? [...lines.slice(0, room - 1), { text: '…', tone: 'dim' as const }] : lines;
    shown.forEach((line, i) => p.put(at.x + 2, at.y + 2 + i, line.text, line.tone, { bg: 'panel', max: at.w - 4 }));
    let x = at.x + 2;
    const y = at.y + at.h - 4;
    for (const [key, kind, label] of [['s', 'site', t('Voir sur le site')], ['g', 'github', t('Voir sur GitHub')]] as const) {
      const text = ` ${key}  ${label} `;
      zones.push({ x, y, w: width(text), kind, index: 0 });
      x = p.put(x, y, text, 'accent', { bg: 'sel', bold: true }) + 2;
    }
    hint(p, at, [['esc', t('fermer')]]);
    return;
  }

  if (modal.kind === 'notice') {
    const inner = Math.min(68, p.cols - 6);
    const lines = modal.lines.flatMap((line) =>
      safeLines(line.text)
        .split('\n')
        // Un jeton n'a pas d'espaces : on le coupe sans rien perdre.
        .flatMap((part) => (part ? (/\s/.test(part) ? wrap(part, inner) : wrapHard(part, inner)) : ['']))
        .map((text) => ({ text, tone: line.tone })),
    );
    const at = frame(p, state, now, inner + 4, lines.length + 5, modal.title);
    if (!at.ready) return;
    const room = at.h - 4;
    lines.slice(0, room).forEach((line, i) => p.put(at.x + 2, at.y + 2 + i, takeWidth(line.text, at.w - 4), line.tone, { bg: 'panel' }));
    if (lines.length > room) p.put(at.x + 2, at.y + at.h - 3, t('agrandis le terminal pour tout voir'), 'amber', { bg: 'panel', max: at.w - 4 });
    hint(p, at, [...(modal.copy !== null ? ([['y', t('copier')]] as Array<[string, string]>) : []), ['esc', t('fermer')]]);
    return;
  }

  if (modal.kind === 'history') {
    const versions = modal.versions;
    const at = frame(p, state, now, 70, Math.min(14, (versions?.length ?? 1) + 5), t('historique · {name}', { name: safeText(modal.name) }));
    if (!at.ready) return;
    if (!versions) {
      p.put(at.x + 2, at.y + 2, `${spinner(now)} ${t('lecture du coffre…')}`, 'dim', { bg: 'panel' });
      return;
    }
    const room = at.h - 4;
    const first = windowStart(versions.length, modal.sel, room);
    versions.slice(first, first + room).forEach((version, offset) => {
      const index = first + offset;
      const y = at.y + 2 + offset;
      const bg: Color = index === modal.sel ? 'sel' : 'panel';
      p.fill(at.x + 1, y, at.w - 2, 1, bg);
      p.put(at.x + 3, y, `v${version.version}`, 'bright', { bg });
      p.put(at.x + 9, y, formatDate(version.createdAt), 'dim', { bg });
      p.put(at.x + 27, y, version.changes.map((change) => t(change)).join(', ') || '—', 'text', { bg, max: at.w - 40 });
      if (version.current) p.put(at.x + at.w - 12, y, t('actuelle'), 'green', { bg, max: 10 });
    });
    hint(p, at, [['↵', t('revenir à cette version')], ['esc', t('fermer')]]);
    return;
  }

  const help: Array<[string, string]> = [
    ['↑↓ j k', t('monter / descendre')],
    ['1…5 tab', t('changer de page')],
    ['↵', t('ouvrir')],
    ['/', t('chercher')],
    ['←→', t('dossier')],
    ['n e x', t('ajouter, modifier, corbeille')],
    ['g y h', t('révéler, copier, historique')],
    ['v', t('revoir les demandes')],
    ['^l', t('verrouiller')],
    ['q', t('quitter')],
  ];
  const at = frame(p, state, now, 56, help.length + 5, t('aide'));
  if (!at.ready) return;
  help.slice(0, at.h - 4).forEach(([key, label], i) => {
    p.put(at.x + 3, at.y + 2 + i, key, 'accent', { bg: 'panel', bold: true });
    p.put(at.x + 14, at.y + 2 + i, label, 'text', { bg: 'panel', max: at.w - 16 });
  });
  hint(p, at, [['esc', t('fermer')]]);
}
