#!/usr/bin/env bun
// SPDX-License-Identifier: AGPL-3.0-or-later
import { initLocale, t } from './i18n.ts';
import { envVar } from './env.ts';
import { randomInt } from 'node:crypto';
import { WORDLIST } from './wordlist.ts';
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { resolve as resolvePath } from 'node:path';
import { countPending, createRequest, describeTarget, pollRequest, pollRequestSealed, REQUEST_TTL_MS, type AccessRequest, type RequestKind, type RequestTool } from './requests.ts';
import { checkProposal, createProposal, pollProposal, type Proposal, type ProposalInput } from './proposals.ts';
import { lendChoices, parseSelection } from './lend.ts';
import { checkEnvName, defaultEnvName, execWithSecret } from './exec.ts';
import { checkGithubToken } from './githubCheck.ts';
import { generateKeyPair } from './sealed.ts';
import { hasTerminalControls, safeText } from './text.ts';
import { defaultBackupPath, restoreBackup, verifyBackup, type BackupCheck, type BackupResult } from './backup.ts';
import { createColdBackup, defaultColdBackupPath, pruneBackups, type ColdBackupCheck } from './backupCold.ts';
import { hostname } from 'node:os';
import { hushHome, vaultPath } from './paths.ts';
import { getClient, getMetaText, openDb, readMeta, touchClient } from './db.ts';
import { HushError, AuthError } from './errors.ts';
import { discardInput, promptHidden, promptLine, readAllStdin, readAllStdinLimited, resolveNewPassword, resolvePassword } from './prompt.ts';
import { mnemonicToEntropy, normalizeMnemonic } from './mnemonic.ts';
import { inspectVault, type DoctorReport } from './doctor.ts';
import { checkPermissions, fixPermissions } from './permissions.ts';
import * as ui from './output.ts';
import { copyToClipboard } from './clipboard.ts';
import { startBroker } from './broker/server.ts';
import { call, callIfRunning, DaemonSilentError, stopDaemonOrFail, tryCall } from './broker/client.ts';
import { ensureBroker } from './broker/spawn.ts';
import {
  SESSION_ENV,
  type ClientInfo,
  type FingerprintPayload,
  type InvitePayload,
  type RpcRequest,
  type StatusPayload,
  GRANT_OPS,
} from './broker/protocol.ts';
import {
  applyRetention,
  auditQuietly,
  decryptRows,
  planRetention,
  readAudit,
  readAuditBase,
  type AuditActor,
  type AuditBase,
  type AuditEntry,
  type AuditExport,
  type AuditOutcome,
  type AuditReport,
  displayActor,
} from './audit.ts';

/** Jeton de session du shell courant, posé par « eval "$(hush unlock)" ». */
const shellSession = (): string | undefined => envVar(t('SESSION')) || undefined;
import {
  executeAdminOp,
  executeOp,
  isAdminDataOp,
  isDataOp,
  type AdminDataOp,
  type DataOp,
  type ItemFull,
  type ItemSummary,
} from './ops.ts';
import { fingerprint } from './pairing.ts';
import {
  getContext,
  loadConfig,
  parseTarget,
  removeContext,
  renameContext,
  savedLanguage,
  savePreferences,
  setDefault,
  newContextName,
  upsertContext,
  type ContextEntry,
} from './config.ts';
import { presentPassword, rpcContext, rpcTo } from './remote.ts';
import { markVersionSeen } from './news.ts';
import { claimWindow, findLauncher, openApprovalWindow, releaseWindow, windowBusy } from './approvalWindow.ts';
import { decideProposal, fetchProposals, requestLines, review, sensitiveLine, type ReviewIo, type ReviewVault } from './review.ts';
import { checkArguments } from './cliOptions.ts';
import { buildAuditExport, parseWhen, writeAuditExport } from './auditExport.ts';
import { DEFAULT_TOKEN_TTL, describeScope, describeToken, parseTtl, readWithToken, type TokenInfo, SENSITIVE_TYPES, tokenCovers } from './tokens.ts';
import { LIMITS } from './limits.ts';
import { DEMO_PASSWORD } from './demo.ts';
import { resolveId } from './ids.ts';
import {
  initVault,
  isProvisional,
  setOwnerPassword,
  isItemType,
  ITEM_TYPES,
  rotateRecoveryKey,
  unlockVault,
  unlockWithRecovery,
  type AddOptions,
  type EditPatch,
  type ItemType,
  type VersionInfo,
  type VaultContext,
} from './vault.ts';
import { VERSION } from './version.ts';

/** `3 entrées` / `1 entrée` : plus de `(s)` dans les sorties CLI. */
const count = (n: number, one: string, many: string): string =>
  `${n} ${n === 1 ? t(one) : t(many)}`;

// Un `| head` ou un `| jq` ferme le tube : ce n'est pas une erreur.
const ignoreEpipe = (error: NodeJS.ErrnoException): void => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
};
process.stdout.on('error', ignoreEpipe);
process.stderr.on('error', ignoreEpipe);

type FlagValue = string | boolean | string[];
interface Parsed {
  command: string | null;
  positional: string[];
  flags: Record<string, FlagValue>;
  /** Tout ce qui suit « -- » : une commande à lancer, jamais lu comme option. */
  rest: string[];
}

/** Flags sans valeur. Tous les autres en exigent une. */
const BOOLEAN_FLAGS = new Set(['json', 'trash', 'clear-tags', 'yes', 'copy', 'help', 'new-recovery-key', 'reseal', 'denied', 'fix-permissions', 'allow-sensitive', 'value-stdin', 'force', 'window', 'allow-demo', 'stdin', 'provisional']);

function parseArgs(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags: Record<string, FlagValue> = {};
  let command: string | null = null;

  let rest: string[] = [];

  const setFlag = (key: string, value: FlagValue): void => {
    if (key === 'tag') {
      const list = (flags.tag as string[] | undefined) ?? [];
      list.push(String(value));
      flags.tag = list;
    } else {
      // Deux valeurs différentes : en garder une en silence jetterait l'autre.
      if (Object.hasOwn(flags, key) && flags[key] !== value) {
        throw new HushError(t('--{key} est donné deux fois avec des valeurs différentes', { key }));
      }
      flags[key] = value;
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === '--') {
      rest = argv.slice(i + 1);
      break;
    }

    if (arg.startsWith('--')) {
      const body = arg.slice(2);

      // `--help` / `--version` sans commande : ce sont des commandes.
      if (command === null && (body === 'help' || body === 'version')) {
        command = body;
        continue;
      }

      const eq = body.indexOf('=');
      if (eq >= 0) {
        const key = body.slice(0, eq);
        // « --yes=true » restait une chaîne, donc sans effet.
        if (BOOLEAN_FLAGS.has(key)) throw new HushError(t('--{key} ne prend pas de valeur', { key }));
        setFlag(key, body.slice(eq + 1));
        continue;
      }

      if (BOOLEAN_FLAGS.has(body)) {
        setFlag(body, true);
        continue;
      }

      // Sans ce garde-fou, « --value --tag dev » enregistrait le secret « true ».
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new HushError(
          t('--{body} attend une valeur (pour une valeur qui commence par « -- », écris --{body2}=…)', { body, body2: body }),
        );
      }
      setFlag(body, next);
      i += 1;
      continue;
    }

    if (command === null) {
      command = arg;
      continue;
    }

    positional.push(arg);
  }

  return { command, positional, flags, rest };
}

const isJson = (flags: Record<string, FlagValue>): boolean => flags.json === true;

function home(flags: Record<string, FlagValue>): string {
  const value = flags.home;
  return typeof value === 'string' ? value : hushHome();
}

type Target = { kind: 'local' } | { kind: 'ssh'; entry: ContextEntry };

function currentTarget(flags: Record<string, FlagValue>): Target {
  const dir = home(flags);
  const config = loadConfig(dir);
  const name = typeof flags.context === 'string' ? flags.context : config.default;

  if (!name || name === 'local') return { kind: 'local' };

  const entry = config.vaults[name];
  if (!entry) throw new HushError(t('contexte inconnu : {name}', { name }));

  const target = parseTarget(entry.target);
  return target.kind === 'ssh' ? { kind: 'ssh', entry } : { kind: 'local' };
}

/**
 * Un seul chemin pour les trois cas : coffre distant, démon local déverrouillé,
 * ou déverrouillage local le temps d'une commande.
 */
async function withStore<T>(flags: Record<string, FlagValue>, op: DataOp): Promise<T> {
  const target = currentTarget(flags);
  const token = envVar('TOKEN');

  // Un jeton ne peut que lire, et il ne déverrouille rien : il n'a que son périmètre.
  if (token) {
    if (op.op !== 'get' && op.op !== 'list') {
      throw new AuthError(t('un jeton ne peut que lire (get, list)'));
    }
    if (target.kind === 'ssh') return rpcContext<T>(target.entry, op);
    return readWithTokenLocal<T>(home(flags), op, token);
  }

  if (target.kind === 'ssh') {
    return rpcContext<T>(target.entry, op);
  }

  const dir = home(flags);

  // Le démon ne sert que les détenteurs d'une session. Sans session, on retombe
  // sur un déverrouillage ponctuel, qui exige le mot de passe : un agent sans
  // jeton ni mot de passe est refusé, même si l'humain a déverrouillé le coffre.
  const session = shellSession();
  if (session) {
    const status = await tryCall<StatusPayload>(dir, { op: 'status', session });
    if (status?.unlocked) return call<T>(dir, { ...op, session });
  }

  const path = vaultPath(dir);
  const db = openDb(path);
  try {
    const password = await localPassword();
    const ctx = await unlockVault(db, path, password);
    acceptedPassword = password;
    try {
      const data = await executeOp(ctx, op, { kind: 'local' });
      return data as T;
    } finally {
      ctx.vmk.fill(0);
    }
  } finally {
    db.close();
  }
}

/** Lecture par jeton : pas de VMK, seulement les clés emballées de son périmètre. */
function readWithTokenLocal<T>(dir: string, op: DataOp, token: string): T {
  if (op.op !== 'get' && op.op !== 'list') throw new AuthError(t('un jeton ne peut que lire (get, list)'));
  const db = openDb(vaultPath(dir));
  try {
    return readWithToken(db, token, op) as T;
  } finally {
    db.close();
  }
}

/**
 * Mot de passe qui a ouvert le coffre local, gardé le temps de la commande :
 * « token revoke » ou « audit prune » font plusieurs opérations, et un mot de
 * passe lu sur stdin ne se lit qu'une fois. Le distant a le sien (remote.ts).
 */
let acceptedPassword: string | null = null;

const localPassword = async (): Promise<string> => acceptedPassword ?? (await resolvePassword(false));

/** Mot de passe redemandé alors qu'une session est ouverte. */
async function ownerPassword(): Promise<string> {
  try {
    return await localPassword();
  } catch (error) {
    if (!(error instanceof AuthError)) throw error;
    throw new AuthError(
      t('depuis une session de shell, cette action demande le mot de passe maître : lance-la dans un terminal, ou définis HUSH_PASSWORD'),
    );
  }
}

/**
 * Opérations d'administration sur le coffre de cette machine. Avec un coffre
 * distant sélectionné, on refuse : agir en silence sur le coffre local ferait
 * croire que le distant a changé. Ce qui passe par RPC utilise « adminCall ».
 */
async function withAdmin<T>(flags: Record<string, FlagValue>, op: AdminDataOp): Promise<T> {
  const dir = requireLocalVault(flags, op.op);
  const session = shellSession();
  if (session) {
    const status = await tryCall<StatusPayload>(dir, { op: 'status', session });
    if (status?.unlocked) {
      // Une session de shell s'hérite : elle ne suffit pas pour fabriquer un accès.
      const password = GRANT_OPS.has(op.op) && status.session_valid ? await ownerPassword() : undefined;
      const data = await call<T>(dir, { ...op, session, ...(password ? { password } : {}) });
      if (password) acceptedPassword = password;
      return data;
    }
  }

  const path = vaultPath(dir);
  const db = openDb(path);
  try {
    const password = await localPassword();
    const ctx = await unlockVault(db, path, password);
    acceptedPassword = password;
    try {
      return (await executeAdminOp(ctx, op, { kind: 'local' })) as T;
    } finally {
      ctx.vmk.fill(0);
    }
  } finally {
    db.close();
  }
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return '—';
  if (seconds <= 0) return t('expiré');
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60);
  return minutes > 0 ? `${minutes} min ${String(rest).padStart(2, '0')} s` : `${rest} s`;
}

// ---------------------------------------------------------------- coffre

function printRecoveryWords(words: string[]): void {
  ui.out(ui.warn(t('  Clé de secours — 24 mots, affichés une seule fois :')));
  ui.out();

  for (let i = 0; i < words.length; i += 4) {
    const chunk = words
      .slice(i, i + 4)
      .map((word, j) => `${String(i + j + 1).padStart(2)}. ${word}`.padEnd(16))
      .join('');
    ui.out(`   ${chunk.trimEnd()}`);
  }

  ui.out();
  ui.out(ui.dim(t('  Sur une ligne, pour la recopier :')));
  ui.out(`   ${ui.bright(words.join(' '))}`);
  ui.out();
  ui.out(ui.warn(t('  ⚠ Garde cette phrase hors de la machine.')));
  ui.out(ui.warn(t('    Sans elle et sans ton mot de passe, les données sont perdues.')));
}

async function cmdInit(flags: Record<string, FlagValue>): Promise<void> {
  const dir = home(flags);
  const path = vaultPath(dir);

  // Vérifier avant de demander quoi que ce soit, et ne créer le fichier qu'une
  // fois le mot de passe obtenu : un init annulé ne laisse plus de coffre vide.
  if (existsSync(path)) {
    const probe = openDb(path);
    try {
      if (getMetaText(probe, 'vault.id')) throw new HushError(t('un coffre existe déjà : {path}', { path }));
    } finally {
      probe.close();
    }
  }

  // Installation par un agent : mot de passe provisoire (HUSH_PASSWORD, sinon trois
  // mots tirés au hasard). Le propriétaire choisit le sien à sa première connexion.
  const provisional = flags.provisional === true;
  const given = provisional ? envVar('PASSWORD') : undefined;
  const generated = provisional && !given;
  const password = generated
    ? Array.from({ length: 3 }, () => WORDLIST[randomInt(WORDLIST.length)]!).join('-')
    : provisional
      ? given!
      : await resolvePassword(true);
  // le mot de passe de démonstration est public.
  if (password === DEMO_PASSWORD) {
    if (flags['allow-demo'] !== true) {
      throw new HushError(t('ce mot de passe est celui du coffre de démonstration, public — choisis-en un autre (ou --allow-demo)'));
    }
    if (!isJson(flags)) ui.err(ui.warn(t('attention : mot de passe de démonstration public — à ne jamais utiliser pour de vrais secrets.')));
  }
  if (password.length < 12 && !provisional && !isJson(flags)) {
    ui.err(ui.warn(t('attention : mot de passe court (< 12 caractères).')));
  }

  const db = openDb(path, { create: true });
  try {
    const result = await initVault(db, path, password, { provisional });
    // Premier coffre : rien n'est « nouveau » pour qui vient d'arriver.
    markVersionSeen(dir);

    // Ne pas détourner l'utilisateur d'un coffre distant qu'il utilise déjà.
    const config = loadConfig(dir);
    const keepsRemote = config.default !== 'local' && Boolean(config.vaults[config.default]);
    if (!keepsRemote) setDefault(dir, 'local');
    if (keepsRemote && !isJson(flags)) {
      ui.err(ui.dim(t('contexte courant inchangé ({default}) — « hush use local » pour basculer', { default: config.default })));
    }

    if (provisional) {
      // La clé de secours de l'installation n'est montrée à personne : elle est
      // renouvelée, et affichée à son propriétaire, quand il choisit son mot de passe.
      if (isJson(flags)) {
        ui.json({
          vault: result.path,
          vault_id: result.vaultId,
          fingerprint: fingerprint(result.vaultId),
          provisional: true,
          ...(generated ? { password } : {}),
          kdf: result.kdf,
        });
        return;
      }
      ui.out();
      ui.out(`${ui.ok('✓')} ${t('Coffre provisoire créé : {path}', { path: ui.bright(result.path) })}`);
      ui.out(`  ${t('empreinte ')}${ui.accent(fingerprint(result.vaultId))}`);
      if (generated) ui.out(`  ${t('mot de passe provisoire')} ${ui.bright(password)}`);
      ui.out();
      ui.out(ui.warn(t('  Dis à ton propriétaire d’ouvrir « hush » : il se connecte avec ce mot de passe,')));
      ui.out(ui.warn(t('  puis choisit le sien et reçoit sa clé de secours. D’ici là, le coffre refuse toute écriture.')));
      return;
    }

    if (isJson(flags)) {
      ui.json({
        vault: result.path,
        vault_id: result.vaultId,
        fingerprint: fingerprint(result.vaultId),
        recovery_words: result.recoveryWords,
        kdf: result.kdf,
      });
      return;
    }

    ui.out();
    ui.out(`${ui.ok('✓')} ${t('Coffre créé : {path}', { path: ui.bright(result.path) })}`);
    ui.out(ui.dim(`  Argon2id · ${result.kdf.memoryKiB / 1024} ${t('Mio')} · ${result.kdf.iterations} ${t('passes')}`));
    ui.out(`  ${t('empreinte ')}${ui.accent(fingerprint(result.vaultId))}`);
    ui.out();
    printRecoveryWords(result.recoveryWords);
  } finally {
    db.close();
  }
}

/** Lignes à évaluer par chaque shell, comme « ssh-agent », pour poser et retirer le jeton. */
const SHELLS = {
  sh: { set: (token: string) => `export ${SESSION_ENV}='${token}';`, unset: `unset ${SESSION_ENV};` },
  fish: { set: (token: string) => `set -gx ${SESSION_ENV} '${token}';`, unset: `set -e ${SESSION_ENV};` },
  powershell: {
    set: (token: string) => `$env:${SESSION_ENV} = '${token}';`,
    unset: `Remove-Item Env:${SESSION_ENV} -ErrorAction SilentlyContinue;`,
  },
};

const SHELL_ALIASES: Record<string, keyof typeof SHELLS> = {
  sh: 'sh', bash: 'sh', zsh: 'sh', fish: 'fish', powershell: 'powershell', pwsh: 'powershell',
};

/** Un shell inconnu est refusé : la ligne POSIX par défaut n'y ferait rien. */
function shellOf(flags: Record<string, FlagValue>): (typeof SHELLS)[keyof typeof SHELLS] {
  const name = typeof flags.shell === 'string' ? flags.shell : 'sh';
  const known = Object.hasOwn(SHELL_ALIASES, name) ? SHELL_ALIASES[name] : undefined;
  if (!known) throw new HushError(t('shell inconnu : {name} (sh, bash, zsh, fish ou powershell)', { name }));
  return SHELLS[known];
}

async function cmdUnlock(flags: Record<string, FlagValue>): Promise<void> {
  const dir = home(flags);
  const shell = shellOf(flags);
  await ensureBroker(dir);

  const password = await resolvePassword(false);
  const status = await call<StatusPayload>(dir, { op: 'unlock', password });
  const token = status.session;
  if (!token) throw new HushError(t('le démon n’a pas remis de jeton de session'));

  if (isJson(flags)) {
    ui.json(status);
    return;
  }

  const line = shell.set(token);
  const autoLock =
    status.auto_lock_seconds > 0
      ? t('auto-lock après {auto_lock_seconds} d’inactivité', { auto_lock_seconds: formatDuration(status.auto_lock_seconds) })
      : t('auto-lock désactivé');

  const inherited = t('  Ne lance pas d’agent depuis ce shell : il hériterait de la session et lirait tous les secrets.');

  // Sous « eval "$(…)" », stdout est lu par le shell : seule la ligne d'export y va.
  if (!process.stdout.isTTY) {
    process.stdout.write(`${line}\n`);
    ui.err(`${ui.ok('✓')} ${t('Session déverrouillée')} ${ui.dim(`· ${autoLock}`)}`);
    ui.err(ui.warn(inherited));
    return;
  }

  ui.out(`${ui.ok('✓')} ${t('Coffre déverrouillé')} ${ui.dim(`· ${autoLock}`)}`);
  ui.out();
  ui.out(ui.warn(t('  Seuls les shells qui détiennent le jeton de session y ont accès.')));
  ui.out(ui.warn(inherited));
  ui.out(ui.dim(t('  Pour ce shell, colle :')));
  ui.out(`   ${line}`);
  ui.out(ui.dim(t('  La prochaine fois :  eval "$(hush unlock)"')));
}

/**
 * Verrouille via le démon. Un démon qui ne répond pas n'est pas « aucune
 * session » : le coffre peut rester ouvert, donc on sort en erreur.
 */
async function lockOrExplain(dir: string): Promise<StatusPayload | null> {
  try {
    return await callIfRunning<StatusPayload>(dir, { op: 'lock' });
  } catch (error) {
    if (error instanceof DaemonSilentError) {
      throw new HushError(
        t('le démon n’a pas répondu : le coffre est peut-être encore déverrouillé — vérifie « hush status », ou termine le processus du démon'),
      );
    }
    throw error;
  }
}

async function cmdLock(flags: Record<string, FlagValue>): Promise<void> {
  const dir = home(flags);
  const shell = shellOf(flags);
  const status = await lockOrExplain(dir);

  if (!status) {
    if (isJson(flags)) ui.json({ running: false, unlocked: false });
    else if (process.stdout.isTTY) ui.out(ui.dim(t('aucune session en cours')));
    else {
      // Sous « eval », le message serait exécuté : le jeton périmé est retiré quand même.
      process.stdout.write(`${shell.unset}\n`);
      ui.err(ui.dim(t('aucune session en cours')));
    }
    return;
  }

  await tryCall(dir, { op: 'shutdown' });

  if (isJson(flags)) {
    ui.json({ running: false, unlocked: false });
    return;
  }
  if (!process.stdout.isTTY) {
    // « eval "$(hush lock)" » retire aussi le jeton, devenu inutile, du shell.
    process.stdout.write(`${shell.unset}\n`);
    ui.err(`${ui.ok('✓')} ${t('Coffre verrouillé, session fermée')}`);
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('Coffre verrouillé, session fermée')}`);
}

/** Coffre local créé par `hush init --provisional` et pas encore repris par son propriétaire. */
function localProvisional(dir: string): boolean {
  const path = vaultPath(dir);
  if (!existsSync(path)) return false;
  const db = openDb(path);
  try {
    return isProvisional(db);
  } catch {
    return false;
  } finally {
    db.close();
  }
}

async function cmdStatus(flags: Record<string, FlagValue>): Promise<void> {
  const dir = home(flags);
  const target = currentTarget(flags);

  if (target.kind === 'ssh') {
    const remote = await rpcContext<StatusPayload>(target.entry, { op: 'status' });
    if (isJson(flags)) {
      ui.json({ ...remote, context: target.entry.name, target: target.entry.target });
      return;
    }
    ui.out(`${t('contexte ')}${ui.bright(target.entry.name)} ${ui.dim(target.entry.target)}`);
    ui.out(`${t('coffre   ')}${safeText(remote.vault)}`);
    ui.out(
      `session  ${remote.unlocked ? ui.ok(t('déverrouillée')) : ui.bad(t('verrouillée'))}${
        remote.unlocked ? ` ${ui.dim(t('· expire dans {expires_in_seconds}', { expires_in_seconds: formatDuration(remote.expires_in_seconds) }))}` : ''
      }`,
    );
    if (remote.items !== null) ui.out(`items    ${remote.items}`);
    return;
  }

  const status = await tryCall<StatusPayload>(dir, { op: 'status', session: shellSession() });

  if (!status) {
    if (isJson(flags)) {
      ui.json({ running: false, unlocked: false });
      return;
    }
    ui.out(ui.dim(t('aucune session en cours')));
    ui.out(ui.dim(t('lance « eval "$(hush unlock)" » pour en ouvrir une')));
    return;
  }

  const provisional = localProvisional(dir);
  if (isJson(flags)) {
    ui.json(provisional ? { ...status, provisional: true } : status);
    return;
  }

  ui.out(`${t('coffre   ')}${ui.bright(status.vault)}`);
  if (provisional) ui.out(ui.warn(t('provisoire : le propriétaire n’a pas encore choisi son mot de passe (écritures refusées)')));
  if (status.unlocked) {
    const expiry =
      status.auto_lock_seconds > 0 ? t('expire dans {expires_in_seconds}', { expires_in_seconds: formatDuration(status.expires_in_seconds) }) : t('auto-lock désactivé');
    ui.out(`${t('coffre   ')}${ui.ok(t('déverrouillé'))} ${ui.dim(`· ${expiry}`)}`);
    if (status.session_valid) {
      ui.out(`${t('ce shell ')}${ui.ok(t('session valide'))}`);
      ui.out(`items    ${status.items}`);
    } else {
      ui.out(`${t('ce shell ')}${ui.warn(status.session_valid === false ? t('session expirée') : t('aucune session'))} ${ui.dim('· eval "$(hush unlock)"')}`);
    }
  } else {
    ui.out(`session  ${ui.bad(t('verrouillée'))}`);
  }
}

async function cmdDaemon(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const action = positional[0] ?? 'status';
  const dir = home(flags);

  if (action === 'stop') {
    const stopped = await callIfRunning(dir, { op: 'shutdown' });
    if (isJson(flags)) {
      ui.json({ running: false, stopped: stopped !== null });
      return;
    }
    ui.out(stopped ? `${ui.ok('✓')} ${t('démon arrêté')}` : ui.dim(t('aucun démon en cours')));
    return;
  }
  if (action !== 'status') throw new HushError(t('usage : hush daemon [status|stop]'));

  const status = await tryCall<StatusPayload>(dir, { op: 'status' });
  if (isJson(flags)) {
    ui.json(status ?? { running: false, unlocked: false });
    return;
  }
  if (!status) {
    ui.out(ui.dim(t('démon arrêté')));
    return;
  }
  ui.out(`${t('démon    ')}${ui.ok(t('en cours'))} ${ui.dim(status.unlocked ? t('· déverrouillé') : t('· verrouillé'))}`);
}

// ---------------------------------------------------------------- mot de passe et secours

/** Ces commandes touchent aux enveloppes de la VMK : elles tournent là où est le coffre. */
function requireLocalVault(flags: Record<string, FlagValue>, command: string): string {
  const target = currentTarget(flags);
  if (target.kind === 'ssh') {
    const host = target.entry.target.replace(/^ssh:\/\//, '');
    throw new HushError(t('« {command} » se lance sur la machine du coffre : ssh {host} hush {command2}', { command, host, command2: command }));
  }
  return home(flags);
}

function warnShort(flags: Record<string, FlagValue>, password: string): void {
  if (password.length < 12 && !isJson(flags)) {
    ui.err(ui.warn(t('attention : mot de passe court (< 12 caractères).')));
  }
}

/** Le mot de passe actuel est toujours exigé, même si une session est ouverte. */
async function cmdPasswd(flags: Record<string, FlagValue>): Promise<void> {
  const dir = requireLocalVault(flags, 'passwd');
  const path = vaultPath(dir);
  const db = openDb(path);
  let newWords: string[] | null = null;
  try {
    const current = await resolvePassword(false);
    const ctx = await unlockVault(db, path, current);
    try {
      const next = await resolveNewPassword();
      if (next === current) throw new HushError(t('le nouveau mot de passe est identique à l’actuel'));
      warnShort(flags, next);
      newWords = await setOwnerPassword(ctx, next);
    } finally {
      ctx.vmk.fill(0);
    }
  } finally {
    db.close();
  }

  if (isJson(flags)) {
    ui.json({ changed: true, ...(newWords ? { recovery_words: newWords } : {}) });
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('Mot de passe maître changé')} ${ui.dim(t('(les secrets ne sont pas réécrits)'))}`);
  if (newWords) {
    ui.out();
    printRecoveryWords(newWords);
    return;
  }
  ui.out(ui.dim(t('  La clé de secours reste valable. Les sessions ouvertes le restent jusqu’au prochain lock.')));
}

/** Mot de passe oublié : la clé de secours ouvre le coffre et pose un nouveau mot de passe. */
async function cmdRecover(flags: Record<string, FlagValue>): Promise<void> {
  const dir = requireLocalVault(flags, 'recover');
  const path = vaultPath(dir);
  const db = openDb(path);
  let newWords: string[] | null = null;

  try {
    const phrase = await promptHidden(t('Clé de secours (24 mots) : '));
    const words = normalizeMnemonic(phrase);
    if (words.length !== 24) {
      throw new AuthError(t('la clé de secours compte 24 mots ({length} saisis)', { length: words.length }));
    }

    let entropy: Uint8Array;
    try {
      entropy = mnemonicToEntropy(words);
    } catch (error) {
      throw new AuthError(error instanceof Error ? error.message : t('clé de secours invalide'));
    }

    const ctx = await unlockWithRecovery(db, path, entropy, { force: flags.force === true });
    entropy.fill(0);
    try {
      const next = await resolveNewPassword();
      warnShort(flags, next);
      // Sur un coffre provisoire, les mots sont neufs de toute façon.
      newWords = await setOwnerPassword(ctx, next);
      if (!newWords && flags['new-recovery-key'] === true) newWords = rotateRecoveryKey(ctx);
    } finally {
      ctx.vmk.fill(0);
    }
  } finally {
    db.close();
  }

  if (isJson(flags)) {
    ui.json({ recovered: true, ...(newWords ? { recovery_words: newWords } : {}) });
    return;
  }

  ui.out(`${ui.ok('✓')} ${t('Coffre récupéré, nouveau mot de passe maître en place')}`);
  ui.out();
  if (newWords) {
    printRecoveryWords(newWords);
  } else {
    ui.out(ui.dim(t('  Si ces 24 mots ont pu être vus, remplace-les : hush recovery-key')));
  }
}

/** Nouvelle clé de secours, par exemple après l'avoir utilisée ou exposée. */
async function cmdRecoveryKey(flags: Record<string, FlagValue>): Promise<void> {
  const dir = requireLocalVault(flags, 'recovery-key');
  const path = vaultPath(dir);
  const db = openDb(path);
  let words: string[];

  try {
    const password = await resolvePassword(false);
    const ctx = await unlockVault(db, path, password);
    try {
      if (!(await confirm(flags, t('Générer une nouvelle clé de secours ? Les 24 anciens mots ne fonctionneront plus.')))) {
        ui.out(ui.dim(t('annulé')));
        return;
      }
      words = rotateRecoveryKey(ctx);
    } finally {
      ctx.vmk.fill(0);
    }
  } finally {
    db.close();
  }

  if (isJson(flags)) {
    ui.json({ recovery_words: words });
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('Nouvelle clé de secours — l’ancienne est invalide')}`);
  ui.out();
  printRecoveryWords(words);
}

// ---------------------------------------------------------------- diagnostic

/**
 * Diagnostic du coffre local. Ne passe pas par executeOp : il doit pouvoir
 * ouvrir un coffre dont le sceau ne correspond plus, pour le décrire.
 * --reseal accepte l'état actuel comme référence, après examen.
 */
async function cmdDoctor(flags: Record<string, FlagValue>): Promise<void> {
  const dir = requireLocalVault(flags, 'doctor');
  const path = vaultPath(dir);
  const db = openDb(path);
  let report: DoctorReport;

  try {
    const password = await resolvePassword(false);
    const ctx = await unlockVault(db, path, password);
    try {
      report = inspectVault(ctx);
      if (flags.reseal === true && report.integrity !== 'ok') {
        // Re-sceller blanchit une modification faite hors de Hush : « --yes » ne
        // doit pas suffire, sinon tout script qui connaît le mot de passe le peut.
        if (!process.stdin.isTTY) {
          throw new HushError(t('--reseal demande une réponse tapée au clavier : « --yes » ne suffit pas'));
        }
        const question =
          t('Accepter l’état actuel du coffre comme référence ? Fais-le seulement si tu sais pourquoi il a changé (restauration manuelle, par exemple). Tape « reseal » pour confirmer : ');
        if ((await promptLine(safeText(question))).trim() === 'reseal') report = inspectVault(ctx, true);
        else ui.out(ui.dim(t('annulé')));
      }
    } finally {
      ctx.vmk.fill(0);
    }
  } finally {
    db.close();
  }

  if (flags['fix-permissions'] === true && report.permissions.status !== 'ok') {
    const question = t('Reposer les droits attendus (dossier 0700, fichiers 0600) ?');
    if (await confirm(flags, question)) {
      fixPermissions(report.permissions);
      report = { ...report, permissions: checkPermissions(path) };
    }
  }

  const healthy =
    report.integrity === 'ok' &&
    report.unreadable_items.length === 0 &&
    report.unreadable_versions.length === 0 &&
    report.audit.state !== 'altéré' &&
    report.permissions.status !== 'danger';

  if (isJson(flags)) {
    ui.json({ ...report, vault: path, healthy });
  } else {
    const mark = (ok: boolean) => (ok ? ui.ok('✓') : ui.bad('✗'));
    ui.out(`${t('coffre   ')}${ui.bright(path)} ${ui.dim(`· ${t('schéma')} ${report.schema} · ${t('enveloppe')} v${report.wrap_version}`)}`);
    ui.out(`argon2id   ${report.kdf.memoryKiB / 1024} ${t('Mio')} · ${report.kdf.iterations} ${t('passes')} · ${count(report.kdf.parallelism, 'fil', 'fils')}`);
    if (report.kdf_heavy) ui.out(ui.warn(t('           paramètres inhabituellement lourds — hush passwd les remet aux défauts')));
    ui.out(`${mark(report.integrity === 'ok')} ${t('intégrité  ')}${t(report.integrity)}${report.resealed ? ui.dim(t(' (rescellé)')) : ''}`);
    ui.out(`${mark(report.unreadable_items.length === 0)} ${t('items      ')}${report.items} ${report.unreadable_items.length ? ui.bad(`· ${t('illisibles')} : ${report.unreadable_items.join(', ')}`) : ui.dim(t('· tous lisibles'))}`);
    ui.out(`${mark(report.unreadable_versions.length === 0)} ${t('versions   ')}${report.unreadable_versions.length ? ui.bad(`${t('illisibles')} : ${report.unreadable_versions.join(', ')}`) : ui.dim(t('toutes lisibles'))}`);
    const journal = report.audit;
    ui.out(`${mark(journal.state !== 'altéré')} ${t('journal    ')}${journal.state === 'absent' ? t('vide') : t(journal.state)} ${ui.dim(`· ${count(journal.total, 'entrée', 'entrées')}${journal.unanchored ? ` · ${count(journal.unanchored, 'non ancrée', 'non ancrées')}` : ''}`)}`);
    for (const problem of journal.problems) ui.out(ui.bad(`             ${problem}`));
    const perms = report.permissions;
    ui.out(`${perms.status === 'ok' ? ui.ok('✓') : perms.status === 'warn' ? ui.warn('!') : ui.bad('✗')} ${t('droits     ')}${perms.unsupported ? ui.dim(t('non vérifiés sous Windows')) : perms.status === 'ok' ? ui.dim(t('dossier 0700, fichiers 0600')) : t(perms.status)}`);
    for (const entry of perms.entries.filter((e) => e.status !== 'ok')) {
      ui.out(ui.warn(t('             {path} : {mode} (attendu {expected}){v}', { path: entry.path, mode: entry.mode, expected: entry.expected, v: entry.note ? ` · ${t(entry.note)}` : '' })));
    }
    if (perms.status !== 'ok') ui.out(ui.dim(t('             pour corriger : hush doctor --fix-permissions')));
    ui.out(`${t('tentatives ')}${report.unlock_limiter}`);
    if (report.legacy_items || report.pending_rotations || report.plaintext_token_scopes) {
      ui.out(ui.dim(`  ${t('à mettre à niveau à la prochaine opération : {items} héritages, {rotations} rotations, {scopes} périmètres de jeton en clair', {
        items: count(report.legacy_items, 'héritage', 'héritages'),
        rotations: count(report.pending_rotations, 'rotation', 'rotations'),
        scopes: count(report.plaintext_token_scopes, 'périmètre', 'périmètres'),
      })}`));
    }
    if (report.integrity === 'altéré' || report.integrity === 'absent') {
      ui.out();
      ui.out(ui.warn(t('  Le fichier a été modifié hors de Hush. Si tu ne sais pas pourquoi, considère')));
      ui.out(ui.warn(t('  le coffre comme compromis : restaure une sauvegarde sûre et change tes secrets.')));
      ui.out(ui.dim(t('  Si le changement est connu : hush doctor --reseal')));
    }
  }

  if (!healthy) process.exitCode = 1;
}

// ---------------------------------------------------------------- demandes d'accès

// Fonctions et non tables : au chargement du module, la langue n'est pas encore réglée.
const requestStatus = (status: AccessRequest['status']): string => ({
  pending: t('en attente'),
  approved: t('approuvée'),
  denied: t('refusée'),
  expired: t('expirée'),
})[status];

/** hush pending : demandes en attente (hush requests : toutes, récentes d'abord). */
async function cmdPending(flags: Record<string, FlagValue>, all: boolean): Promise<void> {
  const op: AdminDataOp = { op: 'requests', pendingOnly: !all };
  const target = currentTarget(flags);
  const requests =
    target.kind === 'ssh'
      ? await rpcContext<AccessRequest[]>(target.entry, op)
      : await withAdmin<AccessRequest[]>(flags, op);
  const proposals = await fetchProposals((asked) => adminCall(flags, asked), { pendingOnly: !all });

  if (isJson(flags)) {
    ui.jsonLines([...requests, ...proposals]);
    return;
  }
  if (requests.length + proposals.length === 0) {
    ui.out(ui.dim(all ? t('aucune demande') : t('aucune demande en attente')));
    return;
  }
  if (requests.length > 0) ui.table(
    requests.map((request) => [
      request.id,
      request.requester,
      request.kind === 'tag' && request.matches !== null ? `${describeTarget(request)} (${request.matches})` : describeTarget(request),
      request.status === 'pending' ? t('déposée {created_at}', { created_at: ui.relativeTime(request.created_at) }) : requestStatus(request.status),
      request.reason || '—',
    ]),
    ['ID', t('DEMANDEUR'), t('CIBLE'), t('ÉTAT'), t('RAISON')],
  );
  for (const request of requests) {
    if (request.matches === 0) ui.out(ui.warn(t('  {id} : aucun secret ne correspond', { id: request.id })));
    if (request.sensitive.length) {
      ui.out(ui.warn(t('  {id} : inclut des secrets sensibles — {v}', { id: request.id, v: safeText(request.sensitive.join(', ')) })));
    }
  }
  if (proposals.length > 0) {
    if (requests.length > 0) ui.out();
    ui.table(
      proposals.map((entry) => [
        entry.id,
        entry.requester,
        `+ ${entry.name}`,
        entry.status === 'pending' ? t('déposée {created_at}', { created_at: ui.relativeTime(entry.created_at) }) : requestStatus(entry.status),
        entry.reason || '—',
      ]),
      ['ID', t('DEMANDEUR'), t('SECRET PROPOSÉ'), t('ÉTAT'), t('RAISON')],
    );
  }
  // Ce que « approve --yes --digest » attend : l'empreinte de ce qui vient d'être lu.
  for (const entry of [...requests, ...proposals]) {
    if (entry.status === 'pending') ui.out(ui.dim(`  ${entry.id}  --digest ${entry.digest}`));
  }
  if (!all) {
    ui.out();
    ui.out(ui.dim('  hush approve <id> [--digest …] [--ttl 10m] [--uses 1|unlimited]   ·   hush deny <id>'));
  }
}

async function adminCall<T>(flags: Record<string, FlagValue>, op: AdminDataOp): Promise<T> {
  const target = currentTarget(flags);
  return target.kind === 'ssh' ? rpcContext<T>(target.entry, op) : withAdmin<T>(flags, op);
}

/** La proposition en attente que désigne ce début d'identifiant, ou null. */
async function findProposal(flags: Record<string, FlagValue>, id: string): Promise<Proposal | null> {
  const pending = await fetchProposals((op) => adminCall(flags, op), { pendingOnly: true });
  const matching = pending.filter((entry) => entry.id.startsWith(id.trim().toLowerCase()));
  return matching.length === 1 ? matching[0]! : null;
}

/** Empreinte fournie avec --digest (scripts) : 64 hex. */
function digestFlag(flags: Record<string, FlagValue>): string | null {
  if (typeof flags.digest !== 'string') return null;
  const value = flags.digest.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new HushError(t('--digest attend l’empreinte à 64 caractères hex (celle de « hush pending »)'));
  }
  return value;
}

/** « hush approve » sur un secret proposé : il entre dans le coffre. */
async function approveProposal(flags: Record<string, FlagValue>, proposal: Proposal): Promise<void> {
  if (flags.yes !== true && !process.stdin.isTTY) throw new HushError(t('confirmation requise : relance avec --yes'));
  if (flags.yes !== true && !isJson(flags)) {
    const io: ReviewIo = { say: ui.out, ask: promptLine, askHidden: promptHidden };
    await decideProposal({ call: (op) => adminCall(flags, op) }, io, proposal);
    return;
  }
  if (flags.yes !== true) throw new HushError(t('confirmation requise : relance avec --yes'));
  // --yes : l'empreinte doit venir de la lecture, pas de la ligne live (remplaçable).
  const pinned = digestFlag(flags);
  if (!pinned) throw new HushError(t('--yes exige --digest <empreinte> (celle de « hush pending »)'));
  const accepted = await adminCall<Proposal>(flags, { op: 'proposal.accept', id: proposal.id, digest: pinned });
  if (isJson(flags)) ui.json(accepted);
  else ui.out(`${ui.ok('✓')} ${t('« {name} » ajouté au coffre', { name: safeText(accepted.name) })}`);
}

/** Accorde une demande : un jeton limité, chiffré pour le seul demandeur. */
async function cmdApprove(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const id = positional[0];
  if (!id) throw new HushError(t('usage : hush approve <id> [--ttl 10m] [--uses 1|unlimited] [--digest …]'));
  const ttlSeconds = typeof flags.ttl === 'string' ? parseTtl(flags.ttl) : null;
  let uses: number | null | undefined;
  if (typeof flags.uses === 'string') {
    uses = flags.uses === 'unlimited' ? null : Number(flags.uses);
    if (uses !== null && (!Number.isInteger(uses) || uses < 1)) {
      throw new HushError(t('--uses doit être un entier positif (ou « unlimited »)'));
    }
  }

  // L'accord porte sur ce qui est affiché ici : son empreinte part avec lui.
  // Introuvable ou préfixe ambigu : le coffre le dira mieux que nous.
  const pending = await adminCall<AccessRequest[]>(flags, { op: 'requests', pendingOnly: true });
  const matching = pending.filter((entry) => entry.id.startsWith(id.trim().toLowerCase()));
  const shown = matching.length === 1 ? matching[0]! : null;
  if (matching.length === 0) {
    const proposal = await findProposal(flags, id);
    if (proposal) return approveProposal(flags, proposal);
  }

  // --yes : l'empreinte doit être celle lue plus tôt. Sans elle, on reprendrait
  // la ligne live — remplaçable dans le fichier entre « pending » et « approve ».
  const pinned = digestFlag(flags);
  if (flags.yes === true && !pinned) {
    throw new HushError(t('--yes exige --digest <empreinte> (celle de « hush pending »)'));
  }
  const digest = pinned ?? shown?.digest ?? '';

  const op: AdminDataOp = {
    op: 'approve',
    id: shown?.id ?? id,
    digest,
    ttlSeconds,
    ...(uses !== undefined ? { uses } : {}),
    allowSensitive: flags['allow-sensitive'] === true,
  };

  if (shown) {
    // Sensibles sans --allow-sensitive : --yes ne suffit pas ; en terminal, on
    // demande de taper « oui », et sans terminal le coffre refuse.
    const askSensitive = shown.sensitive.length > 0 && !op.allowSensitive && process.stdin.isTTY === true;
    if (askSensitive || flags.yes !== true) {
      for (const line of requestLines(shown)) ui.err(line);
    }
    if (askSensitive) {
      ui.err(sensitiveLine(shown));
      const answer = await promptLine(t('Accorder quand même ? Tape « oui » pour confirmer : '));
      if (answer.trim().toLowerCase() !== t('oui')) {
        ui.out(ui.dim(t('annulé')));
        return;
      }
      op.allowSensitive = true;
    } else if (shown.sensitive.length === 0 || op.allowSensitive) {
      if (!(await confirm(flags, t('Accorder cet accès ?')))) {
        ui.out(ui.dim(t('annulé')));
        return;
      }
    }
  }

  const request = await adminCall<AccessRequest>(flags, op);
  if (isJson(flags)) {
    ui.json(request);
    return;
  }
  const token = request.token;
  const uses_ = token?.uses_left === null
    ? t('usages illimités')
    : `${token?.uses_left} ${token?.uses_left === 1 ? t('usage') : t('usages')}`;
  ui.out(`${ui.ok('✓')} ${t('Accès accordé à {requester} pour {target}', { requester: ui.bright(safeText(request.requester)), target: ui.bright(safeText(describeTarget(request))) })}`);
  if (token) ui.out(ui.dim(t('  jeton {v} · jusqu’à {expires_at} · {uses_}', { v: token.id.slice(0, 8), expires_at: ui.formatDate(token.expires_at), uses_ })));
  ui.out(ui.dim(t('  Pour le retirer avant : hush token revoke {v}', { v: token?.id.slice(0, 8) ?? '<id>' })));
}

async function cmdDeny(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const id = positional[0];
  if (!id) throw new HushError(t('usage : hush deny <id>'));
  const proposal = await findProposal(flags, id);
  if (proposal) {
    const rejected = await adminCall<Proposal>(flags, { op: 'proposal.reject', id: proposal.id });
    if (isJson(flags)) ui.json(rejected);
    else ui.out(`${ui.ok('✓')} ${t('Demande {id} refusée', { id: rejected.id })} ${ui.dim(safeText(`(${rejected.requester} · + ${rejected.name})`))}`);
    return;
  }
  const request = await adminCall<AccessRequest>(flags, { op: 'deny', id });
  if (isJson(flags)) {
    ui.json(request);
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('Demande {id} refusée', { id: request.id })} ${ui.dim(safeText(`(${request.requester} · ${describeTarget(request)})`))}`);
}

/** Sans réponse pendant ce temps, « hush review » s'arrête : le mot de passe est en mémoire. */
const REVIEW_IDLE_MS = 5 * 60_000;
/** Une fenêtre qui vient de prendre le focus reçoit la fin de ce qu'on tapait ailleurs. */
const REVIEW_SETTLE_MS = 1000;

/**
 * hush review : traiter les demandes une par une. Avec --window, c'est la fenêtre
 * ouverte par « hush mcp » (approvalWindow.ts).
 */
async function cmdReview(flags: Record<string, FlagValue>): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new HushError(t('« hush review » pose des questions : lance-la dans un terminal (sinon : hush pending, hush approve, hush deny)'));
  }
  const dir = home(flags);
  const inWindow = flags.window === true;
  if (inWindow && !claimWindow(dir)) return;

  // Accorder demande le mot de passe maître, jamais une session ni un jeton hérités.
  for (const name of ['SESSION', 'TOKEN', 'PASSWORD']) {
    delete process.env[`HUSH_${name}`];
    delete process.env[`COLDVAULT_${name}`];
  }

  const idle = setTimeout(() => {
    if (inWindow) releaseWindow(dir, true);
    process.stdin.setRawMode(false);
    ui.out();
    ui.out(ui.dim(t('sans réponse : les demandes restent en attente')));
    process.exit(0);
  }, REVIEW_IDLE_MS);
  const io: ReviewIo = {
    say: ui.out,
    ask: async (label) => (idle.refresh(), await promptLine(label)),
    askHidden: async (label) => (idle.refresh(), await promptHidden(label)),
  };

  let quiet = true;
  try {
    const target = currentTarget(flags);
    const vault: ReviewVault = {
      label: target.kind === 'ssh' ? `${target.entry.name} (${target.entry.target})` : vaultPath(dir),
      usePassword: (password) => {
        if (target.kind === 'ssh') presentPassword(target.entry, password);
        else acceptedPassword = password;
      },
      call: (op) => adminCall(flags, op),
    };
    if (inWindow) {
      process.stdout.write('\u001b]2;Hush\u0007'); // titre de la fenêtre
      await discardInput(REVIEW_SETTLE_MS);
    }
    const result = await review(vault, io);
    quiet = result.denied + result.later > 0;
  } catch (error) {
    if (!inWindow) throw error;
    // La fenêtre se ferme avec le programme : laisser le temps de lire.
    ui.out(ui.bad(error instanceof Error ? error.message : String(error)));
    await io.ask(t('[Entrée] pour fermer '));
  } finally {
    clearTimeout(idle);
    if (inWindow) releaseWindow(dir, quiet);
  }
}

/** hush window [on|off|test] : la fenêtre d'approbation, désactivée par défaut. */
async function cmdWindow(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const dir = home(flags);
  const { preferences } = loadConfig(dir);
  const action = positional[0] ?? '';

  if (action === 'test') {
    const target = currentTarget(flags);
    const failed = await openApprovalWindow(dir, target.kind === 'ssh' ? target.entry.name : null);
    if (failed) throw new HushError(t('la fenêtre ne s’ouvre pas : {reason}', { reason: failed }));
    ui.out(`${ui.ok('✓')} ${t('fenêtre ouverte')}`);
    return;
  }
  if (action === 'on' || action === 'off') {
    preferences.approvalWindow = action === 'on';
    savePreferences(dir, { approvalWindow: preferences.approvalWindow });
  } else if (action) {
    throw new HushError(t('usage : hush window [on|off|test]'));
  }

  const launcher = findLauncher();
  if (isJson(flags)) {
    ui.json({ enabled: preferences.approvalWindow, available: launcher.ok, ...(launcher.ok ? {} : { reason: launcher.reason }) });
    return;
  }
  ui.out(preferences.approvalWindow ? t('fenêtre d’approbation : activée') : t('fenêtre d’approbation : désactivée'));
  if (!launcher.ok) ui.out(ui.warn(t('  elle ne peut pas s’ouvrir ici : {reason}', { reason: launcher.reason })));
  if (preferences.approvalWindow && windowBusy(dir) === 'quiet') {
    ui.out(ui.dim(t('  en pause quelques minutes après un refus ou une fenêtre fermée')));
  }
  if (action === 'on') {
    ui.out(ui.dim(t('  Un autre programme de ton compte peut imiter cette fenêtre. Au moindre doute, ferme-la et lance « hush review » toi-même.')));
  }
}

/** Le réglage est relu à chaque demande : « hush window off » vaut aussitôt. */
const mcpWindow = (dir: string, context: string | null) => {
  const enabled = (): boolean => {
    try {
      return loadConfig(dir).preferences.approvalWindow;
    } catch {
      return false;
    }
  };
  return {
    open: (): void => {
      // Sans fenêtre, la demande se traite toujours dans la TUI ou avec « hush approve ».
      if (enabled() && windowBusy(dir) === null) void openApprovalWindow(dir, context).catch(() => {});
    },
    state: (): string => {
      if (!enabled()) return 'off';
      const launcher = findLauncher();
      return launcher.ok ? 'on' : `off (${launcher.reason})`;
    },
  };
};

// ---------------------------------------------------------------- sauvegardes

const formatBytes = (bytes: number): string =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} ${t('Kio')}` : `${(bytes / 1024 / 1024).toFixed(1)} ${t('Mio')}`;

function printBackupCheck(check: BackupCheck): void {
  const mark = (ok: boolean) => (ok ? ui.ok('✓') : ui.bad('✗'));
  ui.out(`  ${mark(check.integrity === 'ok')} ${t('intégrité  ')}${t(check.integrity)}`);
  ui.out(`  ${mark(check.unreadable === 0)} ${t('items      ')}${check.items} ${check.unreadable ? ui.bad(`· ${count(check.unreadable, 'illisible', 'illisibles')}`) : ui.dim(t('· tous lisibles, versions comprises'))}`);
  ui.out(`  ${mark(check.audit !== 'altéré')} ${t('journal    ')}${check.audit === 'absent' ? t('vide') : t(check.audit)} ${ui.dim(`· ${count(check.audit_entries, 'entrée', 'entrées')}`)}`);
}

/**
 * hush backup [fichier]         copie vérifiée du coffre
 * hush backup verify <fichier>  relire une sauvegarde avec son mot de passe
 * hush backup auto              copie à froid, sans mot de passe (timer)
 */
async function cmdBackup(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  if (positional[0] === 'verify') {
    const file = positional[1];
    if (!file) throw new HushError(t('usage : hush backup verify <fichier>'));
    const password = await resolvePassword(false);
    const check = await verifyBackup(file, password, home(flags));
    if (isJson(flags)) {
      ui.json(check);
    } else {
      const when = check.last_activity ? ui.dim(t(' · dernière activité {last_activity}', { last_activity: ui.formatDate(check.last_activity) })) : '';
      ui.out(`${check.healthy ? ui.ok('✓') : ui.bad('✗')} ${ui.bright(check.path)} ${ui.dim(`· ${formatBytes(check.bytes)}`)}${when}`);
      printBackupCheck(check);
    }
    if (!check.healthy) process.exitCode = 1;
    return;
  }

  const dir = requireLocalVault(flags, 'backup');

  if (positional[0] === 'auto') {
    await cmdBackupAuto(flags, dir, positional.slice(1));
    return;
  }

  // Chemin absolu : le démon ne tourne pas dans le dossier courant.
  const dest = resolvePath(positional[0] ?? defaultBackupPath(dir));
  const result = await withAdmin<BackupResult>(flags, { op: 'backup', dest });

  if (isJson(flags)) {
    ui.json(result);
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('Sauvegarde vérifiée {path}', { path: ui.bright(result.path) })} ${ui.dim(`· ${formatBytes(result.bytes)}`)}`);
  printBackupCheck(result);
  ui.out(ui.dim(t('  Pour la relire plus tard : hush backup verify <fichier>')));
  if (result.same_device) {
    ui.out();
    ui.out(ui.warn(t('  Elle est sur le même disque que le coffre : copie-la ailleurs (disque externe,')));
    ui.out(ui.warn(t('  autre machine). Elle est chiffrée, mais un disque mort emporte les deux.')));
  }
}

/**
 * `hush backup auto` : la copie qu'un timer peut faire seul.
 *
 * Pas de mot de passe, donc pas de vérification cryptographique — voir
 * `src/backupCold.ts` pour ce que ce mode prouve et ce qu'il ne prouve pas. Il
 * est fait pour tourner depuis `hush-backup.timer`, sur un coffre verrouillé,
 * sous le compte de service.
 */
async function cmdBackupAuto(flags: Record<string, FlagValue>, dir: string, rest: string[]): Promise<void> {
  // Le timer systemd ne passe pas d'argument : la destination et la rotation
  // viennent de l'environnement, le drapeau l'emportant sur la variable.
  const envDir = envVar('BACKUP_DIR');
  const folder = envDir && envDir.trim() !== '' ? resolvePath(envDir) : path.join(dir, 'backups');
  const dest = resolvePath(rest[0] ?? defaultColdBackupPath(folder));

  let check: ColdBackupCheck;
  try {
    check = createColdBackup(vaultPath(dir), dest);
  } catch (error) {
    // Un timer doit laisser une trace lisible dans le journal systemd.
    const message = error instanceof Error ? error.message : String(error);
    if (isJson(flags)) ui.json({ kind: 'cold', ok: false, error: message });
    else ui.err(ui.bad(`${t('sauvegarde automatique impossible :')} ${message}`));
    process.exitCode = 1;
    return;
  }

  // Rotation seulement sur le dossier de destination : une sauvegarde écrite
  // ailleurs ne déclenche jamais de suppression dans un autre dossier.
  const keepFlag = flags.keep;
  const keepEnv = Number(envVar('BACKUP_KEEP'));
  const keep =
    typeof keepFlag === 'string'
      ? Number(keepFlag)
      : typeof keepFlag === 'number'
        ? keepFlag
        : Number.isInteger(keepEnv) && keepEnv > 0
          ? keepEnv
          : 14;
  let removed: string[] = [];
  let keepError: string | null = null;
  if (path.dirname(check.path) === path.resolve(folder)) {
    try {
      removed = pruneBackups(folder, keep).removed;
    } catch (error) {
      keepError = error instanceof Error ? error.message : String(error);
    }
  }

  if (isJson(flags)) {
    ui.json({ ...check, kept: keep, removed, keep_error: keepError, same_device: statSync(check.path).dev === statSync(vaultPath(dir)).dev });
    return;
  }

  const size = formatBytes(check.bytes);
  ui.out(`${ui.ok('✓')} ${t('Sauvegarde à froid')} ${ui.bright(check.path)} ${ui.dim(`· ${size} · SQLite ${check.sqlite}`)}`);
  ui.out(ui.dim(`  ${t('Structure et identité vérifiées. Le contenu chiffré ne l’est pas : sans mot de passe,')}`));
  ui.out(ui.dim(`  ${t('le sceau ne peut pas être contrôlé. « hush backup verify » le fait, lui.')}`));
  if (removed.length) {
    const kept = `${keep} ${keep === 1 ? t('gardée') : t('gardées')}`;
    ui.out(ui.dim(`  ${removed.length === 1
      ? t('1 ancienne sauvegarde supprimée, {keep} {kept}.', { keep, kept })
      : t('{n} anciennes sauvegardes supprimées, {keep} {kept}.', { n: removed.length, keep, kept })}`));
  }
  if (keepError) ui.out(ui.warn(`  rotation : ${keepError}`));
  if (statSync(check.path).dev === statSync(vaultPath(dir)).dev) {
    ui.out();
    ui.out(ui.warn(t('  Même disque que le coffre : un disque mort emporte les deux. Copie-la ailleurs.')));
  }
}

/** Remplace le coffre par une sauvegarde vérifiée ; l'ancien est gardé à côté. */
async function cmdRestoreBackup(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const file = positional[0];
  if (!file) throw new HushError(t('usage : hush restore-backup <fichier>'));
  const dir = requireLocalVault(flags, 'restore-backup');

  const question =
    t('Remplacer le coffre actuel par cette sauvegarde ? Ce qui a changé depuis disparaît (le coffre actuel est gardé à côté).');
  if (!(await confirm(flags, question))) {
    ui.out(ui.dim(t('annulé')));
    return;
  }

  // Le démon garde l'ancien coffre ouvert : on le ferme avant d'échanger le
  // fichier. Un `tryCall` silencieux ne suffit pas — s'il refuse ou dépasse le
  // délai, le démon garderait l'ancien inode et sa clé en mémoire pendant que
  // le fichier est remplacé.
  await stopDaemonOrFail(dir);

  const password = await resolvePassword(false);
  const result = await restoreBackup(vaultPath(dir), file, password);

  if (isJson(flags)) {
    ui.json(result);
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('Coffre restauré depuis {path}', { path: ui.bright(result.path) })}`);
  printBackupCheck(result);
  if (result.previous) ui.out(ui.dim(t('  Ancien coffre gardé : {previous}', { previous: result.previous })));
  if (result.previous_unreadable) ui.out(ui.warn(t('  L’ancien coffre était illisible : ses fichiers sont gardés tels quels.')));
  ui.out(ui.dim(t('  Session fermée : eval "$(hush unlock)" pour en rouvrir une.')));
  if (result.active_tokens.length) {
    ui.out();
    const n = result.active_tokens.length;
    ui.out(ui.warn(t('  {v} d’agent {v2} dans la sauvegarde. Un jeton révoqué après', { v: count(n, 'jeton', 'jetons'), v2: n === 1 ? t('actif') : t('actifs') })));
    ui.out(ui.warn(t('  la sauvegarde est redevenu valable : vérifie avec « hush token list » et révoque.')));
    for (const token of result.active_tokens) ui.out(ui.dim(`    ${token.id.slice(0, 8)}  ${token.name}`));
  }
  if (result.paired_clients.length) {
    ui.out();
    const n = result.paired_clients.length;
    ui.out(ui.warn(t('  {v} d’appareil {v2} dans la sauvegarde. Un appareil désappairé après', { v: count(n, 'appareil', 'appareils'), v2: n === 1 ? t('appairé') : t('appairés') })));
    ui.out(ui.warn(t('  la sauvegarde est redevenu valable : vérifie avec « hush clients » et « hush unpair ».')));
    for (const client of result.paired_clients) ui.out(ui.dim(`    ${client.id.slice(0, 8)}  ${client.label}`));
  }
}

// ---------------------------------------------------------------- journal

const outcomeLabel = (outcome: AuditOutcome): string => ({ ok: 'ok', denied: t('refusé'), error: t('échec') })[outcome];
const ACTOR_KINDS = new Set(['local', 'session', 'remote', 'token', 'agent']);

/**
 * Journal d'audit : qui a lu ou changé quoi. Exige le coffre ouvert (session,
 * mot de passe, ou contexte distant) : les entrées sont chiffrées.
 */
async function cmdAudit(flags: Record<string, FlagValue>, positional: string[] = []): Promise<void> {
  // `hush audit` reste la lecture ; les sous-commandes touchent à la rétention.
  if (positional[0] === 'retention') return cmdAuditRetention(flags);
  if (positional[0] === 'export') return cmdAuditExport(flags, positional.slice(1));
  if (positional[0] === 'prune') return cmdAuditPrune(flags, positional.slice(1));

  const text = (key: string): string | null => (typeof flags[key] === 'string' ? (flags[key] as string) : null);

  // `--out` écrit le journal entier dans un fichier ; sans lui, les 50 dernières lignes.
  const out = text('out');
  const limit = text('limit') === null ? (out === null ? 50 : 0) : Number(text('limit'));
  if (!Number.isInteger(limit) || limit < 0) throw new HushError(t('--limit doit être un entier positif (0 = tout)'));

  const sinceText = text('since');
  const untilText = text('until');
  if ((sinceText !== null || untilText !== null) && out === null) {
    throw new HushError(t('--since et --until servent à l’export : ajoute --out <fichier.json>'));
  }
  const since = sinceText === null ? null : parseWhen(sinceText, 'since');
  const until = untilText === null ? null : parseWhen(untilText, 'until');
  if (since !== null && until !== null && since > until) {
    throw new HushError(t('--since est après --until'));
  }

  const actor = text('actor');
  if (actor !== null && !ACTOR_KINDS.has(actor)) {
    throw new HushError(t('--actor : local, session, remote, token ou agent'));
  }

  const op: AdminDataOp = {
    op: 'audit',
    filter: {
      limit,
      action: text('action'),
      item: text('item'),
      actor: actor as AuditActor['kind'] | null,
      outcome: flags.denied === true ? 'denied' : null,
    },
  };

  const target = currentTarget(flags);
  const report =
    target.kind === 'ssh' ? await rpcContext<AuditReport>(target.entry, op) : await withAdmin<AuditReport>(flags, op);

  // Un journal altéré est un échec de contrôle, pas une information : sans ce
  // code, un script qui teste la sortie de `hush audit` considère une
  // falsification comme saine. Le JSON sort déjà le bon état.
  if (report.state === 'altéré') process.exitCode = 1;

  if (out !== null) {
    const doc = buildAuditExport(report, {
      context: target.kind === 'ssh' ? target.entry.name : 'local',
      version: VERSION,
      filters: {
        limit,
        action: text('action'),
        item: text('item'),
        actor,
        denied: flags.denied === true,
      },
      since,
      until,
    });
    const file = resolvePath(out);
    const bytes = writeAuditExport(file, doc, flags.force === true);

    if (isJson(flags)) {
      ui.json({ path: file, entries: doc.entries.length, bytes, state: report.state });
      return;
    }
    const entryWord = doc.entries.length === 1 ? t('entrée') : t('entrées');
    ui.out(`${ui.ok('✓')} ${t('journal exporté')} ${ui.bright(file)} ${ui.dim(`· ${doc.entries.length} ${entryWord} · ${formatBytes(bytes)}`)}`);
    if (report.state === 'altéré') {
      ui.out(ui.bad(t('  Le journal est altéré : le fichier le dit (integrity.state). Lance « hush doctor ».')));
    }
    ui.out(ui.warn(t('  Ce fichier est en clair : il dit qui a lu quoi et quand, sans aucune valeur de secret.')));
    ui.out(ui.dim(t('  Pour le faire auditer, donne-le à ton agent : il lit integrity, summary, puis entries.')));
    return;
  }

  if (isJson(flags)) {
    ui.json(report);
    return;
  }

  const anchored = report.unanchored ? ui.dim(` · ${report.unanchored} ${report.unanchored === 1 ? t('récente') : t('récentes')} ${report.unanchored === 1 ? t('pas encore ancrée') : t('pas encore ancrées')}`) : '';
  const totalEntree = report.total === 1 ? t('entrée') : t('entrées');
  if (report.state === 'ok') {
    ui.out(`${ui.ok('✓')} ${t('journal intègre')} ${ui.dim(`· ${report.total} ${totalEntree}`)}${anchored}`);
  } else if (report.state === 'absent') {
    ui.out(ui.dim(t('journal vide')));
  } else {
    ui.out(`${ui.bad('✗')} ${t('journal altéré')} ${ui.dim(`· ${report.total} ${totalEntree}`)}`);
    for (const problem of report.problems) ui.out(ui.bad(`  ${problem}`));
    ui.out(ui.warn(t('  Le fichier a été modifié hors de Hush. Lance « hush doctor ».')));
  }

  if (report.entries.length === 0) {
    if (report.total > 0) ui.out(ui.dim(t('aucune entrée ne correspond')));
    return;
  }

  ui.out();
  // Les plus récentes en bas, comme un journal qu'on lit.
  const rows = [...report.entries].reverse();
  ui.table(
    rows.map((entry) => [
      ui.formatDate(entry.ts),
      displayActor(entry),
      entry.action,
      entry.item?.name ?? entry.item?.id?.slice(0, 8) ?? '—',
      `${outcomeLabel(entry.outcome)}${entry.detail ? ` · ${entry.detail}` : ''}`,
    ]),
    ['DATE', t('ACTEUR'), 'ACTION', t('CIBLE'), t('RÉSULTAT')],
    (row, column, cell) => (column === 4 ? (rows[row]!.outcome === 'ok' ? ui.ok(cell) : ui.bad(cell)) : cell),
  );
}

// ---------------------------------------------------------------- journal : rétention

/** `--keep-days`, ou 365 par défaut. */
function keepDays(flags: Record<string, FlagValue>): number {
  const raw = flags['keep-days'];
  const value = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : 365;
  if (!Number.isInteger(value) || value < 1) throw new HushError(t('--keep-days doit être un entier ≥ 1'));
  return value;
}

/** `hush audit retention` : montre le plan, ne supprime rien. */
async function cmdAuditRetention(flags: Record<string, FlagValue>): Promise<void> {
  const days = keepDays(flags);
  requireLocalVault(flags, 'audit');
  const plan = await withAdmin<{
    keep_days: number;
    total: number;
    removable: number;
    keep: number;
    skip: string | null;
    base: AuditBase | null;
    base_problem: string | null;
  }>(flags, { op: 'audit.retention', keepDays: days });

  if (isJson(flags)) {
    ui.json(plan);
    return;
  }

  ui.out(`${t('journal')} ${ui.dim(`· ${count(plan.total, 'entrée', 'entrées')}`)}`);
  if (plan.base) {
    ui.out(
      ui.dim(
        `  ${t('point de reprise')} ${plan.base.seq} · ${ui.formatDate(plan.base.ts)} · ${t('dernière purge')} ${ui.formatDate(plan.base.savedAt)}`,
      ),
    );
  }
  if (plan.base_problem) {
    ui.out(ui.bad(`  ${plan.base_problem}`));
    process.exitCode = 1;
    return;
  }
  if (plan.skip) {
    ui.out(ui.dim(`  ${plan.skip}`));
    return;
  }
  ui.out(`  ${t('à archiver puis purger :')} ${ui.bright(String(plan.removable))}`);
  ui.out(`  ${t('conservées :')} ${plan.keep}`);
  ui.out();
  ui.out(ui.warn(t('  Rien n’a été modifié. Pour appliquer :')));
  ui.out(ui.dim(t('    hush audit export <fichier.json> --keep-days {days}', { days })));
  ui.out(ui.dim(t('    hush audit prune --archive <fichier.json> --keep-days {days}', { days })));
}

/** `hush audit export <fichier>` : archive déchiffrée, relue avant de valider. */
async function cmdAuditExport(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const dest = positional[0];
  if (!dest) throw new HushError(t('usage : hush audit export <fichier.json> [--keep-days 365]'));
  const days = keepDays(flags);
  const file = resolvePath(dest);
  requireLocalVault(flags, 'audit');

  const result = await withAdmin<{ path?: string; entries?: number; exported?: number; reason?: string }>(flags, {
    op: 'audit.export',
    keepDays: days,
    dest: file,
    force: flags.force === true,
  });

  if (isJson(flags)) {
    ui.json(result);
    return;
  }
  if (!result.path) {
    ui.out(ui.dim(result.reason ?? t('rien à exporter')));
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('archive')} ${ui.bright(result.path)} ${ui.dim(`· ${count(result.entries ?? 0, 'entrée', 'entrées')} · ${formatBytes(statSync(result.path).size)}`)}`);
  ui.out(ui.warn(t('  Cette archive est en clair : elle contient qui a lu quoi. Garde-la hors de la machine,')));
  ui.out(ui.warn(t('  ou chiffre-la. Elle remplace les entrées avant leur purge.')));
  ui.out(ui.dim(`  ${t('pour purger :')} hush audit prune --archive ${dest} --keep-days ${days}`));
}

/** `hush audit prune --archive <fichier>` : vérifie l'archive, demande, purge. */
async function cmdAuditPrune(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const archiveFlag = flags.archive;
  const archivePath = typeof archiveFlag === 'string' ? archiveFlag : positional[0];
  if (!archivePath) {
    throw new HushError(t('usage : hush audit prune --archive <fichier.json> [--keep-days 365] [--yes]'));
  }
  const days = keepDays(flags);
  const file = resolvePath(archivePath);
  requireLocalVault(flags, 'audit');
  if (!existsSync(file)) throw new HushError(t('aucune archive {file}', { file }));

  // Pré-contrôle par une purge à blanc : l'archive, le coffre et le plan sont
  // validés par le même code que la purge réelle, donc un refus est journalisé
  // et rien n'est annoncé qui serait ensuite rejeté.
  const dry = await withAdmin<{ kept: number; would_purge?: number; skip?: string; reason?: string; base: AuditBase }>(flags, {
    op: 'audit.prune',
    keepDays: days,
    archive: file,
    dryRun: true,
  });
  if (dry.reason || dry.would_purge === 0) {
    if (isJson(flags)) ui.json({ purged: 0, reason: dry.reason ?? dry.skip ?? t('rien à purger') });
    else ui.out(ui.dim(dry.reason ?? dry.skip ?? t('rien à purger')));
    return;
  }
  if (!isJson(flags)) {
    ui.out(`${t('archivées :')} ${ui.bright(String(dry.would_purge ?? 0))} ${ui.dim(`· ${t('conservées :')} ${dry.kept}`)}`);
    ui.out(ui.warn(t('  La purge est définitive : les entrées supprimées ne vivent plus que dans l’archive.')));
  }

  if (!(await confirm(flags, t('Purger ces entrées du journal ? L’archive est la seule copie qui restera.')))) {
    ui.out(ui.dim(t('annulé')));
    return;
  }

  const result = await withAdmin<{ purged: number; kept: number; base: AuditBase; reason?: string }>(flags, {
    op: 'audit.prune',
    keepDays: days,
    archive: file,
  });

  if (isJson(flags)) {
    ui.json(result);
    return;
  }
  if (result.reason) {
    ui.out(ui.dim(result.reason));
    return;
  }
  ui.out(
    `${ui.ok('✓')} ${result.purged} ${result.purged === 1 ? t('entrée purgée') : t('entrées purgées')} ${ui.dim(`· ${result.kept} ${result.kept === 1 ? t('conservée') : t('conservées')} · ${t('point de reprise')} ${result.base.seq}`)}`,
  );
}

// ---------------------------------------------------------------- contextes

async function cmdContexts(flags: Record<string, FlagValue>, positional: string[] = []): Promise<void> {
  const dir = home(flags);

  if (positional[0] === 'rename') {
    const [, from, to] = positional;
    if (!from || !to) throw new HushError(t('usage : hush contexts rename <ancien> <nouveau>'));
    const name = renameContext(dir, from, to);
    if (isJson(flags)) {
      ui.json({ renamed: { from, to: name } });
      return;
    }
    ui.out(`${ui.ok('✓')} ${t('« {from} » s’appelle maintenant « {to} »', { from: safeText(from), to: safeText(name) })}`);
    return;
  }
  const config = loadConfig(dir);

  const rows: Array<Record<string, unknown>> = [
    {
      name: 'local',
      target: 'local',
      fingerprint: '—',
      default: config.default === 'local',
    },
  ];

  for (const entry of Object.values(config.vaults)) {
    rows.push({
      name: entry.name,
      target: entry.target,
      fingerprint: entry.fingerprint,
      default: config.default === entry.name,
    });
  }

  if (isJson(flags)) {
    ui.jsonLines(rows);
    return;
  }

  ui.table(
    rows.map((row) => [
      `${row.default ? '*' : ' '} ${row.name}`,
      String(row.target),
      String(row.fingerprint),
    ]),
    [t('NOM'), t('CIBLE'), t('EMPREINTE')],
  );
}

async function cmdUse(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const name = positional[0];
  if (!name) throw new HushError(t('usage : hush use <local|nom-du-contexte>'));

  setDefault(home(flags), name);

  if (isJson(flags)) {
    ui.json({ default: name });
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('contexte courant : {name}', { name: ui.bright(name) })}`);
}

async function cmdConnect(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const dir = home(flags);

  const host =
    typeof flags.ssh === 'string'
      ? flags.ssh
      : (positional[0] as string | undefined) ?? (await promptLine(t('Hôte SSH du coffre : ')));

  if (!host) throw new HushError(t('hôte SSH requis'));

  // Vérifié avant l'appairage : un nom refusé ne doit pas consommer le code.
  const name = newContextName(
    typeof flags.name === 'string' ? flags.name : (positional[1] as string | undefined) ?? host,
  );

  const probe = await rpcTo(host, { op: 'fingerprint' });
  if (!probe.ok) throw new HushError(probe.error, probe.code);
  const info = probe.data as FingerprintPayload;

  if (isJson(flags)) {
    // En mode machine, pas de dialogue : l'empreinte doit être fournie explicitement.
    const expected = typeof flags.fingerprint === 'string' ? flags.fingerprint : null;
    if (!expected || expected !== info.fingerprint) {
      throw new HushError(
        t('empreinte non confirmée — relance avec --fingerprint {fingerprint}', { fingerprint: info.fingerprint }),
      );
    }
  } else {
    ui.out(`${t('coffre    ')}${ui.bright(host)}`);
    ui.out(`${t('empreinte ')}${ui.accent(info.fingerprint)}`);
    const answer = await promptLine(t('L’empreinte affichée sur le coffre est-elle identique ? [y/N] '));
    if (!/^y/i.test(answer.trim())) {
      throw new HushError(t('appairage annulé (empreinte non confirmée)'));
    }
  }

  const code =
    typeof flags.code === 'string' ? flags.code : await promptLine(t('Code d’appairage (12 mots) : '));

  if (!code) throw new HushError(t('code d’appairage requis'));

  const clientId = crypto.randomUUID();
  const label = hostname();

  const paired = await rpcTo(host, { op: 'pair', code, client_id: clientId, label });
  if (!paired.ok) throw new HushError(paired.error, paired.code);

  const entry: ContextEntry = {
    name,
    target: `ssh://${host}`,
    clientId,
    label,
    fingerprint: info.fingerprint,
  };
  upsertContext(dir, entry, true);

  if (isJson(flags)) {
    ui.json({ context: name, target: entry.target, fingerprint: entry.fingerprint, client_id: clientId });
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('contexte « {name} » appairé', { name: ui.bright(name) })} ${ui.dim(`(${entry.target})`)}`);
}

async function cmdDisconnect(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const name = positional[0];
  if (!name) throw new HushError(t('usage : hush disconnect <nom-du-contexte>'));

  if (!removeContext(home(flags), name)) {
    throw new HushError(t('contexte inconnu : {name}', { name }));
  }
  if (isJson(flags)) {
    ui.json({ context: name, removed: true });
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('contexte « {name} » oublié', { name: safeText(name) })} ${ui.dim(t('(le coffre distant garde la trace du client jusqu’à « unpair »)'))}`);
}

// ---------------------------------------------------------------- appairage

async function cmdInvite(flags: Record<string, FlagValue>): Promise<void> {
  const result = await adminCall<InvitePayload>(flags, { op: 'invite' });

  if (isJson(flags)) {
    ui.json(result);
    return;
  }

  ui.out();
  ui.out(ui.warn(t('  Code d’appairage — usage unique, valable 10 minutes :')));
  ui.out();
  for (let i = 0; i < result.words.length; i += 4) {
    const chunk = result.words
      .slice(i, i + 4)
      .map((word, j) => `${String(i + j + 1).padStart(2)}. ${word}`.padEnd(16))
      .join('');
    ui.out(`   ${chunk.trimEnd()}`);
  }
  ui.out();
  ui.out(`   ${ui.bright(result.words.join(' '))}`);
  ui.out();
  ui.out(ui.dim(t('  Sur l’autre machine : hush connect <hôte>')));
}

async function cmdClients(flags: Record<string, FlagValue>): Promise<void> {
  const clients = await adminCall<ClientInfo[]>(flags, { op: 'clients' });

  if (isJson(flags)) {
    ui.jsonLines(clients);
    return;
  }

  if (clients.length === 0) {
    ui.out(ui.dim(t('aucun appareil appairé')));
    return;
  }

  ui.table(
    clients.map((client) => [
      client.id.slice(0, 8),
      client.label,
      client.last_seen_at ? ui.relativeTime(client.last_seen_at) : t('jamais'),
    ]),
    ['ID', t('APPAREIL'), t('VU')],
  );
}

async function cmdUnpair(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const id = positional[0];
  if (!id) throw new HushError(t('usage : hush unpair <id>'));

  // L'identifiant affiché est tronqué : on résout le préfixe avant de révoquer.
  const clients = await adminCall<ClientInfo[]>(flags, { op: 'clients' });

  const target = resolveId(clients, id, t('appareil'));

  await adminCall(flags, { op: 'unpair', id: target.id });

  if (isJson(flags)) {
    ui.json({ removed: true, id: target.id });
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('appareil {label} révoqué', { label: ui.bright(target.label) })}`);
}

// ---------------------------------------------------------------- jetons

const parseCsv = (value: FlagValue | undefined): string[] => {
  if (typeof value !== 'string') return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
};

async function cmdTokenCreate(flags: Record<string, FlagValue>): Promise<void> {
  const name = typeof flags.for === 'string' ? flags.for : typeof flags.name === 'string' ? flags.name : 'agent';

  const tags = (flags.tag as string[] | undefined) ?? [];
  const items = parseCsv(flags.item);
  const types = parseCsv(flags.type);
  // « --type "$VIDE" » ne doit pas devenir « aucune restriction ».
  for (const [key, list] of [['item', items], ['type', types]] as const) {
    if (flags[key] !== undefined && list.length === 0) throw new HushError(t('--{key} est vide', { key }));
  }
  const ttlSeconds = parseTtl(typeof flags.ttl === 'string' ? flags.ttl : DEFAULT_TOKEN_TTL);

  const uses =
    flags.uses === undefined || flags.uses === 'unlimited' || flags.uses === 'illimité'
      ? null
      : Number(flags.uses);

  if (uses !== null && (!Number.isInteger(uses) || uses < 1)) {
    throw new HushError(t('--uses doit être un entier positif (ou « unlimited »)'));
  }

  const options = { name, tags, types, items, ttlSeconds, uses, sensitiveOk: flags['allow-sensitive'] === true };

  interface TokenCreated extends ReturnType<typeof describeToken> {
    token: string;
    items_wrapped: number;
    sensitive: string[];
    sensitive_covered: boolean;
  }

  const created = await adminCall<TokenCreated>(flags, { op: 'token.create', options });

  if (isJson(flags)) {
    ui.json({ ...created, token: created.token });
    return;
  }

  const scope = [
    tags.length ? `tag:${tags.join(',')}` : null,
    items.length ? `item:${items.join(',')}` : null,
    types.length ? `types:${types.join(',')}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  ui.out();
  ui.out(`${ui.ok('✓')} ${t('Jeton créé pour {name}', { name: '' })}${ui.bright(name)}`);
  ui.out();
  ui.out(`   ${ui.bright(created.token)}`);
  ui.out(ui.warn(t('   Ce jeton ne sera plus jamais affiché.')));
  ui.out();
  ui.out(`${t('   périmètre   ')}${scope}`);
  ui.out(`${t('   expire      ')}${ui.formatDate(created.expires_at)}`);
  ui.out(`${t('   quota       ')}${created.uses_left === null ? t('illimité') : `${created.uses_left} ${t('usages')}`}`);
  ui.out(`${t('   clés        ')}${created.items_wrapped} ${t('items emballés')}`);
  ui.out();

  // un jeton qui n'ouvre rien ne doit pas avoir l'air de fonctionner.
  if (created.items_wrapped === 0) {
    ui.out(ui.warn(t('   ⚠ 0 item : ce jeton ne peut rien lire pour le moment.')));
    ui.out(ui.warn(t('     le périmètre ne correspond à aucun secret (les tags distinguent majuscules et minuscules).')));
    ui.out();
  }

  if (created.uses_left !== null) {
    ui.out(ui.dim(t('   Jeton à quota : les secrets ajoutés ensuite ne lui seront pas donnés.')));
    ui.out();
  }

  if (created.sensitive.length > 0) {
    const list = created.sensitive.join(', ');
    const n = created.sensitive.length;
    if (created.sensitive_covered) {
      ui.out(
        ui.warn(
          `   ⚠ ${t('ce jeton peut lire {items} {sensibles} : {list}', {
            items: count(n, 'item', 'items'),
            sensibles: n === 1 ? t('sensible') : t('sensibles'),
            list,
          })}`,
        ),
      );
      ui.out(ui.warn(t('     et ceux que tu tagueras plus tard : ajoute --type pour restreindre (ex. --type api_token,password)')));
    } else {
      ui.out(
        ui.warn(
          `   ⚠ ${t('{items} {sensibles} laissé(s) de côté, faute d’acceptation : {list}', {
            items: count(n, 'item', 'items'),
            sensibles: n === 1 ? t('sensible') : t('sensibles'),
            list,
          })}`,
        ),
      );
      ui.out(ui.warn(t('     --allow-sensitive les accorde (aussi ceux tagués plus tard) ; --item <nom> en choisit un seul')));
    }
    ui.out();
  }

  ui.out(ui.dim(`   ${t('usage : ')}HUSH_TOKEN=${created.token} ${t('hush get <nom> --json')}`));
}

async function cmdTokenList(flags: Record<string, FlagValue>): Promise<void> {
  const tokens = await adminCall<ReturnType<typeof describeToken>[]>(flags, { op: 'token.list' });

  if (isJson(flags)) {
    ui.jsonLines(tokens);
    return;
  }

  if (tokens.length === 0) {
    ui.out(ui.dim(t('aucun jeton')));
    return;
  }

  // Un serveur plus ancien ne dit pas si les tags couvrent les secrets sensibles.
  const scope = (token: (typeof tokens)[number]): string => {
    const text = describeScope({ ...token, sensitiveOk: token.sensitive_ok !== false });
    const unknown = token.sensitive_ok === undefined && token.tags.length > 0 && token.types.length === 0;
    return unknown ? `${text} · ${t('secrets sensibles : inconnu (serveur à mettre à jour)')}` : text;
  };

  ui.table(
    tokens.map((token) => [
      token.id.slice(0, 8),
      token.name,
      scope(token) || '—',
      ui.formatDate(token.expires_at),
      token.uses_left === null ? t('illimité') : String(token.uses_left),
      t(token.status),
    ]),
    ['ID', t('NOM'), t('PÉRIMÈTRE'), t('EXPIRE'), 'USAGES', t('ÉTAT')],
  );
}

async function cmdTokenRevoke(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const id = positional[0];
  const beneficiary = typeof flags.for === 'string' ? flags.for : null;
  if ((!id && !beneficiary) || (id && beneficiary)) throw new HushError(t('usage : hush token revoke <id> | --for <agent>'));

  const tokens = await adminCall<ReturnType<typeof describeToken>[]>(flags, { op: 'token.list' });

  const targets = beneficiary
    ? tokens.filter((token) => token.status !== 'révoqué' && token.name === beneficiary)
    : [resolveId(tokens, id!, t('jeton'))];
  if (targets.length === 0) throw new HushError(t('aucun jeton à révoquer pour « {name} »', { name: beneficiary! }));

  for (const target of targets) await adminCall(flags, { op: 'token.revoke', id: target.id });

  if (isJson(flags)) {
    ui.json(beneficiary ? { revoked: true, ids: targets.map((x) => x.id) } : { revoked: true, id: targets[0]!.id });
    return;
  }
  for (const target of targets) {
    ui.out(`${ui.ok('✓')} ${t('jeton {name} {id} révoqué', { name: ui.bright(target.name), id: ui.dim(target.id.slice(0, 8)) })} ${ui.dim(t('(clés détruites)'))}`);
  }
}

async function cmdTokenPurge(flags: Record<string, FlagValue>): Promise<void> {
  const result = await adminCall<{ removed: number; names: string[] }>(flags, { op: 'token.purge' });
  if (isJson(flags)) {
    ui.json(result);
    return;
  }
  ui.out(
    result.removed === 0
      ? ui.dim(t('aucun jeton mort à effacer'))
      : `${ui.ok('✓')} ${t('{n} jeton(s) mort(s) effacé(s) : {list}', { n: result.removed, list: safeText(result.names.join(', ')) })}`,
  );
}

async function cmdTokenRotate(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const id = positional[0];
  if (!id) throw new HushError(t('usage : hush token rotate <id>'));

  const tokens = await adminCall<ReturnType<typeof describeToken>[]>(flags, { op: 'token.list' });
  const target = resolveId(tokens, id, t('jeton'));

  // Même opération côté démon et en local : avant, le démon recevait « token.list »
  // et la rotation n'avait jamais lieu.
  const created = await adminCall<{ token: string }>(flags, { op: 'token.rotate', id: target.id });

  if (typeof created?.token !== 'string') {
    throw new HushError(t('rotation échouée : aucun nouveau jeton reçu'));
  }

  if (isJson(flags)) {
    ui.json(created);
    return;
  }

  ui.out(`${ui.ok('✓')} ${t('jeton renouvelé — l’ancien est révoqué')}`);
  ui.out();
  ui.out(`   ${ui.bright(created.token)}`);
  ui.out(ui.warn(t('   Ce jeton ne sera plus jamais affiché.')));
}

/** Le périmètre du jeton courant (HUSH_TOKEN), sans consommer d'usage. */
async function readTokenInfo(flags: Record<string, FlagValue>): Promise<TokenInfo> {
  const target = currentTarget(flags);
  if (target.kind === 'ssh') {
    return rpcContext<TokenInfo>(target.entry, { op: 'whoami' } as unknown as Parameters<typeof rpcContext>[1]);
  }
  const db = openDb(vaultPath(home(flags)));
  try {
    return readWithToken(db, envVar('TOKEN') ?? '', { op: 'whoami' }) as TokenInfo;
  } finally {
    db.close();
  }
}

/** Ce que le jeton courant (HUSH_TOKEN) couvre, sans consommer d'usage. */
async function cmdWhoami(flags: Record<string, FlagValue>): Promise<void> {
  if (!envVar('TOKEN')) throw new HushError(t('« hush whoami » décrit un jeton : définis HUSH_TOKEN'));
  const info = await readTokenInfo(flags);

  if (isJson(flags)) {
    ui.json(info);
    return;
  }
  if (info.scope_known) {
    ui.out(`${t('agent       ')}${safeText(info.name)}`);
    ui.out(`${t('périmètre   ')}${safeText(describeScope(info))}`);
  } else {
    ui.out(ui.warn(t('périmètre non lisible : jeton ancien — il le deviendra après une opération humaine')));
  }
  ui.out(`${t('expire      ')}${ui.formatDate(info.expires_at)}`);
  ui.out(`${t('quota       ')}${info.uses_left === null ? t('illimité') : `${info.uses_left} ${t('usages')}`}`);
  ui.out(`${t('secrets     ')}${info.secrets.length ? safeText(info.secrets.join(', ')) : ui.dim(t('aucun'))}`);
}

async function cmdToken(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const action = positional[0];

  switch (action) {
    case 'create':
      await cmdTokenCreate(flags);
      break;
    case 'list':
      await cmdTokenList(flags);
      break;
    case 'revoke':
      await cmdTokenRevoke(flags, positional.slice(1));
      break;
    case 'rotate':
      await cmdTokenRotate(flags, positional.slice(1));
      break;
    case 'purge':
      await cmdTokenPurge(flags);
      break;
    case 'info':
      await cmdWhoami(flags);
      break;
    default:
      throw new HushError(
        t('usage : hush token <create|list|revoke|rotate|purge|info> [options]'),
      );
  }
}

// ---------------------------------------------------------------- secrets

/**
 * Valeur d'un secret : `--value-stdin` ou `--value -` la lit sur
 * lt('entrée standard, hors de `ps` et de l')historique du shell ; `--value <v>`
 * reste possible, avec un avertissement en terminal.
 */
async function valueFromFlags(flags: Record<string, FlagValue>): Promise<string | undefined> {
  if (flags['value-stdin'] === true && flags.value !== undefined && flags.value !== '-') {
    throw new HushError(t('--value et --value-stdin ne vont pas ensemble'));
  }
  if (flags['value-stdin'] === true || flags.value === '-') {
    const raw = await readAllStdinLimited(LIMITS.value + 2);
    if (raw === null) throw new HushError(t('la valeur dépasse la limite ({value} caractères)', { value: LIMITS.value }));
    return raw.replace(/\r?\n$/, '');
  }
  if (flags.value === undefined) return undefined;
  if (process.stderr.isTTY && !isJson(flags)) {
    ui.err(ui.dim(t('note : une valeur en argument peut apparaître dans ps et l’historique — préfère la saisie masquée ou --value-stdin')));
  }
  return String(flags.value);
}

async function editPatchFrom(flags: Record<string, FlagValue>): Promise<EditPatch> {
  const patch: EditPatch = {};
  if (flags.tag !== undefined && flags['clear-tags'] === true) {
    throw new HushError(t('--tag et --clear-tags ne vont pas ensemble'));
  }

  const value = await valueFromFlags(flags);
  if (value !== undefined) patch.value = value;
  if (flags.username !== undefined) patch.username = String(flags.username) || null;
  if (flags.url !== undefined) patch.url = String(flags.url) || null;
  if (flags.notes !== undefined) patch.notes = String(flags.notes) || null;
  if (flags.name !== undefined) patch.name = String(flags.name);
  if (flags.tag !== undefined) patch.tags = flags.tag as string[];
  if (flags['clear-tags'] === true) patch.tags = [];

  if (flags.type !== undefined) {
    const type = String(flags.type);
    if (!isItemType(type)) {
      throw new HushError(t('type inconnu « {type} ». Valeurs : {v}', { type, v: ITEM_TYPES.join(', ') }));
    }
    patch.type = type;
  }

  return patch;
}

async function cmdAdd(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const name = positional[0];
  if (!name) {
    throw new HushError(t('usage : hush add <nom> [--type password] [--value …] [--tag dev]'));
  }

  const rawType = String(flags.type ?? 'password');
  if (!isItemType(rawType)) {
    throw new HushError(t('type inconnu « {rawType} ». Valeurs : {v}', { rawType, v: ITEM_TYPES.join(', ') }));
  }
  const type: ItemType = rawType;

  const value = (await valueFromFlags(flags)) ?? (await promptHidden(t('Valeur à stocker : ')));
  if (!value) throw new HushError(t('la valeur d’un item ne peut pas être vide'));

  const options: AddOptions = {
    name,
    type,
    value,
    tags: (flags.tag as string[] | undefined) ?? [],
    ...(flags.username !== undefined ? { username: String(flags.username) } : {}),
    ...(flags.url !== undefined ? { url: String(flags.url) } : {}),
    ...(flags.notes !== undefined ? { notes: String(flags.notes) } : {}),
  };

  const item = await withStore<ItemSummary>(flags, { op: 'add', options });

  if (isJson(flags)) {
    ui.json(item);
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('{name} ajouté', { name: ui.bright(item.name) })} ${ui.dim(`(${item.type})`)}`);
}

async function cmdGet(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const name = positional[0];
  if (!name) throw new HushError(t('usage : hush get <nom> [--json] [--copy]'));

  const item = flags.wait !== undefined ? await getByRequest(flags, name) : await withStore<ItemFull>(flags, { op: 'get', name });

  if (flags.copy === true) {
    if (isJson(flags)) throw new HushError(t('--copy et --json ne vont pas ensemble'));
    if (!(await copyToClipboard(item.value))) throw new HushError(t('presse-papiers indisponible'));
    // Rien sur stdout : « hush get x --copy » reste utilisable dans un tube.
    ui.err(`${ui.ok('✓')} ${name} ${t('copié dans le presse-papiers — il n’est pas effacé automatiquement')}`);
    return;
  }

  if (isJson(flags)) {
    ui.json(item);
    return;
  }

  // Un terminal interprète ESC/OSC : une valeur hostile pourrait y écrire dans
  // le presse-papiers ou effacer la ligne. En tube, la valeur reste brute.
  if (process.stdout.isTTY && hasTerminalControls(item.value)) {
    throw new HushError(
      t('la valeur contient des caractères de contrôle : utilise --copy, ou redirige la sortie vers un fichier'),
    );
  }

  process.stdout.write(`${item.value}\n`);
}

/**
 * « hush get <nom> --wait » : sans jeton, l'agent dépose une demande et attend
 * que l'humain décide. L'accès accordé n'est lisible que par ce processus.
 */
async function getByRequest(flags: Record<string, FlagValue>, name: string): Promise<ItemFull> {
  const seconds = Number(flags.wait);
  const longest = REQUEST_TTL_MS / 1000;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > longest) {
    throw new HushError(t('--wait attend un nombre de secondes entre 1 et {max}', { max: longest }));
  }
  const target = currentTarget(flags);
  const requester = typeof flags.for === 'string' ? flags.for : 'cli';
  const reason = typeof flags.reason === 'string' ? flags.reason : '';

  if (target.kind === 'ssh') {
    // Coffre distant : la demande se dépose sur le VPS, l'humain l'approuve d'ici
    // (« hush approve ») ou là-bas, et le jeton accordé n'est lisible que par nous.
    const { RemoteBackend } = await import('./mcpBackend.ts');
    const backend = new RemoteBackend(target.entry);
    const token = envVar('TOKEN');
    if (token && (await backend.canRead(token, name))) return backend.read(token, name);

    const keys = generateKeyPair();
    const id = await backend.createRequest({ kind: 'item', target: name, reason, requester }, keys.publicRaw);
    ui.err(ui.dim(t('demande {id} envoyée — à accorder dans la TUI ou avec « hush approve {id} »', { id })));

    const deadline = Date.now() + seconds * 1000;
    let state = await backend.pollRequest(id, keys.privateKey, keys.publicRaw);
    while (state.status === 'pending' && Date.now() < deadline) {
      await Bun.sleep(1500);
      state = await backend.pollRequest(id, keys.privateKey, keys.publicRaw);
    }
    if (state.status === 'approved' && state.token) return backend.read(state.token, name);
    if (state.status === 'denied') throw new AuthError(t('demande {id} refusée', { id }));
    throw new AuthError(t('demande {id} sans réponse après {n} s', { id, n: seconds }));
  }

  const db = openDb(vaultPath(home(flags)));
  try {
    // Le jeton déjà fourni suffit-il ? Alors on ne dérange personne.
    const token = envVar('TOKEN');
    if (token && tokenCovers(db, token, name)) return readWithToken(db, token, { op: 'get', name }) as ItemFull;

    const keys = generateKeyPair();
    const id = createRequest(db, { kind: 'item', target: name, reason, requester }, keys.publicRaw);
    ui.err(ui.dim(t('demande {id} envoyée — à accorder dans la TUI ou avec « hush approve {id} »', { id })));

    const deadline = Date.now() + seconds * 1000;
    let state = pollRequest(db, id, keys.privateKey, keys.publicRaw);
    while (state.status === 'pending' && Date.now() < deadline) {
      await Bun.sleep(500);
      state = pollRequest(db, id, keys.privateKey, keys.publicRaw);
    }

    if (state.status === 'approved' && state.token) {
      return readWithToken(db, state.token, { op: 'get', name }) as ItemFull;
    }
    if (state.status === 'denied') throw new AuthError(t('demande {id} refusée', { id }));
    throw new AuthError(t('demande {id} sans réponse après {n} s', { id, n: seconds }));
  } finally {
    db.close();
  }
}

/** Prêter un accès choisi dans une liste : jeton court, périmètre sans frappe. */
async function cmdLend(flags: Record<string, FlagValue>): Promise<void> {
  // La liste viendrait du coffre distant et le jeton serait créé dans le coffre
  // local : les mêmes noms y désigneraient d'autres secrets.
  if (currentTarget(flags).kind === 'ssh') throw new HushError(t('« hush lend » ne fonctionne que sur le coffre local'));
  if (!process.stdin.isTTY) throw new HushError(t('« hush lend » se fait au clavier ; en script, utilise « hush token create »'));
  if (envVar('TOKEN')) throw new AuthError(t('un jeton ne peut que lire (get, list)'));

  const choices = lendChoices(await withStore<ItemSummary[]>(flags, { op: 'list' }));
  if (choices.items.length === 0) throw new HushError(t('aucun item'));

  choices.items.forEach((item, i) => ui.out(`  ${String(i + 1).padStart(3)}  ${safeText(item.name)} ${ui.dim(item.type)}`));
  choices.tags.forEach((entry, i) =>
    ui.out(`  ${`t${i + 1}`.padStart(3)}  #${safeText(entry.tag)} ${ui.dim(count(entry.count, 'secret', t('secrets')))}`),
  );
  const picked = parseSelection(await promptLine(t('Choix (ex. 2 ou 1,3 ou t1) : ')), choices);

  // Un tag qui porte des secrets sensibles ne les donne que sur un « oui ».
  const sensitive = choices.items
    .filter((item) => SENSITIVE_TYPES.has(item.type) && !picked.items.includes(item.name))
    .filter((item) => item.tags.some((tag) => picked.tags.includes(tag)));
  let sensitiveOk = false;
  if (sensitive.length > 0) {
    const list = sensitive.map((item) => safeText(item.name)).join(', ');
    const answer = await promptLine(t('Accorder aussi les secrets sensibles ({list}) ? [y/N] ', { list }));
    sensitiveOk = /^(y|o|yes|oui)$/i.test(answer.trim());
  }

  const ttl = (await promptLine(t('Durée [10m] : '))).trim() || '10m';
  const usesText = (await promptLine(t('Usages [3] : '))).trim() || '3';
  const uses = Number(usesText);
  if (!Number.isInteger(uses) || uses < 1) throw new HushError(t('--uses doit être un entier positif (ou « unlimited »)'));

  const created = await withAdmin<{ token: string; items_wrapped: number; expires_at: number }>(flags, {
    op: 'token.create',
    options: {
      name: typeof flags.for === 'string' ? flags.for : 'agent',
      tags: picked.tags,
      items: picked.items,
      types: [],
      ttlSeconds: parseTtl(ttl),
      uses,
      sensitiveOk,
    },
  });

  ui.out();
  ui.out(`${ui.ok('✓')} ${t('jeton prêt, affiché une seule fois ({n} secrets, jusqu’au {date}) :', { n: created.items_wrapped, date: ui.formatDate(created.expires_at) })}`);
  ui.out();
  ui.out(`   ${created.token}`);
  ui.out();
}

/** Donne un secret à une commande sans l'afficher. */
async function cmdExec(flags: Record<string, FlagValue>, command: string[]): Promise<void> {
  const name = typeof flags.item === 'string' ? flags.item : null;
  if (!name || command.length === 0) {
    throw new HushError(t('usage : hush exec --item <nom> [--env NOM | --stdin] [--wait N] -- <commande…>'));
  }
  // Le nom de variable est contrôlé avant de sortir le secret du coffre.
  const envName =
    flags.stdin === true ? null : checkEnvName(typeof flags.env === 'string' ? flags.env : defaultEnvName(name));

  const item = flags.wait !== undefined ? await getByRequest(flags, name) : await withStore<ItemFull>(flags, { op: 'get', name });
  process.exitCode = await execWithSecret({ command, value: item.value, envName });
}

/** Vérifie auprès de GitHub un jeton stocké, avant de s'en servir. */
async function cmdCheck(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const name = positional[0];
  if (!name) throw new HushError(t('usage : hush check <nom> [--require repo,workflow] [--json]'));
  const required = parseCsv(flags.require);

  const item = await withStore<ItemFull>(flags, { op: 'get', name });
  const report = await checkGithubToken(item.value, required);
  const ok = report.valid && (required.length === 0 || (report.missing !== null && report.missing.length === 0));
  if (!ok) process.exitCode = 1;

  if (isJson(flags)) {
    ui.json({ item: name, ok, ...report });
    return;
  }
  if (!report.valid) {
    ui.out(`${ui.bad('✗')} ${t('GitHub refuse ce jeton : expiré, révoqué ou faux')}`);
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('jeton accepté par GitHub')}`);
  if (report.expires_at) ui.out(`${t('expire      ')}${safeText(report.expires_at)}`);
  if (report.scopes === null) {
    ui.out(ui.warn(t('droits non vérifiables : GitHub ne les expose pas pour ce type de jeton')));
    return;
  }
  ui.out(`${t('droits      ')}${report.scopes.length ? safeText(report.scopes.join(', ')) : ui.dim(t('aucun'))}`);
  if (report.missing?.length) ui.out(ui.bad(`${t('manquants   ')}${safeText(report.missing.join(', '))}`));
}

async function cmdList(flags: Record<string, FlagValue>): Promise<void> {
  const tag =
    typeof flags.tag === 'string' ? flags.tag : Array.isArray(flags.tag) ? flags.tag[0] : null;
  const trash = flags.trash === true;

  // L'opération « list » ajoute les supprimés (la TUI en a besoin) : on trie ici.
  const listed = await withStore<ItemSummary[]>(flags, { op: 'list', tag, trash });
  const items = trash ? listed.filter((item) => item.deleted_at) : listed;

  if (isJson(flags)) {
    ui.jsonLines(items);
    return;
  }

  if (items.length === 0) {
    ui.out(ui.dim(trash ? t('corbeille vide') : t('aucun item')));
    if (envVar('TOKEN')) ui.out(ui.dim(t('ce jeton ne couvre aucun secret — « hush whoami » montre son périmètre')));
    return;
  }

  ui.table(
    items.map((item) => [
      item.name,
      item.type,
      item.tags.join(',') || '—',
      ui.relativeTime(item.updated_at),
    ]),
    [t('NOM'), 'TYPE', 'TAGS', t('MODIFIÉ')],
  );
  ui.out();
  ui.out(ui.dim(`${items.length} item${items.length > 1 ? 's' : ''}`));
  await hintSensitiveGap(flags);
}

/**
 * Un jeton par tag ne couvre pas les secrets sensibles (mots de passe, clés,
 * jetons d'API…) sans acceptation de l'humain. Sans cette ligne, l'agent voit
 * une liste qui semble complète. Elle ne dit pas si de tels secrets existent :
 * c'est la règle du jeton, pas une fuite sur le contenu du coffre.
 */
async function hintSensitiveGap(flags: Record<string, FlagValue>): Promise<void> {
  if (!envVar('TOKEN')) return;
  try {
    const info = await readTokenInfo(flags);
    if (!info.scope_known || !info.tags.length || info.types.length || info.sensitiveOk) return;
    ui.out(ui.dim(t('ce jeton couvre les tags, mais pas les secrets sensibles (mot de passe, clé, jeton d’API…) : l’humain peut en créer un avec --allow-sensitive, ou nommer l’item avec --item')));
  } catch {
    // L'indication est facultative : la liste, elle, a déjà été donnée.
  }
}

async function cmdEdit(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const name = positional[0];
  if (!name) {
    throw new HushError(t('usage : hush edit <nom> [--value …] [--tag …] [--name …]'));
  }

  const patch = await editPatchFrom(flags);
  if (Object.keys(patch).length === 0) {
    throw new HushError(t('rien à modifier — précise au moins une option (--value, --tag, …)'));
  }

  const item = await withStore<ItemSummary>(flags, { op: 'edit', name, patch });

  if (isJson(flags)) {
    ui.json(item);
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('{name} mis à jour', { name: ui.bright(item.name) })}`);
}

async function confirm(flags: Record<string, FlagValue>, question: string): Promise<boolean> {
  if (flags.yes === true) return true;
  if (!process.stdin.isTTY) {
    throw new HushError(t('confirmation requise : relance avec --yes'));
  }
  const answer = await promptLine(`${safeText(question)} [y/N] `);
  return /^y(es)?$/i.test(answer.trim());
}

async function cmdRemove(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const name = positional[0];
  if (!name) throw new HushError(t('usage : hush rm <nom> [--yes]'));

  if (!(await confirm(flags, t('Déplacer « {name} » dans la corbeille ?', { name })))) {
    ui.out(ui.dim(t('annulé')));
    return;
  }

  const item = await withStore<ItemSummary>(flags, { op: 'rm', name });

  if (isJson(flags)) {
    ui.json(item);
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('{name} dans la corbeille', { name: ui.bright(item.name) })} ${ui.dim(t('(restaurable avec « hush restore »)'))}`);
}

async function cmdRestore(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const name = positional[0];
  if (!name) throw new HushError(t('usage : hush restore <nom>'));

  const item = await withStore<ItemSummary>(flags, { op: 'restore', name });

  if (isJson(flags)) {
    ui.json(item);
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('{name} restauré', { name: ui.bright(item.name) })}`);
}

async function cmdPurge(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const name = positional[0];
  if (!name) throw new HushError(t('usage : hush purge <nom> [--yes]'));

  if (!(await confirm(flags, t('Supprimer définitivement « {name} » et son historique ?', { name })))) {
    ui.out(ui.dim(t('annulé')));
    return;
  }

  const item = await withStore<ItemSummary>(flags, { op: 'purge', name });

  if (isJson(flags)) {
    ui.json(item);
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('{name} supprimé définitivement', { name: ui.bright(item.name) })}`);
}

async function cmdHistory(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const name = positional[0];
  if (!name) throw new HushError(t('usage : hush history <nom>'));

  const result = await withStore<{ item: ItemSummary; versions: VersionInfo[] }>(flags, {
    op: 'history',
    name,
  });

  if (isJson(flags)) {
    ui.json(result);
    return;
  }

  if (result.versions.length === 0) {
    ui.out(ui.dim(t('aucune version')));
    return;
  }

  ui.out(`${ui.bright(result.item.name)} ${ui.dim(`· ${result.versions.length} version${result.versions.length > 1 ? 's' : ''}`)}`);
  ui.out();

  for (const entry of [...result.versions].reverse()) {
    const marker = entry.current ? ui.ok(` ← ${t('actuelle')}`) : '';
    ui.out(
      `  v${String(entry.version).padEnd(3)} ${ui.dim(ui.formatDate(entry.createdAt))}  ${entry.changes.map((change) => t(change)).join(', ')}${marker}`,
    );
  }
}

async function cmdRollback(flags: Record<string, FlagValue>, positional: string[]): Promise<void> {
  const name = positional[0];
  if (!name) throw new HushError(t('usage : hush rollback <nom> --version N'));

  const version = Number(flags.version);
  if (!Number.isInteger(version) || version < 1) {
    throw new HushError(t('--version doit être un entier positif'));
  }

  const item = await withStore<ItemSummary>(flags, { op: 'rollback', name, version });

  if (isJson(flags)) {
    ui.json(item);
    return;
  }
  ui.out(`${ui.ok('✓')} ${t('{name} revenu à la version {version}', { name: ui.bright(item.name), version })} ${ui.dim(t('(nouvelle version créée)'))}`);
}

// ---------------------------------------------------------------- RPC

function rpcReply(reply: unknown): void {
  process.stdout.write(`${JSON.stringify(reply)}\n`);
}

/** Ce qu'un appareil appairé peut faire sans mot de passe maître. */
const PAIRED_OPS = new Set(['request.create', 'request.poll', 'proposal.create', 'proposal.poll']);

/** La forme d'un identifiant d'appareil (« hush connect » envoie un UUID). */
const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

async function ensurePaired(clientId: string | undefined, op: string): Promise<void> {
  const db = openDb(vaultPath(hushHome()));
  try {
    if (!clientId || !getClient(db, clientId)) {
      // Appareil inconnu : ni son identifiant ni son opération n'entrent tels
      // quels au journal (contrôles de terminal, mégaoctets à chaque appel).
      const known = REMOTE_OPS.has(op) || PAIRED_OPS.has(op);
      auditQuietly(db, {
        actor: { kind: 'remote', client: typeof clientId === 'string' && CLIENT_ID.test(clientId) ? clientId : null },
        action: known ? op : 'unknown',
        outcome: 'denied',
        detail: clientId ? t('appareil non appairé ou révoqué') : t('aucun identifiant d’appareil'),
      });
      throw new AuthError(
        clientId ? t('client non appairé ou révoqué — relance « hush connect »') : t('client non appairé — lance « hush connect »'),
      );
    }
    touchClient(db, clientId);
  } finally {
    db.close();
  }
}

/** Ce qu'un client distant peut demander. unlock, lock et shutdown restent locaux. */
const REMOTE_OPS = new Set([
  'ping', 'status', 'fingerprint', 'pair',
  'add', 'get', 'list', 'edit', 'rm', 'restore', 'purge', 'history', 'rollback',
  'invite', 'clients', 'unpair',
  'token.create', 'token.list', 'token.revoke', 'token.rotate', 'token.purge', 'audit',
  'requests', 'approve', 'deny',
  'proposals', 'proposal.reveal', 'proposal.accept', 'proposal.reject',
]);

/** Au-delà, un appareil appairé ne dépose plus de demande avant que l'humain en traite. */
const MAX_REMOTE_PENDING = 20;

/**
 * Dépôt et suivi d'une demande d'accès depuis un appareil appairé, sans mot de
 * passe ni jeton, comme un agent local. Le demandeur ne reçoit rien tant que
 * l'humain n'a pas accordé, et le jeton accordé n'est lisible qu'avec la clé
 * privée du demandeur, qui ne quitte jamais sa machine.
 */
function handleRequestRpc(asked: Record<string, unknown>, dbPath: string): unknown {
  const pubkey = typeof asked.pubkey === 'string' ? Buffer.from(asked.pubkey, 'base64') : Buffer.alloc(0);
  if (pubkey.length !== 32) throw new AuthError(t('clé de demandeur invalide'));

  const db = openDb(dbPath);
  try {
    if (asked.op === 'request.create') {
      if (countPending(db) >= MAX_REMOTE_PENDING) {
        throw new HushError(t('trop de demandes en attente : l’humain doit en traiter avant d’en déposer d’autres'));
      }
      const id = createRequest(
        db,
        {
          kind: asked.kind as RequestKind,
          target: typeof asked.target === 'string' ? asked.target : '',
          reason: typeof asked.reason === 'string' ? asked.reason : '',
          requester: typeof asked.requester === 'string' ? asked.requester : 'agent',
          tool: asked.tool as RequestTool | undefined,
          command: Array.isArray(asked.command) ? (asked.command as string[]) : undefined,
        },
        pubkey,
      );
      return { id };
    }

    const id = typeof asked.id === 'string' ? asked.id : '';
    if (!/^[0-9a-f]{16}$/.test(id)) throw new HushError(t('identifiant de demande invalide'));
    const state = pollRequestSealed(db, id, pubkey);
    return {
      status: state.status,
      expires_at: state.expires_at,
      grant_enc: state.grant_enc ? Buffer.from(state.grant_enc).toString('base64') : null,
    };
  } finally {
    db.close();
  }
}

/** Même règle pour une proposition de secret : déposer, puis savoir si elle est acceptée. */
function handleProposalRpc(asked: Record<string, unknown>, dbPath: string): unknown {
  const db = openDb(dbPath);
  try {
    const pubkey = typeof asked.pubkey === 'string' ? Buffer.from(asked.pubkey, 'base64') : Buffer.alloc(0);
    if (asked.op === 'proposal.poll') {
      return { status: pollProposal(db, typeof asked.id === 'string' ? asked.id : '', pubkey) };
    }
    const raw = (asked.proposal ?? {}) as Record<string, unknown>;
    const str = (key: string): string => (typeof raw[key] === 'string' ? raw[key] : '');
    const list = (key: string): string[] => (Array.isArray(raw[key]) ? raw[key].map(String) : []);
    const input: ProposalInput = {
      name: str('name'),
      type: str('type'),
      tags: list('tags'),
      username: str('username'),
      url: str('url'),
      notes: str('notes'),
      reason: str('reason'),
      requester: str('requester'),
      ...(raw.command ? { command: list('command') } : {}),
    };
    if (asked.dry === true) {
      checkProposal(db, input);
      return { ok: true };
    }
    if (pubkey.length !== 32) throw new AuthError(t('clé de demandeur invalide'));
    return { id: createProposal(db, input, typeof asked.value === 'string' ? asked.value : '', pubkey) };
  } finally {
    db.close();
  }
}

async function handleRpc(request: RpcRequest): Promise<unknown> {
  const dir = hushHome();
  const dbPath = vaultPath(dir);

  if (request.op === 'pair') {
    const db = openDb(dbPath);
    try {
      const { consumeInvite } = await import('./pairing.ts');
      // Tout ce qu'envoie un appareil pas encore appairé est validé à l'entrée.
      const clientId = typeof request.client_id === 'string' ? request.client_id : '';
      const label = typeof request.label === 'string' ? safeText(request.label).trim() : '';
      if (!CLIENT_ID.test(clientId)) throw new AuthError(t('identifiant d’appareil invalide'));
      if (!label || label.length > 64 || label !== request.label.trim()) {
        throw new AuthError(t('nom d’appareil invalide (64 caractères visibles au plus)'));
      }
      const actor = { kind: 'remote' as const, client: clientId, label };
      if (!consumeInvite(db, request.code)) {
        auditQuietly(db, { actor, action: 'pair', outcome: 'denied', detail: t('code d’appairage invalide, utilisé ou expiré') });
        throw new AuthError(t('code d’appairage invalide, déjà utilisé ou expiré'));
      }
      // Un appareil déjà connu garde son nom : le code ne sert pas à le renommer.
      const existing = getClient(db, clientId);
      if (!existing) {
        const { insertClient } = await import('./db.ts');
        insertClient(db, {
          id: clientId,
          label,
          fingerprint: null,
          pairedAt: Date.now(),
          lastSeenAt: null,
        });
      }
      auditQuietly(db, { actor, action: 'pair', outcome: 'ok', detail: existing ? t('appareil déjà connu') : t('nouvel appareil') });
      const meta = readMeta(db);
      return {
        client_id: clientId,
        fingerprint: fingerprint(meta.vaultId),
        vault_id: meta.vaultId,
      };
    } finally {
      db.close();
    }
  }

  if (request.op === 'fingerprint') {
    const db = openDb(dbPath);
    try {
      const meta = readMeta(db);
      // Sans appairage, seulement l'empreinte : ni chemin ni identifiant.
      return { fingerprint: fingerprint(meta.vaultId) };
    } finally {
      db.close();
    }
  }

  // Lectures de statut : ni secret, ni journal.
  if (request.op === 'ping' || request.op === 'status') {
    await ensurePaired(request.client_id, request.op);
    const status = await tryCall<StatusPayload>(dir, { op: 'status' });
    return (
      status ?? {
        running: false,
        unlocked: false,
        vault: dbPath,
        auto_lock_seconds: 0,
        expires_in_seconds: null,
        items: null,
      }
    );
  }

  await ensurePaired(request.client_id, request.op);
  const client = request.client_id ?? null;

  if ((request.op as string) === 'request.create' || (request.op as string) === 'request.poll') {
    return handleRequestRpc(request as unknown as Record<string, unknown>, dbPath);
  }
  if ((request.op as string) === 'proposal.create' || (request.op as string) === 'proposal.poll') {
    return handleProposalRpc(request as unknown as Record<string, unknown>, dbPath);
  }

  // Jeton d'agent : pas besoin de VMK, seulement son périmètre.
  if (request.token) {
    const op = request as unknown as { op: string };
    if (op.op !== 'get' && op.op !== 'list' && op.op !== 'whoami') throw new AuthError(t('un jeton ne peut que lire'));
    const db = openDb(dbPath);
    try {
      return readWithToken(db, request.token, request as unknown as Parameters<typeof readWithToken>[2], client);
    } finally {
      db.close();
    }
  }

  if (!REMOTE_OPS.has(request.op)) {
    throw new AuthError(t('opération « {op} » non autorisée à distance', { op: request.op }));
  }

  const actor: AuditActor = { kind: 'remote', client };

  // Un client appairé ne profite jamais du démon déverrouillé du serveur : chaque
  // requête distante prouve la connaissance du mot de passe (refus par défaut).
  if (!request.password) {
    throw new AuthError(t('mot de passe requis — accès distant : refus par défaut'), 'password_required');
  }

  const db = openDb(dbPath);
  try {
    const ctx = await unlockVault(db, dbPath, request.password, actor);
    try {
      if (isDataOp(request)) return await executeOp(ctx, request, actor);
      if (isAdminDataOp(request)) return await executeAdminOp(ctx, request, actor);
      throw new HushError(t('opération non supportée à distance'));
    } finally {
      ctx.vmk.fill(0);
    }
  } finally {
    db.close();
  }
}

/** Même borne que le démon : une requête distante ne gonfle pas la mémoire. */
const MAX_RPC_BYTES = 4 * 1024 * 1024;

async function cmdRpc(): Promise<void> {
  const raw = await readAllStdinLimited(MAX_RPC_BYTES);
  if (raw === null) {
    rpcReply({ ok: false, error: t('requête trop grande'), code: 1 });
    return;
  }

  let request: RpcRequest;
  try {
    request = JSON.parse(raw) as RpcRequest;
  } catch {
    rpcReply({ ok: false, error: t('requête invalide'), code: 1 });
    return;
  }

  try {
    const data = await handleRpc(request);
    rpcReply({ ok: true, data });
  } catch (error) {
    if (error instanceof HushError) {
      rpcReply({ ok: false, error: error.message, code: error.code, ...(error.reason ? { reason: error.reason } : {}) });
      return;
    }
    rpcReply({ ok: false, error: error instanceof Error ? error.message : String(error), code: 1 });
  }
}

// ---------------------------------------------------------------- aide

function cmdHelp(): void {
  ui.out();
  ui.out(`  ${ui.bright('HUSH')} ${ui.dim(VERSION)}`);
  ui.out(ui.dim(t('  Le coffre de secrets auto-hébergé, pensé pour les humains et leurs agents.')));
  // Lisible dans les deux langues : c'est la ligne qu'on cherche quand on ne lit pas l'autre.
  ui.out(ui.dim('  Français : HUSH_LANG=fr · English: HUSH_LANG=en'));
  ui.out();
  ui.out(`  ${ui.accent(t('Interface'))}`);
  ui.out();
  ui.out(`    hush                             ${t('ouvrir la TUI plein écran')}`);
  ui.out(`    ${t('hush tui [--context <nom>]       ')}${t('ouvrir la TUI sur un coffre')}`);
  ui.out();
  ui.out(`  ${ui.accent(t('Coffre'))}`);
  ui.out();
  ui.out(`    hush init                        ${t('créer un coffre et sa clé de secours')}`);
  ui.out(`    hush init --provisional          ${t('coffre installé par un agent : mot de passe provisoire, changé à la 1re connexion')}`);
  ui.out(`    eval "$(hush unlock)"            ${t('ouvrir une session pour ce shell (--shell fish)')}`);
  ui.out(`    hush lock                        ${t('verrouiller et fermer la session')}`);
  ui.out(`    hush status                      ${t('état de la session')}`);
  ui.out(`    hush daemon [status|stop]        ${t('démon de session : état, arrêt')}`);
  ui.out(`    hush passwd                      ${t('changer le mot de passe maître')}`);
  ui.out(`    hush recover                     ${t('mot de passe oublié : clé de secours')}`);
  ui.out(`        [--new-recovery-key]              ${t('et remplacer la clé de secours')}`);
  ui.out(`        [--force]                         ${t('même si le coffre a été modifié hors de Hush')}`);
  ui.out(`    hush recovery-key                ${t('générer une nouvelle clé de secours')}`);
  ui.out(`    hush doctor [--reseal]           ${t('diagnostic : intégrité, lisibilité, journal, droits')}`);
  ui.out(`        [--fix-permissions]               ${t('reposer dossier 0700, fichiers 0600')}`);
  ui.out();
  ui.out(`  ${ui.accent(t('Agents sans jeton (MCP)'))}`);
  ui.out();
  ui.out(`    hush mcp                         ${t('serveur MCP en stdio (ssh vps hush mcp à distance)')}`);
  ui.out(`    hush pending                     ${t('demandes d’accès en attente (requests : toutes)')}`);
  ui.out(`    hush approve <id>                ${t('accorder (--digest, --ttl 10m, --uses 1|unlimited, --allow-sensitive, --yes)')}`);
  ui.out(`    hush deny <id>                   ${t('refuser')}`);
  ui.out(`    hush review                      ${t('traiter les demandes une par une')}`);
  ui.out(`    hush window [on|off|test]        ${t('ouvrir une fenêtre à chaque demande (désactivé par défaut)')}`);
  ui.out();
  ui.out(`  ${ui.accent(t('Sauvegardes'))}`);
  ui.out();
  ui.out(`    ${t('hush backup [fichier]            ')}${t('copie vérifiée (défaut : ~/.hush/backups/)')}`);
  ui.out(`    ${t('hush backup verify <fichier>     ')}${t('relire une sauvegarde')}`);
  ui.out(`    hush backup auto [--keep N]      ${t('copie à froid, sans mot de passe (timer)')}`);
  ui.out(`    ${t('hush restore-backup <fichier>    ')}${t('remplacer le coffre (l’ancien est gardé)')}`);
  ui.out();
  ui.out(`  ${ui.accent(t('Journal d’audit'))}`);
  ui.out();
  ui.out(`    hush audit                       ${t('qui a lu ou changé quoi (50 dernières)')}`);
  ui.out(`    ${t('hush audit --out <f.json>        ')}${t('tout le journal dans un fichier JSON, à faire auditer')}`);
  ui.out(`        --since 7d --until 2026-12-31 ${ui.dim(t('(avec --out) · --force écrase'))}`);
  ui.out(`    hush audit retention             ${t('ce qui pourrait être purgé (ne modifie rien)')}`);
  ui.out(`    ${t('hush audit export <fichier>      ')}${t('archive déchiffrée des entrées à purger')}`);
  ui.out(`    hush audit prune --archive <f>   ${t('archive puis purge (définitif)')}`);
  ui.out(`        --keep-days N                     ${t('jours gardés (retention, export, prune)')}`);
  ui.out(`        ${t('--limit N (0 = tout) --item <nom> --action get')}`);
  ui.out(`        --actor token|remote|session|local --denied`);
  ui.out();
  ui.out(`  ${ui.accent(t('Secrets'))}`);
  ui.out();
  ui.out(`    ${t('hush add <nom> [options]         ')}${t('ajouter un secret')}`);
  ui.out(`    ${t('hush get <nom> [--json|--copy]   ')}${t('lire un secret')}`);
  ui.out(`    hush list [--tag <t>] [--json]   ${t('lister les secrets')}`);
  ui.out(`    ${t('hush edit <nom> [options]        ')}${t('modifier (une version est créée)')}`);
  ui.out(`    ${t('hush history <nom>               ')}${t('versions d’un secret')}`);
  ui.out(`    ${t('hush rollback <nom> --version N  ')}${t('revenir à une version')}`);
  ui.out();
  ui.out(`  ${ui.accent(t('Corbeille'))}`);
  ui.out();
  ui.out(`    ${t('hush rm <nom> [--yes]            ')}${t('déplacer dans la corbeille')}`);
  ui.out(`    hush list --trash                ${t('voir la corbeille')}`);
  ui.out(`    ${t('hush restore <nom>               ')}${t('restaurer')}`);
  ui.out(`    ${t('hush purge <nom> [--yes]         ')}${t('supprimer définitivement')}`);
  ui.out();
  ui.out(`  ${ui.accent(t('Coffres distants'))}`);
  ui.out();
  ui.out(`    hush invite                      ${t('code d’appairage (sur le coffre)')}`);
  ui.out(`    ${t('hush connect <hôte> [nom]        ')}${t('appairer cette machine')}`);
  ui.out(`        --fingerprint <f> --code <c>      ${t('sans question (scripts, avec --json)')}`);
  ui.out(`    hush contexts                    ${t('lister les coffres connus')}`);
  ui.out(`    ${t('hush use <nom>                   ')}${t('choisir le coffre courant')}`);
  ui.out(`    hush clients / unpair <id>       ${t('appareils appairés')}`);
  ui.out(`    ${t('hush disconnect <nom>            ')}${t('oublier un contexte')}`);
  ui.out(`    ${t('hush contexts rename <a> <b>     ')}${t('renommer un coffre distant')}`);
  ui.out();
  ui.out(`  ${ui.accent(t('Jetons d’agents'))}`);
  ui.out();
  ui.out(`    hush token create --for <agent>  ${t('jeton à périmètre limité')}`);
  ui.out(`    hush whoami                      ${t('périmètre du jeton courant (HUSH_TOKEN)')}`);
  ui.out(`    hush lend                        ${t('prêter un accès choisi dans une liste')}`);
  ui.out(`    ${t('hush exec --item <nom> -- cmd    ')}${t('lancer une commande avec le secret, sans l’afficher')}`);
  ui.out(`        --env <VAR> | --stdin             ${t('variable qui le reçoit, ou entrée standard')}`);
  ui.out(`    ${t('hush check <nom>                 ')}${t('vérifier un jeton GitHub stocké')}`);
  ui.out(`        --require <scopes>                ${t('échouer si une permission manque')}`);
  ui.out(`    ${t('hush get <nom> --wait 120        ')}${t('demander l’accès et attendre la décision')}`);
  ui.out(`        ${t('--reason <texte>                   ')}${t('raison montrée à l’humain')}`);
  ui.out(`    hush token revoke --for <agent>  ${t('révoquer tous ses jetons')}`);
  ui.out(`    hush token purge                 ${t('effacer les jetons morts')}`);
  ui.out(`        --tag <t> --item <n> --type <t>   ${t('périmètre (au moins un tag ou item)')}`);
  ui.out(`        --ttl 1h --uses 200               ${t('durée et quota')}`);
  ui.out(`    hush token list                  ${t('jetons et leur état')}`);
  ui.out(`    hush token revoke <id>           ${t('révoquer (clés détruites)')}`);
  ui.out(`    hush token rotate <id>           ${t('nouveau jeton, ancien révoqué')}`);
  ui.out();
  ui.out(`  ${ui.accent(t('Options'))}`);
  ui.out();
  ui.out(`    --type <type>        ${ui.dim(ITEM_TYPES.join(', '))}`);
  ui.out(`    --value-stdin        ${t('valeur lue sur l’entrée standard (aussi : --value -)')}`);
  ui.out(`    --value <v>          ${t('valeur en argument (visible dans ps ; sinon demandée sans écho)')}`);
  ui.out(`    --username <u>       ${t('identifiant associé')}`);
  ui.out(`    --url <u>            ${t('adresse associée')}`);
  ui.out(`    --tag <t>            ${t('étiquette, répétable')}`);
  ui.out(`    --notes <n>          ${t('notes libres')}`);
  ui.out(`    ${t('--name <nouveau>     ')}${t('renommer (avec edit)')}`);
  ui.out(`    --clear-tags         ${t('vider les tags (avec edit)')}`);
  ui.out(`    --version <n>        ${t('version cible (avec rollback)')}`);
  ui.out(`    --trash              ${t('voir la corbeille (avec list)')}`);
  ui.out(`    --yes                ${t('ne pas demander de confirmation')}`);
  ui.out(`    ${t('--context <nom>      ')}${t('coffre à utiliser (défaut : config)')}`);
  ui.out(`    --json               ${t('sortie machine')}`);
  ui.out(`    --home <dir>         ${t('dossier de données (défaut : ~/.hush)')}`);
  ui.out();
  ui.out(`  ${ui.accent(t('Environnement'))}`);
  ui.out();
  ui.out(`    HUSH_LANG          ${t('langue : fr ou en (l’emporte sur les réglages)')}`);
  ui.out(`    HUSH_HOME          ${t('dossier de données')}`);
  ui.out(`    HUSH_PASSWORD      ${t('mot de passe maître (scripts, tests)')}`);
  ui.out(`    HUSH_NEW_PASSWORD  ${t('nouveau mot de passe, pour passwd et recover sans terminal')}`);
  ui.out(`    HUSH_AUTO_LOCK     ${t('secondes avant verrouillage auto (défaut : 900, ou le réglage du setup ; 0 = jamais)')}`);
  ui.out(`    HUSH_CLIPBOARD_CLEAR  ${t('secondes avant effacement du presse-papiers (défaut : 30 ; 0 = jamais)')}`);
  ui.out(`    HUSH_SESSION       ${t('jeton de session, posé par eval "$(hush unlock)"')}`);
  ui.out(`    HUSH_REMOTE_BIN    ${t('binaire distant (défaut : hush)')}`);
  ui.out(`    HUSH_SSH_REUSE     ${t('0 : une connexion SSH par appel (défaut : connexion partagée, 60 s)')}`);
  ui.out(`    HUSH_SSH_BIN       ${t('client SSH à utiliser (défaut : ssh)')}`);
  ui.out(`    HUSH_TOKEN         ${t('jeton d’agent (lecture seule)')}`);
  ui.out(`    HUSH_MCP_EXEC      ${t('1 : autorise hush_exec quand hush mcp tourne sur la machine du coffre par SSH')}`);
  ui.out(`    HUSH_BACKUP_DIR    ${t('dossier de backup auto (défaut : backups/ dans le dossier de données)')}`);
  ui.out(`    HUSH_BACKUP_KEEP   ${t('copies gardées par backup auto (défaut : 14)')}`);
  ui.out(`    HUSH_TUI           ${t('next : nouvelle interface, expérimentale (Linux x64)')}`);
  ui.out(`    HUSH_MOTION        ${t('0 : pas d’animations dans la nouvelle interface')}`);
  ui.out();
  ui.out(`  ${ui.dim(t('Codes de sortie : 0 succès · 1 erreur · 2 refus d’autorisation'))}`);
  ui.out();
}

// ---------------------------------------------------------------- entrée

/**
 * La TUI classique, ou la nouvelle avec HUSH_TUI=next. OpenTUI n'est chargé que
 * dans ce second cas : les autres commandes n'en paient pas le démarrage.
 */
async function openTui(flags: Record<string, FlagValue>): Promise<void> {
  const context = typeof flags.context === 'string' ? flags.context : undefined;
  if (envVar('TUI') === 'next') {
    const { prepareOpenTui } = await import('./tui-next/native.ts');
    prepareOpenTui(home(flags));
    const { runTuiNext } = await import('./tui-next/app.ts');
    await runTuiNext(home(flags), context);
    return;
  }
  const { runTui } = await import('./tui/app.ts');
  await runTui({ home: home(flags), context });
}

/** Valeur de --home, même si le reste de la ligne est mal écrit. */
function homeArgument(argv: string[]): string | undefined {
  const end = argv.indexOf('--');
  const own = end < 0 ? argv : argv.slice(0, end);
  const at = own.findIndex((arg) => arg === '--home' || arg.startsWith('--home='));
  if (at < 0) return undefined;
  return own[at] === '--home' ? own[at + 1] : own[at]!.slice('--home='.length);
}

async function main(): Promise<void> {
  // Langue avant le premier message : une erreur d'arguments doit déjà être
  // dans la bonne langue, donc --home est cherché avant l'analyse complète.
  const argv = process.argv.slice(2);
  initLocale(savedLanguage(homeArgument(argv) ?? hushHome()));
  const { command, positional, flags, rest } = parseArgs(argv);

  // `hush` sans commande : la TUI est l'interface principale.
  if (command === null) {
    checkArguments(null, positional, flags);
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      cmdHelp();
      return;
    }
    await openTui(flags);
    return;
  }

  // `hush <commande> --help` affiche l'aide : sans ce garde-fou, la commande
  // s'exécutait (« hush init --help » créait un coffre).
  if (flags.help === true && command !== 'help') {
    cmdHelp();
    return;
  }

  // Avant tout effet : une option mal écrite ne doit pas être ignorée.
  checkArguments(command, positional, flags);

  switch (command) {
    case 'tui':
      await openTui(flags);
      break;
    case 'init':
      await cmdInit(flags);
      break;
    case 'doctor':
      await cmdDoctor(flags);
      break;
    case 'audit':
      await cmdAudit(flags, positional);
      break;
    case 'backup':
      await cmdBackup(flags, positional);
      break;
    case 'mcp': {
      // stdout appartient au protocole : rien d'autre ne doit y être écrit.
      const { runMcp } = await import('./mcp.ts');
      const target = currentTarget(flags);
      if (target.kind === 'ssh') {
        // Le serveur tourne ici et lit le coffre du VPS par SSH : les commandes de
        // hush_exec restent sur cette machine, et l'humain approuve d'ici.
        const { RemoteBackend } = await import('./mcpBackend.ts');
        await runMcp(new RemoteBackend(target.entry), mcpWindow(home(flags), target.entry.name));
      } else {
        const dir = requireLocalVault(flags, 'mcp');
        await runMcp(dir, mcpWindow(dir, null));
      }
      break;
    }
    case 'pending':
    case 'requests':
      await cmdPending(flags, command === 'requests');
      break;
    case 'approve':
      await cmdApprove(flags, positional);
      break;
    case 'deny':
      await cmdDeny(flags, positional);
      break;
    case 'review':
      await cmdReview(flags);
      break;
    case 'window':
      await cmdWindow(flags, positional);
      break;
    case 'restore-backup':
      await cmdRestoreBackup(flags, positional);
      break;
    case 'passwd':
      await cmdPasswd(flags);
      break;
    case 'recover':
      await cmdRecover(flags);
      break;
    case 'recovery-key':
      await cmdRecoveryKey(flags);
      break;
    case 'unlock':
      await cmdUnlock(flags);
      break;
    case 'lock':
      await cmdLock(flags);
      break;
    case 'exec':
      await cmdExec(flags, rest);
      break;
    case 'check':
      await cmdCheck(flags, positional);
      break;
    case 'lend':
      await cmdLend(flags);
      break;
    case 'whoami':
      await cmdWhoami(flags);
      break;
    case 'status':
      await cmdStatus(flags);
      break;
    case 'daemon':
      await cmdDaemon(flags, positional);
      break;
    case 'contexts':
      await cmdContexts(flags, positional);
      break;
    case 'use':
      await cmdUse(flags, positional);
      break;
    case 'connect':
      await cmdConnect(flags, positional);
      break;
    case 'disconnect':
      await cmdDisconnect(flags, positional);
      break;
    case 'invite':
      await cmdInvite(flags);
      break;
    case 'clients':
      await cmdClients(flags);
      break;
    case 'unpair':
      await cmdUnpair(flags, positional);
      break;
    case 'token':
      await cmdToken(flags, positional);
      break;
    case 'add':
      await cmdAdd(flags, positional);
      break;
    case 'get':
      await cmdGet(flags, positional);
      break;
    case 'list':
      await cmdList(flags);
      break;
    case 'edit':
      await cmdEdit(flags, positional);
      break;
    case 'rm':
    case 'remove':
      await cmdRemove(flags, positional);
      break;
    case 'restore':
      await cmdRestore(flags, positional);
      break;
    case 'purge':
      await cmdPurge(flags, positional);
      break;
    case 'history':
      await cmdHistory(flags, positional);
      break;
    case 'rollback':
      await cmdRollback(flags, positional);
      break;
    case '__broker':
      await startBroker(home(flags));
      break;
    case '__rpc':
      await cmdRpc();
      break;
    case 'version':
    case '--version':
    case '-v':
      ui.out(VERSION);
      break;
    case 'help':
    case '--help':
    case '-h':
      cmdHelp();
      break;
    default:
      ui.err(ui.bad(t('commande inconnue : {command}', { command })));
      ui.err(ui.dim(t('essaie « hush help »')));
      process.exit(1);
  }
}

main().catch((error: unknown) => {
  if (error instanceof HushError) {
    ui.err(ui.bad(`${t('erreur : ')}${error.message}`));
    process.exit(error.code);
  }
  ui.err(ui.bad(t('erreur inattendue : {v}', { v: error instanceof Error ? error.message : String(error) })));
  process.exit(1);
});
