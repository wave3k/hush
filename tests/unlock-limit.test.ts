// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Limitation des tentatives de déverrouillage (P1-1).
 *
 * Ce qui compte : un échec ne coûte rien au serveur tant que le délai court
 * (Argon2id n'est pas lancé), le compteur survit au redémarrage du processus,
 * et un succès remet tout à zéro.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { initVault, unlockVault } from '../src/vault.ts';
import {
  assertUnlockAllowed,
  clearUnlockFailures,
  delayFor,
  describeUnlockLimiter,
  readUnlockState,
  registerUnlockFailure,
  unlockStatePath,
  whenFree,
} from '../src/unlockLimit.ts';
import { removeDir } from './support/rm.ts';
import { expectMode } from './support/platform.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const tempHome = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'hush-limit-'));
  dirs.push(dir);
  return dir;
};

describe('délai', () => {
  test('les deux premiers essais ne sont pas ralentis', () => {
    expect(delayFor(0)).toBe(0);
    expect(delayFor(1)).toBe(0);
    expect(delayFor(2)).toBe(0);
  });

  test('le délai double à partir du troisième essai', () => {
    expect(delayFor(3)).toBe(1000);
    expect(delayFor(4)).toBe(2000);
    expect(delayFor(5)).toBe(4000);
    expect(delayFor(6)).toBe(8000);
  });

  test('le délai est plafonné à 5 minutes', () => {
    expect(delayFor(8)).toBe(32_000);
    expect(delayFor(9)).toBe(64_000);
    // Le palier suivant n'est plus un doublement mais le verrouillage dur.
    expect(delayFor(10)).toBe(15 * 60_000);
  });

  test('au dixième échec, le verrouillage dur prend le relais', () => {
    expect(delayFor(10)).toBe(15 * 60_000);
    expect(delayFor(50)).toBe(15 * 60_000);
  });
});

describe('état persisté', () => {
  test('un coffre sans échec est autorisé', () => {
    const home = tempHome();
    expect(() => assertUnlockAllowed(home)).not.toThrow();
    expect(readUnlockState(home).failures).toBe(0);
  });

  test('trois échecs bloquent l’essai suivant, avec le temps restant', () => {
    const home = tempHome();
    const now = 1_000_000;
    registerUnlockFailure(home, now);
    registerUnlockFailure(home, now);
    registerUnlockFailure(home, now);

    expect(() => assertUnlockAllowed(home, now)).toThrow(/trop de tentatives/);
    // 1 s plus tard, toujours bloqué : le délai est de 1 s.
    expect(() => assertUnlockAllowed(home, now + 500)).toThrow(/trop de tentatives/);
    // Après le délai, l'essai repasse.
    expect(() => assertUnlockAllowed(home, now + 1001)).not.toThrow();
  });

  test('le message donne le nombre de secondes restantes', () => {
    const home = tempHome();
    const now = 5_000_000;
    for (let i = 0; i < 3; i += 1) registerUnlockFailure(home, now);
    expect(() => assertUnlockAllowed(home, now)).toThrow(/\b1 s\b/);
  });

  test('le compteur survit à un nouveau processus (fichier, pas mémoire)', () => {
    const home = tempHome();
    const now = 2_000_000;
    for (let i = 0; i < 3; i += 1) registerUnlockFailure(home, now);

    // Un autre processus ne partage pas la mémoire : il relit le fichier.
    const reread = readUnlockState(home);
    expect(reread.failures).toBe(3);
    expect(existsSync(unlockStatePath(home))).toBe(true);
    expect(() => assertUnlockAllowed(home, now)).toThrow(/trop de tentatives/);
  });

  test('le fichier n’est lisible que par son propriétaire', () => {
    const home = tempHome();
    registerUnlockFailure(home);
    // 0600 : ni groupe ni autres. Sans bits POSIX (Windows), rien à comparer.
    expectMode(unlockStatePath(home), 0o600);
  });

  test('un succès remet le compteur à zéro mais garde la trace', () => {
    const home = tempHome();
    const now = 4_000_000;
    registerUnlockFailure(home, now);
    registerUnlockFailure(home, now);
    clearUnlockFailures(home);

    const state = readUnlockState(home);
    expect(state.failures).toBe(0);
    expect(state.lockedUntil).toBe(0);
    // La date reste : doctor ne s'exécute qu'après un déverrouillage réussi,
    // donc l'effacer rendrait sa ligne « tentatives » toujours vide.
    expect(state.lastFailureAt).toBe(now);
    expect(() => assertUnlockAllowed(home)).not.toThrow();
    expect(describeUnlockLimiter(home, now + 60_000)).toMatch(/dernier il y a 1 min/);
  });

  test('un fichier corrompu ne verrouille pas le coffre', () => {
    const home = tempHome();
    const path = unlockStatePath(home);
    // Écriture synchrone : lancée en fond, elle échouait après la suppression du dossier.
    writeFileSync(path, '{ ceci n’est pas du JSON');
    expect(readUnlockState(home).failures).toBe(0);
    expect(() => assertUnlockAllowed(home)).not.toThrow();
  });

  test('describe signale verrouillé ou ralenti', () => {
    const home = tempHome();
    expect(describeUnlockLimiter(home)).toMatch(/aucun échec enregistré/);
    const now = 3_000_000;
    for (let i = 0; i < 3; i += 1) registerUnlockFailure(home, now);
    expect(describeUnlockLimiter(home, now)).toMatch(/verrouillé/);
    expect(describeUnlockLimiter(home, now + 5000)).toMatch(/ralenti/);
  });
});

describe('fichier occupé', () => {
  const failing = (code: string, times: number) => {
    let calls = 0;
    const run = (): string => {
      calls += 1;
      if (calls <= times) throw Object.assign(new Error(code), { code });
      return 'ok';
    };
    return { run, calls: () => calls };
  };
  const real = process.platform;
  const as = (platform: string): void => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  };
  afterEach(() => as(real));

  test('sous Windows, un refus passager est réessayé, un refus durable remonte', () => {
    as('win32');
    const brief = failing('EPERM', 2);
    expect(whenFree(brief.run)).toBe('ok');
    expect(brief.calls()).toBe(3);
    expect(() => whenFree(failing('EPERM', 99).run)).toThrow('EPERM');
    const other = failing('ENOSPC', 1);
    expect(() => whenFree(other.run)).toThrow('ENOSPC');
    expect(other.calls()).toBe(1);
  });

  test('ailleurs, aucun nouvel essai', () => {
    as('linux');
    const once = failing('EPERM', 1);
    expect(() => whenFree(once.run)).toThrow('EPERM');
    expect(once.calls()).toBe(1);
  });
});

describe.skipIf(process.platform !== 'win32')('fichier refusé par Windows', () => {
  const icacls = (path: string, ...args: string[]): void => {
    expect(Bun.spawnSync(['icacls', path, ...args]).exitCode).toBe(0);
  };

  test('l’essai est refusé et le compteur gardé, même avec le bon mot de passe', async () => {
    const home = tempHome();
    const path = join(home, 'vault.db');
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    for (let i = 0; i < 10; i += 1) registerUnlockFailure(home);

    icacls(unlockStatePath(home), '/deny', '*S-1-1-0:(R)');
    try {
      await expect(unlockVault(db, path, PASSWORD)).rejects.toThrow(/compteur d’essais illisible/);
      expect(() => registerUnlockFailure(home)).toThrow(/compteur d’essais illisible/);
      expect(describeUnlockLimiter(home)).toMatch(/aucun échec/);
    } finally {
      icacls(unlockStatePath(home), '/reset');
      db.close();
    }
    expect(readUnlockState(home).failures).toBe(10);
    expect(() => assertUnlockAllowed(home)).toThrow(/trop de tentatives/);
  });
});

describe('unlockVault', () => {
  async function vault() {
    const home = tempHome();
    const path = join(home, 'vault.db');
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    return { home, path, db };
  }

  test('un mauvais mot de passe alimente le compteur', async () => {
    const { home, path, db } = await vault();
    db.close();

    for (let i = 0; i < 2; i += 1) {
      const opened = openDb(path);
      await expect(unlockVault(opened, path, 'faux')).rejects.toThrow(/incorrect/);
      opened.close();
    }
    expect(readUnlockState(home).failures).toBe(2);

    // Le troisième échec déclenche le délai suivant.
    const opened = openDb(path);
    await expect(unlockVault(opened, path, 'faux')).rejects.toThrow(/incorrect/);
    opened.close();
    expect(readUnlockState(home).failures).toBe(3);
    // Jugé à l'instant de l'échec : le délai ne dure qu'une seconde, qu'une
    // machine lente peut dépasser avant cette ligne.
    expect(() => assertUnlockAllowed(home, readUnlockState(home).lastFailureAt)).toThrow(/trop de tentatives/);
  });

  test('un refus dû au délai ne calcule pas le mot de passe', async () => {
    const { home, path, db } = await vault();
    db.close();

    // Verrouillage dur : même le bon mot de passe est refusé, et sans Argon2id.
    for (let i = 0; i < 10; i += 1) registerUnlockFailure(home, Date.now());
    const opened = openDb(path);
    const started = performance.now();
    await expect(unlockVault(opened, path, PASSWORD)).rejects.toThrow(/trop de tentatives/);
    const elapsed = performance.now() - started;
    opened.close();

    // Argon2id (64 Mio) prend des centaines de millisecondes ; un refus immédiat
    // prouve qu'il n'a pas été lancé.
    expect(elapsed).toBeLessThan(100);
  });

  test('un bon mot de passe remet le compteur à zéro', async () => {
    const { home, path, db } = await vault();
    db.close();

    registerUnlockFailure(home);
    registerUnlockFailure(home);
    expect(readUnlockState(home).failures).toBe(2);

    const opened = openDb(path);
    const ctx = await unlockVault(opened, path, PASSWORD);
    ctx.vmk.fill(0);
    opened.close();

    expect(readUnlockState(home).failures).toBe(0);
  });
});

describe('essais simultanés', () => {
  async function vault() {
    const home = tempHome();
    const path = join(home, 'vault.db');
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    return { home, path, db };
  }

  test('lancés ensemble, ils ne passent pas tous le contrôle du délai', async () => {
    const { home, path, db } = await vault();
    registerUnlockFailure(home);
    registerUnlockFailure(home);

    const results = await Promise.allSettled(Array.from({ length: 6 }, () => unlockVault(db, path, 'faux')));
    const reasons = results.map((result) => (result.status === 'rejected' ? String(result.reason) : 'ouvert'));

    expect(reasons.filter((reason) => reason.includes('incorrect'))).toHaveLength(1);
    expect(reasons.filter((reason) => reason.includes('trop de tentatives'))).toHaveLength(5);
    expect(readUnlockState(home).failures).toBe(3);
    db.close();
  });

  test('de bons mots de passe simultanés attendent leur tour, aucun n’est refusé', async () => {
    const { home, path, db } = await vault();
    registerUnlockFailure(home);
    registerUnlockFailure(home);

    const opened = await Promise.all(Array.from({ length: 5 }, () => unlockVault(db, path, PASSWORD)));

    expect(opened).toHaveLength(5);
    expect(existsSync(`${unlockStatePath(home)}.lock`)).toBe(false);
    db.close();
  });
});
