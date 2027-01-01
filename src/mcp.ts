// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import { StringDecoder } from 'node:string_decoder';
import { envVar } from './env.ts';
import { HushError } from './errors.ts';
import { checkEnvName, defaultEnvName, runCaptured } from './exec.ts';
import type { ItemFull, ItemSummary } from './ops.ts';
import { LocalBackend, type McpBackend } from './mcpBackend.ts';
import {
  describeTarget,
  statusLabel,
  type RequestInput,
  type RequestKind,
  type RequestStatus,
} from './requests.ts';
import { PROPOSAL_VALUE_MAX, type ProposalInput } from './proposals.ts';
import { generateKeyPair } from './sealed.ts';
import { ITEM_TYPES } from './vault.ts';
import { nameKey } from './limits.ts';
import { VERSION } from './version.ts';

/*
 * Serveur MCP (stdio, JSON-RPC 2.0, un message par ligne).
 *
 * Un adaptateur au-dessus des mêmes briques que le CLI : il ne détient jamais la
 * VMK. Deux façons d'accéder à un secret :
 *   - HUSH_TOKEN posé : le jeton d'agent sert directement, dans son périmètre ;
 *   - sinon, une demande d'accès, approuvée par l'humain (TUI ou hush approve),
 *     qui devient un jeton limité, chiffré pour ce seul processus.
 * Rien n'est mis en cache : chaque valeur est relue, chaque lecture journalisée.
 *
 * Coffre distant : le serveur tourne ici et lit le coffre du VPS par SSH (appareil
 * appairé, « hush connect »). Les demandes d'accès se déposent là-bas et l'humain les
 * approuve depuis ce poste (« hush approve », TUI). `hush_exec` lance toujours sa
 * commande sur cette machine, jamais sur celle du coffre. Lancer « hush mcp » sur le
 * VPS reste possible (« ssh vps hush mcp »).
 */

export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_WAIT_SECONDS = 60;
const MAX_WAIT_SECONDS = 600;
const POLL_MS = 1000;
/** Au-delà, l'agent attend une réponse avant d'en demander d'autres. */
const MAX_PENDING = 10;
const DEFAULT_EXEC_SECONDS = 60;
const MAX_EXEC_SECONDS = 600;
const MAX_ARGV = 64;
const MAX_ARG_CHARS = 4096;

/**
 * `hush_exec` lance une commande là où tourne le serveur. En local, l'agent peut
 * déjà le faire : rien de plus. Par SSH (`ssh vps hush mcp`), ce serait une
 * exécution à distance sur la machine du coffre : désactivé tant que l'humain ne
 * l'a pas voulu (`HUSH_MCP_EXEC=1`). `HUSH_MCP_EXEC=0` le coupe partout.
 */
export function execAllowed(env: NodeJS.ProcessEnv = process.env): { enabled: boolean; reason: string } {
  const flag = envVar('MCP_EXEC', env);
  if (flag === '0') return { enabled: false, reason: 'HUSH_MCP_EXEC=0' };
  if (flag === '1') return { enabled: true, reason: 'HUSH_MCP_EXEC=1' };
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) {
    return { enabled: false, reason: t('session SSH : HUSH_MCP_EXEC=1 pour l’activer') };
  }
  return { enabled: true, reason: t('serveur local') };
}

type Claim = Pick<RequestInput, 'tool' | 'command'>;

interface OwnRequest {
  id: string;
  kind: RequestKind;
  target: string;
  reason: string;
  /** Usage annoncé à l'humain (outil et commande), pour ne pas le confondre avec un autre. */
  usage: string;
  status: RequestStatus;
  /** Jeton accordé, en mémoire seulement. */
  token: string | null;
  createdAt: number;
}

interface OwnProposal {
  id: string;
  name: string;
  status: RequestStatus;
}

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const text = (value: string, isError = false): ToolResult => ({
  content: [{ type: 'text', text: value }],
  ...(isError ? { isError: true } : {}),
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Une fonction : au chargement du module, la langue n'est pas encore réglée. */
const tools = (withExec: boolean) => [
  {
    name: 'hush_status',
    description:
      t('État du coffre Hush pour cet agent : mode d\'accès (jeton ou demandes), accès accordés, demandes en attente.'),
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'hush_list',
    description:
      t('Liste les secrets auxquels cet agent a accès en ce moment (noms, types, tags — jamais les valeurs). Vide tant que rien n’a été accordé.'),
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  ...(withExec
    ? [
        {
          name: 'hush_exec',
          description: t(
            "À PRÉFÉRER à hush_get_secret : lance une commande avec le secret dans une variable d'environnement (ou sur son entrée standard), sans que la valeur te soit rendue. Tu reçois le code de sortie, stdout et stderr, où la valeur est masquée. Sans accès, crée une demande que l'humain approuve. Pas de shell : donne le programme puis ses arguments. Ne fais pas afficher la variable. Ne lis la valeur avec hush_get_secret que si tu dois vraiment la voir.",
          ),
          inputSchema: {
            type: 'object',
            properties: {
              item: { type: 'string', description: t('Nom exact du secret') },
              command: {
                type: 'array',
                items: { type: 'string' },
                minItems: 1,
                maxItems: MAX_ARGV,
                description: t("Le programme puis ses arguments, ex. [\"gh\", \"api\", \"user\"]. Pas de shell : pas de |, &&, $VAR."),
              },
              env_name: {
                type: 'string',
                description: t('Variable qui reçoit la valeur (défaut : le nom du secret en majuscules, ex. GH_GITHUB)'),
              },
              stdin: { type: 'boolean', description: t("Passer la valeur sur l'entrée standard au lieu d'une variable") },
              reason: { type: 'string', description: t("Pourquoi (montré à l'humain)") },
              wait_seconds: {
                type: 'integer',
                minimum: 0,
                maximum: MAX_WAIT_SECONDS,
                description: t('Attente maximale de la décision, en secondes (défaut {default_wait_seconds}, 0 = ne pas attendre)', { default_wait_seconds: DEFAULT_WAIT_SECONDS }),
              },
              timeout_seconds: {
                type: 'integer',
                minimum: 1,
                maximum: MAX_EXEC_SECONDS,
                description: t('Durée maximale de la commande (défaut {default_exec_seconds} s)', { default_exec_seconds: DEFAULT_EXEC_SECONDS }),
              },
            },
            required: ['item', 'command'],
            additionalProperties: false,
          },
        },
      ]
    : []),
  {
    name: 'hush_get_secret',
    description:
      t('Lit la valeur d\'un secret. Si le secret ne sert qu\'à lancer une commande, utilise hush_exec à la place : la valeur ne te revient pas. Sans accès, crée une demande que l\'humain approuve ou refuse, et attend sa décision (wait_seconds). Donne une raison claire : l\'humain la lit avant de décider.'),
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: t('Nom exact du secret') },
        reason: { type: 'string', description: t('Pourquoi l\'agent en a besoin (montré à l\'humain)') },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description: t('Attente maximale de la décision, en secondes (défaut {default_wait_seconds}, 0 = ne pas attendre)', { default_wait_seconds: DEFAULT_WAIT_SECONDS }),
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'hush_request_access',
    description:
      t('Demande l\'accès à un secret (item) ou à tous les secrets d\'un tag (tag), avec une justification. L\'humain fixe la durée et le nombre d\'usages en approuvant.'),
    inputSchema: {
      type: 'object',
      properties: {
        item: { type: 'string', description: t('Nom du secret') },
        tag: { type: 'string', description: t('Tag (accès à tous les secrets qui le portent)') },
        reason: { type: 'string', description: t('Pourquoi (montré à l\'humain)') },
        wait_seconds: { type: 'integer', minimum: 0, maximum: MAX_WAIT_SECONDS, description: t('Attente de la décision (défaut 0)') },
      },
      required: ['reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'hush_add_secret',
    description: t(
      "Propose un nouveau secret (clé que tu viens de créer, mot de passe généré…). Il n'entre dans le coffre que si l'humain l'accepte, et ne remplace jamais un secret existant. Tu n'y as pas accès ensuite : demande-le comme les autres.",
    ) + (withExec ? ` ${t("Préfère « command » à « value » : la commande tourne ici, sa sortie devient la valeur et ne t'est pas rendue.")}` : ''),
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: t('Nom du secret, sans espace') },
        type: { type: 'string', enum: [...ITEM_TYPES], description: t('Type du secret (défaut api_token)') },
        ...(withExec
          ? {
              command: {
                type: 'array',
                items: { type: 'string' },
                minItems: 1,
                maxItems: MAX_ARGV,
                description: t('Commande dont la sortie est la valeur, ex. ["openssl", "rand", "-hex", "32"]. Pas de shell.'),
              },
              timeout_seconds: {
                type: 'integer',
                minimum: 1,
                maximum: MAX_EXEC_SECONDS,
                description: t('Durée maximale de la commande (défaut {default_exec_seconds} s)', { default_exec_seconds: DEFAULT_EXEC_SECONDS }),
              },
            }
          : {}),
        value: { type: 'string', description: t('La valeur, si tu la connais déjà') },
        tags: { type: 'array', items: { type: 'string' } },
        username: { type: 'string' },
        url: { type: 'string' },
        notes: { type: 'string' },
        reason: { type: 'string', description: t("Pourquoi (montré à l'humain)") },
        wait_seconds: { type: 'integer', minimum: 0, maximum: MAX_WAIT_SECONDS, description: t('Attente de la décision (défaut 0)') },
      },
      required: ['name', 'reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'hush_list_grants',
    description: t('Les demandes de cet agent depuis son démarrage et les accès accordés (durée, usages restants).'),
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

/** La fenêtre qui s'ouvre chez l'humain à chaque nouvelle demande. */
export interface ApprovalWindow {
  open(): void;
  /** Pour hush_status : « on », ou « off » et pourquoi. */
  state(): string;
}

export class HushMcp {
  private readonly keys = generateKeyPair();
  private readonly requests = new Map<string, OwnRequest>();
  private readonly proposals = new Map<string, OwnProposal>();
  /** Noms dont la commande tourne : deux appels simultanés ne créent pas deux clés. */
  private readonly proposing = new Set<string>();
  private readonly envToken = envVar('TOKEN') || null;
  private readonly backend: McpBackend;
  requester = 'mcp';

  /** Un dossier de coffre local, ou un coffre (local ou distant) déjà ouvert. */
  constructor(source: string | McpBackend, private readonly window?: ApprovalWindow) {
    this.backend = typeof source === 'string' ? new LocalBackend(source) : source;
  }

  close(): void {
    this.backend.close();
  }

  // ------------------------------------------------------------ demandes

  /** Met à jour l'état de mes demandes en attente (approuvée : le jeton arrive). */
  private async refresh(): Promise<void> {
    for (const request of this.requests.values()) {
      if (request.status !== 'pending') continue;
      const state = await this.backend.pollRequest(request.id, this.keys.privateKey, this.keys.publicRaw);
      request.status = state.status;
      request.token = state.token;
    }
    for (const proposal of this.proposals.values()) {
      if (proposal.status === 'pending') proposal.status = await this.backend.pollProposal(proposal.id, this.keys.publicRaw);
    }
  }

  private async request(kind: RequestKind, target: string, reason: string, claim: Claim = {}): Promise<OwnRequest> {
    // Un autre usage annoncé fait une autre demande : l'humain doit voir la commande en cours.
    const usage = JSON.stringify([claim.tool ?? '', claim.command ?? []]);
    const existing = [...this.requests.values()].find(
      (request) =>
        request.status === 'pending' &&
        request.kind === kind &&
        nameKey(request.target) === nameKey(target) &&
        (!claim.tool || request.usage === usage),
    );
    if (existing) return existing;
    const pending = [...this.requests.values()].filter((request) => request.status === 'pending').length;
    if (pending >= MAX_PENDING) {
      throw new HushError(t("{max_pending} demandes déjà en attente : attends la décision de l'humain", { max_pending: MAX_PENDING }));
    }

    const id = await this.backend.createRequest({ kind, target, reason, requester: this.requester, ...claim }, this.keys.publicRaw);
    const request: OwnRequest = { id, kind, target, reason, usage, status: 'pending', token: null, createdAt: Date.now() };
    this.requests.set(id, request);
    this.notify();
    return request;
  }

  /** Une seule fois par demande déposée, jamais en attendant la réponse. */
  private notify(): void {
    try {
      this.window?.open();
    } catch {
      /* la demande est déposée : elle se traite aussi sans fenêtre */
    }
  }

  private async wait(request: { status: RequestStatus }, seconds: number): Promise<void> {
    const deadline = Date.now() + seconds * 1000;
    await this.refresh();
    while (request.status === 'pending' && Date.now() < deadline) {
      await sleep(POLL_MS);
      await this.refresh();
    }
  }

  /** Jetons à essayer pour ce secret : le jeton fixe, puis les accès accordés qui le couvrent. */
  private async tokensFor(name: string): Promise<string[]> {
    const target = nameKey(name);
    const out: string[] = [];
    if (this.envToken && (await this.backend.canRead(this.envToken, name))) out.push(this.envToken);
    for (const request of this.requests.values()) {
      if (request.status !== 'approved' || !request.token) continue;
      if (request.kind === 'item' && nameKey(request.target) !== target) continue;
      if (await this.backend.canRead(request.token, name)) out.push(request.token);
    }
    return out;
  }

  private async read(name: string): Promise<ItemFull | null> {
    for (const token of await this.tokensFor(name)) {
      try {
        return await this.backend.read(token, name);
      } catch {
        /* épuisé entre-temps : le suivant */
      }
    }
    return null;
  }

  private async activeTokens(): Promise<string[]> {
    const tokens = [
      ...(this.envToken ? [this.envToken] : []),
      ...[...this.requests.values()].filter((r) => r.status === 'approved' && r.token).map((r) => r.token!),
    ];
    const usable: string[] = [];
    for (const token of tokens) if ((await this.backend.inspect(token)) !== null) usable.push(token);
    return usable;
  }

  // ------------------------------------------------------------ outils

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    try {
      switch (name) {
        case 'hush_status':
          return await this.status();
        case 'hush_list':
          return await this.list();
        case 'hush_get_secret':
          return await this.getSecret(args);
        case 'hush_exec':
          return await this.execSecret(args);
        case 'hush_request_access':
          return await this.requestAccess(args);
        case 'hush_add_secret':
          return await this.addSecret(args);
        case 'hush_list_grants':
          return await this.listGrants();
        default:
          return text(t('outil inconnu : {name}', { name }), true);
      }
    } catch (error) {
      return text(error instanceof Error ? error.message : String(error), true);
    }
  }

  private async status(): Promise<ToolResult> {
    await this.refresh();
    const pending = [...this.requests.values(), ...this.proposals.values()].filter((r) => r.status === 'pending').length;
    const warning = sessionWarning();
    return text(
      JSON.stringify(
        {
          ...(warning ? { warning } : {}),
          vault: this.backend.label,
          mode: this.envToken ? t('jeton (HUSH_TOKEN)') : t('demandes approuvées par l’humain'),
          active_grants: (await this.activeTokens()).length,
          pending_requests: pending,
          requester: this.requester,
          ...(this.window ? { approval_window: this.window.state() } : {}),
          ...(this.envToken
            ? {}
            : {
                hint: t('Aucun HUSH_TOKEN dans l’environnement de ce serveur MCP : chaque secret passe par une demande à approuver. Un jeton défini dans le shell de l’agent n’y change rien ; il se règle dans la configuration du serveur (claude mcp add hush -e HUSH_TOKEN=… -- hush mcp).'),
              }),
          hush_exec: execAllowed().enabled ? 'on' : `off (${execAllowed().reason})`,
        },
        null,
        2,
      ),
    );
  }

  private async list(): Promise<ToolResult> {
    await this.refresh();
    const seen = new Map<string, ItemSummary>();
    for (const token of await this.activeTokens()) {
      try {
        for (const item of await this.backend.list(token)) seen.set(item.id, item);
      } catch {
        /* jeton épuisé ou expiré */
      }
    }
    const items = [...seen.values()].map((item) => ({ name: item.name, type: item.type, tags: item.tags }));
    if (items.length === 0) {
      return text(
        t('Aucun secret accessible pour l’instant. Demande un accès avec hush_get_secret ou hush_request_access : l’humain décide.'),
      );
    }
    return text(JSON.stringify(items, null, 2));
  }

  /**
   * Le secret, ou le résultat à rendre à l'agent : accès direct, sinon une
   * demande à l'humain (et l'attente de sa décision).
   */
  private async acquire(name: string, reason: string, waitSeconds: number, claim: Claim): Promise<ItemFull | ToolResult> {
    await this.refresh();
    const direct = await this.read(name);
    if (direct) return direct;

    if (this.envToken && !reason) {
      // Avec un jeton fixe, on ne sollicite l'humain que si l'agent l'assume.
      return text(
        t("Le jeton HUSH_TOKEN ne donne pas accès à « {name} ». Rappelle l'outil avec une raison (reason) pour le demander à l'humain.", { name }),
        true,
      );
    }

    const request = await this.request('item', name, reason, claim);
    await this.wait(request, waitSeconds);
    if (request.status !== 'approved') return this.outcome(request, () => text(''));
    const item = await this.read(name);
    return item ?? text(t('accès accordé mais « {name} » est illisible', { name }), true);
  }

  private async getSecret(args: Record<string, unknown>): Promise<ToolResult> {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name) return text(t('paramètre « name » requis'), true);
    const reason = typeof args.reason === 'string' ? args.reason : '';

    const got = await this.acquire(name, reason, clampWait(args.wait_seconds, DEFAULT_WAIT_SECONDS), { tool: 'hush_get_secret' });
    if ('content' in got) return got;
    return text(JSON.stringify(secretView(got), null, 2));
  }

  /**
   * Lance une commande avec le secret, sans le rendre à l'agent. La sortie est
   * bornée et la valeur y est masquée, au mieux : une commande qui la transforme
   * (inversée, chiffrée) passe à travers, comme avec « hush exec ».
   */
  private async execSecret(args: Record<string, unknown>): Promise<ToolResult> {
    const gate = execAllowed();
    if (!gate.enabled) {
      return text(t('hush_exec est désactivé ({reason}). Utilise hush_get_secret, ou demande à l’humain de l’activer.', { reason: gate.reason }), true);
    }

    const item = typeof args.item === 'string' ? args.item.trim() : '';
    if (!item) return text(t('paramètre « item » requis'), true);

    const command = readCommand(args.command);

    // Le nom de variable est contrôlé avant de sortir le secret du coffre.
    const viaStdin = args.stdin === true;
    const envName = viaStdin ? null : checkEnvName(typeof args.env_name === 'string' && args.env_name ? args.env_name : defaultEnvName(item));
    const reason = typeof args.reason === 'string' ? args.reason : '';
    const timeout = clampTimeout(args.timeout_seconds);

    const got = await this.acquire(item, reason, clampWait(args.wait_seconds, DEFAULT_WAIT_SECONDS), {
      tool: 'hush_exec',
      command,
    });
    if ('content' in got) return got;

    const run = await runCaptured({ command, value: got.value, envName, timeoutMs: timeout * 1000 });
    return text(
      JSON.stringify(
        {
          exit_code: run.exitCode,
          stdout: run.stdout,
          stderr: run.stderr,
          ...(run.redacted ? { redacted: true } : {}),
          ...(run.truncated ? { truncated: true } : {}),
          ...(run.timedOut ? { timed_out: true } : {}),
        },
        null,
        2,
      ),
      run.exitCode !== 0 || run.timedOut,
    );
  }

  /**
   * Dépose une proposition. Avec « command », la valeur va de la commande au coffre
   * sans passer par l'agent : ni sa sortie ni une erreur ne la rendent.
   */
  private async addSecret(args: Record<string, unknown>): Promise<ToolResult> {
    const str = (key: string): string => (typeof args[key] === 'string' ? (args[key] as string) : '');
    const name = str('name').trim();
    if (!name) return text(t('paramètre « name » requis'), true);
    const hasCommand = args.command !== undefined;
    if (hasCommand === (args.value !== undefined)) return text(t('précise soit « value », soit « command »'), true);
    if (args.tags !== undefined && !(Array.isArray(args.tags) && args.tags.every((tag) => typeof tag === 'string'))) {
      return text(t('« tags » : une liste de chaînes'), true);
    }

    await this.refresh();
    const key = nameKey(name);
    const existing = [...this.proposals.values()].find((entry) => entry.status === 'pending' && nameKey(entry.name) === key);
    if (existing) return this.proposed(existing);
    if (this.proposing.has(key)) return text(t('« {name} » est déjà en cours de proposition', { name }), true);

    const input: ProposalInput = {
      name,
      type: str('type'),
      tags: (args.tags as string[] | undefined) ?? [],
      username: str('username'),
      url: str('url'),
      notes: str('notes'),
      reason: str('reason'),
      requester: this.requester,
    };
    this.proposing.add(key);
    let proposal: OwnProposal;
    try {
      let value = str('value');
      if (hasCommand) {
        const gate = execAllowed();
        if (!gate.enabled) return text(t('« command » est désactivé ici ({reason})', { reason: gate.reason }), true);
        input.command = readCommand(args.command);
        // Avant de lancer : une commande peut créer une clé qu'on ne saurait plus où mettre.
        await this.backend.checkProposal(input);
        const got = await captureValue(input.command, clampTimeout(args.timeout_seconds) * 1000);
        if ('content' in got) return got;
        value = got.value;
      }
      const id = await this.backend.createProposal(input, value, this.keys.publicRaw);
      proposal = { id, name, status: 'pending' };
      this.proposals.set(id, proposal);
    } finally {
      this.proposing.delete(key);
    }
    this.notify();
    await this.wait(proposal, clampWait(args.wait_seconds, 0));
    return this.proposed(proposal);
  }

  private proposed({ id, name, status }: OwnProposal): ToolResult {
    switch (status) {
      case 'approved':
        return text(t('« {name} » est dans le coffre. Pour t’en servir, demande-le comme les autres (hush_exec).', { name }));
      case 'denied':
        return text(t('L’humain a refusé d’ajouter « {name} » ({id}).', { name, id }), true);
      case 'expired':
        return text(t('La proposition « {name} » ({id}) a expiré sans réponse : sa valeur est effacée.', { name, id }), true);
      default:
        return text(
          t('« {name} » est proposé ({id}) et attend la réponse de l’humain, pendant 24 h. Ne relance pas l’outil : hush_list_grants dira où ça en est.', { name, id }),
        );
    }
  }

  private async requestAccess(args: Record<string, unknown>): Promise<ToolResult> {
    const item = typeof args.item === 'string' ? args.item.trim() : '';
    const tag = typeof args.tag === 'string' ? args.tag.trim().replace(/^#/, '') : '';
    const hasItem = item.length > 0;
    const hasTag = tag.length > 0;
    if (hasItem === hasTag) return text(t('précise soit « item », soit « tag »'), true);
    const reason = typeof args.reason === 'string' ? args.reason : '';

    const request = await this.request(item ? 'item' : 'tag', item || tag, reason);
    await this.wait(request, clampWait(args.wait_seconds, 0));
    return this.outcome(request, () =>
      text(t('Accès accordé à {request} (demande {id}). hush_get_secret peut maintenant le lire.', { request: describeTarget(request), id: request.id })),
    );
  }

  private outcome(request: OwnRequest, approved: () => ToolResult): ToolResult {
    switch (request.status) {
      case 'approved':
        return approved();
      case 'denied':
        return text(t("L'humain a refusé la demande {id} ({request}).", { id: request.id, request: describeTarget(request) }), true);
      case 'expired':
        return text(t("La demande {id} a expiré sans réponse. Relance-la si c'est toujours nécessaire.", { id: request.id }), true);
      default:
        return text(
          t("Demande {id} en attente d'approbation ({target}).", { id: request.id, target: describeTarget(request) }) +
          ' ' + t("L'humain peut la traiter dans la TUI Hush ou avec « hush approve {id} ».", { id: request.id }) +
          ' ' + t('Rappelle le même outil pour réessayer.'),
        );
    }
  }

  private async listGrants(): Promise<ToolResult> {
    await this.refresh();
    const rows = [];
    for (const request of this.requests.values()) {
      const auth = request.token ? await this.backend.inspect(request.token) : null;
      rows.push({
        request: request.id,
        target: describeTarget(request),
        status: statusLabel(request.status),
        ...(request.status === 'approved'
          ? {
              usable: auth !== null,
              expires_at: auth ? new Date(auth.expiresAt).toISOString() : null,
              uses_left: auth ? (auth.usesLeft ?? t('illimité')) : 0,
            }
          : {}),
      });
    }
    for (const proposal of this.proposals.values()) {
      rows.push({ request: proposal.id, target: `+ ${proposal.name}`, status: statusLabel(proposal.status) });
    }
    if (this.envToken) rows.unshift({ request: '—', target: 'HUSH_TOKEN', status: (await this.backend.inspect(this.envToken)) ? t('actif') : t('inutilisable') });
    return text(rows.length ? JSON.stringify(rows, null, 2) : t('Aucune demande depuis le démarrage.'));
  }

  // ------------------------------------------------------------ JSON-RPC

  /** Traite un message ; renvoie la réponse, ou null pour une notification. */
  async handle(message: unknown): Promise<object | null> {
    const msg = message as { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
    const isRequest = msg && typeof msg === 'object' && 'id' in msg && msg.id !== undefined && msg.id !== null;
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code, message } });

    if (Array.isArray(message)) {
      // Les lots JSON-RPC ont disparu de MCP (2025-06-18) : refus explicite, jamais de silence.
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: t('les lots JSON-RPC ne sont pas pris en charge') } };
    }
    if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
      return isRequest ? fail(-32600, t('requête invalide')) : null;
    }
    if (!isRequest) return null; // notifications : initialized, cancelled…

    switch (msg.method) {
      case 'initialize': {
        const params = msg.params ?? {};
        const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const client = (params.clientInfo as { name?: string } | undefined)?.name;
        if (client) this.requester = `mcp:${String(client).slice(0, 40)}`;
        return reply({
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'hush', version: VERSION },
          instructions:
            t("Coffre de secrets Hush. Aucun accès par défaut : l'humain approuve, pour une durée et un nombre d'usages limités. Pour utiliser un secret, préfère hush_exec (la valeur ne te revient pas) ; n'utilise hush_get_secret que si tu dois lire la valeur. Ne recopie jamais une valeur dans un fichier ou un message sans nécessité."),
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: tools(execAllowed().enabled) });
      case 'tools/call': {
        const params = msg.params ?? {};
        const name = typeof params.name === 'string' ? params.name : '';
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        return reply(await this.callTool(name, args));
      }
      default:
        return fail(-32601, t('méthode inconnue : {method}', { method: msg.method }));
    }
  }
}

/** Le programme puis ses arguments, tels que l'agent les a donnés. */
function readCommand(command: unknown): string[] {
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    command.length > MAX_ARGV ||
    !command.every((part) => typeof part === 'string' && part.length > 0 && part.length <= MAX_ARG_CHARS && !part.includes('\0'))
  ) {
    throw new HushError(t('« command » : liste de 1 à {max} chaînes non vides (le programme puis ses arguments, sans shell)', { max: MAX_ARGV }));
  }
  return command as string[];
}

const clampTimeout = (value: unknown): number =>
  Math.max(1, Math.min(MAX_EXEC_SECONDS, typeof value === 'number' ? Math.floor(value) : DEFAULT_EXEC_SECONDS));

/** La sortie d'une commande, ou l'erreur à rendre à l'agent, qui ne la contient jamais. */
async function captureValue(command: string[], timeoutMs: number): Promise<{ value: string } | ToolResult> {
  const run = await runCaptured({ command, value: '', envName: null, timeoutMs });
  const value = run.stdout.replace(/\r?\n$/, '');
  const failed = run.timedOut
    ? t('la commande n’a pas fini à temps')
    : run.exitCode !== 0
      ? t('la commande a échoué (code {code})', { code: run.exitCode })
      : run.truncated || value.length > PROPOSAL_VALUE_MAX
        ? t('la sortie est trop longue pour être un secret')
        : !value.trim()
          ? t('la commande n’a rien écrit sur sa sortie standard')
          : /[\0\ufffd]/.test(value)
            ? t('la sortie n’est pas du texte')
            : null;
  if (failed === null) return { value };
  // Never return stdout or stderr: a generator that failed after printing the
  // secret on stderr would leak it (redacting only against stdout is not enough).
  return text(t('Rien n’a été proposé : {reason}. Ce que la commande a affiché n’est pas montré, erreurs comprises : il peut contenir le secret.', { reason: failed }), true);
}

function clampWait(value: unknown, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(0, Math.min(MAX_WAIT_SECONDS, n));
}

const secretView = (item: ItemFull) => ({
  name: item.name,
  type: item.type,
  value: item.value,
  ...(item.username ? { username: item.username } : {}),
  ...(item.url ? { url: item.url } : {}),
  ...(item.notes ? { notes: item.notes } : {}),
});

/** Une ligne au-delà est refusée. */
export const MAX_LINE_CHARS = 1024 * 1024;
/** Appels traités en même temps au plus ; au-delà, refus immédiat. */
export const MAX_INFLIGHT = 32;

/**
 * Découpe un flux en lignes, sans jamais garder plus de MAX_LINE_CHARS en
 * mémoire : une ligne trop longue est sautée jusqu'à son saut de ligne et
 * signalée par `null`.
 */
export async function* boundedLines(stream: AsyncIterable<Buffer | string>, max = MAX_LINE_CHARS): AsyncGenerator<string | null> {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let skipping = false;
  for await (const chunk of stream) {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (skipping) {
        skipping = false;
        continue;
      }
      yield line.length > max ? null : line.replace(/\r$/, '');
    }
    if (buffer.length > max) {
      if (!skipping) yield null;
      skipping = true;
      buffer = '';
    }
  }
  if (buffer.trim() && !skipping) yield buffer;
}

/** Le shell qui a lancé l'agent était déverrouillé : l'agent hérite de la session. */
const sessionWarning = (): string | null =>
  envVar('SESSION')
    ? t('HUSH_SESSION est dans l’environnement de ce serveur MCP : l’agent qui l’a lancé en hérite probablement et peut lire tout le coffre. Lance « hush lock », puis démarre l’agent depuis un shell non déverrouillé.')
    : null;

/** Boucle stdio : une ligne JSON par message, réponses dans l'ordre où elles sont prêtes. */
export async function runMcp(source: string | McpBackend, window?: ApprovalWindow): Promise<void> {
  const server = new HushMcp(source, window);
  const inflight = new Set<Promise<void>>();

  const send = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`);
  const warning = sessionWarning();
  if (warning) process.stderr.write(`hush mcp : ${warning}\n`);

  for await (const line of boundedLines(process.stdin)) {
    if (line === null) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: t('message trop grand') } });
      continue;
    }
    if (!line.trim()) continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: t('JSON illisible') } });
      continue;
    }
    if (inflight.size >= MAX_INFLIGHT) {
      const id = (message as { id?: unknown })?.id ?? null;
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: t('trop de requêtes en cours') } });
      continue;
    }
    // En parallèle : une demande qui attend l'humain ne bloque pas les autres appels.
    const task = server
      .handle(message)
      .then((reply) => {
        if (reply) send(reply);
      })
      .catch((error: unknown) => {
        process.stderr.write(`hush mcp : ${String(error)}\n`);
      })
      .finally(() => inflight.delete(task));
    inflight.add(task);
  }

  await Promise.all(inflight);
  server.close();
}
