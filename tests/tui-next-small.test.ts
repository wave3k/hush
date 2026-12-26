// SPDX-License-Identifier: AGPL-3.0-or-later
/** Terminal trop petit : l'écran ne montre rien, donc rien ne doit agir. */
import { describe, expect, test } from 'bun:test';
import { handleKey, initialState, paste, type State } from '../src/tui-next/model.ts';

const SMALL = { cols: 40, rows: 10 };
const key = (name: string, ctrl = false) => ({ name, sequence: name.length === 1 ? name : '', ctrl });

const confirm = (): State => {
  const state = initialState();
  state.locked = false;
  state.modal = { kind: 'confirm', act: { type: 'trash', name: 'github' }, openedAt: 0 } as State['modal'];
  return state;
};

describe('TUI next sous la taille minimale', () => {
  test('une confirmation invisible ne peut pas être validée', () => {
    const state = confirm();
    expect(handleKey(state, key('o'), SMALL, 10_000).kind).toBe('none');
    expect(state.modal).not.toBeNull();
  });

  test('verrouillé : ni saisie, ni collage, ni envoi du mot de passe', () => {
    const state = initialState();
    state.locked = true;
    handleKey(state, key('a'), SMALL);
    expect(paste(state, 'secret', SMALL)).toBe(false);
    expect(state.password).toBe('');
    state.password = 'secret';
    expect(handleKey(state, key('return'), SMALL).kind).toBe('none');
  });

  test('on peut toujours verrouiller et quitter', () => {
    expect(handleKey(confirm(), key('l', true), SMALL).kind).toBe('lock');
    const locked = initialState();
    locked.locked = true;
    expect(handleKey(locked, key('escape'), SMALL).kind).toBe('quit');
    const open = initialState();
    open.locked = false;
    expect(handleKey(open, key('q'), SMALL).kind).toBe('quit');
  });
});
