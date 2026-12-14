// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeDir } from './support/rm.ts';

/**
 * install.ps1 contre une fausse release servie en local : jamais le vrai GitHub.
 * Il ne tourne que sous Windows (PowerShell et %LOCALAPPDATA% y sont chez eux).
 * Le « binaire » servi est une copie de bun.exe : un vrai exécutable Windows
 * qui répond à --version, comme le fera hush.exe.
 */
const SCRIPT = join(import.meta.dir, '..', 'install.ps1');
const windows = process.platform === 'win32';

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'hush-install-ps1-'));
  dirs.push(dir);
  return dir;
};

let binary: Buffer;
let server: ReturnType<typeof Bun.serve>;
let corrupt = false;
let missingBinary = false;

beforeAll(() => {
  if (!windows) return;
  binary = readFileSync(process.execPath);
  const good = createHash('sha256').update(binary).digest('hex');
  server = Bun.serve({
    port: 0,
    fetch(request) {
      const name = new URL(request.url).pathname.split('/').pop() ?? '';
      if (name === 'SHA256SUMS') {
        return new Response(`${corrupt ? '0'.repeat(64) : good}  hush-windows-x64.exe\n`);
      }
      if (name === 'hush-windows-x64.exe' && !missingBinary) return new Response(binary);
      return new Response('absent', { status: 404 });
    },
  });
});

afterAll(() => {
  server?.stop(true);
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function env(dest: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...(process.env as Record<string, string>),
    HUSH_BASE_URL: `http://127.0.0.1:${server.port}/release`,
    HUSH_INSTALL_DIR: dest,
    HUSH_NO_MODIFY_PATH: '1',
    ...extra,
  };
}

async function powershell(args: string[], environment: Record<string, string>) {
  const proc = Bun.spawn(['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], {
    env: environment,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

describe.skipIf(!windows)('install.ps1', () => {
  test('télécharge, vérifie, installe hush.exe qui répond à --version', async () => {
    const dest = join(tempDir(), 'bin');
    const res = await powershell(['-File', SCRIPT], env(dest));
    expect(res.err).toBe('');
    expect(res.code).toBe(0);
    expect(res.out).toContain('Checksum OK');
    expect(res.out).toContain('Installed hush');
    expect(readFileSync(join(dest, 'hush.exe')).equals(binary)).toBe(true);
    // Le fichier de travail n'est pas resté à côté.
    expect(existsSync(join(dest, 'hush.exe'))).toBe(true);
  });

  test('empreinte différente : rien n’est installé, code 1', async () => {
    const dest = join(tempDir(), 'bin');
    corrupt = true;
    const res = await powershell(['-File', SCRIPT], env(dest));
    corrupt = false;
    expect(res.code).toBe(1);
    expect(res.err).toContain('checksum mismatch');
    expect(existsSync(join(dest, 'hush.exe'))).toBe(false);
  });

  test('binaire absent de la release : erreur claire, code 1', async () => {
    const dest = join(tempDir(), 'bin');
    missingBinary = true;
    const res = await powershell(['-File', SCRIPT], env(dest));
    missingBinary = false;
    expect(res.code).toBe(1);
    expect(res.err).toContain('could not download');
    expect(existsSync(join(dest, 'hush.exe'))).toBe(false);
  });

  test('architecture sans build natif : message clair, rien d’installé', async () => {
    const dest = join(tempDir(), 'bin');
    const res = await powershell(['-File', SCRIPT], env(dest, { PROCESSOR_ARCHITECTURE: 'ARM64', PROCESSOR_ARCHITEW6432: '' }));
    expect(res.code).toBe(1);
    expect(res.err).toContain('unsupported architecture');
    expect(existsSync(join(dest, 'hush.exe'))).toBe(false);
  });

  test('envoyé à Invoke-Expression, comme « irm … | iex » : installe sans fermer la session', async () => {
    const dest = join(tempDir(), 'bin');
    const file = join(tempDir(), 'runner.ps1');
    // Le script lu comme du texte puis exécuté par iex, puis une preuve que la session a survécu.
    writeFileSync(file, `Get-Content -Raw -LiteralPath '${SCRIPT}' | Invoke-Expression\nWrite-Output 'session-vivante'\n`);
    const res = await powershell(['-File', file], env(dest));
    expect(res.code).toBe(0);
    expect(res.out).toContain('session-vivante');
    expect(existsSync(join(dest, 'hush.exe'))).toBe(true);
  });
});
