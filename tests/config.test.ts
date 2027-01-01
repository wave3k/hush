// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PREFERENCES,
  emptyConfig,
  getContext,
  loadConfig,
  parseTarget,
  removeContext,
  renameContext,
  saveConfig,
  savePreferences,
  setDefault,
  upsertContext,
  type ContextEntry,
} from '../src/config.ts';
import { TuiClient } from '../src/tui/client.ts';
import { removeDir } from './support/rm.ts';
import { expectMode } from './support/platform.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function tempHome() {
  const home = mkdtempSync(join(tmpdir(), 'coldvault-config-'));
  dirs.push(home);
  return home;
}

const entry: ContextEntry = {
  name: 'vps',
  target: 'ssh://vps.example.com',
  clientId: '11111111-2222-3333-4444-555555555555',
  label: 'laptop',
  fingerprint: 'chat-bleu-42',
};

describe('renameContext', () => {
  const second: ContextEntry = { ...entry, name: 'maison', target: 'ssh://maison.example.com' };

  test('renomme, garde l’ordre, la cible et le défaut', () => {
    const home = tempHome();
    upsertContext(home, entry, true);
    upsertContext(home, second, false);

    expect(renameContext(home, 'vps', 'serveur')).toBe('serveur');

    const config = loadConfig(home);
    expect(Object.keys(config.vaults)).toEqual(['serveur', 'maison']);
    expect(config.vaults.serveur).toEqual({ ...entry, name: 'serveur' });
    expect(config.vaults.vps).toBeUndefined();
    expect(config.default).toBe('serveur');
  });

  test('refuse « local », un nom pris, un contexte inconnu, un nom vide', () => {
    const home = tempHome();
    upsertContext(home, entry, true);
    upsertContext(home, second, false);

    expect(() => renameContext(home, 'local', 'pc')).toThrow(/ne se renomme pas/);
    expect(() => renameContext(home, 'vps', 'local')).toThrow(/déjà pris/);
    expect(() => renameContext(home, 'vps', 'maison')).toThrow(/déjà pris/);
    expect(() => renameContext(home, 'absent', 'x')).toThrow(/contexte inconnu/);
    expect(() => renameContext(home, 'vps', '   ')).toThrow();
    expect(Object.keys(loadConfig(home).vaults)).toEqual(['vps', 'maison']);
  });

  test('le même nom ne change rien', () => {
    const home = tempHome();
    upsertContext(home, entry, true);
    expect(renameContext(home, 'vps', 'vps')).toBe('vps');
    expect(loadConfig(home).vaults.vps).toEqual(entry);
  });
});

describe('config', () => {
  test('sans fichier, la config est vide et locale', () => {
    const home = tempHome();
    const config = loadConfig(home);
    expect(config.default).toBe('local');
    expect(config.vaults).toEqual({});
  });

  test('écriture puis relecture', () => {
    const home = tempHome();
    upsertContext(home, entry, true);

    const config = loadConfig(home);
    expect(config.default).toBe('vps');
    expect(config.vaults.vps).toEqual(entry);
  });

  test('le fichier est privé (0600)', () => {
    const home = tempHome();
    upsertContext(home, entry, true);
    expectMode(join(home, 'config.toml'), 0o600);
  });

  test('plusieurs contextes, et suppression', () => {
    const home = tempHome();
    upsertContext(home, entry, true);
    upsertContext(home, { ...entry, name: 'homelab', target: 'ssh://homelab' }, true);

    expect(Object.keys(loadConfig(home).vaults).sort()).toEqual(['homelab', 'vps']);
    expect(loadConfig(home).default).toBe('homelab');

    expect(removeContext(home, 'homelab')).toBe(true);
    expect(loadConfig(home).default).toBe('local');
    expect(removeContext(home, 'homelab')).toBe(false);
  });

  test('un nom de contexte invisible ou mixte est refusé à la lecture', () => {
    const home = tempHome();
    const invisible = emptyConfig();
    invisible.vaults['vps\u00ad'] = { ...entry, name: 'vps\u00ad' };
    saveConfig(home, invisible);
    expect(() => loadConfig(home)).toThrow(/invisible/);

    const mixed = emptyConfig();
    mixed.vaults['claud\u0435'] = { ...entry, name: 'claud\u0435' };
    saveConfig(home, mixed);
    expect(() => loadConfig(home)).toThrow(/écritures/);
  });

  test('use refuse un contexte inconnu', () => {
    const home = tempHome();
    saveConfig(home, emptyConfig());
    expect(() => setDefault(home, 'nope')).toThrow(/inconnu/);
    expect(() => setDefault(home, 'local')).not.toThrow();
  });

  test('les réglages survivent aux contextes', () => {
    const home = tempHome();
    upsertContext(home, entry, true);
    savePreferences(home, { autoLockSeconds: 300, clipboardClearSeconds: 15, lang: '' });

    const config = loadConfig(home);
    expect(config.preferences).toEqual({ ...DEFAULT_PREFERENCES, autoLockSeconds: 300, clipboardClearSeconds: 15 });
    expect(config.vaults.vps).toEqual(entry);

    upsertContext(home, { ...entry, name: 'homelab', target: 'ssh://homelab' }, false);
    expect(loadConfig(home).preferences.autoLockSeconds).toBe(300);
  });

  test('un réglage hors bornes retombe sur le défaut', () => {
    const home = tempHome();
    savePreferences(home, { autoLockSeconds: -1, clipboardClearSeconds: 99_999, lang: '' });
    const config = loadConfig(home);
    expect(config.preferences.autoLockSeconds).toBe(900);
    expect(config.preferences.clipboardClearSeconds).toBe(30);
  });

  test('parseTarget', () => {
    expect(parseTarget('local')).toEqual({ kind: 'local' });
    expect(parseTarget('')).toEqual({ kind: 'local' });
    expect(parseTarget('ssh://vps.example.com')).toEqual({
      kind: 'ssh',
      host: 'vps.example.com',
    });
    expect(() => parseTarget('ssh://')).toThrow();
    expect(() => parseTarget('http://x')).toThrow(/inconnue/);
  });
});

describe('nom d\'un contexte enregistré', () => {
  const entry = (name: string): ContextEntry => ({ name, target: 'ssh://vps', clientId: 'c', label: 'l', fingerprint: 'f' });

  test('un nom que la relecture refuserait n\'est jamais écrit', () => {
    const home = tempHome();
    upsertContext(home, entry('vps'));
    for (const name of ['', '   ', 'a\u200bb', 'x'.repeat(65), 'local']) {
      expect(() => upsertContext(home, entry(name))).toThrow();
    }
    expect(loadConfig(home).default).toBe('vps');
    expect(Object.keys(loadConfig(home).vaults)).toEqual(['vps']);
  });
});

test('la TUI refuse un nom réservé avant d’envoyer le code d’appairage', async () => {
  // Envoyé d'abord, l'appel SSH échouerait avec un autre message.
  const pairing = new TuiClient(tempHome()).pair('local', 'local', 'code', 'empreinte');
  await expect(pairing).rejects.toThrow(/déjà pris/);
});

describe('nom de contexte réservé par le langage', () => {
  test('« __proto__ » n’est jamais enregistré ni choisi', () => {
    const home = tempHome();
    const entry = { name: '__proto__', target: 'ssh://vps', clientId: 'c', label: 'l', fingerprint: 'f' };
    expect(() => upsertContext(home, entry)).toThrow();
    for (const name of ['__proto__', 'constructor', 'toString']) expect(() => setDefault(home, name)).toThrow();
    expect(loadConfig(home).default).toBe('local');
  });


  test('un config.toml déjà écrit avec ce nom ne vise jamais le coffre local en silence', () => {
    const home = tempHome();
    for (const name of ['__proto__', 'constructor']) {
      writeFileSync(join(home, 'config.toml'), `default = "${name}"\n`);
      const config = loadConfig(home);
      expect(config.default).toBe(name);
      expect(config.vaults[name]).toBeUndefined();
      expect(getContext(home, name)).toBeNull();
      expect(removeContext(home, name)).toBe(false);
      expect(() => renameContext(home, name, 'vps')).toThrow(/inconnu/);

      const listed = Bun.spawnSync(['bun', 'run', 'src/main.ts', 'list', '--home', home], {
        cwd: join(import.meta.dir, '..'),
        env: { ...process.env, HUSH_LANG: 'fr', HUSH_PASSWORD: 'x', HUSH_TOKEN: '' },
      });
      expect(listed.exitCode).not.toBe(0);
      expect(listed.stderr.toString()).toContain('contexte inconnu');
      // Réparable par l'utilisateur.
      setDefault(home, 'local');
      expect(loadConfig(home).default).toBe('local');
    }
  });

  test('renommer vers ce nom est refusé, et les autres contextes survivent à l’enregistrement', () => {
    const home = tempHome();
    upsertContext(home, entry);
    for (const name of ['__proto__', 'constructor']) expect(() => renameContext(home, 'vps', name)).toThrow(/déjà pris/);
    renameContext(home, 'vps', 'prod');
    expect(Object.keys(loadConfig(home).vaults)).toEqual(['prod']);
  });
});
