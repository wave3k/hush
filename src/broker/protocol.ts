// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ItemFull, ItemSummary, DataOp } from '../ops.ts';
import type { VersionInfo } from '../vault.ts';
import type { CreateTokenOptions } from '../tokens.ts';
import type { AuditFilter } from '../audit.ts';
import type { ErrorReason } from '../errors.ts';

export type { ItemFull, ItemSummary };

/** Opérations d'administration, distinctes des opérations sur les secrets. */
export type AdminOp =
  | { op: 'ping' }
  | { op: 'status' }
  | { op: 'fingerprint' }
  | { op: 'unlock'; password: string; grant?: boolean }
  | { op: 'lock' }
  | { op: 'shutdown' }
  | { op: 'auto-lock'; seconds: number }
  | { op: 'invite' }
  | { op: 'pair'; code: string; client_id: string; label: string }
  | { op: 'clients' }
  | { op: 'unpair'; id: string }
  | { op: 'token.create'; options: CreateTokenOptions }
  | { op: 'token.list' }
  | { op: 'token.revoke'; id: string }
  | { op: 'token.rotate'; id: string }
  | { op: 'token.purge' }
  | { op: 'audit'; filter?: AuditFilter }
  | { op: 'backup'; dest: string }
  | { op: 'audit.retention'; keepDays: number }
  | { op: 'audit.export'; keepDays: number; dest: string; force?: boolean }
  | { op: 'audit.prune'; keepDays: number; archive: string; dryRun?: boolean }
  | { op: 'requests'; pendingOnly?: boolean }
  | { op: 'approve'; id: string; digest: string; ttlSeconds?: number | null; uses?: number | null; allowSensitive?: boolean }
  | { op: 'deny'; id: string }
  | { op: 'proposals'; pendingOnly?: boolean }
  | { op: 'proposal.reveal'; id: string }
  | { op: 'proposal.accept'; id: string; digest: string }
  | { op: 'proposal.reject'; id: string };

export type Op = AdminOp | DataOp;

/**
 * Requête envoyée au démon : l'opération, plus le jeton de session pour tout ce
 * qui touche aux secrets. Sans jeton valide, le démon refuse (default deny).
 */
export type Request = Op & { session?: string; password?: string };

/**
 * Ce qui fabrique un accès, révèle une proposition ou touche au journal. Une session s'hérite par l'environnement : un agent
 * lancé depuis un shell déverrouillé la détient. Elle ne suffit donc pas ici ;
 * seule une session ouverte avec `grant` (la TUI, qui ne l'exporte jamais) en est
 * dispensée de redonner le mot de passe.
 */
export const GRANT_OPS = new Set([
  'approve',
  'token.create',
  'token.rotate',
  'proposal.accept',
  'proposal.reveal',
  'audit.export',
  'audit.prune',
  'auto-lock',
]);

/** Opérations que le démon sert sans jeton de session. */
export const SESSIONLESS_OPS = new Set(['ping', 'status', 'fingerprint', 'unlock', 'lock', 'shutdown']);

export const SESSION_PREFIX = 'hushs_';
export const SESSION_ENV = 'HUSH_SESSION';

export interface StatusPayload {
  running: boolean;
  unlocked: boolean;
  vault: string;
  auto_lock_seconds: number;
  expires_in_seconds: number | null;
  items: number | null;
  /** Demandes d'accès en attente ; réservé, comme `items`, aux détenteurs d'une session. */
  pending_requests?: number | null;
  /** Le jeton de session présenté est-il valide ? null si aucun n'a été présenté. */
  session_valid?: boolean | null;
  /** Renvoyé une seule fois, par « unlock ». */
  session?: string;
}

export interface ClientInfo {
  id: string;
  label: string;
  fingerprint: string | null;
  paired_at: number;
  last_seen_at: number | null;
}

export interface FingerprintPayload {
  fingerprint: string;
}

export interface InvitePayload {
  words: string[];
  expires_at: number;
}

export type HistoryPayload = { item: ItemSummary; versions: VersionInfo[] };

export type Reply<T = unknown> = { ok: true; data: T } | { ok: false; error: string; code: number; reason?: ErrorReason };

/** Enveloppe envoyée par un client distant au-dessus de SSH (à plat). */
export type RpcRequest = Op extends infer T
  ? T & { client_id?: string; password?: string; token?: string }
  : never;
