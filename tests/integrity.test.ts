// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Métadonnées des jetons chiffrées, paramètres du
 * déverrouillage authentifiés, sceau d'intégrité sur les items.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AAD, deriveKek, seal } from '../src/crypto.ts';
import { readAudit } from '../src/audit.ts';
import { inspectVault } from '../src/doctor.ts';
import { getMeta, getMetaText, getToken, openDb, setMeta } from '../src/db.ts';
import { checkIntegrity, sealIntegrityAt } from '../src/integrity.ts';
import { generateKeyPair } from '../src/sealed.ts';
import { executeOp } from '../src/ops.ts';
import { createToken, getTokenFull, maintainKeys, readWithToken } from '../src/tokens.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { ensureBroker } from '../src/broker/spawn.ts';
import { removeDir } from './support/rm.ts';
import { call, tryCall } from '../src/broker/client.ts';
import type { ItemFull } from '../src/ops.ts';
import { WINDOWS } from './support/platform.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await tryCall(dir, { op: 'shutdown' });
    removeDir(dir);
  }
});

async function setup(): Promise<{ home: string; ctx: VaultContext }> {
  const home = mkdtempSync(join(tmpdir(), 'coldvault-integrity-'));
  dirs.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  return { home, ctx: await unlockVault(db, path, PASSWORD) };
}

/** Rouvre le coffre comme le ferait une nouvelle commande. */
async function reopen(ctx: VaultContext): Promise<VaultContext> {
  ctx.db.close();
  return unlockVault(openDb(ctx.path), ctx.path, PASSWORD);
}

function cli(home: string, args: string[]) {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args, '--home', home], {
    cwd: ROOT,
    env: { ...process.env, HUSH_PASSWORD: PASSWORD, HUSH_SESSION: '' },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

/** Même commande, mais sur un vrai terminal : `input` est tapé après le démarrage. */
function cliTty(home: string, args: string[], input: string) {
  const script = `
import os, pty, sys, time, select
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
time.sleep(2.5)
os.write(fd, sys.stdin.read().encode())
out = b''
while True:
    r, _, _ = select.select([fd], [], [], 30)
    if not r:
        break
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
_, status = os.waitpid(pid, 0)
sys.stdout.write(out.decode(errors='replace'))
sys.exit(os.waitstatus_to_exitcode(status))
`;
  const proc = Bun.spawnSync(['python3', '-I', '-c', script, 'bun', 'run', 'src/main.ts', ...args, '--home', home], {
    cwd: ROOT,
    env: { ...process.env, HUSH_PASSWORD: PASSWORD, HUSH_SESSION: '' },
    stdin: new TextEncoder().encode(input),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString() };
}

const sql = (ctx: VaultContext, query: string, ...args: Array<string | number | null | Uint8Array>) =>
  ctx.db.query(query).run(...args);

describe('périmètre des jetons chiffré', () => {
  test('ni le nom de l’agent ni les noms de secrets ne sont en clair dans le fichier', async () => {
    const { ctx } = await setup();
    addItem(ctx, { name: 'stripe-prod-zebra', type: 'api_token', value: 'v', tags: ['facturation-xyz'] });
    const { row } = createToken(ctx, { sensitiveOk: true,
      name: 'agent-confidentiel', tags: ['facturation-xyz'], types: ['api_token'], items: ['stripe-prod-zebra'],
      ttlSeconds: 3600, uses: null,
    });

    const raw = getToken(ctx.db, row.id)!;
    expect(raw.name).toBe('');
    expect(raw.tags).toEqual([]);
    expect(raw.items).toEqual([]);
    expect(raw.scopeEnc).not.toBeNull();

    const full = getTokenFull(ctx, row.id)!;
    expect(full.name).toBe('agent-confidentiel');
    expect(full.items).toEqual(['stripe-prod-zebra']);

    ctx.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const bytes = readFileSync(ctx.path).toString('latin1');
    for (const secret of ['agent-confidentiel', 'stripe-prod-zebra', 'facturation-xyz']) {
      expect(bytes.includes(secret)).toBe(false);
    }
  });

  test('un jeton créé avant (périmètre en clair) est chiffré à la mise à niveau, sans perdre son accès', async () => {
    const { ctx } = await setup();
    addItem(ctx, { name: 'k', type: 'api_token', value: 'v', tags: ['dev'] });
    const created = createToken(ctx, { sensitiveOk: true, name: 'ancien', tags: ['dev'], types: [], items: [], ttlSeconds: 3600, uses: null });
    // État réel d'avant le schéma 8 : périmètre en clair et aucune étiquette.
    // Un jeton du schéma 8 dont seul le périmètre chiffré a disparu est une
    // altération, pas une migration (voir le test de sécurité dédié).
    sql(ctx, `UPDATE tokens SET scope_enc = NULL, auth_tag = NULL, name = 'ancien', tags = '["dev"]' WHERE id = ?`, created.row.id);
    sealIntegrityAt(ctx, 3);

    // Au déverrouillage suivant : migration du périmètre puis étiquetage.
    ctx.db.close();
    const upgraded = await unlockVault(openDb(ctx.path), ctx.path, PASSWORD);
    const raw = getToken(upgraded.db, created.row.id)!;
    expect(raw.scopeEnc).not.toBeNull();
    expect(raw.tags).toEqual([]);

    // Il garde ses accès, mais sans décompte rien ne prouve qu'il était
    // illimité : les secrets neufs ne lui sont pas donnés.
    expect((readWithToken(upgraded.db, created.token, { op: 'get', name: 'k' }) as ItemFull).value).toBe('v');
    await executeOp(upgraded, { op: 'add', options: { name: 'k2', type: 'api_token', value: 'v2', tags: ['dev'] } });
    expect(() => readWithToken(upgraded.db, created.token, { op: 'get', name: 'k2' })).toThrow();
    upgraded.db.close();
  });

  test('token list affiche toujours le nom et le périmètre', async () => {
    const { home, ctx } = await setup();
    addItem(ctx, { name: 'k', type: 'api_token', value: 'v', tags: ['dev'] });
    createToken(ctx, { sensitiveOk: true, name: 'mon-agent', tags: ['dev'], types: [], items: [], ttlSeconds: 3600, uses: null });
    ctx.db.close();

    const list = cli(home, ['token', 'list', '--json']);
    const token = JSON.parse(list.out.trim());
    expect(token.name).toBe('mon-agent');
    expect(token.tags).toEqual(['dev']);
  });
});

describe('paramètres du déverrouillage', () => {
  test('des paramètres Argon2id démesurés sont refusés avant tout calcul', async () => {
    const { ctx } = await setup();
    setMeta(ctx.db, 'kdf.memory_kib', 1024 * 1024 * 1024);
    ctx.db.close();

    const started = Date.now();
    await expect(unlockVault(openDb(ctx.path), ctx.path, PASSWORD)).rejects.toThrow(/Argon2id invalide/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('modifier un paramètre dans les bornes fait échouer le déverrouillage', async () => {
    const { ctx } = await setup();
    setMeta(ctx.db, 'kdf.iterations', 1);
    ctx.db.close();
    await expect(unlockVault(openDb(ctx.path), ctx.path, PASSWORD)).rejects.toThrow(/incorrect/);
  });

  test('rétrograder le format de l’enveloppe fait échouer le déverrouillage', async () => {
    const { ctx } = await setup();
    setMeta(ctx.db, 'wrap.master.v', 1);
    ctx.db.close();
    await expect(unlockVault(openDb(ctx.path), ctx.path, PASSWORD)).rejects.toThrow(/incorrect/);
  });

  test('un coffre à enveloppe v1 passe en v2 au déverrouillage et reçoit un sceau', async () => {
    const { ctx } = await setup();
    addItem(ctx, { name: 'k', type: 'password', value: 'v', tags: [] });
    const kek = await deriveKek(PASSWORD, ctx.meta.kdfSalt, ctx.meta.kdf);
    setMeta(ctx.db, 'wrap.master', seal(kek, ctx.vmk, AAD.vmk));
    sql(ctx, "DELETE FROM meta WHERE key IN ('wrap.master.v', 'integrity.mac')");

    const upgraded = await reopen(ctx);
    expect(upgraded.meta.wrapVersion).toBe(2);
    expect(getMetaText(upgraded.db, 'wrap.master.v')).toBe('2');
    expect(getMetaText(upgraded.db, 'integrity.mac')).not.toBeNull();
    expect(((await executeOp(upgraded, { op: 'get', name: 'k' })) as ItemFull).value).toBe('v');
  });
});

describe('sceau d’intégrité', () => {
  async function tampered(change: (ctx: VaultContext) => void) {
    const { home, ctx } = await setup();
    addItem(ctx, { name: 'a', type: 'password', value: 'va1', tags: [] });
    addItem(ctx, { name: 'b', type: 'password', value: 'vb', tags: [] });
    await executeOp(ctx, { op: 'edit', name: 'a', patch: { value: 'va2' } });
    await executeOp(ctx, { op: 'rm', name: 'b' });
    change(ctx);
    return { home, ctx: await reopen(ctx) };
  }

  const attacks: Array<[string, (ctx: VaultContext) => void]> = [
    ['supprimer un item', (ctx) => sql(ctx, "DELETE FROM items WHERE id = (SELECT id FROM items WHERE deleted_at IS NULL)")],
    ['sortir un item de la corbeille', (ctx) => sql(ctx, 'UPDATE items SET deleted_at = NULL')],
    ['supprimer la dernière version', (ctx) => sql(ctx, 'DELETE FROM item_versions WHERE version = 2')],
    ['effacer le sceau', (ctx) => sql(ctx, "DELETE FROM meta WHERE key = 'integrity.mac'")],
    ['remettre une ancienne valeur', (ctx) => {
      const id = (ctx.db.query('SELECT id FROM items WHERE deleted_at IS NULL').get() as { id: string }).id;
      // Un chiffré plausible mais différent : celui de l'autre item.
      sql(ctx, 'UPDATE items SET payload = (SELECT payload FROM items WHERE id != ?) WHERE id = ?', id, id);
    }],
    ['remplacer audit.pub', (ctx) => setMeta(ctx.db, 'audit.pub', generateKeyPair().publicRaw)],
    ['remplacer wrap.recovery', (ctx) => setMeta(ctx.db, 'wrap.recovery', crypto.getRandomValues(new Uint8Array(60)))],
  ];

  for (const [label, attack] of attacks) {
    test(`détecte : ${label}`, async () => {
      const { ctx } = await tampered(attack);
      await expect(executeOp(ctx, { op: 'list' })).rejects.toThrow(/intégrité/);
    });
  }

  test('remplacer audit.pub casse le sceau sans VMK', async () => {
    const { ctx } = await setup();
    addItem(ctx, { name: 'k', type: 'note', value: 'v', tags: [] });
    expect(checkIntegrity(ctx)).toBe('ok');
    setMeta(ctx.db, 'audit.pub', generateKeyPair().publicRaw);
    expect(checkIntegrity(ctx)).toBe('altéré');
    await expect(executeOp(ctx, { op: 'list' })).rejects.toThrow(/intégrité/);
  });

  test('remplacer wrap.recovery casse le sceau sans VMK', async () => {
    const { ctx } = await setup();
    addItem(ctx, { name: 'k', type: 'note', value: 'v', tags: [] });
    expect(checkIntegrity(ctx)).toBe('ok');
    setMeta(ctx.db, 'wrap.recovery', crypto.getRandomValues(new Uint8Array(60)));
    expect(checkIntegrity(ctx)).toBe('altéré');
    await expect(executeOp(ctx, { op: 'list' })).rejects.toThrow(/intégrité/);
  });

  test('renouveler la clé de secours rescelle wrap.recovery', async () => {
    const { rotateRecoveryKey } = await import('../src/vault.ts');
    const { ctx } = await setup();
    addItem(ctx, { name: 'k', type: 'note', value: 'v', tags: [] });
    rotateRecoveryKey(ctx);
    expect(checkIntegrity(ctx)).toBe('ok');
    await executeOp(ctx, { op: 'list' });
  });

  test('récupération forcée : une clé de secours neuve ne valide pas le coffre altéré', async () => {
    const { rotateRecoveryKey, unlockWithRecovery } = await import('../src/vault.ts');
    const { mnemonicToEntropy } = await import('../src/mnemonic.ts');
    const { ctx } = await setup();
    const path = ctx.path;
    addItem(ctx, { name: 'k', type: 'note', value: 'v', tags: [] });
    const words = rotateRecoveryKey(ctx);
    ctx.db.query('UPDATE items SET updated_at = updated_at + 1').run();
    const forced = await unlockWithRecovery(ctx.db, path, mnemonicToEntropy(words), { force: true });
    const fresh = rotateRecoveryKey(forced);
    expect(checkIntegrity(forced)).toBe('altéré');
    // Les nouveaux mots ouvrent bien le coffre, toujours signalé.
    await expect(unlockWithRecovery(ctx.db, path, mnemonicToEntropy(fresh))).rejects.toThrow(/intégrité/);
  });

  test('l’état normal passe, écriture après écriture', async () => {
    const { ctx } = await tampered(() => undefined);
    await executeOp(ctx, { op: 'restore', name: 'b' });
    await executeOp(ctx, { op: 'rollback', name: 'a', version: 1 });
    await executeOp(ctx, { op: 'purge', name: 'b' });
    const reopened = await reopen(ctx);
    expect(((await executeOp(reopened, { op: 'get', name: 'a' })) as ItemFull).value).toBe('va1');
  });

  test('le démon refuse d’ouvrir une session sur un coffre altéré', async () => {
    const { home, ctx } = await tampered((c) => sql(c, 'UPDATE items SET deleted_at = NULL'));
    ctx.db.close();
    await ensureBroker(home);
    await expect(call(home, { op: 'unlock', password: PASSWORD })).rejects.toThrow(/intégrité/);
    expect((await call<{ unlocked: boolean }>(home, { op: 'status' })).unlocked).toBe(false);
  });

  test.skipIf(WINDOWS)('doctor signale ; --reseal refuse --yes, puis accepte une réponse tapée', async () => {
    const { home, ctx } = await tampered((c) => sql(c, 'UPDATE items SET deleted_at = NULL'));
    ctx.db.close();

    const diag = cli(home, ['doctor', '--json']);
    expect(diag.code).toBe(1);
    expect(JSON.parse(diag.out).integrity).toBe('altéré');
    expect(cli(home, ['list']).code).toBe(1);

    // Sans terminal, « --yes » ne blanchit rien : un script qui connaît le mot de passe n'y arrive pas.
    const refused = cli(home, ['doctor', '--reseal', '--yes', '--json']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('--reseal');
    expect(cli(home, ['list']).code).toBe(1);

    // Une mauvaise réponse n'accepte rien non plus.
    const wrong = cliTty(home, ['doctor', '--reseal'], 'yes\n');
    expect(wrong.out).toContain('altéré');
    expect(cli(home, ['list']).code).toBe(1);

    // Le mot demandé, tapé, rescelle et journalise avant → après.
    const typed = cliTty(home, ['doctor', '--reseal'], 'reseal\n');
    expect(typed.out).toContain('rescellé');
    expect(cli(home, ['get', 'b']).out.trim()).toBe('vb');
    const audit = JSON.parse(cli(home, ['audit', '--json']).out) as { entries?: Array<{ action: string; detail?: string }> };
    const entry = (audit.entries ?? []).find((e) => e.action === 'doctor.reseal');
    expect(entry?.detail).toMatch(/→/);
  });

  test('doctor sur un coffre sain', async () => {
    const { home, ctx } = await tampered(() => undefined);
    ctx.db.close();
    const diag = cli(home, ['doctor', '--json']);
    expect(diag.code).toBe(0);
    expect(JSON.parse(diag.out)).toMatchObject({ integrity: 'ok', healthy: true, items: 2 });
  });

  for (const [what, upgrade] of [
    ['mise à niveau du sceau', (ctx: VaultContext) => unlockVault(ctx.db, ctx.path, PASSWORD)],
    ['doctor --reseal', async (ctx: VaultContext) => (inspectVault(ctx, true), ctx)],
  ] as const) {
    test(`${what} : une clé publique d’audit remplacée n’est pas cautionnée`, async () => {
      const { ctx } = await setup();
      addItem(ctx, { name: 'k', type: 'note', value: 'v', tags: [] });
      const genuine = Buffer.from(getMeta(ctx.db, 'audit.pub')!);
      if (what !== 'doctor --reseal') sealIntegrityAt(ctx, 5);
      setMeta(ctx.db, 'audit.pub', generateKeyPair().publicRaw);

      const after = await upgrade(ctx);
      expect(Buffer.from(getMeta(after.db, 'audit.pub')!).equals(genuine)).toBe(true);
      expect(checkIntegrity(after)).toBe('ok');
      if (what !== 'doctor --reseal') expect(readAudit(after).entries.some((entry) => entry.action === 'audit.key')).toBe(true);
      after.db.close();
    });
  }
});
