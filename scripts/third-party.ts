#!/usr/bin/env bun
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Rassemble les licences des paquets embarqués dans le binaire.
 *   bun scripts/third-party.ts <fichier de sortie>
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NOTICE_FILES = /^(LICEN[CS]E|COPYING|NOTICE|AUTHORS|PATENTS)|-SOURCE\.md$/i;
const root = join(import.meta.dir, '..', 'node_modules');
const seen = new Set<string>();
const sections: string[] = [];

/** Le paquet, puis ses dépendances d'exécution installées. */
function visit(name: string): void {
  const dir = join(root, name);
  if (seen.has(name) || !existsSync(join(dir, 'package.json'))) return;
  seen.add(name);

  const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
  const files = readdirSync(dir).filter((file) => NOTICE_FILES.test(file)).sort();
  if (files.length === 0 && !meta.license) throw new Error(`${name} : aucune licence trouvée`);
  sections.push(
    [
      `==== ${name} ${meta.version} — ${meta.license} ====`,
      ...files.map((file) => `---- ${file} ----\n${readFileSync(join(dir, file), 'utf8').trim()}`),
    ].join('\n\n'),
  );

  // Pas les « peerDependencies » : ce sont des outils (TypeScript), non embarqués.
  for (const field of ['dependencies', 'optionalDependencies']) {
    for (const dependency of Object.keys((meta[field] as Record<string, string>) ?? {})) visit(dependency);
  }
}

const out = process.argv[2];
if (!out) throw new Error('usage : bun scripts/third-party.ts <sortie>');
const app = JSON.parse(readFileSync(join(root, '..', 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
// web-tree-sitter est une dépendance « pair » d'OpenTUI, mais bien embarquée.
for (const name of [...Object.keys(app.dependencies), 'web-tree-sitter']) visit(name);
writeFileSync(out, `Third-party software shipped inside the Hush binary.\n\n${sections.join('\n\n\n')}\n`);
console.log(`${sections.length} paquets → ${out}`);
