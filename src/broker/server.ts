// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from '../i18n.ts';
import { envVar } from '../env.ts';
import { createServer } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { loadConfig, parseAutoLock, savePreferences } from '../config.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, statSync, unlinkSync } from 'node:fs';
import { countItems, openDb, readMeta } from '../db.ts';
import { ensureHome, vaultPath } from '../paths.ts';
import { AuthError, HushError } from '../errors.ts';
import { unlockVault, vaultKeyId, type VaultContext } from '../vault.ts';
import { verifyIntegrity } from '../integrity.ts';
import { executeAdminOp, executeOp, isAdminDataOp, isDataOp } from '../ops.ts';
import { fingerprint } from '../pairing.ts';
import { maintainKeys } from '../tokens.ts';
import { countProposals } from '../proposals.ts';
import { countPending } from '../requests.ts';
import { appendAudit, auditQuietly, type AuditActor } from '../audit.ts';
import { socketAlive, socketPath } from './client.ts';
import {
  SESSION_PREFIX,
  SESSIONLESS_OPS,
  type Op,
  type Reply,
  type Request,
  type StatusPayload,
  GRANT_OPS,
} from './protocol.ts';

/**
 * Démon de session : seul détenteur de la VMK pendant qu'elle est déverrouillée.
 * La clé ne quitte jamais ce processus — elle n'est ni écrite sur disque, ni
 * envoyée au client. Le client demande des opérations, pas la clé.
 */
/** Une requête tient largement là-dedans, même avec une clé SSH en valeur. */
const MAX_REQUEST_CHARS = 4 * 1024 * 1024;
/** Déverrouillages en file au plus ; au-delà, refus immédiat. */
const MAX_WAITING_UNLOCKS = 8;

export async function startBroker(home: string): Promise<void> {
  const path = socketPath(home);
  const dbPath = vaultPath(home);

  ensureHome(home);

  // Un démon vivant mais occupé (Argon2id bloque son fil) répond lentement : on
  // ne le remplace pas, sinon il garderait la VMK sans plus être joignable.
  if (existsSync(path) && (await socketAlive(path))) {
    throw new HushError(t('un démon de session tourne déjà sur ce coffre'));
  }
  // Un socket orphelin d'un démon mort bloquerait le démarrage.
  if (existsSync(path)) {
    try {
      unlinkSync(path);
    } catch {
      /* ignore */
    }
  }

  let autoLockSeconds = parseAutoLock(envVar('AUTO_LOCK'));

  let ctx: VaultContext | null = null;
  /** Génération de la VMK détenue : elle change quand le coffre en prend une autre. */
  let keyId = '';
  let lastActivity = Date.now();

  /**
   * Jetons de session : seul le hash est gardé. Un jeton est remis à qui a donné
   * le mot de passe ; tout autre processus du même compte (un agent, par
   * exemple) n'en a pas et se voit refuser l'accès, même coffre déverrouillé.
   */
  /** Valeur : la session peut fabriquer des accès sans redonner le mot de passe. */
  const sessions = new Map<string, boolean>();
  const hashSession = (token: string): string => createHash('sha256').update(token).digest('hex');

  const issueSession = (grant: boolean): string => {
    const token = `${SESSION_PREFIX}${randomBytes(32).toString('base64url')}`;
    sessions.set(hashSession(token), grant);
    return token;
  };

  /** Empreinte courte d'une session, pour le journal : jamais le jeton lui-même. */
  const sessionActor = (token: string): AuditActor => ({ kind: 'session', id: hashSession(token).slice(0, 8) });

  const sessionValid = (token: string | undefined): boolean => {
    if (!token || !ctx) return false;
    const candidate = Buffer.from(hashSession(token), 'hex');
    for (const known of sessions.keys()) {
      if (timingSafeEqual(candidate, Buffer.from(known, 'hex'))) return true;
    }
    return false;
  };

  const wipe = (reason?: string): void => {
    sessions.clear();
    if (!ctx) return;
    if (reason) auditQuietly(ctx.db, { actor: { kind: 'local' }, action: 'lock', outcome: 'ok', detail: reason }, ctx);
    try {
      ctx.vmk.fill(0);
      ctx.db.close();
    } catch {
      /* ignore */
    }
    ctx = null;
  };

  const touch = (): VaultContext => {
    if (!ctx) {
      throw new AuthError(t('coffre verrouillé — lance « hush unlock »'));
    }
    lastActivity = Date.now();
    return ctx;
  };

  const status = (session?: string): StatusPayload => {
    const unlocked = ctx !== null;
    const elapsed = (Date.now() - lastActivity) / 1000;
    const valid = session === undefined ? null : sessionValid(session);
    return {
      running: true,
      unlocked,
      vault: dbPath,
      auto_lock_seconds: autoLockSeconds,
      // null : pas d'échéance (verrouillé, ou auto-lock désactivé).
      expires_in_seconds:
        unlocked && autoLockSeconds > 0 ? Math.max(0, Math.ceil(autoLockSeconds - elapsed)) : null,
      // Même le nombre d'items est réservé au détenteur d'une session.
      items: ctx && valid ? countItems(ctx.db) : null,
      pending_requests: ctx && valid ? countPending(ctx.db) + countProposals(ctx.db) : null,
      session_valid: valid,
    };
  };

  /** Un mot de passe est en cours de vérification : l'échéance attend le résultat. */
  let proving = false;
  const lockIfIdle = (): void => {
    if (!ctx || proving || autoLockSeconds === 0) return;
    if ((Date.now() - lastActivity) / 1000 >= autoLockSeconds) {
      wipe(t("auto-lock après {autoLockSeconds} s d'inactivité", { autoLockSeconds }));
    }
  };

  let shutdown = (): void => {};
  let unlockQueue: Promise<void> = Promise.resolve();
  let waitingUnlocks = 0;

  /**
   * Un mot de passe à la fois : deux unlock simultanés ouvraient deux VMK, et la
   * première n'était jamais effacée. File bornée : chaque essai coûte ~64 Mio et
   * ~0,3 s d'Argon2id. La limitation des tentatives vit dans unlockVault
   * (persistée par coffre) et survit au redémarrage.
   */
  async function inPasswordQueue<T>(task: () => Promise<T>): Promise<T> {
    if (waitingUnlocks >= MAX_WAITING_UNLOCKS) {
      throw new HushError(t('trop de déverrouillages en attente — réessaie dans un instant'));
    }
    waitingUnlocks += 1;
    const previous = unlockQueue;
    let release!: () => void;
    unlockQueue = new Promise<void>((resolve) => (release = resolve));
    await previous;
    try {
      return await task();
    } finally {
      waitingUnlocks -= 1;
      release();
    }
  }

  /** Session héritable : fabriquer un accès redemande le mot de passe maître. */
  async function proveOwner(session: string, password: string | undefined, action: string): Promise<void> {
    const actor = sessionActor(session);
    if (!password) {
      auditQuietly(ctx!.db, { actor, action, outcome: 'denied', detail: t('mot de passe maître non fourni') }, ctx!);
      throw new AuthError(t('depuis une session de shell, cette action demande le mot de passe maître'));
    }
    await inPasswordQueue(async () => {
      if (!ctx) throw new AuthError(t('coffre verrouillé — lance « hush unlock »'));
      // Seul un mot de passe juste compte comme une activité. Faux, l'échéance
      // est appliquée tout de suite : des essais à la chaîne ne la repoussent pas.
      proving = true;
      try {
        const check = await unlockVault(ctx.db, dbPath, password, actor, undefined, ctx.vmk);
        check.vmk.fill(0);
        lastActivity = Date.now();
      } finally {
        proving = false;
        lockIfIdle();
      }
    });
    // Verrouillé pendant la vérification : la session ne vaut plus rien.
    if (!sessionValid(session)) throw new AuthError(t('session expirée ou invalide — relance `eval "$(hush unlock)"`'));
  }

  async function unlockOnce(password: string, grant: boolean): Promise<Reply> {
    // Déjà déverrouillé : le mot de passe est quand même vérifié, sinon
    // n'importe qui obtiendrait une session en appelant « unlock ».
    if (ctx) {
      const check = await unlockVault(ctx.db, dbPath, password, undefined, undefined, ctx.vmk);
      check.vmk.fill(0);
    } else {
      const db = openDb(dbPath);
      let opened: VaultContext;
      try {
        opened = await unlockVault(db, dbPath, password);
      } catch (error) {
        db.close();
        throw error;
      }
      ctx = opened;
      keyId = vaultKeyId(db);
      // Coffre modifié hors de Hush : on refuse de l'ouvrir en session.
      // Rotations notées pendant que le coffre était fermé (jetons expirés
      // ou épuisés côté agent) et mise à niveau des items hérités.
      try {
        verifyIntegrity(ctx);
        maintainKeys(ctx);
      } catch (error) {
        wipe();
        throw error;
      }
    }
    lastActivity = Date.now();
    const token = issueSession(grant);
    appendAudit(ctx.db, { actor: sessionActor(token), action: 'unlock', outcome: 'ok', detail: t('session ouverte') }, ctx);
    return { ok: true, data: { ...status(token), session: token } };
  }

  async function handle(request: Request): Promise<Reply> {
    try {
      // Le mot de passe ne suit pas l'opération : jamais transmis ni journalisé.
      const { session, password, ...rest } = request;
      const op = rest as Op;
      // Clé maîtresse renouvelée par un autre processus : celle-ci ne vaut plus rien.
      if (ctx && vaultKeyId(ctx.db) !== keyId) wipe(t('clé maîtresse renouvelée'));

      if (!SESSIONLESS_OPS.has(op.op)) {
        if (!ctx) throw new AuthError(t('coffre verrouillé — lance `eval "$(hush unlock)"`'));
        if (!sessionValid(session)) {
          // Un processus du même compte qui tente sa chance sans session.
          auditQuietly(ctx.db, {
            actor: session ? sessionActor(session) : { kind: 'local' },
            action: op.op,
            item: 'name' in op && typeof op.name === 'string' ? { name: op.name } : null,
            outcome: 'denied',
            detail: session ? t('session expirée ou invalide') : t('aucune session'),
          });
          throw new AuthError(
            session
              ? t('session expirée ou invalide — relance `eval "$(hush unlock)"`')
              : t('session requise — refus par défaut (lance `eval "$(hush unlock)"`, ou utilise un jeton d\'agent)'),
          );
        }
      }

      switch (op.op) {
        case 'ping':
          return { ok: true, data: { pong: true } };

        case 'status':
          return { ok: true, data: status(session) };

        case 'fingerprint': {
          const db = openDb(dbPath);
          try {
            const meta = readMeta(db);
            return {
              ok: true,
              // Seulement l'empreinte : ni l'identifiant du coffre ni son chemin.
              data: { fingerprint: fingerprint(meta.vaultId) },
            };
          } finally {
            db.close();
          }
        }

        case 'unlock':
          return await inPasswordQueue(() => unlockOnce(password ?? '', op.grant === true));

        case 'lock':
          wipe(t('verrouillage demandé'));
          return { ok: true, data: status() };

        case 'shutdown':
          wipe(t('arrêt du démon'));
          return { ok: true, data: { stopping: true } };

        case 'auto-lock': {
          const seconds = Math.floor(Number(op.seconds));
          if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86_400) {
            throw new HushError(t('délai auto-lock invalide'));
          }
          if (!sessions.get(hashSession(session!))) await proveOwner(session!, password, op.op);
          // Persisté avant de changer la valeur en mémoire : un redémarrage du
          // démon retrouve le même délai, même si le client ne le réapplique pas.
          const preferences = loadConfig(home).preferences;
          savePreferences(home, { ...preferences, autoLockSeconds: seconds });
          autoLockSeconds = seconds;
          lastActivity = Date.now();
          if (ctx) {
            appendAudit(
              ctx.db,
              {
                actor: sessionActor(session!),
                action: 'auto-lock',
                outcome: 'ok',
                detail: `${seconds} s`,
              },
              ctx,
            );
          }
          return { ok: true, data: status(session) };
        }

        default: {
          const actor = sessionActor(session!);
          if (GRANT_OPS.has(op.op) && !sessions.get(hashSession(session!))) await proveOwner(session!, password, op.op);
          // Les TUI relisent les demandes toutes seules, et n'importe quel agent
          // peut en déposer : cette lecture ne repousse pas l'auto-lock.
          if (isAdminDataOp(op)) {
            return { ok: true, data: await executeAdminOp(op.op === 'requests' || op.op === 'proposals' ? ctx! : touch(), op, actor) };
          }
          if (isDataOp(op)) return { ok: true, data: await executeOp(touch(), op, actor) };
          throw new HushError(t('opération inconnue'));
        }
      }
    } catch (error) {
      if (error instanceof HushError) {
        return { ok: false, error: error.message, code: error.code };
      }
      return { ok: false, error: error instanceof Error ? error.message : String(error), code: 1 };
    }
  }

  const server = createServer((socket) => {
    // Une requête par connexion, une seule fois. Le décodeur garde un caractère
    // UTF-8 coupé entre deux paquets ; la taille est bornée.
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let taken = false;
    const refuse = (error: string) =>
      socket.end(`${JSON.stringify({ ok: false, error, code: 1 })}\n`);

    socket.on('data', (chunk) => {
      if (taken) return;
      buffer += decoder.write(chunk);
      if (buffer.length > MAX_REQUEST_CHARS) {
        taken = true;
        refuse(t('requête trop grande'));
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      taken = true;

      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.slice(0, newline));
      } catch {
        refuse(t('requête invalide'));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof (parsed as { op?: unknown }).op !== 'string') {
        refuse(t('requête invalide'));
        return;
      }
      const op = parsed as Request;

      handle(op)
        .then((reply) => {
          socket.end(`${JSON.stringify(reply)}\n`);
          if (op.op === 'shutdown') setTimeout(shutdown, 20);
        })
        .catch(() => socket.destroy());
    });

    socket.on('error', () => {
      /* client parti : rien à faire */
    });
  });

  shutdown = () => {
    wipe();
    try {
      server.close();
    } catch {
      /* ignore */
    }
    removeOwnSocket();
    process.exit(0);
  };

  // Le socket naît en 0600 : pas de fenêtre entre sa création et le chmod.
  const previousUmask = process.umask(0o077);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => resolve());
    });
  } finally {
    process.umask(previousUmask);
  }
  // À l'arrêt, on ne supprime que notre socket, pas celui d'un démon plus récent.
  // Windows refuse de lire les attributs d'un fichier socket (EACCES) : sans
  // identité à comparer, on supprime sans condition. C'est sans risque ici, car
  // le démarrage refuse de remplacer un démon vivant.
  const inodeOf = (): number | null => {
    try {
      return statSync(path).ino;
    } catch {
      return null;
    }
  };
  const ownInode = inodeOf();
  const removeOwnSocket = (): void => {
    try {
      if (ownInode === null || inodeOf() === ownInode) unlinkSync(path);
    } catch {
      /* déjà parti */
    }
  };

  try {
    chmodSync(path, 0o600);
  } catch {
    /* systèmes sans chmod utile (Windows) */
  }

  const timer = setInterval(lockIfIdle, 1000);
  timer.unref?.();

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', () => {
    wipe();
    removeOwnSocket();
  });
}
