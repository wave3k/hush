// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeDir } from './support/rm.ts';

/**
 * install.sh contre une fausse release servie en local : jamais le vrai GitHub.
 * La « plateforme » est choisie par un faux `uname` placé en tête du PATH.
 */
const ROOT = join(import.meta.dir, '..');
const SCRIPT = join(ROOT, 'install.sh');
const skip = process.platform === 'win32';

const FAKE_BINARY = '#!/bin/sh\necho 9.9.9-test\n';
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'hush-install-'));
  dirs.push(dir);
  return dir;
};

let server: ReturnType<typeof Bun.serve>;
let corrupt = false;
let missingBinary = false;
const requested: string[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(request) {
      const name = new URL(request.url).pathname.split('/').pop() ?? '';
      requested.push(name);
      if (name === 'SHA256SUMS') {
        const hash = corrupt ? '0'.repeat(64) : sha(FAKE_BINARY);
        return new Response(
          ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64'].map((p) => `${hash}  hush-${p}`).join('\n') + '\n',
        );
      }
      if (name.startsWith('hush-')) return missingBinary ? new Response('absent', { status: 404 }) : new Response(FAKE_BINARY);
      return new Response('absent', { status: 404 });
    },
  });
});

afterAll(() => {
  server.stop(true);
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function install(system: string, machine: string, extra: Record<string, string> = {}) {
  const shim = tempDir();
  writeFileSync(
    join(shim, 'uname'),
    `#!/bin/sh\ncase "$1" in -s) echo '${system}' ;; -m) echo '${machine}' ;; *) echo '${system}' ;; esac\n`,
  );
  chmodSync(join(shim, 'uname'), 0o755);
  const dest = join(tempDir(), 'bin');
  const proc = Bun.spawn(['sh', SCRIPT], {
    env: {
      ...process.env,
      PATH: `${shim}:${process.env.PATH}`,
      HUSH_BASE_URL: `http://127.0.0.1:${server.port}/release`,
      HUSH_INSTALL_DIR: dest,
      ...extra,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { dest, code, out, err };
}

describe.skipIf(skip)('install.sh', () => {
  test('Linux x64 : télécharge, vérifie, installe en 0755', async () => {
    corrupt = false;
    requested.length = 0;
    const res = await install('Linux', 'x86_64');
    expect(res.err).toBe('');
    expect(res.code).toBe(0);
    expect(requested).toContain('hush-linux-x64');
    expect(requested).toContain('SHA256SUMS');
    expect(readFileSync(join(res.dest, 'hush'), 'utf8')).toBe(FAKE_BINARY);
    expect(statSync(join(res.dest, 'hush')).mode & 0o777).toBe(0o755);
    expect(res.out).toContain('Checksum OK');
    expect(res.out).toContain('9.9.9-test');
    // Rien d'autre que le binaire : ni fichier temporaire, ni reste.
    expect(readdirSync(res.dest)).toEqual(['hush']);
  });

  test('choisit le bon binaire selon le système et l’architecture', async () => {
    corrupt = false;
    for (const [system, machine, asset] of [
      ['Linux', 'aarch64', 'hush-linux-arm64'],
      ['Darwin', 'arm64', 'hush-darwin-arm64'],
      ['Darwin', 'x86_64', 'hush-darwin-x64'],
    ] as const) {
      requested.length = 0;
      const res = await install(system, machine);
      expect(res.code).toBe(0);
      expect(requested).toContain(asset);
    }
  });

  test('empreinte différente : rien n’est installé', async () => {
    corrupt = true;
    const res = await install('Linux', 'x86_64');
    corrupt = false;
    expect(res.code).toBe(1);
    expect(res.err).toContain('checksum mismatch');
    expect(res.err).toContain('nothing was installed');
    expect(() => readdirSync(res.dest)).toThrow();
  });

  test('plateforme non prise en charge : message clair, rien d’installé', async () => {
    corrupt = false;
    const arch = await install('Linux', 'riscv64');
    expect(arch.code).toBe(1);
    expect(arch.err).toContain('unsupported architecture');

    const windows = await install('MINGW64_NT-10.0', 'x86_64');
    expect(windows.code).toBe(1);
    expect(windows.err).toContain('Windows');

    const bsd = await install('FreeBSD', 'amd64');
    expect(bsd.code).toBe(1);
    expect(bsd.err).toContain('unsupported system');
  });

  test('binaire absent de la release : erreur claire, rien d’installé', async () => {
    corrupt = false;
    missingBinary = true;
    const res = await install('Linux', 'x86_64');
    missingBinary = false;
    expect(res.code).toBe(1);
    expect(res.err).toContain('could not download');
    expect(() => readdirSync(res.dest)).toThrow();
  });

  test('piloté depuis l’entrée standard, comme « curl | sh »', async () => {
    corrupt = false;
    const dest = join(tempDir(), 'bin');
    const proc = Bun.spawn(['sh'], {
      stdin: readFileSync(SCRIPT),
      env: {
        ...process.env,
        HUSH_BASE_URL: `http://127.0.0.1:${server.port}/release`,
        HUSH_INSTALL_DIR: dest,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(await proc.exited).toBe(0);
    expect(readFileSync(join(dest, 'hush'), 'utf8')).toBe(FAKE_BINARY);
  });
});

