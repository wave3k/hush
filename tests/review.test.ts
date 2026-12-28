// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * « hush review » et la fenêtre d'approbation : ce que l'humain lit et répond,
 * quand une fenêtre s'ouvre, et ce qu'elle reçoit.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { claimLaunch, claimWindow, findLauncher, QUIET_MS, releaseWindow, reviewCommand, windowBusy, windowEnv, windowStatePath } from '../src/approvalWindow.ts';
import { loadConfig, savePreferences } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { AuthError, HushError } from '../src/errors.ts';
import { HushMcp } from '../src/mcp.ts';
import { executeAdminOp, type AdminDataOp } from '../src/ops.ts';
import { createRequest, getRequest } from '../src/requests.ts';
import { review, type ReviewIo, type ReviewVault } from '../src/review.ts';
import { generateKeyPair } from '../src/sealed.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { auditPublicKey } from '../src/audit.ts';
import { checkIntegrity } from '../src/integrity.ts';
import { createProposal, getProposal } from '../src/proposals.ts';
import { expectMode } from './support/platform.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];
const open: VaultContext[] = [];

afterEach(() => {
  for (const ctx of open.splice(0)) ctx.db.close();
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const tempHome = (): string => {
  const home = mkdtempSync(join(tmpdir(), 'hush-review-'));
  dirs.push(home);
  return home;
};

async function setup(): Promise<VaultContext> {
  const path = join(tempHome(), 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  open.push(ctx);
  addItem(ctx, { name: 'github', type: 'note', value: 'ghp_valeur', tags: ['ci'] });
  addItem(ctx, { name: 'cle', type: 'ssh_key', value: 'PRIVEE', tags: ['ssh'] });
  return ctx;
}

const ask = (ctx: VaultContext, target: string, reason = 'déployer', kind: 'item' | 'tag' = 'item'): string =>
  createRequest(ctx.db, { kind, target, reason, requester: 'mcp:essai' }, generateKeyPair().publicRaw);

/** Joue des réponses ; une question de trop fait échouer le test. */
function script(ctx: VaultContext, passwords: string[], answers: Array<string | (() => string)>) {
  const said: string[] = [];
  let password: string | null = null;
  const take = <T>(list: T[], label: string): T => {
    said.push(label);
    if (list.length === 0) throw new Error(`question inattendue : ${label}`);
    return list.shift()!;
  };
  const io: ReviewIo = {
    say: (line) => said.push(line),
    ask: async (label) => {
      const answer = take(answers, label);
      return typeof answer === 'function' ? answer() : answer;
    },
    askHidden: async (label) => take(passwords, label),
  };
  const vault: ReviewVault = {
    label: 'essai',
    usePassword: (value) => (password = value),
    call: async <T>(op: AdminDataOp) => {
      if (password !== PASSWORD) throw new AuthError('mot de passe maître incorrect');
      return (await executeAdminOp(ctx, op, { kind: 'local' })) as T;
    },
  };
  return { run: () => review(vault, io), said, text: () => said.join('\n'), answers };
}

describe('hush review', () => {
  test('rien de la demande ne s’affiche avant le mot de passe', async () => {
    const ctx = await setup();
    ask(ctx, 'github', 'raison-visible');
    const s = script(ctx, [''], []);
    expect(await s.run()).toEqual({ approved: 0, denied: 0, later: 1 });
    expect(s.text()).not.toContain('raison-visible');
    expect(s.text()).not.toContain('github');
  });

  test('accorder : durée et usages choisis', async () => {
    const ctx = await setup();
    const id = ask(ctx, 'github');
    const s = script(ctx, [PASSWORD], ['a', '1h', '3']);
    expect(await s.run()).toEqual({ approved: 1, denied: 0, later: 0 });
    const request = getRequest(ctx, id);
    expect(request.status).toBe('approved');
    expect(request.token).toMatchObject({ uses_left: 3 });
    expect(request.token!.expires_at - request.decided_at!).toBeGreaterThan(59 * 60_000);
    expect(s.text()).toContain('déployer');
  });

  test('Entrée partout : 10 minutes, un usage, même pour un tag', async () => {
    const ctx = await setup();
    const id = ask(ctx, 'ci', 'tout', 'tag');
    await script(ctx, [PASSWORD], ['a', '', '']).run();
    const request = getRequest(ctx, id);
    expect(request.token).toMatchObject({ uses_left: 1 });
    expect(request.token!.expires_at - request.decided_at!).toBeLessThanOrEqual(10 * 60_000);
  });

  test('une durée ou un nombre illisible est redemandé, jamais remplacé', async () => {
    const ctx = await setup();
    const id = ask(ctx, 'github');
    const s = script(ctx, [PASSWORD], ['x', 'a', 'longtemps', '5m', '0', '2']);
    await s.run();
    expect(s.answers).toHaveLength(0);
    expect(getRequest(ctx, id).token).toMatchObject({ uses_left: 2 });
  });

  test('refuser une demande, remettre l’autre à plus tard', async () => {
    const ctx = await setup();
    const first = ask(ctx, 'github');
    ctx.db.query('UPDATE requests SET created_at = created_at - 5000 WHERE id = ?').run(first);
    const second = ask(ctx, 'cle');
    const s = script(ctx, [PASSWORD], ['r', '']);
    expect(await s.run()).toEqual({ approved: 0, denied: 1, later: 1 });
    expect(getRequest(ctx, first).status).toBe('denied');
    expect(getRequest(ctx, second).status).toBe('pending');
  });

  test('un secret sensible demande « oui » en toutes lettres', async () => {
    const ctx = await setup();
    const id = ask(ctx, 'cle');
    const s = script(ctx, [PASSWORD], ['a', '', '', 'o', '']);
    expect(await s.run()).toEqual({ approved: 0, denied: 0, later: 1 });
    expect(getRequest(ctx, id).status).toBe('pending');
    await script(ctx, [PASSWORD], ['a', '', '', 'oui']).run();
    expect(getRequest(ctx, id).status).toBe('approved');
  });

  test('une demande arrivée pendant la réponse est traitée dans la foulée', async () => {
    const ctx = await setup();
    ask(ctx, 'github');
    let late = '';
    const s = script(ctx, [PASSWORD], [() => ((late = ask(ctx, 'cle')), 'r'), 'r']);
    expect(await s.run()).toEqual({ approved: 0, denied: 2, later: 0 });
    expect(getRequest(ctx, late).status).toBe('denied');
  });

  test('un secret qui rejoint le tag pendant la lecture : l’accord est refusé', async () => {
    const ctx = await setup();
    const id = ask(ctx, 'ci', 'tout', 'tag');
    const grow = () => (addItem(ctx, { name: 'banque', type: 'note', value: 'x', tags: ['ci'] }), 'a');
    const s = script(ctx, [PASSWORD], [grow, '', '', '']);
    expect(await s.run()).toEqual({ approved: 0, denied: 0, later: 1 });
    expect(getRequest(ctx, id).status).toBe('pending');
    expect(s.text()).toContain('changé');
  });

  test('le texte de l’agent ne pilote pas le terminal', async () => {
    const ctx = await setup();
    ask(ctx, 'github', 'ok\x1b]52;c;ZXZpbA==\x07\nAccès accordé');
    const s = script(ctx, [PASSWORD], ['']);
    await s.run();
    expect(s.text()).not.toContain('\x1b]52');
    expect(s.text()).not.toContain('\nAccès accordé');
  });

  test('trois mauvais mots de passe, puis l’erreur', async () => {
    const ctx = await setup();
    const s = script(ctx, ['a', 'b', 'c', PASSWORD], []);
    await expect(s.run()).rejects.toThrow('incorrect');
    const again = script(ctx, ['faux', PASSWORD], []);
    expect(await again.run()).toEqual({ approved: 0, denied: 0, later: 0 });
  });
});

describe('fenêtre : une à la fois, sans insister', () => {
  test('ouverte, puis fermée d’un clic : pause, puis de nouveau possible', () => {
    const home = tempHome();
    const now = Date.now();
    expect(windowBusy(home, now)).toBeNull();
    expect(claimWindow(home, now)).toBe(true);
    expectMode(windowStatePath(home), 0o600);
    // Le processus a disparu sans rien écrire : seule la pause posée à l'ouverture reste.
    writeFileSync(windowStatePath(home), JSON.stringify({ pid: 2 ** 30, startedAt: now, quietUntil: now + QUIET_MS }));
    expect(windowBusy(home, now + 1000)).toBe('quiet');
    expect(windowBusy(home, now + QUIET_MS + 1)).toBeNull();
    expect(claimWindow(home, now + 1000)).toBe(true);
  });

  test('un autre processus vivant la tient : pas de deuxième', () => {
    const home = tempHome();
    const now = Date.now();
    writeFileSync(windowStatePath(home), JSON.stringify({ pid: process.ppid, startedAt: now, quietUntil: now }));
    expect(windowBusy(home, now)).toBe('open');
    expect(claimWindow(home, now)).toBe(false);
    // Un pid repris par un autre programme ne bloque pas pour toujours.
    expect(windowBusy(home, now + 31 * 60_000)).toBeNull();
  });

  test('tout accordé : pas de pause ; refusé : pause', () => {
    const home = tempHome();
    claimWindow(home);
    releaseWindow(home, false);
    expect(existsSync(windowStatePath(home))).toBe(false);
    claimWindow(home);
    releaseWindow(home, true);
    expect(windowBusy(home)).toBe('quiet');
  });

  test('deux « hush mcp » au même moment : un seul lance un terminal', async () => {
    const home = tempHome();
    const module = join(import.meta.dir, '../src/approvalWindow.ts');
    const script = `const { claimLaunch } = await import(${JSON.stringify(module)}); console.log(claimLaunch(${JSON.stringify(home)}));`;
    const runs = Array.from({ length: 3 }, () => Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe' }));
    const answers = await Promise.all(runs.map((run) => new Response(run.stdout).text()));
    expect(answers.filter((answer) => answer.trim() === 'true')).toHaveLength(1);
    // Un terminal qui n'est jamais arrivé ne bloque pas les suivants.
    expect(claimLaunch(home, Date.now() + 6000)).toBe(true);
  });

  test('un fichier d’état abîmé ou une pause trop longue ne bloquent rien', () => {
    const home = tempHome();
    writeFileSync(windowStatePath(home), 'pas du json');
    expect(windowBusy(home)).toBeNull();
    expect(claimWindow(home)).toBe(true);
    writeFileSync(windowStatePath(home), JSON.stringify({ pid: 0, startedAt: 0, quietUntil: Date.now() + 10 * QUIET_MS }));
    expect(windowBusy(home)).toBeNull();
  });
});

describe('fenêtre : lancement', () => {
  const only = (...names: string[]) => (name: string) => (names.includes(name) ? `/usr/bin/${name}` : null);

  test('rien par SSH ni sans session graphique', () => {
    expect(findLauncher({ SSH_CONNECTION: 'x', DISPLAY: ':0' }, 'linux', only('xterm')).ok).toBe(false);
    expect(findLauncher({ SSH_CONNECTION: 'x' }, 'darwin').ok).toBe(false);
    expect(findLauncher({}, 'linux', only('xterm')).ok).toBe(false);
    expect(findLauncher({ DISPLAY: ':0' }, 'linux', only()).ok).toBe(false);
  });

  test('la commande reste une liste d’arguments', () => {
    const command = ['/opt/hush', 'review', '--home=/tmp/a "b" $(c)'];
    const wrap = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform, which = only('foot', 'gnome-terminal')) => {
      const launcher = findLauncher(env, platform, which);
      if (!launcher.ok) throw new Error(launcher.reason);
      return launcher.wrap(command, '/h');
    };
    expect(wrap({ WAYLAND_DISPLAY: 'wayland-1' }, 'linux')).toEqual({ argv: ['/usr/bin/foot', ...command] });
    expect(wrap({ DISPLAY: ':0' }, 'linux', only('gnome-terminal'))).toEqual({ argv: ['/usr/bin/gnome-terminal', '--', ...command] });
    // macOS passe par un script : chaque argument y est cité.
    const mac = findLauncher({}, 'darwin');
    const script = mac.ok ? mac.wrap(['/opt/hush', "--home=/tmp/l'été $(c)"], '/h').script : undefined;
    expect(script?.content).toBe("#!/bin/sh\nexec '/opt/hush' '--home=/tmp/l'\\''été $(c)'\n");
    // Windows n'a qu'une ligne de commande : citée, et hors du texte du script.
    const windows = wrap({}, 'win32');
    expect(windows.env).toEqual({ HUSH_WINDOW_EXE: '/opt/hush', HUSH_WINDOW_ARGS: 'review "--home=/tmp/a \\"b\\" $(c)"' });
    expect(windows.argv.join(' ')).not.toContain('/tmp/a');
  });

  test('la fenêtre ne reçoit que le dossier et le coffre, sans jeton ni session', () => {
    expect(reviewCommand('/h', 'vps').slice(-4)).toEqual(['review', '--window', `--home=${resolve('/h')}`, '--context=vps']);
    expect(reviewCommand('/h', null).at(-1)).toBe('--context=local');
    const env = windowEnv({ HUSH_TOKEN: 'a', HUSH_SESSION: 'b', HUSH_PASSWORD: 'c', COLDVAULT_TOKEN: 'd', PATH: '/bin' }, '/h');
    expect(env).toEqual({ PATH: '/bin', HUSH_HOME: '/h' });
  });
});

describe('fenêtre : réglage et MCP', () => {
  test('désactivée par défaut, et gardée par les autres réglages', () => {
    const home = tempHome();
    expect(loadConfig(home).preferences.approvalWindow).toBe(false);
    savePreferences(home, { approvalWindow: true });
    savePreferences(home, { autoLockSeconds: 300, clipboardClearSeconds: 15, lang: 'en' });
    expect(loadConfig(home).preferences).toMatchObject({ approvalWindow: true, lang: 'en', autoLockSeconds: 300 });
    savePreferences(home, { approvalWindow: false });
    expect(loadConfig(home).preferences.approvalWindow).toBe(false);
  });

  test('une ouverture par demande déposée, pas par rappel de l’outil', async () => {
    const ctx = await setup();
    let opened = 0;
    const window = { open: () => void (opened += 1), state: () => 'on' };
    const mcp = new HushMcp(join(ctx.path, '..'), window);
    const call = (item: string) => mcp.callTool('hush_request_access', { item, reason: 'x' });
    await call('github');
    await call('github');
    expect(opened).toBe(1);
    await call('cle');
    expect(opened).toBe(2);
    expect((await mcp.callTool('hush_status', {})).content[0]!.text).toContain('"approval_window": "on"');
    mcp.close();
  });

  test('une fenêtre qui échoue n’empêche pas la demande', async () => {
    const ctx = await setup();
    const mcp = new HushMcp(join(ctx.path, '..'), {
      open: () => {
        throw new HushError('pas de terminal');
      },
      state: () => 'on',
    });
    const reply = await mcp.callTool('hush_request_access', { item: 'github', reason: 'x' });
    expect(reply.isError).toBeUndefined();
    expect(reply.content[0]!.text).toContain('en attente');
    mcp.close();
  });
});

describe('proposition acceptée sur un coffre modifié hors de Hush', () => {
  test('refusée, et le sceau n’est pas refait', async () => {
    const ctx = await setup();
    const id = createProposal(ctx.db, { name: 'npm', requester: 'mcp:essai' }, 'valeur-proposee', auditPublicKey(ctx.db)!);
    const { digest } = getProposal(ctx, id);
    // Une suppression écrite directement dans le fichier, sans mot de passe.
    ctx.db.query('UPDATE items SET deleted_at = ? WHERE rowid = 1').run(Date.now());
    expect(checkIntegrity(ctx)).not.toBe('ok');

    await expect(executeAdminOp(ctx, { op: 'proposal.accept', id, digest }, { kind: 'local' })).rejects.toThrow();
    expect(checkIntegrity(ctx)).not.toBe('ok');
    expect(getProposal(ctx, id).status).toBe('pending');
  });
});
