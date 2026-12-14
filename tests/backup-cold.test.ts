// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Sauvegarde automatique (P1-3).
 *
 * Le point à prouver : une copie se fait **sans mot de passe**, elle se relit
 * structurellement, elle refuse de prétendre que le contenu est intègre (ce
 * qu'elle ne peut pas savoir), et la rotation ne supprime jamais autre chose
 * que ses propres fichiers.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { initVault, unlockVault } from '../src/vault.ts';
import { createColdBackup, defaultColdBackupPath, inspectColdCopy, pruneBackups, coldBackupName } from '../src/backupCold.ts';
import { verifyBackup } from '../src/backup.ts';
import { removeDir } from './support/rm.ts';
import { expectMode } from './support/platform.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const tempHome = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'hush-cold-'));
  dirs.push(dir);
  return dir;
};

async function vault(home = tempHome()): Promise<string> {
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  db.close();
  return path;
}

describe('copie à froid', () => {
  test('se fait sans mot de passe et se relit', async () => {
    const home = tempHome();
    const path = await vault(home);
    const dest = join(home, 'backups', coldBackupName());

    // Aucun mot de passe n'est fourni nulle part : c'est le point du mode auto.
    const check = createColdBackup(path, dest);
    expect(check.kind).toBe('cold');
    expect(check.sqlite).toBe('ok');
    expect(check.schema).toBe(8);
    expect(check.vault_id.length).toBeGreaterThan(0);
    expect(check.bytes).toBeGreaterThan(0);
    expect(existsSync(dest)).toBe(true);
  });

  test('ne prétend jamais que le contenu est intègre', async () => {
    const home = tempHome();
    const path = await vault(home);
    const check = createColdBackup(path, join(home, 'backups', coldBackupName()));
    // `healthy` vaut null, pas true : sans la VMK, le sceau n'est pas vérifiable.
    expect(check.healthy).toBeNull();
  });

  test('la copie est en 0600 comme le coffre', async () => {
    const home = tempHome();
    const path = await vault(home);
    const check = createColdBackup(path, join(home, 'backups', coldBackupName()));
    expectMode(check.path, 0o600);
  });

  test('la copie se restaure vraiment : verify accepte son mot de passe', async () => {
    const home = tempHome();
    const path = await vault(home);
    const dest = join(home, 'backups', coldBackupName());
    createColdBackup(path, dest);

    // La preuve que la copie n'est pas un fichier vide ou tronqué : on la
    // déverrouille comme une vraie sauvegarde.
    const verified = await verifyBackup(dest, PASSWORD);
    expect(verified.healthy).toBe(true);
  });

  test('refuse d’écraser une sauvegarde existante', async () => {
    const home = tempHome();
    const path = await vault(home);
    const dest = join(home, 'backups', coldBackupName());
    createColdBackup(path, dest);
    expect(() => createColdBackup(path, dest)).toThrow(/existe déjà/);
  });

  test('refuse un coffre absent, sans rien laisser derrière', () => {
    const home = tempHome();
    const dest = join(home, 'backups', coldBackupName());
    expect(() => createColdBackup(join(home, 'absent.db'), dest)).toThrow(/aucun coffre/);
    expect(existsSync(dest)).toBe(false);
  });

  test('supprime la copie si elle ne se relit pas', async () => {
    const home = tempHome();
    const path = await vault(home);
    // Un fichier qui n'est pas une base SQLite : la copie ne doit pas être gardée.
    const bogus = join(home, 'bogus.db');
    writeFileSync(bogus, 'ceci n’est pas une base');
    expect(() => inspectColdCopy(bogus)).toThrow();
    expect(() => createColdBackup(bogus, join(home, 'backups', coldBackupName()))).toThrow();
    expect(readdirSync(join(home, 'backups')).length).toBe(0);
  });

  test('refuse une base SQLite qui n’est pas un coffre Hush', () => {
    const home = tempHome();
    const foreign = join(home, 'foreign.db');
    const db = openDb(foreign, { create: true });
    db.close();
    expect(() => inspectColdCopy(foreign)).toThrow(/pas un coffre Hush/);
  });

  test('la copie ne modifie pas le coffre', async () => {
    const home = tempHome();
    const path = await vault(home);
    const db = openDb(path);
    const ctx = await unlockVault(db, path, PASSWORD);
    const stamp1 = statSync(path).mtimeMs;
    ctx.vmk.fill(0);
    db.close();

    createColdBackup(path, join(home, 'backups', coldBackupName()));

    // Le fichier est ouvert en readonly et VACUUM INTO lit : pas de réécriture.
    expect(statSync(path).mtimeMs).toBe(stamp1);
  });

  test('deux sauvegardes dans la même seconde ne s’écrasent pas', async () => {
    const home = tempHome();
    const path = await vault(home);
    const folder = join(home, 'backups');
    mkdirSync(folder, { recursive: true });

    const first = defaultColdBackupPath(folder);
    createColdBackup(path, first);
    // Même seconde : le second chemin doit différer.
    const second = defaultColdBackupPath(folder);
    expect(second).not.toBe(first);
    createColdBackup(path, second);

    expect(readdirSync(folder).length).toBe(2);
    // Les deux restent reconnus par la rotation.
    expect(pruneBackups(folder, 1).removed.length).toBe(1);
  });
});

describe('rotation', () => {
  function seed(folder: string, names: string[]): void {
    mkdirSync(folder, { recursive: true });
    names.forEach((name, index) => {
      const path = join(folder, name);
      writeFileSync(path, 'x');
      // Un mtime strictement croissant, pour un ordre déterministe.
      const time = new Date(2026, 0, 1 + index).getTime() / 1000;
      utimesSync(path, time, time);
    });
  }

  test('ne garde que les N plus récentes', () => {
    const home = tempHome();
    const folder = join(home, 'backups');
    seed(folder, [
      'hush-20260101-000000.db',
      'hush-20260102-000000.db',
      'hush-20260103-000000.db',
      'hush-20260104-000000.db',
    ]);

    const result = pruneBackups(folder, 2);
    expect(result.kept.length).toBe(2);
    expect(result.removed.length).toBe(2);
    expect(readdirSync(folder).sort()).toEqual(['hush-20260103-000000.db', 'hush-20260104-000000.db']);
  });

  test('ne touche jamais à un fichier qui n’est pas au format Hush', () => {
    const home = tempHome();
    const folder = join(home, 'backups');
    seed(folder, ['hush-20260101-000000.db', 'hush-20260102-000000.db']);
    // Un fichier à l'utilisateur, renommé à la main : jamais candidat.
    writeFileSync(join(folder, 'mes-notes.db'), 'x');
    writeFileSync(join(folder, 'vault.db.avant-restauration'), 'x');

    pruneBackups(folder, 1);
    const left = readdirSync(folder);
    expect(left).toContain('mes-notes.db');
    expect(left).toContain('vault.db.avant-restauration');
    expect(left).toContain('hush-20260102-000000.db');
    expect(left).not.toContain('hush-20260101-000000.db');
  });

  test('un dossier absent ne provoque rien', () => {
    const home = tempHome();
    expect(pruneBackups(join(home, 'absent'), 3)).toEqual({ kept: [], removed: [] });
  });

  test('refuse une valeur de conservation absurde', () => {
    const home = tempHome();
    expect(() => pruneBackups(home, 0)).toThrow(/entier/);
    expect(() => pruneBackups(home, -1)).toThrow(/entier/);
    expect(() => pruneBackups(home, 1.5)).toThrow(/entier/);
  });

  test('une sauvegarde réelle entre dans la rotation', async () => {
    const home = tempHome();
    const path = await vault(home);
    const folder = join(home, 'backups');
    for (const name of ['hush-20260101-000000.db', 'hush-20260102-000000.db']) {
      createColdBackup(path, join(folder, name));
    }
    const result = pruneBackups(folder, 1);
    expect(result.kept.length).toBe(1);
    expect(result.removed.length).toBe(1);
  });
});
