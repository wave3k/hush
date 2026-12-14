// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyConfig, saveConfig } from '../src/config.ts';
import { removeDir } from './support/rm.ts';
import { expectMode, WINDOWS } from './support/platform.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'coldvault-cli-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function run(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, HUSH_PASSWORD: PASSWORD, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: proc.exitCode ?? -1,
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
  };
}

describe('CLI : export du journal en JSON', () => {
  test('hush audit --out : fichier 0600, résumé, intégrité, pas de valeur de secret', () => {
    const home = tempHome();
    run(['init', '--json', '--home', home]);
    run(['add', 'github', '--type', 'password', '--value', 'valeur-ultra-secrete-42', '--home', home]);
    run(['get', 'github', '--home', home]);
    const file = join(tempHome(), 'audit.json');

    const res = run(['audit', '--out', file, '--home', home]);
    expect(res.code).toBe(0);
    expect(res.out).toContain('journal exporté');

    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain('valeur-ultra-secrete-42');
    expectMode(file, 0o600);

    const doc = JSON.parse(raw);
    expect(doc.schema).toBe('hush.audit-export/1');
    expect(doc.context).toBe('local');
    expect(doc.integrity.state).toBe('ok');
    expect(doc.entries.length).toBeGreaterThanOrEqual(2);
    expect(doc.summary.entries).toBe(doc.entries.length);
    const seqs = doc.entries.map((row: { seq: number }) => row.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(doc.entries.some((row: { item?: { name?: string } }) => row.item?.name === 'github')).toBe(true);
    expect(typeof doc.entries[0].time).toBe('string');

    // Pas d'écrasement par mégarde.
    const again = run(['audit', '--out', file, '--home', home]);
    expect(again.code).toBe(1);
    expect(again.err).toContain('existe déjà');
    expect(run(['audit', '--out', file, '--force', '--home', home]).code).toBe(0);

    // --json : un récapitulatif, pas le journal sur la sortie standard.
    const json = run(['audit', '--out', join(tempHome(), 'b.json'), '--json', '--home', home]);
    expect(JSON.parse(json.out).entries).toBeGreaterThanOrEqual(2);

    // Une borne sans fichier n'a pas de sens.
    expect(run(['audit', '--since', '7d', '--home', home]).code).toBe(1);
    expect(run(['audit', '--out', join(tempHome(), 'c.json'), '--since', 'hier', '--home', home]).code).toBe(1);
  });
});

describe('CLI : renommer un coffre distant', () => {
  test('hush contexts rename', () => {
    const home = tempHome();
    const config = emptyConfig();
    config.default = 'vps';
    config.vaults.vps = {
      name: 'vps',
      target: 'ssh://fakehost',
      clientId: 'client-test',
      label: 'test',
      fingerprint: 'f',
    };
    saveConfig(home, config);

    const renamed = run(['contexts', 'rename', 'vps', 'serveur', '--home', home]);
    expect(renamed.code).toBe(0);
    expect(renamed.out).toContain('serveur');

    const list = run(['contexts', '--json', '--home', home]);
    const rows = list.out.trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.map((row) => row.name)).toEqual(['local', 'serveur']);
    expect(rows[1].default).toBe(true);

    expect(run(['contexts', 'rename', 'local', 'pc', '--home', home]).code).toBe(1);
    expect(run(['contexts', 'rename', 'serveur', '--home', home]).code).toBe(1);
  });
});

describe('CLI', () => {
  test('init --json, add, get, list', () => {
    const home = tempHome();

    const init = run(['init', '--json', '--home', home]);
    expect(init.code).toBe(0);

    const created = JSON.parse(init.out.trim());
    expect(created.recovery_words).toHaveLength(24);
    expect(created.vault).toContain('vault.db');

    expect(run(['add', 'github', '--type', 'password', '--value', 's3cr3t', '--tag', 'dev', '--home', home]).code).toBe(0);
    expect(run(['add', 'openai', '--type', 'api_token', '--value', 'sk-1', '--tag', 'dev', '--home', home]).code).toBe(0);

    const got = run(['get', 'github', '--home', home]);
    expect(got.code).toBe(0);
    expect(got.out.trim()).toBe('s3cr3t');

    const gotJson = JSON.parse(run(['get', 'github', '--json', '--home', home]).out.trim());
    expect(gotJson.name).toBe('github');
    expect(gotJson.value).toBe('s3cr3t');
    expect(gotJson.tags).toEqual(['dev']);

    const listed = run(['list', '--json', '--home', home])
      .out.trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(listed).toHaveLength(2);
    expect(listed.map((i: { name: string }) => i.name).sort()).toEqual(['github', 'openai']);

    const filtered = run(['list', '--json', '--tag', 'dev', '--home', home])
      .out.trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(filtered).toHaveLength(2);
  });

  test('codes de sortie', () => {
    const home = tempHome();
    run(['init', '--json', '--home', home]);

    expect(run(['get', 'github', '--home', home]).code).toBe(1);
    expect(run(['get', 'github', '--home', home], { HUSH_PASSWORD: 'faux' }).code).toBe(2);
    expect(run(['add', 'x', '--value', 'y', '--home', join(home, 'absent')]).code).toBe(1);
    expect(run(['commande-inconnue']).code).toBe(1);
  });

  test('add refuse un type inconnu', () => {
    const home = tempHome();
    run(['init', '--json', '--home', home]);
    const res = run(['add', 'x', '--type', 'licorne', '--value', 'y', '--home', home]);
    expect(res.code).toBe(1);
    expect(res.err).toContain('type inconnu');
  });

  test('get sans --json ne sort que la valeur', () => {
    const home = tempHome();
    run(['init', '--json', '--home', home]);
    run(['add', 'db', '--type', 'password', '--value', 'hunter2', '--home', home]);
    const res = run(['get', 'db', '--home', home]);
    expect(res.out).toBe('hunter2\n');
    expect(res.err).toBe('');
  });

  test.skipIf(WINDOWS)('status distant : un coffre piégé ne pilote pas le terminal', () => {
    const home = tempHome();
    const bin = tempHome();
    const ssh = join(bin, 'ssh');
    writeFileSync(
      ssh,
      `#!/bin/sh
cat >/dev/null
printf '%s\\n' '{"ok":true,"data":{"running":true,"unlocked":true,"vault":"coffre\\u001b]52;c;ZXZpbA==\\u0007","auto_lock_seconds":900,"expires_in_seconds":100,"items":1}}'
`,
    );
    chmodSync(ssh, 0o755);

    const config = emptyConfig();
    config.default = 'vps';
    config.vaults.vps = {
      name: 'vps',
      target: 'ssh://fakehost',
      clientId: 'client-test',
      label: 'test',
      fingerprint: 'f',
    };
    saveConfig(home, config);

    const res = run(['status', '--home', home], { HUSH_SSH_BIN: ssh });
    expect(res.code).toBe(0);
    expect(res.out).toContain('coffre');
    expect(res.out).not.toContain('\x1b');
  });

  test.skipIf(WINDOWS)('get --copy : copie la valeur et n’écrit rien sur stdout', () => {
    const home = tempHome();
    run(['init', '--json', '--home', home]);
    run(['add', 'github', '--type', 'password', '--value', 's3cr3t', '--home', home]);

    const bin = tempHome();
    const clip = join(bin, 'clip.txt');
    // Linux lit wl-copy, macOS pbcopy : le même faux programme sous les deux noms.
    for (const name of ['wl-copy', 'pbcopy']) writeFileSync(join(bin, name), '#!/bin/sh\ncat > "$CLIP_OUT"\n', { mode: 0o755 });

    const res = run(['get', 'github', '--copy', '--home', home], {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      CLIP_OUT: clip,
    });

    expect(res.code).toBe(0);
    expect(res.out).toBe('');
    expect(readFileSync(clip, 'utf8')).toBe('s3cr3t');
    expect(res.err).toContain('presse-papiers');
  });

  test('get --copy --json est refusé', () => {
    const home = tempHome();
    run(['init', '--json', '--home', home]);
    run(['add', 'github', '--type', 'password', '--value', 's3cr3t', '--home', home]);
    const res = run(['get', 'github', '--copy', '--json', '--home', home]);
    expect(res.code).toBe(1);
    expect(res.err).toContain('--copy et --json');
  });

  test('get garde la valeur brute dans un tube', () => {
    const home = tempHome();
    run(['init', '--json', '--home', home]);
    const evil = 'ok\x1b]52;c;ZXZpbA==\x07';
    expect(run(['add', 'evil', '--type', 'password', '--value', evil, '--home', home]).code).toBe(0);

    const res = run(['get', 'evil', '--home', home]);
    expect(res.code).toBe(0);
    expect(res.out).toBe(`${evil}\n`);
  });

  test('get refuse une valeur de contrôle sur un vrai terminal', () => {
    if (process.platform !== 'linux') return;
    const pty = Bun.which('script');
    if (!pty) return;

    const home = tempHome();
    run(['init', '--json', '--home', home]);
    const evil = 'ok\x1b]52;c;ZXZpbA==\x07';
    run(['add', 'evil', '--type', 'password', '--value', evil, '--home', home]);

    // Sous un PTY, stdout est un terminal : la valeur brute ne doit pas y passer.
    const res = Bun.spawnSync([pty, '-qec', `bun run src/main.ts get evil --home ${home}`, '/dev/null'], {
      cwd: ROOT,
      env: { ...process.env, HUSH_PASSWORD: PASSWORD },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const seen = `${res.stdout.toString()}${res.stderr.toString()}`;

    expect(res.exitCode).toBe(1);
    expect(seen).not.toContain('ZXZpbA==');
    expect(seen).toContain('caractères de contrôle');
  });

  test('edit, history, rollback', () => {
    const home = tempHome();
    run(['init', '--json', '--home', home]);
    run(['add', 'db', '--type', 'password', '--value', 'v1', '--home', home]);

    expect(run(['edit', 'db', '--value', 'v2', '--home', home]).code).toBe(0);
    expect(run(['get', 'db', '--home', home]).out.trim()).toBe('v2');

    const history = JSON.parse(run(['history', 'db', '--json', '--home', home]).out.trim());
    expect(history.versions).toHaveLength(2);

    expect(run(['rollback', 'db', '--version', '1', '--home', home]).code).toBe(0);
    expect(run(['get', 'db', '--home', home]).out.trim()).toBe('v1');

    expect(run(['rollback', 'db', '--version', '99', '--home', home]).code).toBe(1);
    expect(run(['edit', 'db', '--home', home]).code).toBe(1);
  });

  test('corbeille : rm, list --trash, restore, purge', () => {
    const home = tempHome();
    run(['init', '--json', '--home', home]);
    run(['add', 'db', '--type', 'note', '--value', 'v', '--home', home]);

    // sans --yes et sans TTY : refus
    expect(run(['rm', 'db', '--home', home]).code).toBe(1);

    expect(run(['rm', 'db', '--yes', '--home', home]).code).toBe(0);
    expect(run(['list', '--json', '--home', home]).out.trim()).toBe('');

    const trash = run(['list', '--json', '--trash', '--home', home])
      .out.trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(trash).toHaveLength(1);
    expect(trash[0].deleted_at).not.toBeNull();

    expect(run(['restore', 'db', '--home', home]).code).toBe(0);
    expect(run(['get', 'db', '--home', home]).out.trim()).toBe('v');

    expect(run(['purge', 'db', '--yes', '--home', home]).code).toBe(0);
    expect(run(['get', 'db', '--home', home]).code).toBe(1);
  });
});
