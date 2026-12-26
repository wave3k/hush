import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const stats: Record<string, number> = {};
const seen: Record<string, string> = {};
let maxHold = 0;
function step<T>(name: string, run: () => T): T | undefined {
  const t0 = performance.now();
  for (let n = 0; ; n++) {
    try {
      const v = run();
      if (n) { const h = performance.now() - t0; maxHold = Math.max(maxHold, h); stats[name + ' recovered'] = (stats[name + ' recovered'] ?? 0) + 1; stats[name + ' maxms'] = Math.max(stats[name + ' maxms'] ?? 0, h); }
      return v;
    } catch (e: any) {
      const k = `${name} ${e.code} syscall=${e.syscall} path=${String(e.path).split(/[\\/]/).pop()} dest=${String(e.dest).split(/[\\/]/).pop()}`;
      stats[k] = (stats[k] ?? 0) + 1; seen[k] ??= String(e.stack).slice(0, 300);
      if (performance.now() - t0 > 5000) { stats[name + ' GAVE UP'] = (stats[name + ' GAVE UP'] ?? 0) + 1; return; }
      Bun.sleepSync(5);
    }
  }
}
process.on('unhandledRejection', (e) => console.log('UNHANDLED', e));
const end = Date.now() + 90_000; let rounds = 0;
while (Date.now() < end) {
  const d = fs.mkdtempSync(join(tmpdir(), 'hush-diag-')); const p = join(d, 'unlock-state.json');
  for (let i = 0; i < 10; i++) {
    if (step('exists', () => fs.existsSync(p))) step('read', () => fs.readFileSync(p, 'utf8'));
    const tmp = `${p}.${process.pid}.tmp`;
    step('writeTmp', () => fs.writeFileSync(tmp, JSON.stringify({ i }), { mode: 0o600 }));
    step('rename', () => fs.renameSync(tmp, p));
    step('chmod', () => fs.chmodSync(p, 0o600));
  }
  const got = step('finalRead', () => fs.readFileSync(p, 'utf8')); if (got !== '{"i":9}') console.log('WRONG', got);
  rounds++; await new Promise((r) => setTimeout(r, 1));
  try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (e: any) { stats['rm ' + e.code] = (stats['rm ' + e.code] ?? 0) + 1; }
}
console.log({ rounds, maxHold }, stats, seen);
