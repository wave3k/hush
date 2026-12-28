// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from '../i18n.ts';
import type { AccessRequest } from '../requests.ts';
import type { AuditFilter, AuditReport } from '../audit.ts';
import { envVar } from '../env.ts';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { ensureBroker } from '../broker/spawn.ts';
import { call, callIfRunning, tryCall } from '../broker/client.ts';
import {
  SESSION_ENV,
  type ClientInfo,
  type FingerprintPayload,
  type InvitePayload,
  type Request,
  type StatusPayload,
} from '../broker/protocol.ts';
import {
  loadConfig,
  parseAutoLock,
  removeContext,
  renameContext,
  savePreferences,
  setDefault,
  newContextName,
  upsertContext,
  type Config,
  type ContextEntry,
} from '../config.ts';
import { openDb } from '../db.ts';
import { HushError } from '../errors.ts';
import type { AdminDataOp, ItemFull, ItemSummary } from '../ops.ts';
import type { Proposal } from '../proposals.ts';
import { fetchProposals } from '../review.ts';
import { vaultPath } from '../paths.ts';
import { fingerprint } from '../pairing.ts';
import { rpcTo } from '../remote.ts';
import type { CreateTokenOptions, TokenSummary } from '../tokens.ts';
import type { AddOptions, EditPatch, VersionInfo } from '../vault.ts';
import { inspectVault, type DoctorReport } from '../doctor.ts';
import { mnemonicToEntropy, normalizeMnemonic } from '../mnemonic.ts';
import {
  isProvisional,
  setOwnerPassword,
  initVault,
  rotateRecoveryKey,
  unlockVault,
  unlockWithRecovery,
} from '../vault.ts';

export interface ContextView {
  name: string;
  target: string;
  fingerprint: string;
  default: boolean;
  current: boolean;
  remote: boolean;
}

export interface CreatedTokenView extends TokenSummary {
  token: string;
  items_wrapped: number;
  sensitive: string[];
  sensitive_covered?: boolean;
}

export interface InitView {
  words: string[];
  fingerprint: string;
}

const hostOf = (target: string): string => target.replace(/^ssh:\/\//, '').trim();

/**
 * Toutes les opérations de la TUI passent par cette couche : démon de session
 * en local, SSH en distant. La VMK ne rentre jamais dans le processus de la TUI.
 */
export class TuiClient {
  readonly home: string;
  private password: string | null;
  /**
   * Contexte distant : le mot de passe n'est gardé en mémoire que tant que la
   * TUI sert. Après HUSH_AUTO_LOCK secondes d'inactivité, il est oublié,
   * comme le démon local oublie la VMK.
   */
  private autoLockSeconds: number;
  private lastActivity = Date.now();
  /**
   * Jeton de session du démon local : gardé en mémoire, jamais écrit. La TUI
   * n'hérite pas de HUSH_SESSION : elle approuve et crée des jetons, ce qui
   * demande une session ouverte ici avec le mot de passe.
   */
  private session: string | null = null;
  config: Config;
  contextName: string;
  remoteEntry: ContextEntry | null;

  constructor(home: string, context?: string) {
    this.home = home;
    this.config = loadConfig(home);
    this.contextName = this.resolveContext(context ?? this.config.default);
    this.remoteEntry = this.entry(this.contextName);
    this.password = envVar('PASSWORD') ?? null;
    const fromEnv = envVar('AUTO_LOCK');
    this.autoLockSeconds =
      fromEnv !== undefined && fromEnv.trim() !== '' ? parseAutoLock(fromEnv) : this.config.preferences.autoLockSeconds;
  }

  /**
   * Applique le délai au démon local à chaud (session requise) et le persiste.
   * Pour un contexte distant, c'est le délai local du mot de passe gardé par la
   * TUI : la préférence suffit, le démon distant n'est pas concerné.
   */
  async setAutoLock(seconds: number): Promise<void> {
    if (this.remoteEntry) {
      const preferences = loadConfig(this.home).preferences;
      savePreferences(this.home, { ...preferences, autoLockSeconds: seconds });
      this.autoLockSeconds = seconds;
      this.lastActivity = Date.now();
      return;
    }

    const status = await call<StatusPayload>(this.home, {
      op: 'auto-lock',
      seconds,
      ...(this.session ? { session: this.session } : {}),
    });
    this.autoLockSeconds = status.auto_lock_seconds;
    this.lastActivity = Date.now();
  }

  private resolveContext(name: string): string {
    return name === 'local' || this.config.vaults[name] ? name : 'local';
  }

  private entry(name: string): ContextEntry | null {
    return name === 'local' ? null : (this.config.vaults[name] ?? null);
  }

  private reloadConfig(): void {
    this.config = loadConfig(this.home);
    this.contextName = this.resolveContext(this.contextName);
    this.remoteEntry = this.entry(this.contextName);
  }

  get isRemote(): boolean {
    return this.remoteEntry !== null;
  }

  get hasLocalVault(): boolean {
    return existsSync(vaultPath(this.home));
  }

  get credential(): string | null {
    return this.password;
  }

  contexts(): ContextView[] {
    const config = loadConfig(this.home);
    const rows: ContextView[] = [
      {
        name: 'local',
        target: 'local',
        fingerprint: existsSync(vaultPath(this.home)) ? t('ce poste') : '—',
        default: config.default === 'local',
        current: this.contextName === 'local',
        remote: false,
      },
    ];

    for (const entry of Object.values(config.vaults)) {
      rows.push({
        name: entry.name,
        target: entry.target,
        fingerprint: entry.fingerprint,
        default: config.default === entry.name,
        current: this.contextName === entry.name,
        remote: true,
      });
    }

    return rows;
  }

  /**
   * Passe à ce coffre. Sans `persist`, le choix ne vaut que pour cette session :
   * le coffre par défaut, celui que prennent `hush get`, `hush exec` et le MCP,
   * ne change que par « hush use ».
   */
  useContext(name: string, persist = true): void {
    if (persist) setDefault(this.home, name);
    this.contextName = name;
    this.password = null;
    this.reloadConfig();
  }

  /** Un geste de l'utilisateur dont la requête, seule, passerait pour une relecture automatique. */
  touch(): void {
    this.expireRemotePassword();
    this.lastActivity = Date.now();
  }

  /** Oublie le mot de passe distant si l'inactivité a dépassé le délai. */
  private expireRemotePassword(): void {
    if (this.password === null || this.autoLockSeconds <= 0) return;
    if ((Date.now() - this.lastActivity) / 1000 >= this.autoLockSeconds) this.password = null;
  }

  async status(): Promise<StatusPayload | null> {
    if (this.remoteEntry) {
      this.expireRemotePassword();
      const remote = await this.rpc<StatusPayload>({ op: 'status' });
      const unlocked = this.password !== null;
      const remaining = this.autoLockSeconds - (Date.now() - this.lastActivity) / 1000;
      return {
        ...remote,
        running: true,
        unlocked,
        auto_lock_seconds: this.autoLockSeconds,
        expires_in_seconds: unlocked && this.autoLockSeconds > 0 ? Math.max(0, Math.ceil(remaining)) : null,
      };
    }

    const status = await tryCall<StatusPayload>(this.home, {
      op: 'status',
      ...(this.session ? { session: this.session } : {}),
    });
    // Déverrouillé, pour la TUI, veut dire : elle détient une session valide.
    return status ? { ...status, unlocked: status.unlocked && status.session_valid === true } : null;
  }

  async unlock(password: string): Promise<StatusPayload> {
    if (this.remoteEntry) {
      this.password = password;
      this.lastActivity = Date.now();
      try {
        await this.rpc<ItemSummary[]>({ op: 'list', tag: null, trash: false });
        return (await this.status())!;
      } catch (error) {
        this.password = null;
        throw error;
      }
    }

    await ensureBroker(this.home);
    const status = await call<StatusPayload>(this.home, { op: 'unlock', password, grant: true });
    this.session = status.session ?? null;
    return { ...status, session: undefined };
  }

  async lock(): Promise<void> {
    if (this.remoteEntry) {
      this.password = null;
      return;
    }

    this.session = null;
    // Un démon muet lève : l'interface doit alors rester « déverrouillée ».
    await callIfRunning<StatusPayload>(this.home, { op: 'lock' });
    await tryCall(this.home, { op: 'shutdown' });
  }

  async initLocal(password: string): Promise<InitView> {
    const path = vaultPath(this.home);
    const db = openDb(path, { create: true });

    let result: { recoveryWords: string[]; vaultId: string };
    try {
      result = await initVault(db, path, password);
    } finally {
      db.close();
    }

    setDefault(this.home, 'local');
    this.contextName = 'local';
    this.remoteEntry = null;
    this.reloadConfig();

    await ensureBroker(this.home);
    const status = await call<StatusPayload>(this.home, { op: 'unlock', password, grant: true });
    this.session = status.session ?? null;

    return { words: result.recoveryWords, fingerprint: fingerprint(result.vaultId) };
  }

  /** Enveloppe de la VMK : uniquement sur la machine qui détient le coffre. */
  private async withLocalVault<T>(fn: (db: ReturnType<typeof openDb>, path: string) => Promise<T>): Promise<T> {
    if (this.isRemote) {
      throw new HushError(t('cette action se lance sur la machine du coffre, pas à travers SSH'));
    }
    if (!this.hasLocalVault) throw new HushError(t('aucun coffre local'));
    const path = vaultPath(this.home);
    const db = openDb(path);
    try {
      return await fn(db, path);
    } finally {
      db.close();
    }
  }

  /** Les mots de la nouvelle clé de secours si le coffre était provisoire, sinon null. */
  async changePassword(current: string, next: string): Promise<string[] | null> {
    if (next === current) throw new HushError(t('le nouveau mot de passe est identique à l’actuel'));
    const words = await this.withLocalVault(async (db, path) => {
      const ctx = await unlockVault(db, path, current);
      try {
        return await setOwnerPassword(ctx, next);
      } finally {
        ctx.vmk.fill(0);
      }
    });
    // Coffre provisoire : la clé maîtresse a changé, le démon doit rouvrir avec
    // la nouvelle. Un échec ici ne doit pas faire perdre les mots à afficher.
    if (words && this.session) await this.unlock(next).catch(() => {});
    return words;
  }

  /** Coffre local installé par un agent, dont le propriétaire n'a pas encore choisi le mot de passe. */
  isProvisional(): boolean {
    if (this.isRemote || !this.hasLocalVault) return false;
    const db = openDb(vaultPath(this.home));
    try {
      return isProvisional(db);
    } catch {
      return false;
    } finally {
      db.close();
    }
  }

  async recover(phrase: string, next: string, replaceKey: boolean): Promise<string[] | null> {
    const words = normalizeMnemonic(phrase);
    if (words.length !== 24) {
      throw new HushError(t('la clé de secours compte 24 mots ({length} saisis)', { length: words.length }));
    }
    const entropy = mnemonicToEntropy(words);
    try {
      return await this.withLocalVault(async (db, path) => {
        const ctx = await unlockWithRecovery(db, path, entropy);
        try {
          const words = await setOwnerPassword(ctx, next);
          return words ?? (replaceKey ? rotateRecoveryKey(ctx) : null);
        } finally {
          ctx.vmk.fill(0);
        }
      });
    } finally {
      entropy.fill(0);
    }
  }

  async rotateRecovery(password: string): Promise<string[]> {
    return this.withLocalVault(async (db, path) => {
      const ctx = await unlockVault(db, path, password);
      try {
        return rotateRecoveryKey(ctx);
      } finally {
        ctx.vmk.fill(0);
      }
    });
  }

  async doctor(password: string, reseal = false): Promise<DoctorReport> {
    return this.withLocalVault(async (db, path) => {
      const ctx = await unlockVault(db, path, password);
      try {
        return inspectVault(ctx, reseal);
      } finally {
        ctx.vmk.fill(0);
      }
    });
  }

  async list(trash: boolean): Promise<ItemSummary[]> {
    if (this.remoteEntry) {
      return this.rpc<ItemSummary[]>({ op: 'list', tag: null, trash });
    }
    return this.local<ItemSummary[]>({ op: 'list', tag: null, trash });
  }

  async get(name: string): Promise<ItemFull> {
    if (this.remoteEntry) return this.rpc<ItemFull>({ op: 'get', name });
    return this.local<ItemFull>({ op: 'get', name });
  }

  async add(options: AddOptions): Promise<ItemSummary> {
    if (this.remoteEntry) return this.rpc<ItemSummary>({ op: 'add', options });
    return this.local<ItemSummary>({ op: 'add', options });
  }

  async edit(name: string, patch: EditPatch): Promise<ItemSummary> {
    if (this.remoteEntry) return this.rpc<ItemSummary>({ op: 'edit', name, patch });
    return this.local<ItemSummary>({ op: 'edit', name, patch });
  }

  async remove(name: string): Promise<ItemSummary> {
    if (this.remoteEntry) return this.rpc<ItemSummary>({ op: 'rm', name });
    return this.local<ItemSummary>({ op: 'rm', name });
  }

  async restore(name: string): Promise<ItemSummary> {
    if (this.remoteEntry) return this.rpc<ItemSummary>({ op: 'restore', name });
    return this.local<ItemSummary>({ op: 'restore', name });
  }

  async purge(name: string): Promise<ItemSummary> {
    if (this.remoteEntry) return this.rpc<ItemSummary>({ op: 'purge', name });
    return this.local<ItemSummary>({ op: 'purge', name });
  }

  async history(name: string): Promise<{ item: ItemSummary; versions: VersionInfo[] }> {
    if (this.remoteEntry) {
      return this.rpc<{ item: ItemSummary; versions: VersionInfo[] }>({ op: 'history', name });
    }
    return this.local<{ item: ItemSummary; versions: VersionInfo[] }>({ op: 'history', name });
  }

  async rollback(name: string, version: number): Promise<ItemSummary> {
    if (this.remoteEntry) return this.rpc<ItemSummary>({ op: 'rollback', name, version });
    return this.local<ItemSummary>({ op: 'rollback', name, version });
  }

  async tokens(): Promise<TokenSummary[]> {
    if (this.remoteEntry) return this.rpc<TokenSummary[]>({ op: 'token.list' });
    return this.local<TokenSummary[]>({ op: 'token.list' });
  }

  async createToken(options: CreateTokenOptions): Promise<CreatedTokenView> {
    if (this.remoteEntry) {
      return this.rpc<CreatedTokenView>({ op: 'token.create', options });
    }
    return this.local<CreatedTokenView>({ op: 'token.create', options });
  }

  async revokeToken(id: string): Promise<void> {
    if (this.remoteEntry) {
      await this.rpc({ op: 'token.revoke', id });
      return;
    }
    await this.local({ op: 'token.revoke', id });
  }

  /** Efface les jetons morts (révoqués, expirés, épuisés). */
  async purgeTokens(): Promise<{ removed: number; names: string[] }> {
    if (this.remoteEntry) return this.rpc<{ removed: number; names: string[] }>({ op: 'token.purge' });
    return this.local<{ removed: number; names: string[] }>({ op: 'token.purge' });
  }

  /** Une seule opération, atomique côté coffre. */
  async rotateToken(token: TokenSummary): Promise<CreatedTokenView> {
    if (this.remoteEntry) return this.rpc<CreatedTokenView>({ op: 'token.rotate', id: token.id });
    return this.local<CreatedTokenView>({ op: 'token.rotate', id: token.id });
  }

  /** Journal d'audit (consulter le journal est lui-même consigné). */
  async audit(filter: AuditFilter): Promise<AuditReport> {
    if (this.remoteEntry) return this.rpc<AuditReport>({ op: 'audit', filter });
    return this.local<AuditReport>({ op: 'audit', filter });
  }

  async requests(pendingOnly: boolean): Promise<AccessRequest[]> {
    if (this.remoteEntry) return this.rpc<AccessRequest[]>({ op: 'requests', pendingOnly });
    return this.local<AccessRequest[]>({ op: 'requests', pendingOnly });
  }

  /**
   * `allowSensitive` n'est vrai que si la modale a réellement montré la liste
   * complète des secrets sensibles. À défaut, le serveur refuse : une touche
   * tapée sur un écran qui n'a rien pu afficher n'accorde rien.
   */
  async approve(
    id: string,
    digest: string,
    ttlSeconds: number,
    uses: number | null,
    allowSensitive = false,
  ): Promise<AccessRequest> {
    const op = { op: 'approve' as const, id, digest, ttlSeconds, uses, allowSensitive };
    return this.remoteEntry ? this.rpc<AccessRequest>(op) : this.local<AccessRequest>(op);
  }

  async deny(id: string): Promise<AccessRequest> {
    const op = { op: 'deny' as const, id };
    return this.remoteEntry ? this.rpc<AccessRequest>(op) : this.local<AccessRequest>(op);
  }

  private admin<T>(op: AdminDataOp): Promise<T> {
    return this.remoteEntry ? this.rpc<T>(op) : this.local<T>(op);
  }

  proposals(): Promise<Proposal[]> {
    return fetchProposals((op) => this.admin(op), { pendingOnly: true });
  }

  async revealProposal(id: string): Promise<string> {
    return (await this.admin<{ value: string }>({ op: 'proposal.reveal', id })).value;
  }

  async acceptProposal(id: string, digest: string): Promise<void> {
    await this.admin({ op: 'proposal.accept', id, digest });
  }

  async rejectProposal(id: string): Promise<void> {
    await this.admin({ op: 'proposal.reject', id });
  }

  async clients(): Promise<ClientInfo[]> {
    if (this.remoteEntry) return this.rpc<ClientInfo[]>({ op: 'clients' });
    return this.local<ClientInfo[]>({ op: 'clients' });
  }

  async unpair(id: string): Promise<void> {
    if (this.remoteEntry) {
      await this.rpc({ op: 'unpair', id });
      return;
    }
    await this.local({ op: 'unpair', id });
  }

  async invite(): Promise<InvitePayload> {
    if (this.remoteEntry) return this.rpc<InvitePayload>({ op: 'invite' });
    return this.local<InvitePayload>({ op: 'invite' });
  }

  async probe(host: string): Promise<FingerprintPayload> {
    const reply = await rpcTo(host, { op: 'fingerprint' });
    if (!reply.ok) throw new HushError(reply.error, reply.code);
    return reply.data as FingerprintPayload;
  }

  async pair(host: string, rawName: string, code: string, fp: string): Promise<void> {
    // Avant l'envoi : un nom refusé ne doit pas consommer le code.
    const name = newContextName(rawName);
    const clientId = crypto.randomUUID();
    const label = hostname();

    const reply = await rpcTo(host, { op: 'pair', code, client_id: clientId, label });
    if (!reply.ok) throw new HushError(reply.error, reply.code);

    const entry: ContextEntry = {
      name,
      target: `ssh://${host}`,
      clientId,
      label,
      fingerprint: fp,
    };
    upsertContext(this.home, entry, true);
    this.contextName = name;
    this.password = null;
    this.reloadConfig();
  }

  /** Renomme un coffre distant ; le contexte courant suit s'il est concerné. */
  renameContext(from: string, to: string): string {
    const name = renameContext(this.home, from, to);
    if (this.contextName === from) this.contextName = name;
    this.reloadConfig();
    return name;
  }

  disconnect(name: string): void {
    if (!removeContext(this.home, name)) {
      throw new HushError(t('contexte inconnu : {name}', { name }));
    }
    if (this.contextName === name) this.contextName = 'local';
    this.password = null;
    this.reloadConfig();
  }

  private local<T = unknown>(op: Request): Promise<T> {
    return call<T>(this.home, { ...op, ...(this.session ? { session: this.session } : {}) });
  }

  private async rpc<T>(op: object): Promise<T> {
    const entry = this.remoteEntry;
    if (!entry) throw new HushError(t('aucun contexte distant'));

    // status, les demandes et les propositions ne comptent pas comme activité :
    // la TUI les interroge toute seule. Ouvertes à la main, voir touch().
    const name = (op as { op?: string }).op;
    if (name !== 'status') {
      // Expiré : la requête part sans mot de passe, le serveur répond
      // « mot de passe requis » et la TUI rouvre la modale de déverrouillage.
      this.expireRemotePassword();
      if (name !== 'requests' && name !== 'proposals') this.lastActivity = Date.now();
    }

    const reply = await rpcTo(hostOf(entry.target), {
      ...op,
      client_id: entry.clientId,
      ...(this.password ? { password: this.password } : {}),
    });

    if (!reply.ok) throw new HushError(reply.error, reply.code);
    return reply.data as T;
  }
}
