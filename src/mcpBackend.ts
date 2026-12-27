// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Database } from 'bun:sqlite';
import type { KeyObject } from 'node:crypto';
import { existsSync } from 'node:fs';
import { t } from './i18n.ts';
import type { ContextEntry } from './config.ts';
import { openDb } from './db.ts';
import { HushError } from './errors.ts';
import { nameKey } from './limits.ts';
import type { ItemFull, ItemSummary } from './ops.ts';
import { vaultPath } from './paths.ts';
import { rpcRaw } from './remote.ts';
import { createRequest, openGrant, pollRequest, type RequestInput, type RequestState, type RequestStatus } from './requests.ts';
import { checkProposal, createProposal, pollProposal, type ProposalInput } from './proposals.ts';
import { authenticateToken, readWithToken, tokenCovers, type TokenInfo } from './tokens.ts';

/**
 * Où le serveur MCP trouve le coffre. En local, la base de cette machine ; à
 * distance, le coffre d'un VPS joint par SSH avec l'appareil appairé. Dans les
 * deux cas, le MCP ne détient jamais la VMK : il ne présente que des jetons.
 * Et la commande de `hush_exec` tourne toujours ici, jamais sur le coffre.
 */
export interface TokenStatus {
  expiresAt: number;
  usesLeft: number | null;
}

export interface McpBackend {
  /** Montré à l'agent dans hush_status. */
  readonly label: string;
  createRequest(body: RequestInput, publicRaw: Uint8Array): Promise<string>;
  pollRequest(id: string, privateKey: KeyObject, publicRaw: Uint8Array): Promise<RequestState>;
  /** Lève si une proposition serait refusée. Rien n'est déposé. */
  checkProposal(input: ProposalInput): Promise<void>;
  createProposal(input: ProposalInput, value: string, publicRaw: Uint8Array): Promise<string>;
  pollProposal(id: string, publicRaw: Uint8Array): Promise<RequestStatus>;
  /** Ce jeton ouvre-t-il ce secret ? Sans rien consommer. */
  canRead(token: string, name: string): Promise<boolean>;
  read(token: string, name: string): Promise<ItemFull>;
  list(token: string): Promise<ItemSummary[]>;
  /** État d'un jeton, ou null s'il ne sert plus. */
  inspect(token: string): Promise<TokenStatus | null>;
  close(): void;
}

export class LocalBackend implements McpBackend {
  private db: Database | null = null;

  constructor(private readonly home: string) {}

  get label(): string {
    return vaultPath(this.home);
  }

  private vault(): Database {
    if (this.db) return this.db;
    const path = vaultPath(this.home);
    if (!existsSync(path)) throw new HushError(t('aucun coffre dans {path} — lance « hush init » sur cette machine', { path }));
    this.db = openDb(path);
    return this.db;
  }

  async createRequest(body: RequestInput, publicRaw: Uint8Array): Promise<string> {
    return createRequest(this.vault(), body, publicRaw);
  }

  async pollRequest(id: string, privateKey: KeyObject, publicRaw: Uint8Array): Promise<RequestState> {
    return pollRequest(this.vault(), id, privateKey, publicRaw);
  }

  async checkProposal(input: ProposalInput): Promise<void> {
    checkProposal(this.vault(), input);
  }

  async createProposal(input: ProposalInput, value: string, publicRaw: Uint8Array): Promise<string> {
    return createProposal(this.vault(), input, value, publicRaw);
  }

  async pollProposal(id: string, publicRaw: Uint8Array): Promise<RequestStatus> {
    return pollProposal(this.vault(), id, publicRaw);
  }

  async canRead(token: string, name: string): Promise<boolean> {
    return tokenCovers(this.vault(), token, name);
  }

  async read(token: string, name: string): Promise<ItemFull> {
    return readWithToken(this.vault(), token, { op: 'get', name }) as ItemFull;
  }

  async list(token: string): Promise<ItemSummary[]> {
    return readWithToken(this.vault(), token, { op: 'list' }) as ItemSummary[];
  }

  async inspect(token: string): Promise<TokenStatus | null> {
    const auth = authenticateToken(this.vault(), token);
    return auth ? { expiresAt: auth.row.expiresAt, usesLeft: auth.row.usesLeft } : null;
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }
}

/** Le coffre d'un VPS, par SSH et l'appareil appairé (« hush connect »). */
export class RemoteBackend implements McpBackend {
  constructor(private readonly entry: ContextEntry) {}

  get label(): string {
    return `${this.entry.name} (${this.entry.target})`;
  }

  async createRequest(body: RequestInput, publicRaw: Uint8Array): Promise<string> {
    const data = await rpcRaw<{ id: string }>(this.entry, {
      op: 'request.create',
      kind: body.kind,
      target: body.target,
      reason: body.reason,
      requester: body.requester,
      tool: body.tool,
      command: body.command,
      pubkey: Buffer.from(publicRaw).toString('base64'),
    });
    return data.id;
  }

  async pollRequest(id: string, privateKey: KeyObject, publicRaw: Uint8Array): Promise<RequestState> {
    const data = await rpcRaw<{ status: RequestStatus; expires_at: number; grant_enc: string | null }>(this.entry, {
      op: 'request.poll',
      id,
      pubkey: Buffer.from(publicRaw).toString('base64'),
    });
    // Le jeton arrive scellé pour notre clé : il ne s'ouvre qu'ici.
    const token = data.grant_enc ? openGrant(privateKey, publicRaw, id, Buffer.from(data.grant_enc, 'base64')) : null;
    return { status: data.status, token, expires_at: data.expires_at };
  }

  async checkProposal(input: ProposalInput): Promise<void> {
    await rpcRaw(this.entry, { op: 'proposal.create', proposal: input, dry: true });
  }

  async createProposal(input: ProposalInput, value: string, publicRaw: Uint8Array): Promise<string> {
    const pubkey = Buffer.from(publicRaw).toString('base64');
    return (await rpcRaw<{ id: string }>(this.entry, { op: 'proposal.create', proposal: input, value, pubkey })).id;
  }

  async pollProposal(id: string, publicRaw: Uint8Array): Promise<RequestStatus> {
    const pubkey = Buffer.from(publicRaw).toString('base64');
    return (await rpcRaw<{ status: RequestStatus }>(this.entry, { op: 'proposal.poll', id, pubkey })).status;
  }

  async canRead(token: string, name: string): Promise<boolean> {
    try {
      const target = nameKey(name);
      return (await this.list(token)).some((item) => nameKey(item.name) === target);
    } catch {
      return false;
    }
  }

  read(token: string, name: string): Promise<ItemFull> {
    return rpcRaw<ItemFull>(this.entry, { op: 'get', name, token });
  }

  list(token: string): Promise<ItemSummary[]> {
    return rpcRaw<ItemSummary[]>(this.entry, { op: 'list', token });
  }

  async inspect(token: string): Promise<TokenStatus | null> {
    try {
      const info = await rpcRaw<TokenInfo>(this.entry, { op: 'whoami', token });
      return { expiresAt: info.expires_at, usesLeft: info.uses_left };
    } catch {
      return null;
    }
  }

  close(): void {}
}
