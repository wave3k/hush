// SPDX-License-Identifier: AGPL-3.0-or-later
/** Secrets proposés par un agent : dépôt scellé, décision de l'humain, valeur captée sans être rendue. */
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { readAudit } from '../src/audit.ts';
import { GRANT_OPS } from '../src/broker/protocol.ts';
import { insertClient, openDb } from '../src/db.ts';
import { HushError } from '../src/errors.ts';
import { HushMcp } from '../src/mcp.ts';
import { RemoteBackend } from '../src/mcpBackend.ts';
import { executeAdminOp, type AdminDataOp } from '../src/ops.ts';
import {
  acceptProposal,
  createProposal,
  getProposal,
  listProposals,
  MAX_PROPOSALS,
  pollProposal,
  proposalLines,
  PROPOSAL_TTL_MS,
  sweepProposals,
  type ProposalInput,
} from '../src/proposals.ts';
import { listRequests } from '../src/requests.ts';
import { decideProposal, fetchProposals, type ReviewIo } from '../src/review.ts';
import { generateKeyPair } from '../src/sealed.ts';
import { CONFIRM_ARM_MS, handleKey, initialState, open as openModal } from '../src/tui-next/model.ts';
import { TuiApp } from '../src/tui/app.ts';
import { renderLayout } from '../src/tui/screens.ts';
import { REQUEST_ARM_MS, type ViewState } from '../src/tui/state.ts';
import { addItem, findAnyItem, initVault, removeItem, unlockVault, type VaultContext } from '../src/vault.ts';
import { WINDOWS } from './support/platform.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const LOCAL = { kind: 'local' } as const;
const dirs: string[] = [];
const open: VaultContext[] = [];
const saved = { ssh: process.env.HUSH_SSH_BIN, reuse: process.env.HUSH_SSH_REUSE, exec: process.env.HUSH_MCP_EXEC };

afterEach(() => {
  for (const ctx of open.splice(0)) ctx.db.close();
  for (const dir of dirs.splice(0)) removeDir(dir);
  for (const [key, value] of [['HUSH_SSH_BIN', saved.ssh], ['HUSH_SSH_REUSE', saved.reuse], ['HUSH_MCP_EXEC', saved.exec]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'hush-prop-'));
  dirs.push(dir);
  return dir;
};

async function setup(): Promise<VaultContext> {
  process.env.HUSH_MCP_EXEC = '1';
  const path = join(temp(), 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  open.push(ctx);
  addItem(ctx, { name: 'github', type: 'note', value: 'ancienne', tags: [] });
  return ctx;
}

const input = (name: string, more: Partial<ProposalInput> = {}): ProposalInput => ({ name, reason: 'déployer', requester: 'mcp:essai', ...more });
const propose = (ctx: VaultContext, name: string, value = 'valeur-secrete', more: Partial<ProposalInput> = {}) =>
  createProposal(ctx.db, input(name, more), value, generateKeyPair().publicRaw);
const accept = (ctx: VaultContext, id: string) =>
  executeAdminOp(ctx, { op: 'proposal.accept', id, digest: getProposal(ctx, id).digest }, LOCAL);

describe('proposition', () => {
  test('scellée au dépôt, hors du coffre tant qu’elle n’est pas acceptée', async () => {
    const ctx = await setup();
    const id = propose(ctx, 'npm', 'valeur-secrete', { tags: ['ci'], notes: 'jeton de publication' });
    ctx.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const raw = readFileSync(ctx.path!).toString('latin1');
    for (const text of ['valeur-secrete', 'publication', 'mcp:essai']) expect(raw).not.toContain(text);

    expect(findAnyItem(ctx, 'npm')).toBeNull();
    expect(JSON.stringify(listProposals(ctx))).not.toContain('valeur-secrete');
    expect(listProposals(ctx)[0]).toMatchObject({ id, kind: 'add', name: 'npm', type: 'api_token', value_length: 14, exists: false });
    // Une version qui ne connaît que les demandes d'accès n'en voit rien.
    expect(listRequests(ctx)).toEqual([]);

    await accept(ctx, id);
    expect(findAnyItem(ctx, 'npm')?.payload).toMatchObject({ value: 'valeur-secrete', tags: ['ci'], notes: 'jeton de publication' });
    expect(getProposal(ctx, id)).toMatchObject({ status: 'approved', value_length: null });
    expect(readAudit(ctx).entries[0]).toMatchObject({ action: 'proposal.accept', item: { name: 'npm' } });
    expect(readAudit(ctx).entries[0]!.detail).toContain('mcp:essai');
    expect(accept(ctx, id)).rejects.toThrow('déjà');
  });

  test('accepter redemande le mot de passe, même dans une session ouverte', () => {
    expect(GRANT_OPS.has('proposal.accept')).toBe(true);
  });

  test('ne remplace jamais un secret, même à la corbeille ou avec une autre casse', async () => {
    const ctx = await setup();
    const id = propose(ctx, 'GitHub');
    expect(getProposal(ctx, id).exists).toBe(true);
    expect(accept(ctx, id)).rejects.toThrow('existe déjà');
    removeItem(ctx, 'github');
    expect(accept(ctx, id)).rejects.toThrow('existe déjà');
    expect(getProposal(ctx, id).status).toBe('pending');
  });

  test('remplacée entre la lecture et l’accord : refusée', async () => {
    const ctx = await setup();
    const id = propose(ctx, 'npm');
    const read = getProposal(ctx, id);
    const other = propose(ctx, 'npm', 'autre');
    ctx.db.query('DELETE FROM proposals WHERE id = ?').run(other);
    expect(() => acceptProposal(ctx, id, 'faux')).toThrow('changé');
    // Une valeur scellée pour une autre proposition ne s'ouvre pas ici.
    const third = propose(ctx, 'pypi');
    ctx.db.query('UPDATE proposals SET value = (SELECT value FROM proposals WHERE id = ?) WHERE id = ?').run(third, id);
    expect(() => acceptProposal(ctx, id, read.digest)).toThrow();
    expect(findAnyItem(ctx, 'npm')).toBeNull();
  });

  test('limite, expiration et refus effacent ou bloquent', async () => {
    const ctx = await setup();
    const keys = generateKeyPair();
    const first = createProposal(ctx.db, input('s0'), 'v', keys.publicRaw);
    for (let i = 1; i < MAX_PROPOSALS; i += 1) propose(ctx, `s${i}`);
    expect(() => propose(ctx, 'trop')).toThrow('attendent');

    await executeAdminOp(ctx, { op: 'proposal.reject', id: first }, LOCAL);
    expect(pollProposal(ctx.db, first, keys.publicRaw)).toBe('denied');
    expect(() => pollProposal(ctx.db, first, generateKeyPair().publicRaw)).toThrow();
    sweepProposals(ctx.db, Date.now() + PROPOSAL_TTL_MS + 1);
    expect(ctx.db.query('SELECT COUNT(*) AS n FROM proposals WHERE value IS NOT NULL').get()).toEqual({ n: 0 });
  });

  test('entrées refusées, texte de l’agent nettoyé', async () => {
    const ctx = await setup();
    expect(() => propose(ctx, 'avec espace')).toThrow('espace');
    expect(() => propose(ctx, 'npm', '')).toThrow('vide');
    expect(() => propose(ctx, 'npm', 'x'.repeat(65 * 1024))).toThrow('limite');
    expect(() => propose(ctx, 'npm', 'v', { type: 'inconnu' })).toThrow('type inconnu');
    const id = propose(ctx, 'npm', 'a\x1b]52;c;x\x07b', { reason: 'x\x1b[2J', url: 'https://a\x07', notes: 'n\x1b[31m' });
    const lines = [...proposalLines(getProposal(ctx, id), null, 50), ...proposalLines(getProposal(ctx, id), 'a\x1b]52;c;x\x07b', 50)];
    expect(lines.map((line) => line.text).join('')).not.toMatch(/[\x00-\x1f]/);
  });

  test('coffre provisoire : rien ne se dépose', async () => {
    const path = join(temp(), 'vault.db');
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD, { provisional: true });
    expect(() => createProposal(db, input('npm'), 'v', generateKeyPair().publicRaw)).toThrow('provisoire');
    db.close();
  });
});

const call = async (mcp: HushMcp, args: Record<string, unknown>, name = 'hush_add_secret') => {
  const result = await mcp.callTool(name, { reason: 'essai', ...args });
  return { text: result.content[0]!.text, error: result.isError === true };
};
const bun = (code: string): string[] => [process.execPath, '-e', code];

describe('hush_add_secret', () => {
  test('la sortie de la commande devient la valeur, l’agent ne la voit pas', async () => {
    const ctx = await setup();
    let windows = 0;
    const mcp = new HushMcp(dirname(ctx.path!), { open: () => void (windows += 1), state: () => 'on' });
    const marker = join(temp(), 'lancements');
    const command = bun(`require('fs').appendFileSync(${JSON.stringify(marker)}, 'x'); console.error('fait'); console.log('cle-neuve-123')`);
    const first = await call(mcp, { name: 'npm', command });
    expect(first).toMatchObject({ error: false });
    expect(first.text).not.toContain('cle-neuve-123');
    // Rappelé avant la réponse : la commande n'est pas relancée, ni la fenêtre rouverte.
    await call(mcp, { name: 'npm', command });
    expect(readFileSync(marker, 'utf8')).toBe('x');
    expect(windows).toBe(1);

    const [proposal] = listProposals(ctx);
    expect(proposal!.command).toContain('cle-neuve-123');
    await accept(ctx, proposal!.id);
    expect(findAnyItem(ctx, 'npm')?.payload.value).toBe('cle-neuve-123');
    expect((await call(mcp, {}, 'hush_list_grants')).text).toContain('approuvée');
    // Accepté ne veut pas dire accessible.
    expect((await call(mcp, {}, 'hush_list')).text).toContain('Aucun secret');
    mcp.close();
  });

  test('échec : rien n’est proposé, et la sortie standard reste cachée', async () => {
    const ctx = await setup();
    const mcp = new HushMcp(dirname(ctx.path!));
    const failed = await call(mcp, { name: 'npm', command: bun("console.log('demi-cle'); console.error('jeton demi-cle refusé'); process.exit(3)") });
    expect(failed.error).toBe(true);
    expect(failed.text).toContain('code 3');
    expect(failed.text).not.toContain('refusé');
    expect(failed.text).not.toContain('demi-cle');
    expect((await call(mcp, { name: 'npm', command: bun('') })).error).toBe(true);
    expect((await call(mcp, { name: 'npm', command: bun('process.stdout.write(Buffer.from([255, 0, 254]))') })).error).toBe(true);
    expect((await call(mcp, { name: 'npm' })).error).toBe(true);
    expect((await call(mcp, { name: 'npm', value: 'x', command: ['y'] })).error).toBe(true);
    expect(listProposals(ctx)).toEqual([]);
    mcp.close();
  });

  test('échec : un secret écrit seulement sur stderr n’est pas rendu à l’agent', async () => {
    const ctx = await setup();
    const mcp = new HushMcp(dirname(ctx.path!));
    const secret = 'a'.repeat(32);
    const failed = await call(mcp, { name: 'npm', command: bun(`console.error(${JSON.stringify(secret)}); process.exit(1)`) });
    expect(failed.error).toBe(true);
    expect(failed.text).toContain('code 1');
    expect(failed.text).not.toContain(secret);
    expect(listProposals(ctx)).toEqual([]);
    mcp.close();
  });

  test('un dépôt qui serait refusé ne lance pas la commande ; un nom pris n’est pas dit à l’agent', async () => {
    const ctx = await setup();
    const mcp = new HushMcp(dirname(ctx.path!));
    const marker = join(temp(), 'lancee');
    const command = bun(`require('fs').writeFileSync(${JSON.stringify(marker)}, ''); console.log('x')`);
    expect((await call(mcp, { name: 'deux mots', command })).error).toBe(true);
    expect(existsSync(marker)).toBe(false);
    process.env.HUSH_MCP_EXEC = '0';
    expect((await call(mcp, { name: 'npm', command })).error).toBe(true);
    expect(existsSync(marker)).toBe(false);

    const taken = await call(mcp, { name: 'github', value: 'v' });
    const free = await call(mcp, { name: 'libre', value: 'v' });
    const neutral = (text: string) => text.replace(/[0-9a-f]{16}|github|libre/g, '');
    expect(neutral(taken.text)).toBe(neutral(free.text));
    mcp.close();
  });

  test.skipIf(WINDOWS)('coffre distant : la commande tourne ici, la proposition arrive là-bas', async () => {
    const ctx = await setup();
    insertClient(ctx.db, { id: 'client-pc-1234', label: 'pc', fingerprint: null, pairedAt: Date.now(), lastSeenAt: null });
    const ssh = join(temp(), 'ssh');
    writeFileSync(ssh, `#!/bin/sh\nexec env HUSH_HOME='${dirname(ctx.path!)}' '${process.execPath}' run '${join(import.meta.dir, '../src/main.ts')}' __rpc\n`);
    chmodSync(ssh, 0o755);
    process.env.HUSH_SSH_BIN = ssh;
    process.env.HUSH_SSH_REUSE = '0';
    const mcp = new HushMcp(new RemoteBackend({ name: 'vps', target: 'ssh://faux', clientId: 'client-pc-1234', label: 'pc', fingerprint: 'f' }));
    expect(await call(mcp, { name: 'npm', command: bun("console.log('cle-locale')") })).toMatchObject({ error: false });
    const [proposal] = listProposals(ctx);
    await accept(ctx, proposal!.id);
    expect(findAnyItem(ctx, 'npm')?.payload.value).toBe('cle-locale');
    expect((await call(mcp, {}, 'hush_list_grants')).text).toContain('approuvée');
    mcp.close();
  });
});

describe('décider', () => {
  function terminal(ctx: VaultContext, answers: string[]) {
    const said: string[] = [];
    const io: ReviewIo = { say: (line) => said.push(line), ask: async () => answers.shift()!, askHidden: async () => '' };
    const vault = { call: async <T>(op: AdminDataOp) => (await executeAdminOp(ctx, op, LOCAL)) as T };
    return { run: (id: string) => decideProposal(vault, io, getProposal(ctx, id)), text: () => said.join('\n') };
  }

  test('terminal : la valeur ne s’affiche que sur demande', async () => {
    const ctx = await setup();
    const id = propose(ctx, 'npm');
    const later = terminal(ctx, ['']);
    expect(await later.run(id)).toBe('later');
    expect(later.text()).not.toContain('valeur-secrete');
    const added = terminal(ctx, ['v', 'a']);
    expect(await added.run(id)).toBe('approved');
    expect(added.text()).toContain('valeur-secrete');
    expect(await terminal(ctx, ['a', 'r']).run(propose(ctx, 'github'))).toBe('denied');
  });

  test('un coffre distant plus ancien n’a simplement aucune proposition', async () => {
    expect(await fetchProposals(async () => { throw new HushError('non autorisée'); }, { pendingOnly: true })).toEqual([]);
  });

  test('TUI classique : armement, valeur sur demande, ajout', async () => {
    const ctx = await setup();
    const id = propose(ctx, 'npm', 'valeur-secrete', { tags: ['ci'] });
    const app = new TuiApp(temp()) as unknown as { state: ViewState; handleKey(key: string): void; client: object; refresh(): Promise<void>; showNextRequest(force: boolean): Promise<void> };
    const done: string[] = [];
    Object.assign(app.client, {
      requests: async () => [],
      proposals: async () => listProposals(ctx, { pendingOnly: true }),
      revealProposal: async () => 'valeur-secrete',
      acceptProposal: async (accepted: string) => void done.push(accepted),
    });
    app.refresh = async () => {};
    app.state.unlocked = true;
    const write = process.stdout.write;
    process.stdout.write = (() => true) as typeof write;
    try {
      await app.showNextRequest(true);
      const modal = app.state.modal as Extract<NonNullable<ViewState['modal']>, { kind: 'proposal' }>;
      const screen = (cols: number, rows: number) => renderLayout(app.state, cols, rows).text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
      app.handleKey('o');
      expect(done).toEqual([]);
      modal.openedAt -= REQUEST_ARM_MS + 1;
      for (const [cols, rows] of [[100, 30], [56, 15]] as const) {
        expect(screen(cols, rows)).toContain('npm');
        expect(screen(cols, rows)).not.toContain('valeur-secrete');
      }
      app.handleKey('enter');
      expect(done).toEqual([]);
      app.handleKey('g');
      await Bun.sleep(10);
      expect(screen(56, 15)).toContain('valeur-secrete');
      app.handleKey('o');
      await Bun.sleep(10);
      expect(done).toEqual([id]);
      expect(app.state.modal).toBeNull();
      expect(modal.value).toBeNull();
    } finally {
      process.stdout.write = write;
    }
  });

  test('TUI classique : une fiche jamais vue en entier ne s’accepte pas', async () => {
    const ctx = await setup();
    const id = propose(ctx, 'npm');
    const proposal = { ...getProposal(ctx, id), tags: Array.from({ length: 32 }, (_, i) => `tag-${i}-${'x'.repeat(50)}`) };
    const app = new TuiApp(ctx.path.replace(/[^/\\]+$/, '')) as any;
    const done: string[] = [];
    Object.assign(app.client, { acceptProposal: async (accepted: string) => void done.push(accepted) });
    app.refresh = async () => {};
    app.state.unlocked = true;
    const write = process.stdout.write;
    process.stdout.write = (() => true) as typeof write;
    try {
      const modal = { kind: 'proposal', proposal, value: null, openedAt: 0 } as any;
      app.state.modal = modal;
      const press = async (rows: number, key = 'o'): Promise<void> => {
        renderLayout(app.state, 100, rows);
        app.modalProposal(modal, key);
        await Bun.sleep(5);
      };
      // Jamais dessinée, puis coupée : refusée.
      app.modalProposal(modal, 'o');
      expect(modal.error).toBeDefined();
      modal.error = undefined;
      await press(15);
      expect(modal.error).toBeDefined();
      // Afficher la valeur ne débloque rien.
      modal.error = undefined;
      modal.value = 'v';
      await press(15);
      expect(modal.error).toBeDefined();
      expect(done).toEqual([]);

      // La plus petite hauteur où la fiche tient : une erreur affichée n'y bloque pas.
      modal.value = null;
      modal.error = undefined;
      let rows = 15;
      for (; !modal.seen; rows += 1) renderLayout(app.state, 100, rows);
      await press(rows - 1, 'enter');
      expect(modal.error).toBeDefined();
      await press(rows - 1);
      expect(done).toEqual([id]);

      // Terminal agrandi pendant qu'une erreur occupe la rangée manquante : pas de blocage.
      Object.assign(modal, { seen: undefined, error: 'x' });
      app.state.modal = modal;
      await press(rows - 1);
      expect(done).toEqual([id]);
      await press(rows - 1);
      expect(done).toEqual([id, id]);
    } finally {
      process.stdout.write = write;
    }
  });

  test('TUI next : armement, nom pris, plus tard', async () => {
    const ctx = await setup();
    const proposal = getProposal(ctx, propose(ctx, 'github'));
    const state = Object.assign(initialState(), { locked: false });
    const now = Date.now();
    const size = { cols: 80, rows: 24 };
    const key = (name: string) => ({ name, sequence: name });
    const show = (exists: boolean) =>
      openModal(state, { kind: 'proposal', proposal: { ...proposal, exists }, value: null, openedAt: now, busy: false, error: null, seen: true });
    show(false);
    expect(handleKey(state, key('o'), size, now + CONFIRM_ARM_MS)).toEqual({ kind: 'none' });
    expect(handleKey(state, key('o'), size, now + 2000)).toEqual({ kind: 'proposal', action: 'accept' });
    expect(handleKey(state, key('return'), size, now + 2000)).toEqual({ kind: 'redraw' });
    show(true);
    expect(handleKey(state, key('o'), size, now + 2000)).toEqual({ kind: 'redraw' });
    handleKey(state, key('escape'), size, now);
    expect(state.modal).toBeNull();
    expect(state.later.has(proposal.id)).toBe(true);
  });
});
