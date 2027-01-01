// SPDX-License-Identifier: AGPL-3.0-or-later
/** Sauvegardes : copie vérifiée, relecture avec mot de passe, restauration. */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAudit } from '../src/audit.ts';
import { createBackup, restoreBackup, verifyBackup } from '../src/backup.ts';
import { deleteClient, insertClient, openDb, SCHEMA_VERSION, setMeta } from '../src/db.ts';
import { readUnlockState, registerUnlockFailure, unlockStatePath } from '../src/unlockLimit.ts';
import { executeAdminOp, executeOp } from '../src/ops.ts';
import { addItem, changeMasterPassword, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { stopDaemonOrFail, tryCall, socketPath } from '../src/broker/client.ts';
import type { ItemFull } from '../src/ops.ts';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
const LOCAL = { kind: 'local' } as const;
const describeDelay = (home: string): number => Math.max(0, readUnlockState(home).lockedUntil - Date.now());
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await tryCall(dir, { op: 'shutdown' });
    removeDir(dir);
  }
});

async function setup(): Promise<{ home: string; ctx: VaultContext }> {
  const home = mkdtempSync(join(tmpdir(), 'hush-backup-'));
  dirs.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  addItem(ctx, { name: 'github', type: 'api_token', value: 'v1', tags: ['ci'] });
  return { home, ctx };
}

describe('sauvegarde', () => {
  test('la copie est relue aussitôt et consignée dans le journal', async () => {
    const { home, ctx } = await setup();
    const dest = join(home, 'out', 'b.db');
    const result = createBackup(ctx, dest, LOCAL);

    expect(result).toMatchObject({ healthy: true, integrity: 'ok', items: 1, unreadable: 0, same_device: true });
    expect(readAudit(ctx).entries[0]).toMatchObject({ action: 'backup', outcome: 'ok', detail: `${dest} · vérifiée` });
    // Lecture seule : aucun fichier annexe n'est créé à côté de la copie.
    expect(existsSync(`${dest}-wal`)).toBe(false);
  });

  test('une sauvegarde plus ancienne se restaure par-dessus un coffre trop récent', async () => {
    const { home, ctx } = await setup();
    const dest = join(home, 'avant.db');
    createBackup(ctx, dest, LOCAL);
    setMeta(ctx.db, 'schema', SCHEMA_VERSION + 1);
    ctx.db.close();
    const path = join(home, 'vault.db');

    const result = await restoreBackup(path, dest, PASSWORD);

    // Le coffre récent est mis de côté tel quel, le restauré s'ouvre.
    expect(existsSync(result.previous)).toBe(true);
    expect(() => openDb(result.previous)).toThrow('version plus récente');
    openDb(path).close();
  });

  test('une sauvegarde trop récente n’est pas restaurée', async () => {
    const { home, ctx } = await setup();
    const dest = join(home, 'futur.db');
    setMeta(ctx.db, 'schema', SCHEMA_VERSION + 1);
    ctx.db.query('VACUUM INTO ?').run(dest);
    setMeta(ctx.db, 'schema', SCHEMA_VERSION);
    ctx.db.close();
    const path = join(home, 'vault.db');

    await expect(restoreBackup(path, dest, PASSWORD)).rejects.toThrow('version plus récente');
    expect(existsSync(`${path}.restauration`)).toBe(false);
    openDb(path).close();
  });

  test('une destination existante ou le coffre lui-même sont refusés', async () => {
    const { home, ctx } = await setup();
    const dest = join(home, 'b.db');
    writeFileSync(dest, 'occupé');
    expect(() => createBackup(ctx, dest, LOCAL)).toThrow('existe déjà');
    expect(() => createBackup(ctx, ctx.path, LOCAL)).toThrow();
  });

  test('verify : bon mot de passe, mauvais mot de passe, fichier étranger', async () => {
    const { home, ctx } = await setup();
    const dest = join(home, 'b.db');
    createBackup(ctx, dest, LOCAL);

    const check = await verifyBackup(dest, PASSWORD);
    expect(check).toMatchObject({ healthy: true, items: 1 });
    expect(check.last_activity).toBeGreaterThan(0);
    await expect(verifyBackup(dest, 'mauvais')).rejects.toThrow('mot de passe');

    const foreign = join(home, 'autre.db');
    writeFileSync(foreign, '');
    await expect(verifyBackup(foreign, PASSWORD)).rejects.toThrow();
  });

  test('verify ne modifie pas la sauvegarde', async () => {
    const { home, ctx } = await setup();
    const dest = join(home, 'b.db');
    createBackup(ctx, dest, LOCAL);
    const before = Bun.file(dest);
    const bytes = new Uint8Array(await before.arrayBuffer());
    await verifyBackup(dest, PASSWORD);
    expect(new Uint8Array(await Bun.file(dest).arrayBuffer())).toEqual(bytes);
  });

  test("verify demande le mot de passe en vigueur au moment de la sauvegarde", async () => {
    const { home, ctx } = await setup();
    const dest = join(home, 'b.db');
    createBackup(ctx, dest, LOCAL);
    await changeMasterPassword(ctx, 'nouveau mot de passe long');
    await expect(verifyBackup(dest, PASSWORD)).resolves.toMatchObject({ healthy: true });
  });
});

describe('restauration', () => {
  test("le coffre revient à l'état sauvegardé ; l'ancien est gardé à côté", async () => {
    const { home, ctx } = await setup();
    const dest = join(home, 'b.db');
    createBackup(ctx, dest, LOCAL);
    await executeOp(ctx, { op: 'edit', name: 'github', patch: { value: 'v2' } }, LOCAL);
    addItem(ctx, { name: 'apres', type: 'note', value: 'x', tags: [] });
    ctx.db.close();

    const result = await restoreBackup(ctx.path, dest, PASSWORD);
    expect(existsSync(result.previous)).toBe(true);

    const restored = await unlockVault(openDb(ctx.path), ctx.path, PASSWORD);
    expect(((await executeOp(restored, { op: 'get', name: 'github' })) as ItemFull).value).toBe('v1');
    await expect(executeOp(restored, { op: 'get', name: 'apres' })).rejects.toThrow();
    expect(readAudit(restored).entries[0]).toMatchObject({ action: 'restore-backup', outcome: 'ok' });
    expect(readAudit(restored).state).toBe('ok');
    restored.db.close();

    // L'ancien coffre, lui, a toujours les changements.
    const old = await unlockVault(openDb(result.previous), result.previous, PASSWORD);
    expect(((await executeOp(old, { op: 'get', name: 'apres' })) as ItemFull).value).toBe('x');
    old.db.close();
  });

  test('un jeton révoqué après la sauvegarde est signalé comme revenu', async () => {
    const { home, ctx } = await setup();
    const created = (await executeAdminOp(
      ctx,
      { op: 'token.create', options: { name: 'ci-bot', tags: ['ci'], types: [], items: [], ttlSeconds: 3600, uses: null } },
      LOCAL,
    )) as { id: string };
    const dest = join(home, 'b.db');
    createBackup(ctx, dest, LOCAL);
    await executeAdminOp(ctx, { op: 'token.revoke', id: created.id }, LOCAL);
    ctx.db.close();

    const result = await restoreBackup(ctx.path, dest, PASSWORD);
    expect(result.active_tokens.map((token) => token.name)).toEqual(['ci-bot']);
  });

  test('un appareil désappairé après la sauvegarde est signalé comme revenu', async () => {
    const { home, ctx } = await setup();
    insertClient(ctx.db, {
      id: 'laptop-revoked',
      label: 'laptop',
      fingerprint: null,
      pairedAt: Date.now(),
      lastSeenAt: null,
    });
    const dest = join(home, 'b.db');
    createBackup(ctx, dest, LOCAL);
    deleteClient(ctx.db, 'laptop-revoked');
    ctx.db.close();

    const result = await restoreBackup(ctx.path, dest, PASSWORD);
    expect(result.paired_clients).toEqual([{ id: 'laptop-revoked', label: 'laptop' }]);
  });

  test('un coffre abîmé est remplacé, et ses fichiers gardés tels quels', async () => {
    const { home, ctx } = await setup();
    const dest = join(home, 'b.db');
    createBackup(ctx, dest, LOCAL);
    ctx.db.close();
    const garbage = Buffer.alloc(8192, 0x5a);
    writeFileSync(ctx.path, garbage);
    rmSync(`${ctx.path}-wal`, { force: true });
    rmSync(`${ctx.path}-shm`, { force: true });

    const result = await restoreBackup(ctx.path, dest, PASSWORD);
    expect(result.previous_unreadable).toBe(true);
    expect(readFileSync(result.previous)).toEqual(garbage);
    expect(readdirSync(home).filter((name) => name.includes('.restauration'))).toEqual([]);

    const restored = await unlockVault(openDb(ctx.path), ctx.path, PASSWORD);
    expect(((await executeOp(restored, { op: 'get', name: 'github' })) as ItemFull).value).toBe('v1');
    restored.db.close();
  });

  test('une copie gardée du même nom n’est ni écrasée ni effacée', async () => {
    const { home, ctx } = await setup();
    const dest = join(home, 'b.db');
    createBackup(ctx, dest, LOCAL);
    ctx.db.close();
    writeFileSync(ctx.path, Buffer.alloc(8192, 0x5a));
    rmSync(`${ctx.path}-wal`, { force: true });
    rmSync(`${ctx.path}-shm`, { force: true });
    // Une copie d'une restauration précédente, pour chacune des secondes à venir.
    const pad = (n: number): string => String(n).padStart(2, '0');
    const earlier = Array.from({ length: 60 }, (_, second) => {
      const d = new Date(Date.now() + second * 1000);
      return `${ctx.path}.avant-restauration-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    });
    for (const file of earlier) writeFileSync(file, 'copie précédente');

    const result = await restoreBackup(ctx.path, dest, PASSWORD);

    expect(result.previous).toMatch(/-2$/);
    expect(readFileSync(result.previous)[0]).toBe(0x5a);
    for (const file of earlier) expect(readFileSync(file, 'utf8')).toBe('copie précédente');
  });

  test('pendant un délai après des mots de passe faux, rien n’est remplacé', async () => {
    const { home, ctx } = await setup();
    const dest = join(home, 'b.db');
    createBackup(ctx, dest, LOCAL);
    addItem(ctx, { name: 'apres', type: 'note', value: 'x', tags: [] });
    ctx.db.close();
    const current = openDb(ctx.path);
    while (describeDelay(home) === 0) await unlockVault(current, ctx.path, 'faux').catch(() => undefined);
    // Le premier délai dure une seconde : une machine lente le dépasse avant la restauration.
    for (let i = 0; i < 6; i += 1) registerUnlockFailure(home);
    current.close();

    await expect(restoreBackup(ctx.path, dest, PASSWORD)).rejects.toThrow(/trop de tentatives|too many/);
    expect(readdirSync(home).filter((name) => /restauration|remplace/.test(name))).toEqual([]);
    rmSync(unlockStatePath(home), { force: true });
    const still = await unlockVault(openDb(ctx.path), ctx.path, PASSWORD);
    expect(((await executeOp(still, { op: 'get', name: 'apres' })) as ItemFull).value).toBe('x');
    still.db.close();
  });

  test('une sauvegarde illisible ne remplace rien', async () => {
    const { home, ctx } = await setup();
    const dest = join(home, 'b.db');
    createBackup(ctx, dest, LOCAL);
    ctx.db.close();

    await expect(restoreBackup(ctx.path, dest, 'mauvais')).rejects.toThrow();
    const still = await unlockVault(openDb(ctx.path), ctx.path, PASSWORD);
    expect(((await executeOp(still, { op: 'get', name: 'github' })) as ItemFull).value).toBe('v1');
    still.db.close();
  });
});

describe('sauvegarde — CLI', () => {
  test('via la session du démon, avec un chemin relatif', async () => {
    const { home, ctx } = await setup();
    ctx.db.close();
    const env = { ...process.env, HUSH_PASSWORD: PASSWORD, HUSH_SESSION: '', HUSH_TOKEN: '' };
    const run = (args: string[], extra: Record<string, string> = {}) =>
      Bun.spawnSync(['bun', 'run', join(ROOT, 'src/main.ts'), ...args, '--home', home], {
        cwd: home,
        env: { ...env, ...extra },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });

    const session = (JSON.parse(run(['unlock', '--json']).stdout.toString()) as { session: string }).session;
    const backup = run(['backup', 'rel.db', '--json'], { HUSH_SESSION: session });
    expect(backup.exitCode).toBe(0);
    // Résolu depuis le dossier courant du CLI, pas celui du démon.
    expect((JSON.parse(backup.stdout.toString()) as { path: string }).path).toBe(join(realpathSync(home), 'rel.db'));

    const verify = run(['backup', 'verify', 'rel.db', '--json']);
    expect(verify.exitCode).toBe(0);
    expect(JSON.parse(verify.stdout.toString())).toMatchObject({ healthy: true });
  });

  describe('backup auto, sans mot de passe', () => {
    const run = (home: string, args: string[], extra: Record<string, string> = {}) =>
      Bun.spawnSync(['bun', 'run', join(ROOT, 'src/main.ts'), ...args, '--home', home], {
        cwd: home,
        // Aucun mot de passe : c'est la contrainte du timer.
        env: { ...process.env, HUSH_PASSWORD: '', HUSH_SESSION: '', HUSH_TOKEN: '', ...extra },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });

    test('produit une copie lisible et la rapporte en JSON', async () => {
      const { home, ctx } = await setup();
      ctx.db.close();

      const res = run(home, ['backup', 'auto', '--json']);
      expect(res.exitCode).toBe(0);
      const report = JSON.parse(res.stdout.toString()) as {
        kind: string;
        path: string;
        healthy: null;
        sqlite: string;
        removed: string[];
      };
      expect(report.kind).toBe('cold');
      expect(report.healthy).toBeNull();
      expect(report.sqlite).toBe('ok');
      expect(existsSync(report.path)).toBe(true);
      // La preuve que la copie vaut quelque chose : elle se déverrouille.
      expect(await verifyBackup(report.path, PASSWORD)).toMatchObject({ healthy: true });
    });

    test('--keep fait la rotation sur le dossier par défaut', async () => {
      const { home, ctx } = await setup();
      ctx.db.close();

      for (let i = 0; i < 3; i += 1) {
        // Un nom explicite, pour ne pas dépendre de la seconde courante.
        const res = run(home, ['backup', 'auto', join(home, 'backups', `hush-2026010${i + 1}-000000.db`), '--json']);
        expect(res.exitCode).toBe(0);
      }
      const rotated = run(home, ['backup', 'auto', '--keep', '2', '--json']);
      const report = JSON.parse(rotated.stdout.toString()) as { removed: string[] };
      expect(report.removed.length).toBe(2);
      const left = readdirSync(join(home, 'backups'));
      expect(left.length).toBe(2);
    });

    test('HUSH_BACKUP_DIR écrit ailleurs et HUSH_BACKUP_KEEP s’applique', async () => {
      const { home, ctx } = await setup();
      ctx.db.close();
      const elsewhere = join(home, 'external');
      mkdirSync(elsewhere, { recursive: true });

      for (let i = 0; i < 3; i += 1) {
        const res = run(home, ['backup', 'auto', '--json'], { HUSH_BACKUP_DIR: elsewhere, HUSH_BACKUP_KEEP: '1' });
        expect(res.exitCode).toBe(0);
      }
      expect(readdirSync(elsewhere).length).toBe(1);
      // Le dossier par défaut n'a pas été touché.
      expect(existsSync(join(home, 'backups'))).toBe(false);
    });

    test('un coffre absent échoue proprement, sans laisser de fichier', async () => {
      const { home, ctx } = await setup();
      ctx.db.close();
      rmSync(join(home, 'vault.db'));

      const res = run(home, ['backup', 'auto', '--json']);
      expect(res.exitCode).toBe(1);
      const report = JSON.parse(res.stdout.toString()) as { ok: boolean; error: string };
      expect(report.ok).toBe(false);
      expect(report.error).toMatch(/aucun coffre/);
      expect(existsSync(join(home, 'backups'))).toBe(false);
    });
  });
});


describe('sceau cassé', () => {
  test('backup refuse sans avancer l’ancre ni écrire le journal', async () => {
    const { home, ctx } = await setup();
    const before = readAudit(ctx);
    ctx.db.query("UPDATE items SET payload = x'00'").run();
    const dest = join(home, 'b.db');
    await expect(executeAdminOp(ctx, { op: 'backup', dest }, LOCAL)).rejects.toThrow(/intégrité/);
    const after = readAudit(ctx);
    expect(after.total).toBe(before.total);
    expect(after.entries.map((e) => e.action)).toEqual(before.entries.map((e) => e.action));
    expect(existsSync(dest)).toBe(false);
  });
});

describe('restauration — démon qui ne répond pas', () => {
  test("restore-backup refuse quand le socket existe mais que le démon ne répond pas", async () => {
    const { home, ctx } = await setup();
    const dest = join(home, 'b.db');
    createBackup(ctx, dest, LOCAL);
    ctx.db.close();

    // Un socket qui accepte la connexion mais ne répond jamais : exactement le
    // cas d'un démon bloqué dans Argon2id. `tryCall` avale le timeout et
    // renvoie null ; la restauration ne doit pas continuer pour autant.
    const sock = socketPath(home);
    const sockets: import('node:net').Socket[] = [];
    const server = createServer((c) => { sockets.push(c); /* ne répond jamais */ });
    await new Promise<void>((done) => server.listen(sock, done));

    try {
      await expect(stopDaemonOrFail(home)).rejects.toThrow();
    } finally {
      for (const c of sockets) c.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});
