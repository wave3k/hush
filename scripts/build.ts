// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Compile le binaire de la plateforme courante dans dist/hush (dist/hush.exe sous
 * Windows). Une machine par plateforme : la CI construit chaque binaire sur son
 * propre système, pas par compilation croisée.
 *
 *   bun run build
 *
 * L'interface expérimentale (HUSH_TUI=next) embarque une bibliothèque native et
 * n'existe que pour Linux x64. Ailleurs elle est remplacée par un message, et
 * OpenTUI n'entre pas dans le binaire. `HUSH_BUILD_TARGET=<os>-<arch>` force ce
 * choix (pour essayer le binaire « sans OpenTUI » sur une machine Linux x64).
 */
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const target = process.env.HUSH_BUILD_TARGET ?? `${process.platform}-${process.arch}`;
const withNext = target === 'linux-x64';
const outfile = join(root, 'dist', process.platform === 'win32' ? 'hush.exe' : 'hush');

// Les bibliothèques natives des autres plateformes ne sont jamais embarquées.
const external = [
  '@opentui/core-linux-x64-musl',
  '@opentui/core-linux-arm64',
  '@opentui/core-linux-arm64-musl',
  '@opentui/core-darwin-x64',
  '@opentui/core-darwin-arm64',
  '@opentui/core-win32-x64',
  '@opentui/core-win32-arm64',
];

const stub = join(root, 'scripts', 'stub-tui-next.ts');
const plugins = withNext
  ? []
  : [
      {
        name: 'sans-opentui',
        setup(build: Bun.PluginBuilder) {
          build.onResolve({ filter: /tui-next\/(native|app)\.ts$/ }, () => ({ path: stub }));
        },
      },
    ];

const result = await Bun.build({
  entrypoints: [join(root, 'src', 'main.ts')],
  compile: { outfile },
  minify: true,
  splitting: true,
  target: 'bun',
  external,
  plugins,
});

if (!result.success) {
  for (const log of result.logs) console.error(String(log));
  process.exit(1);
}
console.log(`${outfile} (${withNext ? 'avec' : 'sans'} OpenTUI)`);
