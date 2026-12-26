// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Avec un coffre distant sélectionné, les commandes d'administration agissent sur
 * lui ou refusent, jamais sur le coffre local. Le VPS est un autre dossier, joint
 * par un faux `ssh` qui relance « hush __rpc » ici.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyConfig, saveConfig } from '../src/config.ts';
import { insertClient, listClients, openDb } from '../src/db.ts';
import { describeToken, listTokensFull } from '../src/tokens.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';
import { WINDOWS } from './support/platform.ts';

const ROOT = join(import.meta.dir, '..');
const LOCAL_PASSWORD = 'mot de passe du coffre local';
const REMOTE_PASSWORD = 'mot de passe du coffre distant';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const tmp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

async function vault(password: string): Promise<{ home: string; ctx: VaultContext }> {
  const home = tmp('hush-admin-');
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, password);
  const ctx = await unlockVault(db, path, password);
  addItem(ctx, { name: 'github', type: 'api_token', value: 'valeur', tags: ['dev'] });
  return { home, ctx };
}

/** Un coffre local, un coffre « vps » appairé et sélectionné par défaut. */
async function setup(options: { serverLang?: string } = {}) {
  const local = await vault(LOCAL_PASSWORD);
  const remote = await vault(REMOTE_PASSWORD);
  insertClient(remote.ctx.db, { id: 'ce-pc', label: 'pc', fingerprint: null, pairedAt: Date.now(), lastSeenAt: null });
  insertClient(remote.ctx.db, { id: 'vieux-portable', label: 'vieux', fingerprint: null, pairedAt: Date.now(), lastSeenAt: null });

  const ssh = join(tmp('hush-fake-ssh-'), 'ssh');
  writeFileSync(ssh, `#!/bin/sh\nexec env HUSH_HOME='${remote.home}' HUSH_LANG='${options.serverLang ?? 'fr'}' '${process.execPath}' run '${ROOT}/src/main.ts' __rpc\n`);
  chmodSync(ssh, 0o755);

  const config = emptyConfig();
  config.default = 'vps';
  config.vaults.vps = { name: 'vps', target: 'ssh://fakehost', clientId: 'ce-pc', label: 'pc', fingerprint: 'f' };
  saveConfig(local.home, config);

  const hush = (args: string[], options: { password?: string; stdin?: string } = {}) => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith('HUSH_')) env[key] = value;
    }
    Object.assign(env, { HUSH_HOME: local.home, HUSH_SSH_BIN: ssh, HUSH_SSH_REUSE: '0' });
    if (options.password) env.HUSH_PASSWORD = options.password;
    const run = Bun.spawnSync([process.execPath, 'run', join(ROOT, 'src/main.ts'), ...args], {
      env,
      stdin: Buffer.from(options.stdin ?? ''),
    });
    return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
  };

  const tokens = (ctx: VaultContext) => listTokensFull(ctx).map(describeToken).map((t) => `${t.name}:${t.status}`);
  return { local: { ...local, sshPath: ssh }, remote, hush, tokens };
}

describe.skipIf(WINDOWS)('administration avec un coffre distant sélectionné', () => {
  test('les jetons sont créés, listés et révoqués sur le coffre distant', async () => {
    const { local, remote, hush, tokens } = await setup();
    const remotely = { password: REMOTE_PASSWORD };
    expect(hush(['--context', 'local', 'token', 'create', '--for', 'claude', '--tag', 'dev', '--json'], { password: LOCAL_PASSWORD }).code).toBe(0);

    expect(hush(['token', 'list', '--json'], remotely).out).not.toContain('claude');
    expect(hush(['token', 'create', '--for', 'claude', '--tag', 'dev', '--json'], remotely).code).toBe(0);
    // Deux appels distants pour un seul mot de passe, lu une fois sur stdin.
    const revoked = hush(['token', 'revoke', '--for', 'claude', '--json'], { stdin: `${REMOTE_PASSWORD}\n` });
    expect(revoked.err).toBe('');
    expect(revoked.code).toBe(0);

    expect(tokens(remote.ctx)).toEqual(['claude:révoqué']);
    expect(tokens(local.ctx)).toEqual(['claude:actif']);
  }, 60_000);

  test('l’appairage se gère sur le coffre distant', async () => {
    const { local, remote, hush } = await setup();
    expect(hush(['invite', '--json'], { password: REMOTE_PASSWORD }).code).toBe(0);
    expect(hush(['clients', '--json'], { password: REMOTE_PASSWORD }).out).toContain('vieux');
    expect(hush(['unpair', 'vieux-po', '--json'], { password: REMOTE_PASSWORD }).code).toBe(0);
    expect(listClients(remote.ctx.db).map((c) => c.id)).toEqual(['ce-pc']);
    expect(listClients(local.ctx.db)).toEqual([]);
  }, 60_000);

  test('un serveur en anglais demande aussi le mot de passe', async () => {
    const { hush } = await setup({ serverLang: 'en' });
    const listed = hush(['token', 'list', '--json'], { stdin: `${REMOTE_PASSWORD}\n` });
    expect({ code: listed.code, err: listed.err }).toEqual({ code: 0, err: '' });
  }, 60_000);

  test('un serveur pas encore mis à jour, en anglais, est compris', async () => {
    const { local, hush } = await setup();
    // Ancien serveur : le refus n'a que son texte, sans « reason ».
    writeFileSync(
      local.sshPath,
      '#!/bin/sh\nreq=$(cat)\ncase "$req" in\n' +
        `  *'"password"'*) echo '{"ok":true,"data":[]}';;\n` +
        `  *) echo '{"ok":false,"error":"password required — remote access: default deny","code":2}';;\n` +
        'esac\n',
    );
    const listed = hush(['token', 'list', '--json'], { stdin: `${REMOTE_PASSWORD}\n` });
    expect({ code: listed.code, err: listed.err }).toEqual({ code: 0, err: '' });
  }, 60_000);

  test('la rétention du journal refuse au lieu de viser le coffre local', async () => {
    const { hush } = await setup();
    const run = hush(['audit', 'retention'], { password: LOCAL_PASSWORD });
    expect(run.code).not.toBe(0);
    expect(run.err).toContain('machine du coffre');
  }, 60_000);
});
