#!/usr/bin/env bun
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Coffre de démonstration : de fausses données pour essayer la TUI, les jetons
 * et le serveur MCP. Aucune valeur n'est réelle.
 *
 *   bun scripts/seed-demo.ts [dossier] [--force]   (défaut : ~/.hush, qui doit être vide ;
 *                                                  --force est requis pour ~/.hush)
 *
 * Mot de passe maître de démo : DEMO_PASSWORD ci-dessous. À n'utiliser que pour
 * ce coffre de démonstration.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDb } from '../src/db.ts';
import { DEMO_PASSWORD } from '../src/demo.ts';
import { executeAdminOp, executeOp } from '../src/ops.ts';
import { hushHome } from '../src/paths.ts';
import { initVault, unlockVault, type AddOptions } from '../src/vault.ts';

export { DEMO_PASSWORD };

const ITEMS: AddOptions[] = [
  { name: 'github', type: 'api_token', value: 'ghp_FAKE0demo0token0for0hush0only0000', username: 'enzo-dev', url: 'https://github.com', tags: ['ci', 'dev'], notes: 'Demo token — repo scope' },
  { name: 'npm-publish', type: 'api_token', value: 'npm_FAKEdemoPublishToken000000000000', url: 'https://www.npmjs.com', tags: ['ci'] },
  { name: 'stripe-test', type: 'api_token', value: 'sk_test_FAKE51demo00000000000000000000', url: 'https://dashboard.stripe.com', tags: ['dev'] },
  { name: 'openai', type: 'api_token', value: 'sk-FAKE-demo-proj-000000000000000000000', tags: ['dev', 'ai'] },
  { name: 'aws-prod', type: 'api_token', value: 'AKIAFAKEDEMO0000000 / wJalrFAKEdemo0000000000000000000000000', username: 'deploy-bot', tags: ['prod', 'infra'], notes: 'Demo IAM access key' },
  { name: 'ssh-vps', type: 'ssh_key', value: '-----BEGIN OPENSSH PRIVATE KEY-----\nFAKEdemoKEYb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----', username: 'root', url: 'ssh://vps.example.com', tags: ['infra'] },
  { name: 'app-env', type: 'env', value: 'DATABASE_URL=postgres://demo:demo@localhost:5432/app\nREDIS_URL=redis://localhost:6379\nSECRET_KEY=fake-demo-secret', tags: ['dev'] },
  { name: 'gmail', type: 'password', value: 'Fake-Demo-Pass-7731!', username: 'enzo.demo@example.com', url: 'https://mail.google.com', tags: ['perso'] },
  { name: 'banque', type: 'password', value: 'Demo-Banque-0000', username: '12345678', url: 'https://banque.example.fr', tags: ['perso'], notes: 'Fake customer id' },
  { name: 'wifi-maison', type: 'password', value: 'demo-wifi-passphrase-42', tags: ['maison'] },
  { name: 'ledger', type: 'crypto_seed', value: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', tags: ['crypto'], notes: 'Well-known BIP-39 test phrase — no funds' },
  { name: 'github-recovery', type: 'recovery_code', value: 'demo1-aaaa\ndemo2-bbbb\ndemo3-cccc\ndemo4-dddd', tags: ['perso'] },
  { name: 'doc-hush', type: 'link', value: 'https://github.com/example/hush', tags: ['dev'] },
  { name: 'notes-serveur', type: 'note', value: 'VPS: Debian 13, ports 22 and 443.\nBacked up on Sundays.', tags: ['infra'] },
];

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const home = resolve(args.find((arg) => !arg.startsWith('--')) ?? hushHome());
  const path = join(home, 'vault.db');
  // jamais par mégarde dans le vrai dossier de l'utilisateur.
  if (home === resolve(join(homedir(), '.hush')) && !force) {
    console.error('refus : ce dossier est le coffre habituel (~/.hush). Utilise un autre dossier, ou --force.');
    process.exit(1);
  }
  console.error('secrets factices uniquement — le mot de passe de démo est public.');
  if (existsSync(path)) {
    console.error(`un coffre existe déjà dans ${home} — rien n'est modifié`);
    process.exit(1);
  }

  const db = openDb(path, { create: true });
  await initVault(db, path, DEMO_PASSWORD);
  const ctx = await unlockVault(db, path, DEMO_PASSWORD);
  const actor = { kind: 'local' } as const;

  for (const item of ITEMS) await executeOp(ctx, { op: 'add', options: item }, actor);
  // Une version de plus, pour que l'historique ait quelque chose à montrer.
  await executeOp(ctx, { op: 'edit', name: 'github', patch: { value: 'ghp_FAKE1demo1token1rotated1111111111' } }, actor);

  const token = (await executeAdminOp(
    ctx,
    { op: 'token.create', options: { name: 'ci-bot', tags: ['ci'], types: [], items: [], ttlSeconds: 7 * 86400, uses: null } },
    actor,
  )) as { token: string };

  ctx.vmk.fill(0);
  db.close();

  console.log(`coffre de démo créé : ${path}`);
  console.log(`${ITEMS.length} secrets factices, mot de passe dans scripts/seed-demo.ts (DEMO_PASSWORD)`);
  console.log(`jeton d'agent « ci-bot » (tag ci, 7 jours) : ${token.token}`);
}

if (import.meta.main) await main();
