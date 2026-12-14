// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Lance toute la suite de tests de la plateforme courante.
 *
 *   bun run test [options de bun test]
 *
 * L'interface expérimentale (HUSH_TUI=next) n'existe que pour Linux x64 : ses
 * tests ne sont lancés que là.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const withNext = process.platform === 'linux' && process.arch === 'x64';

const files = readdirSync(join(root, 'tests'))
  .filter((file) => file.endsWith('.test.ts') && (withNext || file !== 'tui-next.test.ts'))
  .sort()
  .map((file) => `./tests/${file}`);

const extra = process.argv.slice(2);
const proc = Bun.spawn(['bun', 'test', ...(extra.some((arg) => arg.startsWith('--timeout')) ? [] : ['--timeout=60000']), ...extra, ...files], {
  cwd: root,
  stdin: 'inherit',
  stdout: 'inherit',
  stderr: 'inherit',
});
process.exit(await proc.exited);
