// SPDX-License-Identifier: AGPL-3.0-or-later
import { getLocale, localeForced, setLocale, t, type Locale } from '../i18n.ts';
import { envVar } from '../env.ts';
import { mkdirSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { buildAuditExport, writeAuditExport } from '../auditExport.ts';
import { VERSION } from '../version.ts';
import { HushError } from '../errors.ts';
import type { ItemSummary } from '../ops.ts';
import { ITEM_TYPES, isItemType, type ItemType } from '../vault.ts';
import { isRevoked, parseTtl } from '../tokens.ts';
import { TuiClient } from './client.ts';
import { ClipboardGuard, clipboardClearSeconds } from '../clipboard.ts';
import { loadConfig, savePreferences, type Preferences } from '../config.ts';
import { findLauncher } from '../approvalWindow.ts';
import { latestNews, markVersionSeen, openNews, pendingNews, type NewsLink } from '../news.ts';
import type { Zone } from './canvas.ts';
import { isPrintable, parseInput, PASTE_OFF, PASTE_ON, pasteSplitter, type RawMouse } from './keys.ts';
import { safeText } from '../text.ts';
import {
  listWindow,
  MIN_COLS,
  MIN_ROWS,
  detailBody,
  recoveryFits,
  renderLayout,
  requestWarningFits,
  resolveTarget,
  tokenPanel,
  type TuiAction,
} from './screens.ts';
import {
  FORM_LABELS,
  SETTINGS_ITEMS,
  clamp,
  closeModal,
  cycleFolder,
  CLIPBOARD_CHOICES,
  isToggle,
  TOGGLES,
  formatClipboard,
  emptyFields,
  TOKEN_TTL_CHOICES,
  tokenUseChoices,
  cycleChoice,
  cycleList,
  emptyTokenDraft,
  TOKEN_FIELD_COUNT,
  GRANT_TTL_CHOICES,
  GRANT_USES_CHOICES,
  requestModal,
  RECOVERY_ARM_MS,
  REQUEST_ARM_MS,
  sameRequestView,
  initialSetup,
  initialViewState,
  nextAutoLock,
  needsSession,
  onlyDeleted,
  parseTags,
  visibleItems,
  type Folder,
  type FormFields,
  type Hit,
  type Modal,
  type PendingAction,
  type Screen,
  type ViewState,
} from './state.ts';

export interface TuiOptions {
  home: string;
  context?: string;
}

/** Relecture de la file quand des demandes repoussées s'y trouvent. */
const REQUEST_RECHECK_MS = 10_000;

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const terminalSize = (): { cols: number; rows: number } => {
  const out = process.stdout as typeof process.stdout & { columns?: number; rows?: number };
  const cols = out.columns && out.columns > 0 ? out.columns : 100;
  const rows = out.rows && out.rows > 0 ? out.rows : 30;
  return { cols, rows };
};

/** Sortie du mode plein écran ; efface aussi l'écran normal si `?1049` est ignoré. */
/** Chemin lisible dans une boîte étroite : `~` pour le dossier personnel, début coupé au besoin. */
function shortenPath(file: string, max: number): string {
  const base = homedir();
  const shown = file.startsWith(`${base}/`) ? `~${file.slice(base.length)}` : file;
  return shown.length <= max ? shown : `…${shown.slice(shown.length - (max - 1))}`;
}

export const TERMINAL_RESTORE =
  `${PASTE_OFF}\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[0m\x1b[2J\x1b[H\x1b[?1049l`;

/** ?1000h clics, ?1003h survol, ?1006h coordonnées SGR. */
const MOUSE_ON = '\x1b[?1000h\x1b[?1003h\x1b[?1006h';
const MOUSE_OFF = '\x1b[?1006l\x1b[?1003l\x1b[?1000l';

export { copyToClipboard } from '../clipboard.ts';

/** Même avertissement que `hush init` : un mot de passe court demande un second ↵. */
function warnShortPassword(form: { password: string; weak?: boolean; error?: string }): boolean {
  if (form.password.length >= 12 || form.weak) {
    form.weak = undefined;
    form.error = undefined;
    return false;
  }
  form.weak = true;
  form.error = t('court (< 12 caractères) — ↵ encore pour accepter');
  return true;
}

export class TuiApp {
  private readonly client: TuiClient;
  private readonly state: ViewState;
  private timer: NodeJS.Timeout | null = null;
  private ticks = 0;
  private statusPending = false;
  /** Demandes repoussées (« plus tard ») : elles ne se rouvrent pas d'elles-mêmes. */
  private dismissedRequests = new Set<string>();
  private requestsPending = false;
  /** Dernier examen de la file, tant que des demandes repoussées s'y trouvent. */
  private requestsSeen = { pending: 0, at: 0 };
  private ready = false;
  private readonly pendingKeys: string[] = [];
  private helpReturn: Screen = 'main';
  private onData: ((chunk: Buffer) => void) | null = null;
  private zones: Zone[] = [];
  private onResize: (() => void) | null = null;
  private onExit: (() => void) | null = null;
  private onFatal: ((error: unknown) => void) | null = null;
  /** La sortie du terminal ne doit être écrite qu'une fois (quit et fatal). */
  private restored = false;
  /** Secrets copiés : effacés du presse-papiers après un délai, et à la sortie. */
  private readonly clipboard: ClipboardGuard;

  /** `--context` donné : l'utilisateur a déjà choisi, pas de page d'accueil. */
  private readonly explicitContext: boolean;

  constructor(home: string, context?: string) {
    this.explicitContext = context !== undefined;
    this.client = new TuiClient(home, context);
    const clipEnv = envVar('CLIPBOARD_CLEAR');
    const clip =
      clipEnv !== undefined && clipEnv !== ''
        ? clipboardClearSeconds()
        : this.client.config.preferences.clipboardClearSeconds;
    this.clipboard = new ClipboardGuard(clip);
    this.state = initialViewState();
    this.state.context = this.client.contextName;
    this.state.remote = this.client.isRemote;
    this.state.contexts = this.client.contexts();
    this.state.setup.lang = getLocale();
    this.state.settings.preferences = this.client.config.preferences;
  }

  async run(): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new HushError(t('la TUI demande un terminal interactif (TTY absent)'));
    }

    this.enterTerminal();

    // Les touches sont écoutées tout de suite : pendant la dérivation Argon2id
    // (qui peut prendre une seconde), elles sont mises en attente au lieu
    // d'être perdues.
    const split = pasteSplitter();
    this.onData = (chunk: Buffer) => {
      for (const part of split(chunk)) {
        if (part.kind === 'paste') {
          if (this.ready) this.handlePaste(part.text);
          continue;
        }
        const events = parseInput(part.text);
        if (!this.ready) {
          for (const event of events) if (event.kind === 'key') this.pendingKeys.push(event.value);
          continue;
        }
        this.dispatchInput(events);
      }
      if (this.ready) this.render();
    };
    this.onResize = () => {
      if (this.ready) this.render();
    };
    this.onExit = () => {
      this.clipboard.flush();
      this.restoreTerminal();
    };
    const fatal = (error: unknown): void => this.fatal(error);
    this.onFatal = fatal;

    process.stdin.on('data', this.onData);
    process.stdout.on('resize', this.onResize);
    process.on('exit', this.onExit);
    process.once('uncaughtException', fatal);
    process.once('unhandledRejection', fatal);
    // Fenêtre fermée, processus arrêté ou SIGINT externe : le terminal est
    // restauré et le presse-papiers vidé quand même. Un Ctrl-C tapé dans la
    // TUI arrive par `handleKey`, pas par ce signal (mode brut).
    for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT'] as const) process.once(signal, () => this.quit());

    const status = await this.client.status().catch(() => null);
    this.state.status = status;
    this.state.unlocked = status?.unlocked ?? false;

    // Comme le CLI : un mot de passe fourni par l'environnement ouvre la session.
    const envPassword = envVar('PASSWORD');
    if (!this.state.unlocked && this.client.hasLocalVault && envPassword) {
      try {
        await this.client.unlock(envPassword);
        this.state.unlocked = true;
        this.state.status = (await this.client.status().catch(() => null)) ?? this.state.status;
      } catch {
        /* mauvais mot de passe : la modale de déverrouillage prendra le relais */
      }
    }

    const hasRemote = this.state.contexts.some((entry) => entry.remote);
    const onboarding = !this.client.hasLocalVault && !hasRemote;

    // Plusieurs coffres (celui de ce poste, des distants) : on demande lequel
    // ouvrir. Pas de page si l'utilisateur a déjà choisi (`--context`) ou si un
    // mot de passe vient de l'environnement (scripts, tests).
    const choose = !onboarding && !this.explicitContext && !envPassword && this.state.contexts.length > 1;

    if (onboarding) {
      this.enterOnboarding();
    } else if (choose) {
      this.openHome();
    } else {
      this.state.screen = 'main';
      if (!this.state.unlocked) this.openUnlock();
      else {
        await this.refresh().catch(() => undefined);
        this.enforceOwnerPassword(envPassword ?? '');
        this.offerNews();
      }
    }

    this.render();
    this.ready = true;

    const pending = this.pendingKeys.splice(0);
    if (pending.length > 0) {
      for (const key of pending) this.handleKey(key);
      this.render();
    }

    this.timer = setInterval(() => this.tick(), 1000);
  }

  // -------------------------------------------------------------- terminal

  private enterTerminal(): void {
    // ?1049h plein écran, ?25l curseur caché.
    const mouse = this.client.config.preferences.mouse ? MOUSE_ON : '';
    process.stdout.write(`\x1b[?1049h\x1b[?25l\x1b[2J${mouse}${PASTE_ON}`);
    process.stdin.setRawMode(true);
    process.stdin.resume();
  }

  private restoreTerminal(): void {
    if (this.restored) return;
    this.restored = true;
    // `\x1b[2J\x1b[H` avant `?1049l` : si le terminal ignore l'écran alterné,
    // la TUI ne reste pas étalée dans le scrollback normal.
    process.stdout.write(TERMINAL_RESTORE);
    try {
      process.stdin.setRawMode(false);
    } catch {
      /* ignore */
    }
    process.stdin.pause();
  }

  private fatal(error: unknown): void {
    const detail = safeText(message(error));
    this.restoreTerminal();
    try {
      process.stderr.write(`\nhush: ${detail}\n`);
    } catch {
      /* le terminal est déjà restauré : ne pas masquer l'erreur d'origine */
    }
    this.quit(1);
  }

  private quit(code = 0): void {
    if (this.state.quit) return;
    // Plus rien n'est dessiné ni exécuté à partir d'ici.
    this.state.quit = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.onData) process.stdin.off('data', this.onData);
    if (this.onResize) process.stdout.off('resize', this.onResize);
    if (this.onExit) process.off('exit', this.onExit);
    if (this.onFatal) {
      process.off('uncaughtException', this.onFatal);
      process.off('unhandledRejection', this.onFatal);
    }
    this.clipboard.flush();
    this.restoreTerminal();
    // Une copie encore en route : on attend qu'elle arrive pour la retirer.
    if (this.clipboard.busy) void this.clipboard.settle().finally(() => process.exit(code));
    else process.exit(code);
  }

  private render(): void {
    if (this.state.quit) return;
    const { cols, rows } = terminalSize();
    const layout = renderLayout(this.state, cols, rows);
    this.zones = layout.zones;
    process.stdout.write(`\x1b[H${layout.text}`);
  }

  /** Touches et souris dans l'ordre d'arrivée : un clic peut précéder une touche. */
  private dispatchInput(events: ReturnType<typeof parseInput>): void {
    for (const event of events) {
      // « q » puis d'autres touches dans le même paquet : elles ne comptent plus.
      if (this.state.quit) return;
      if (event.kind === 'key') this.handleKey(event.value);
      else this.handleMouse(event.value);
    }
  }

  private tick(): void {
    this.state.spinner = (this.state.spinner + 1) % 10;
    if (this.state.toast && Date.now() > this.state.toast.until) this.state.toast = null;

    this.ticks += 1;
    if (!this.state.busy && this.state.screen !== 'onboarding' && this.ticks % (this.state.remote ? 5 : 2) === 0) {
      void this.refreshStatus();
    }

    this.render();
  }

  // ---------------------------------------------------------------- données

  private toast(text: string, kind: 'ok' | 'err' | 'info' = 'info'): void {
    this.state.toast = { text, kind, until: Date.now() + 4000 };
  }

  private fail(error: unknown): void {
    const text = message(error);

    if (error instanceof HushError && (error.code === 2 || /verrouill|locked/i.test(text))) {
      const wasUnlocked = this.state.unlocked;
      this.state.unlocked = false;
      this.clearData();
      if (wasUnlocked) this.clearScrollback();
      if (!this.state.modal) this.openUnlock();
    }

    this.toast(text, 'err');
  }

  private clearData(): void {
    // Toute modale sauf celle de déverrouillage meurt avec la session : un
    // formulaire rempli ne reste pas à l'écran. Exception : une clé de secours
    // neuve. L'ancienne ne vaut déjà plus, et elle n'est affichée qu'une fois.
    const kind = this.state.modal?.kind;
    if (kind !== 'unlock' && kind !== 'recovery') closeModal(this.state);
    this.state.items = [];
    this.state.list = 'pending';
    this.state.detailScroll = 0;
    this.state.trash = [];
    this.state.tags = [];
    this.state.detail = null;
    this.state.revealed = false;
    this.state.tokens = [];
    this.state.clients = [];
    this.state.audit = null;
    this.state.sel = 0;
    this.state.listOffset = 0;
    this.state.folder = 'all';
    this.state.filter = '';
    this.state.filtering = false;
  }

  /** Efface aussi ce que le terminal garde au-dessus de l'écran visible. */
  private clearScrollback(): void {
    process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
  }

  private async act(fn: () => Promise<void>): Promise<void> {
    if (this.state.busy) return;
    this.state.busy = true;
    this.render();

    try {
      await fn();
    } catch (error) {
      this.fail(error);
    } finally {
      this.state.busy = false;
      this.render();
    }
  }

  private async refreshStatus(): Promise<void> {
    if (this.statusPending) return;
    this.statusPending = true;

    try {
      const status = await this.client.status();
      const wasUnlocked = this.state.unlocked;
      const unlocked = status?.unlocked ?? false;

      this.state.status = status;
      this.state.unlocked = unlocked;

      if (wasUnlocked && !unlocked) {
        const cleared = this.clipboard.flush();
        this.clearData();
        this.clearScrollback();
        if (!this.state.modal) this.openUnlock();
        this.toast(
          cleared === false
            ? t('session verrouillée (auto-lock) — une valeur copiée peut rester dans le presse-papiers')
            : t('session verrouillée (auto-lock)'),
          'info',
        );
      }

      // La TUI est le canal d'approbation : une nouvelle demande s'ouvre d'elle-même.
      const pending = status?.pending_requests ?? 0;
      // File vide : les repoussées ont été traitées ailleurs, il n'y a plus rien à retenir.
      if (status?.pending_requests === 0) this.dismissedRequests.clear();
      // Plus de demandes que de repoussées : l'une attend, sans délai. Une traitée
      // ailleurs et une nouvelle laissent le même compte : la file est alors relue
      // quand le compte change, et de temps en temps.
      const stale =
        pending > this.dismissedRequests.size ||
        pending !== this.requestsSeen.pending ||
        Date.now() - this.requestsSeen.at >= REQUEST_RECHECK_MS;
      // Jamais pendant une saisie (recherche, formulaire) : la frappe en cours irait à la demande.
      const popup = this.state.settings.preferences.requestPopup;
      if (popup && unlocked && pending > 0 && stale && !this.state.modal && !this.state.filtering) {
        this.requestsSeen = { pending, at: Date.now() };
        void this.showNextRequest();
      }
    } catch {
      /* le démon peut disparaître : on réessaiera au prochain tick */
    } finally {
      this.statusPending = false;
    }
  }

  /** Une fois par version, sur un coffre ouvert et si rien d'autre n'attend une réponse. */
  private offerNews(): void {
    if (!this.state.unlocked || this.state.modal || this.state.screen === 'onboarding') return;
    const news = pendingNews(this.client.home);
    if (news) this.state.modal = { kind: 'news', news, failed: null };
    markVersionSeen(this.client.home);
    this.client.config = loadConfig(this.client.home);
  }

  private followNews(modal: Extract<Modal, { kind: 'news' }>, link: NewsLink): void {
    void openNews(this.client.home, link, modal.news.version).then((ok) => {
      if (ok) this.toast(t('changelog ouvert dans le navigateur'), 'ok');
      else modal.failed = link;
      this.render();
    });
  }

  /** Ouvre la plus ancienne demande en attente qui n'a pas été repoussée. */
  private async showNextRequest(force = false): Promise<void> {
    if (force) this.client.touch();
    if (this.requestsPending) return;
    this.requestsPending = true;
    try {
      const pending = await this.client.requests(true);
      const proposals = await this.client.proposals();
      // Les demandes traitées ailleurs (CLI) sortent de la liste des repoussées.
      const ids = new Set([...pending, ...proposals].map((entry) => entry.id));
      for (const id of this.dismissedRequests) if (!ids.has(id)) this.dismissedRequests.delete(id);
      if (force) this.dismissedRequests.clear();

      const next = pending.reverse().find((request) => !this.dismissedRequests.has(request.id));
      if (next && (!this.state.modal || force)) {
        this.state.modal = requestModal(next);
        this.render();
        return;
      }
      const proposal = proposals.reverse().find((entry) => !this.dismissedRequests.has(entry.id));
      if (proposal && (!this.state.modal || force)) {
        this.state.modal = { kind: 'proposal', proposal, value: null, openedAt: Date.now() };
        this.render();
      } else if (force) {
        this.toast(t('aucune demande d’accès en attente'), 'info');
      }
    } catch (error) {
      if (force) this.fail(error);
    } finally {
      this.requestsPending = false;
    }
  }

  private modalProposal(modal: Extract<Modal, { kind: 'proposal' }>, key: string): void {
    // Même règle que pour une demande d'accès : rien de ce qui était en train d'être tapé.
    if (key !== 'esc' && Date.now() - modal.openedAt < REQUEST_ARM_MS) return;
    const hadError = modal.error !== undefined;
    modal.error = undefined;
    const { proposal } = modal;
    const decide = (action: () => Promise<void>, done: string): void => {
      void this.act(async () => {
        try {
          await action();
        } catch (error) {
          modal.error = message(error);
          return;
        }
        if (this.state.modal === modal) closeModal(this.state);
        await this.refresh();
        this.toast(done, 'ok');
      });
    };
    switch (key) {
      case 'esc':
        this.dismissedRequests.add(proposal.id);
        closeModal(this.state);
        this.toast(t('demande repoussée — v pour la rouvrir'), 'info');
        return;
      case 'g':
        if (modal.value !== null) {
          modal.value = null;
          return;
        }
        void this.act(async () => {
          const value = await this.client.revealProposal(proposal.id);
          // Verrouillé ou fermé pendant la lecture : la valeur ne revient pas à l'écran.
          if (this.state.modal === modal) modal.value = value;
        });
        return;
      case 'x':
      case 'n':
        decide(() => this.client.rejectProposal(proposal.id), t('demande de {nom} refusée', { nom: proposal.requester }));
        return;
      case 'o':
        if (!modal.seen) {
          // L'erreur affichée prenait peut-être la rangée qui manquait : on redessine sans elle.
          if (!hadError) modal.error = t('fiche incomplète à l’écran : agrandis le terminal ou passe par « hush review »');
          return;
        }
        if (proposal.exists) {
          modal.error = t('ce nom est déjà pris (corbeille comprise) : impossible à ajouter');
          return;
        }
        decide(() => this.client.acceptProposal(proposal.id, proposal.digest), t('« {name} » ajouté au coffre', { name: proposal.name }));
        return;
      case 'enter':
        modal.error = t('o pour ajouter, x pour refuser');
        return;
    }
  }

  private modalRequest(modal: Extract<Modal, { kind: 'request' }>, key: string): void {
    // Touches tapées avant que la demande ait pu être lue : ignorées (sauf esc).
    if (key !== 'esc' && Date.now() - modal.openedAt < REQUEST_ARM_MS) return;
    modal.error = undefined;
    switch (key) {
      case 'up':
      case 'down':
      case 'tab':
      case 'k':
      case 'j':
        modal.focus = modal.focus === 0 ? 1 : 0;
        return;
      case 'left':
      case 'right':
      case 'h':
      case 'l': {
        const step = key === 'left' || key === 'h' ? -1 : 1;
        if (modal.focus === 0) modal.ttlSel = clamp(modal.ttlSel + step, 0, GRANT_TTL_CHOICES.length - 1);
        else modal.usesSel = clamp(modal.usesSel + step, 0, GRANT_USES_CHOICES.length - 1);
        return;
      }
      case 'esc':
        this.dismissedRequests.add(modal.request.id);
        this.state.modal = null;
        this.toast(t('demande repoussée — v pour la rouvrir'), 'info');
        return;
      case 'x':
      case 'n':
        void this.act(async () => {
          await this.client.deny(modal.request.id);
          this.state.modal = null;
          this.toast(t('demande de {nom} refusée', { nom: modal.request.requester }), 'ok');
        });
        return;
      case 'enter':
        modal.error = t('o pour accorder, x pour refuser');
        return;
      case 'o':
        void this.act(async () => {
          // L'avertissement doit avoir été lisible en entier : sinon on ne sait
          // pas ce que le jeton va ouvrir.
          if (!requestWarningFits(terminalSize().cols, modal.request)) {
            modal.error = t('l’avertissement ne tient pas à l’écran — agrandis le terminal');
            return;
          }

          // `matches` et `sensitive` sont recalculés à la lecture : relire juste
          // avant d'accorder, sinon un secret ajouté entre-temps passe sans être vu.
          const pending = await this.client.requests(true);
          if (this.state.modal !== modal) return;
          const fresh = pending.find((request) => request.id === modal.request.id);
          if (!fresh) {
            this.state.modal = null;
            this.toast(t('cette demande a déjà été traitée'), 'info');
            return;
          }
          if (!sameRequestView(modal.request, fresh)) {
            modal.request = fresh;
            modal.error = t('la demande a changé — relis-la avant de décider');
            return;
          }
          if (!requestWarningFits(terminalSize().cols, fresh)) {
            modal.error = t('l’avertissement ne tient pas à l’écran — agrandis le terminal');
            return;
          }

          try {
            await this.client.approve(
              fresh.id,
              fresh.digest,
              GRANT_TTL_CHOICES[modal.ttlSel],
              GRANT_USES_CHOICES[modal.usesSel],
              fresh.sensitive.length > 0,
            );
          } catch (error) {
            modal.error = error instanceof Error ? error.message : String(error);
            return;
          }
          this.state.modal = null;
          this.toast(t('accès accordé à {nom}', { nom: fresh.requester }), 'ok');
        });
        return;
    }
  }

  private async refresh(): Promise<void> {
    const status = await this.client.status().catch(() => null);
    this.state.status = status;
    this.state.unlocked = status?.unlocked ?? false;
    this.state.context = this.client.contextName;
    this.state.remote = this.client.isRemote;
    this.state.contexts = this.client.contexts();

    if (!this.state.unlocked) {
      this.clampSelection();
      return;
    }

    let items: ItemSummary[];
    let everything: ItemSummary[];
    try {
      [items, everything] = await Promise.all([this.client.list(false), this.client.list(true)]);
    } catch (error) {
      if (this.state.list === 'pending') this.state.list = 'failed';
      throw error;
    }
    this.state.list = 'ready';

    // Lu avant de remplacer la liste : elle est triée par date de changement, un
    // secret modifié y change de ligne.
    const selected = this.selected()?.id;
    this.state.items = items;
    // `list(trash: true)` renvoie tout : le dossier corbeille ne garde que les supprimés.
    this.state.trash = onlyDeleted(everything);
    this.state.tags = [...new Set(items.flatMap((item) => item.tags))].sort((a, b) => a.localeCompare(b));

    if (this.state.screen === 'tokens') this.state.tokens = await this.client.tokens();
    if (this.state.screen === 'clients') this.state.clients = await this.client.clients();
    if (this.state.screen === 'audit') await this.loadAudit();

    // La sélection suit le secret, pas le numéro de ligne.
    const at = visibleItems(this.state).findIndex((item) => item.id === selected);
    if (at >= 0) this.state.sel = at;
    this.clampSelection();
  }

  private pageSize(): number {
    const { cols, rows } = terminalSize();
    return listWindow(this.state, cols, rows).rows;
  }

  private clampSelection(): void {
    const list = visibleItems(this.state);
    this.state.sel = clamp(this.state.sel, 0, Math.max(0, list.length - 1));

    const { cols, rows } = terminalSize();
    this.state.listOffset = listWindow(this.state, cols, rows).offset;
  }

  private move(delta: number): void {
    const list = visibleItems(this.state);
    if (list.length === 0) return;
    this.state.sel = clamp(this.state.sel + delta, 0, list.length - 1);
    this.clampSelection();
  }

  private setFolder(folder: Folder): void {
    this.state.folder = folder;
    this.state.sel = 0;
    this.state.listOffset = 0;
  }

  private selected(): ItemSummary | null {
    return visibleItems(this.state)[this.state.sel] ?? null;
  }

  // ---------------------------------------------------------------- souris

  private hitAt(x: number, y: number): Hit | null {
    for (let i = this.zones.length - 1; i >= 0; i -= 1) {
      const zone = this.zones[i]!;
      if (x >= zone.x && x < zone.x + zone.w && y >= zone.y && y < zone.y + zone.h) {
        return zone.hit;
      }
    }
    return null;
  }

  private handleMouse(mouse: RawMouse): void {
    // Même règle que le clavier : sous le seuil, rien n'est dessiné, rien
    // n'est cliquable (les zones du dernier rendu peuvent être périmées).
    const { cols, rows } = terminalSize();
    if (cols < MIN_COLS || rows < MIN_ROWS) return;

    const hit = this.hitAt(mouse.x, mouse.y);

    // ?1003h : le mouvement allume la cible sous le curseur, sans agir.
    const onNews = this.state.modal?.kind === 'news' && (hit === null || hit.key.startsWith('news:'));
    if (mouse.motion) {
      if (mouse.release || (this.state.modal && !onNews)) return;
      if (this.state.hover?.action !== hit?.action || this.state.hover?.key !== hit?.key) {
        this.state.hover = hit;
      }
      return;
    }

    if (mouse.release) return;
    if (mouse.modified) return;

    // Molette : ligne 64 = montée, 65 = descente.
    if (mouse.button === 64 || mouse.button === 65) {
      if (this.state.modal) return;
      this.scrollList(mouse.button === 64 ? -1 : 1);
      return;
    }

    // On n'agit qu'au clic gauche (bouton 0).
    if (mouse.button !== 0) return;

    if (this.state.hover?.action !== hit?.action || this.state.hover?.key !== hit?.key) {
      this.state.hover = hit;
    }

    if (this.state.modal?.kind === 'news' && hit?.key.startsWith('news:')) {
      this.followNews(this.state.modal, hit.key === 'news:site' ? 'site' : 'github');
      return;
    }
    if (this.state.modal) return;

    if (this.state.screen === 'onboarding') {
      this.clickOnboarding(hit);
      return;
    }

    if (this.state.screen === 'home') {
      this.clickHome(hit);
      return;
    }

    if (this.state.screen === 'help') {
      if (hit) this.state.screen = this.helpReturn;
      return;
    }

    this.clickTarget(hit);
  }

  private clickTarget(hit: Hit | null): void {
    if (this.state.screen === 'settings' && hit?.key.startsWith('settings:')) {
      const index = SETTINGS_ITEMS.indexOf(hit.key.slice('settings:'.length) as (typeof SETTINGS_ITEMS)[number]);
      if (index >= 0) {
        this.state.settingsSel = index;
        this.activateSetting();
      }
      return;
    }

    const target = resolveTarget(hit, this.state);

    if (target.select !== undefined) {
      if (this.state.screen === 'onboarding') {
        this.state.onboardingSel = clamp(target.select, 0, 1);
      } else if (this.state.screen === 'audit') {
        this.state.auditSel = clamp(target.select, 0, Math.max(0, (this.state.audit?.entries.length ?? 1) - 1));
      } else {
        this.state.sel = clamp(target.select, 0, Math.max(0, visibleItems(this.state).length - 1));
        this.clampSelection();
      }
    }

    if (hit?.action === 'folder' && !hit.key.startsWith('onboard:') && this.state.screen === 'main') {
      this.setFolder(hit.key as Folder);
    }

    this.runActionKey(target.action);
  }

  /** Même sens qu'une touche : sert au clic comme au survol des boutons. */
  private runActionKey(action: TuiAction): void {
    switch (action) {
      case 'none':
        return;
      case 'main':
      case 'tokens':
      case 'contexts':
      case 'clients':
      case 'audit':
      case 'settings':
      case 'help':
        this.openScreen(action);
        return;
      case 'export':
        this.exportAudit();
        return;
      case 'denied':
        this.toggleAuditDenied();
        return;
      case 'open':
        this.openFocused();
        return;
      case 'search':
        if (this.state.screen !== 'main') return;
        this.state.filtering = true;
        this.state.filter = '';
        this.state.sel = 0;
        this.state.listOffset = 0;
        return;
      case 'back':
        this.goBack();
        return;
      case 'settings-up':
        this.adjustSetting(-1);
        return;
      case 'settings-down':
        this.adjustSetting(1);
        return;
      case 'reveal':
        if (this.state.detail) this.state.revealed = !this.state.revealed;
        return;
      case 'copy':
        if (this.state.detail) this.copyValue(this.state.detail.value);
        return;
      case 'edit':
        if (this.state.detail) this.editItem(this.state.detail.name);
        return;
      case 'history':
        if (this.state.detail) this.openHistory(this.state.detail.name);
        return;
      case 'trash':
        if (this.state.detail) this.confirmRemove(this.state.detail.name);
        return;
      case 'new':
        if (this.state.screen === 'tokens') this.openTokenCreate();
        else if (this.state.screen === 'main') this.openAddForm();
        return;
      case 'rotate':
        this.rotateSelectedToken();
        return;
      case 'clean':
        this.confirmPurgeTokens();
        return;
      case 'lock':
        this.lockNow();
        return;
    }
  }

  /**
   * Touches des onglets, pour tous les écrans qui les affichent.
   *
   * Le clic passait déjà par `screenForTab` → `openScreen` ; le clavier, lui,
   * était recâblé écran par écran, et seuls la liste principale et les
   * contextes l'avaient. Depuis le détail ou le journal, l'onglet restait
   * dessiné et cliquable alors que sa touche ne faisait rien.
   *
   * Les conflits sont tranchés par écran : dans les contextes, `a` crée un
   * coffre et `p` ouvre les appareils, donc ces deux touches y gardent leur
   * sens local. Ailleurs, elles ouvrent l'onglet.
   */
  private openTabForKey(key: string): boolean {
    const localInContexts = this.state.screen === 'contexts' && (key === 'a' || key === 'p');
    const localInMain = this.state.screen === 'main' && key === 'n';
    if (localInContexts || localInMain) return false;

    switch (key) {
      case 't':
        this.openScreen('tokens');
        return true;
      case 'c':
      case 'ctrl+k':
        this.openScreen('contexts');
        return true;
      case 'p':
        this.openScreen('clients');
        return true;
      case 'a':
        this.openScreen('audit');
        return true;
      case 's':
        this.openScreen('settings');
        return true;
      case '?':
        this.openScreen('help');
        return true;
      default:
        return false;
    }
  }

  private openScreen(screen: 'main' | 'tokens' | 'contexts' | 'clients' | 'audit' | 'settings' | 'help'): void {
    if (screen === 'main') {
      this.state.screen = 'main';
      this.state.detail = null;
      this.state.revealed = false;
      this.state.filtering = false;
      return;
    }
    if (screen === 'help') {
      this.openHelp();
      return;
    }
    if (!this.state.unlocked && screen !== 'contexts' && screen !== 'settings') {
      this.toast(t('déverrouille le coffre pour accéder à cet écran'), 'info');
      return;
    }
    if (screen === 'tokens') this.openTokens();
    else if (screen === 'contexts') this.openContexts();
    else if (screen === 'clients') this.openClients();
    else if (screen === 'audit') this.openAudit();
    else if (screen === 'settings') this.openSettings();
  }

  private goBack(): void {
    if (this.state.filtering) {
      this.state.filtering = false;
      this.state.filter = '';
      this.state.sel = 0;
      this.state.listOffset = 0;
      return;
    }
    if (this.state.screen === 'detail') {
      this.state.screen = 'main';
      this.state.detail = null;
      this.state.revealed = false;
      return;
    }
    if (this.state.screen === 'help') {
      this.state.screen = this.helpReturn;
      return;
    }
    if (this.state.screen !== 'main') {
      this.state.screen = 'main';
      return;
    }
    if (this.state.filter) {
      this.state.filter = '';
      this.state.sel = 0;
      this.state.listOffset = 0;
      this.clampSelection();
    }
  }

  private openFocused(): void {
    if (this.state.screen === 'onboarding') {
      this.pickOnboarding();
      return;
    }
    if (this.state.screen === 'main') {
      this.openSelected();
      return;
    }
    this.openSelectedInScreen();
  }

  private openSelectedInScreen(): void {
    switch (this.state.screen) {
      case 'detail':
        this.state.revealed = !this.state.revealed;
        break;
      case 'tokens': {
        const token = this.state.tokens[this.state.tokenSel];
        if (token) this.openTokenActions(token);
        break;
      }
      case 'contexts': {
        const entry = this.state.contexts[this.state.ctxSel];
        if (entry) this.useContext(entry.name);
        break;
      }
      case 'clients': {
        const client = this.state.clients[this.state.clientSel];
        if (client) this.confirmUnpair(client.id, client.label);
        break;
      }
    }
  }

  /** Effacer d'un coup les jetons qui ne servent plus : révoqués, expirés, épuisés. */
  private confirmPurgeTokens(): void {
    const dead = this.state.tokens.filter((token) => token.status !== 'actif');
    if (dead.length === 0) {
      this.toast(t('aucun jeton à nettoyer'), 'info');
      return;
    }
    this.state.modal = {
      kind: 'confirm',
      title: t('nettoyer les jetons'),
      message: t('Effacer {n} jeton(s) révoqué(s), expiré(s) ou épuisé(s) ? Les jetons actifs ne sont pas touchés.', { n: dead.length }),
      action: { kind: 'purge-tokens' },
    };
  }

  private openTokenActions(token: {
    id: string;
    name: string;
    status: string;
  }): void {
    if (isRevoked(token.status)) {
      this.toast(t('ce jeton est déjà révoqué'), 'info');
      return;
    }
    this.state.modal = {
      kind: 'confirm',
      title: t('révoquer un jeton'),
      message: t('Révoquer « {name} » ? Ses clés emballées seront détruites immédiatement.', { name: token.name }),
      action: { kind: 'revoke-token', id: token.id, name: token.name },
    };
  }

  private confirmUnpair(id: string, label: string): void {
    this.state.modal = {
      kind: 'confirm',
      title: t('révoquer un appareil'),
      message: t('Révoquer « {label} » ? Il ne pourra plus parler à ce coffre.', { label }),
      action: { kind: 'unpair', id, label },
    };
  }

  private enterOnboarding(): void {
    this.state.setup = initialSetup();
    this.state.onboardingSel = 0;
    this.state.modal = null;
    this.state.screen = 'onboarding';
  }

  private pickOnboarding(): void {
    const setup = this.state.setup;
    setup.error = undefined;
    setup.password = '';
    setup.confirm = '';
    setup.focus = 0;
    setup.host = '';
    setup.code = '';
    setup.fingerprint = '';
    setup.connectStep = 'host';
    setup.step = this.state.onboardingSel === 0 ? 'intro' : 'connect';
  }

  private clickOnboarding(hit: Hit | null): void {
    const setup = this.state.setup;
    if (setup.step === 'prefs' && hit?.action === 'button' && hit.key.startsWith('setup:')) {
      setup.prefsSel = hit.key.endsWith('clipboard') ? 1 : hit.key.endsWith('lang') ? 2 : 0;
      return;
    }
    if (setup.step === 'welcome') this.clickTarget(hit);
  }

  private scrollList(direction: -1 | 1): void {
    switch (this.state.screen) {
      case 'detail':
        this.scrollDetail(direction);
        return;
      case 'main':
        if (!this.state.unlocked) return;
        this.move(direction);
        return;
      case 'tokens':
        this.state.tokenSel = clamp(
          this.state.tokenSel + direction,
          0,
          Math.max(0, this.state.tokens.length - 1),
        );
        return;
      case 'audit':
        this.state.auditSel = clamp(
          this.state.auditSel + direction,
          0,
          Math.max(0, (this.state.audit?.entries.length ?? 1) - 1),
        );
        return;
      case 'clients':
        this.state.clientSel = clamp(
          this.state.clientSel + direction,
          0,
          Math.max(0, this.state.clients.length - 1),
        );
        return;
      case 'home':
      case 'contexts':
        this.state.ctxSel = clamp(
          this.state.ctxSel + direction,
          0,
          Math.max(0, this.state.contexts.length - 1),
        );
        return;
      case 'settings':
        this.state.settingsSel = clamp(
          this.state.settingsSel + direction,
          0,
          SETTINGS_ITEMS.length - 1,
        );
        return;
      case 'detail':
        this.stepDetail(direction);
        return;
    }
  }

  // ---------------------------------------------------------------- paramètres

  private openSettings(): void {
    this.state.screen = 'settings';
    this.state.settingsSel = 0;
    const status = this.state.status;
    const seconds = status?.auto_lock_seconds ?? 0;
    // Les crans de réglage sont en minutes ; le démon renvoie des secondes.
    const minutes = seconds > 0 ? Math.round(seconds / 60) : 0;
    this.state.settings = {
      autoLockSeconds: minutes,
      pendingAutoLock: this.state.settings.pendingAutoLock,
      hostname: hostname(),
      vaultPath: status?.vault ?? '',
      lang: getLocale(),
      preferences: loadConfig(this.client.home).preferences,
    };
  }

  private adjustSetting(delta: number): void {
    const item = SETTINGS_ITEMS[this.state.settingsSel];
    if (!item) return;

    if (item === 'language') {
      this.toggleLanguage();
      return;
    }
    if (item === 'rotate-autolock') {
      this.applyAutoLock();
      return;
    }
    if (item === 'clipboard') {
      const at = CLIPBOARD_CHOICES.indexOf(this.state.settings.preferences.clipboardClearSeconds as (typeof CLIPBOARD_CHOICES)[number]);
      const seconds = CLIPBOARD_CHOICES[(Math.max(0, at) + delta + CLIPBOARD_CHOICES.length) % CLIPBOARD_CHOICES.length]!;
      this.savePreference({ clipboardClearSeconds: seconds });
      this.clipboard.setDelay(seconds);
      const value = formatClipboard(seconds);
      this.toast(
        envVar('CLIPBOARD_CLEAR')
          ? t('effacement du presse-papiers : {value} — au prochain lancement, HUSH_CLIPBOARD_CLEAR l’emporte', { value })
          : t('effacement du presse-papiers : {value}', { value }),
        'ok',
      );
      return;
    }
    if (isToggle(item)) {
      this.toggleSetting(item);
      return;
    }
    if (item !== 'autolock') return;

    // Le délai d'auto-lock est fixé par le démon : la TUI propose les deux
    // leviers réels, appliquer maintenant ou réduire la durée en cours.
    const current = this.state.settings.autoLockSeconds;
    const next = nextAutoLock(current, delta);
    this.state.settings.autoLockSeconds = next;
    this.state.settings.pendingAutoLock = next;
  }

  private savePreference(changes: Partial<Preferences>): void {
    savePreferences(this.client.home, changes);
    this.client.config = loadConfig(this.client.home);
    this.state.settings.preferences = this.client.config.preferences;
  }

  private toggleSetting(item: keyof typeof TOGGLES): void {
    const name = TOGGLES[item];
    const on = !loadConfig(this.client.home).preferences[name];
    this.savePreference({ [name]: on });

    if (item === 'mouse') {
      process.stdout.write(on ? MOUSE_ON : MOUSE_OFF);
      this.state.hover = null;
      if (!on) this.toast(t('souris coupée : le terminal peut sélectionner du texte'), 'ok');
    } else if (item === 'request-popup' && !on) {
      this.toast(t('les demandes attendent : « v » dans la liste pour les ouvrir'), 'info');
    } else if (item === 'approval-window' && on) {
      const launcher = findLauncher();
      this.toast(
        launcher.ok
          ? t('Un autre programme de ton compte peut imiter cette fenêtre. Au moindre doute, ferme-la et lance « hush review » toi-même.')
          : t('elle ne peut pas s’ouvrir ici : {reason}', { reason: launcher.reason }),
        'info',
      );
    }
  }

  /** Bascule fr/en, persiste le choix local et l'applique sans redémarrage. */
  private toggleLanguage(): void {
    const next: Locale = getLocale() === 'fr' ? 'en' : 'fr';
    this.savePreference({ lang: next });
    setLocale(next);
    this.state.settings.lang = next;
    this.state.setup.lang = next;
    this.state.contexts = this.client.contexts();
    const lang = next === 'fr' ? 'Français' : 'English';
    this.toast(
      localeForced() ? t('langue réglée : {lang} — au prochain lancement, HUSH_LANG l’emporte', { lang }) : t('langue réglée : {lang}', { lang }),
      'ok',
    );
  }

  /** Applique la durée choisie au démon local, sans redémarrage ni mot de passe. */
  private applyAutoLock(): void {
    const pending = this.state.settings.pendingAutoLock;
    if (pending === null) {
      this.toast(t('choisis d’abord une durée'), 'info');
      return;
    }

    // Le démon local applique le délai à chaud : pas de redémarrage, pas de
    // mot de passe à ressaisir. La préférence est persistée par le démon.
    void this.act(async () => {
      await this.client.setAutoLock(pending * 60);
      // Pour un redémarrage ultérieur du démon dans ce processus.
      if (!this.client.isRemote) process.env.HUSH_AUTO_LOCK = String(pending * 60);
      this.state.settings.pendingAutoLock = null;
      await this.refresh();
      if (this.state.screen === 'settings') this.openSettings();
      this.toast(pending > 0 ? t('auto-lock réglé sur {n} min', { n: pending }) : t('auto-lock désactivé'), 'ok');
    });
  }

  private requireLocal(): boolean {
    if (this.client.isRemote) {
      this.toast(t('cette action se lance sur la machine du coffre'), 'info');
      return false;
    }
    if (!this.client.hasLocalVault) {
      this.toast(t('aucun coffre local'), 'info');
      return false;
    }
    return true;
  }

  private activateSetting(): void {
    const item = SETTINGS_ITEMS[this.state.settingsSel];
    if (item === 'autolock') {
      this.adjustSetting(1);
      return;
    }
    if (item === 'rotate-autolock') {
      this.applyAutoLock();
      return;
    }
    if (item === 'language' || item === 'clipboard' || (item && isToggle(item))) {
      this.adjustSetting(1);
      return;
    }
    if (item === 'news') {
      const news = latestNews();
      if (news) this.state.modal = { kind: 'news', news, failed: null };
      return;
    }
    if (!item || !this.requireLocal()) return;
    if (item === 'passwd') {
      this.state.modal = { kind: 'passwd', current: '', next: '', confirm: '', focus: 0 };
    } else if (item === 'recovery-key') {
      this.state.modal = { kind: 'recovery-key', password: '' };
    } else if (item === 'recover') {
      this.openRecover();
    } else if (item === 'doctor') {
      this.state.modal = { kind: 'doctor', password: '', report: null };
    }
  }

  private openRecover(): void {
    if (!this.requireLocal()) return;
    this.state.modal = { kind: 'recover', phrase: '', next: '', confirm: '', replace: false, focus: 0 };
  }

  private openTokenCreate(): void {
    this.state.modal = { kind: 'token-create', fields: emptyTokenDraft(), focus: 0 };
  }

  private rotateSelectedToken(): void {
    const token = this.state.tokens[this.state.tokenSel];
    if (!token) {
      this.toast(t('aucun jeton à renouveler'), 'info');
      return;
    }
    if (isRevoked(token.status)) {
      this.toast(t('ce jeton est déjà révoqué'), 'info');
      return;
    }
    this.state.modal = {
      kind: 'confirm',
      title: t('renouveler un jeton'),
      message: t('Créer un nouveau jeton pour « {name} » et révoquer l’ancien ?', { name: token.name }),
      action: { kind: 'rotate-token', id: token.id, name: token.name },
    };
  }

  /**
   * Texte collé : jamais des touches. Un saut de ligne n'y vaut pas « Entrée »,
   * et hors d'un champ de saisie le collage est ignoré.
   */
  private handlePaste(raw: string): void {
    const { cols, rows } = terminalSize();
    if (this.state.quit || cols < MIN_COLS || rows < MIN_ROWS) return;
    const text = raw.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    if (!text || !this.acceptsText()) return;

    const modal = this.state.modal;
    // Seule la valeur d'un secret garde ses sauts de ligne (clé SSH, fichier .env).
    if (modal?.kind === 'form' && modal.focus === 2) {
      modal.fields.value += text;
      modal.error = undefined;
      return;
    }
    // Un collage contenant « n » ne doit pas fermer la clé de secours.
    if (modal?.kind === 'recovery') return;
    for (const char of text.replace(/[\n\t]+/g, ' ')) if (isPrintable(char)) this.handleKey(char);
  }

  /** Un champ de saisie a-t-il le curseur ? Partout ailleurs une lettre est un raccourci. */
  private acceptsText(): boolean {
    const modal = this.state.modal;
    if (modal) {
      // Le premier caractère la refermerait, les suivants iraient ailleurs.
      if (this.staleModal(modal)) return false;
      switch (modal.kind) {
        case 'unlock':
        case 'passwd':
        case 'recovery-key':
        case 'init':
        case 'rename':
          return true;
        case 'form':
          return modal.focus !== 1;
        case 'token-create':
          return modal.focus < 3;
        case 'recover':
          return modal.focus < 3;
        case 'doctor':
          return !modal.report;
        case 'connect':
          return modal.step !== 'fingerprint';
        default:
          return false;
      }
    }
    if (this.state.screen === 'onboarding') {
      const setup = this.state.setup;
      return setup.step === 'create' || (setup.step === 'connect' && setup.connectStep !== 'fingerprint');
    }
    return this.state.screen === 'main' && this.state.unlocked && this.state.filtering;
  }

  private staleModal(modal: Modal): boolean {
    return !this.state.unlocked && this.state.screen !== 'onboarding' && needsSession(modal);
  }

  private handleKey(key: string): void {
    if (this.state.quit) return;
    if (key === 'ctrl+c') {
      this.quit();
      return;
    }

    // Ctrl-L verrouille depuis n'importe où, modale comprise : on efface
    // d'abord ce qu'elle contient, puis on verrouille.
    if (key === 'ctrl+l') {
      if (this.state.unlocked) {
        if (this.state.modal?.kind !== 'recovery') closeModal(this.state);
        this.lockNow();
      }
      return;
    }

    // Sous le seuil, l'écran ne dessine plus rien : une frappe ou un collage ne
    // doit pas décider d'une demande d'accès, d'un formulaire ou d'un jeton.
    const { cols, rows } = terminalSize();
    if (cols < MIN_COLS || rows < MIN_ROWS) return;

    if (this.state.modal) {
      // Une modale résiduelle alors que le coffre est verrouillé (état
      // incohérent) est d'abord vidée : aucune touche ne doit y entrer.
      if (this.staleModal(this.state.modal)) {
        closeModal(this.state);
        this.openUnlock();
        return;
      }
      this.handleModal(this.state.modal, key);
      return;
    }

    if (this.state.screen === 'onboarding') {
      this.handleOnboarding(key);
      return;
    }

    if (this.state.screen === 'home') {
      this.handleHome(key);
      return;
    }

    if (this.state.screen === 'help') {
      if (key === 'up' || key === 'k') this.state.helpOffset = Math.max(0, this.state.helpOffset - 1);
      else if (key === 'down' || key === 'j') this.state.helpOffset += 1;
      else if (key === 'pgup') this.state.helpOffset = Math.max(0, this.state.helpOffset - 10);
      else if (key === 'pgdown') this.state.helpOffset += 10;
      else if (key === 'esc' || key === '?' || key === 'enter') this.state.screen = this.helpReturn;
      else if (key === 'q') this.quit();
      return;
    }

    if (this.state.screen === 'settings') {
      this.handleSettings(key);
      return;
    }

    if (this.state.screen === 'contexts') {
      if (key === 'q') {
        this.quit();
        return;
      }
      if (this.openTabForKey(key)) return;
      this.handleContexts(key);
      return;
    }

    if (!this.state.unlocked) {
      if (key === 'enter') this.openUnlock();
      else if (key === 'c' || key === 'ctrl+k') this.openContexts();
      else if (key === 's') this.openSettings();
      else if (key === 'f' && !this.state.remote) this.openRecover();
      else if (key === '?') this.openHelp();
      else if (key === 'q') this.quit();
      return;
    }

    // Les onglets sont dessinés sur tous les écrans : leurs touches doivent
    // donc y répondre partout. Avant, `t`/`c`/`p`/`a`/`s` n'étaient câblés que
    // depuis la liste principale — depuis le détail ou le journal, l'onglet
    // restait affiché et cliquable mais la touche ne faisait rien.
    // Sauf pendant une recherche : « a » ou « t » font alors partie du texte.
    const searching = this.state.screen === 'main' && this.state.filtering;
    if (!searching && this.openTabForKey(key)) return;

    switch (this.state.screen) {
      case 'main':
        this.handleMain(key);
        break;
      case 'detail':
        this.handleDetail(key);
        break;
      case 'tokens':
        this.handleTokens(key);
        break;
      case 'clients':
        this.handleClients(key);
        break;
      case 'audit':
        this.handleAudit(key);
        break;
    }
  }

  private handleOnboarding(key: string): void {
    const setup = this.state.setup;
    if (setup.step === 'welcome') {
      if (key === 'up' || key === 'k') this.state.onboardingSel = clamp(this.state.onboardingSel - 1, 0, 1);
      if (key === 'down' || key === 'j') this.state.onboardingSel = clamp(this.state.onboardingSel + 1, 0, 1);
      if (key === '1') this.state.onboardingSel = 0;
      if (key === '2') this.state.onboardingSel = 1;
      if (key === 'q') this.quit();
      if (key === '?') this.openHelp();
      if (key === 'enter') this.pickOnboarding();
      return;
    }

    // Écrans de présentation : une touche avance, une autre recule.
    if (setup.step === 'intro' || setup.step === 'safety') {
      if (key === 'enter' || key === 'right' || key === 'l' || key === 'space') {
        // intro → safety → create
        setup.step = setup.step === 'intro' ? 'safety' : 'create';
      } else if (key === 'left' || key === 'h' || key === 'esc') {
        setup.step = setup.step === 'safety' ? 'intro' : 'welcome';
      } else if (key === 'q') {
        this.quit();
      } else if (key === '?') {
        this.openHelp();
      }
      return;
    }

    if (setup.step === 'create') {
      this.handleSetupCreate(key);
      return;
    }
    if (setup.step === 'connect') {
      this.handleSetupConnect(key);
      return;
    }
    if (setup.step === 'prefs') this.handleSetupPrefs(key);
    if (setup.step === 'agent') this.handleSetupAgent(key);
  }

  /** Dernière étape du premier lancement : proposer un premier jeton pour un agent. */
  private handleSetupAgent(key: string): void {
    if (key === 'enter') {
      this.leaveSetup();
      this.openTokens();
      this.openTokenCreate();
    } else if (key === 'esc') {
      this.leaveSetup();
      this.toast(t('coffre prêt — un jeton se crée plus tard dans Tokens, touche n'), 'ok');
    } else if (key === '?') {
      this.openHelp();
    }
  }

  private leaveSetup(): void {
    this.state.screen = 'main';
    this.state.setup = initialSetup();
  }

  private handleSetupCreate(key: string): void {
    const setup = this.state.setup;
    if (key !== 'enter') setup.weak = undefined;
    if (key === 'esc') {
      setup.password = '';
      setup.confirm = '';
      setup.error = undefined;
      setup.step = 'welcome';
      return;
    }

    if (key === 'tab' || key === 'up' || key === 'down' || key === 'shift+tab') {
      setup.focus = setup.focus === 0 ? 1 : 0;
      setup.error = undefined;
      return;
    }

    if (key === 'enter') {
      if (setup.focus === 0) {
        setup.focus = 1;
        return;
      }
      if (!setup.password) {
        setup.error = t('mot de passe requis');
        return;
      }
      if (setup.password !== setup.confirm) {
        setup.error = t('les deux saisies ne correspondent pas');
        return;
      }
      if (warnShortPassword(setup)) return;

      const password = setup.password;
      void this.act(async () => {
        try {
          const created = await this.client.initLocal(password);
          setup.password = '';
          setup.confirm = '';
          this.state.unlocked = true;
          this.state.context = this.client.contextName;
          this.state.remote = false;
          setup.step = 'recovery';
          this.state.modal = {
            kind: 'recovery',
            words: created.words,
            fingerprint: created.fingerprint,
            openedAt: Date.now(),
          };
          await this.refresh();
        } catch (error) {
          setup.error = message(error);
        }
      });
      return;
    }

    if (key === 'backspace') {
      if (setup.focus === 0) setup.password = setup.password.slice(0, -1);
      else setup.confirm = setup.confirm.slice(0, -1);
      setup.error = undefined;
      return;
    }

    if (isPrintable(key)) {
      if (setup.focus === 0) setup.password += key;
      else setup.confirm += key;
      setup.error = undefined;
    }
  }

  private handleSetupConnect(key: string): void {
    const setup = this.state.setup;
    if (key === 'esc') {
      setup.error = undefined;
      if (setup.connectStep === 'code') {
        setup.connectStep = 'fingerprint';
        return;
      }
      if (setup.connectStep === 'fingerprint') {
        setup.connectStep = 'host';
        return;
      }
      setup.host = '';
      setup.code = '';
      setup.step = 'welcome';
      return;
    }

    if (setup.connectStep === 'fingerprint') {
      if (key === 'enter') {
        setup.connectStep = 'code';
        setup.error = undefined;
      }
      return;
    }

    if (key === 'backspace') {
      if (setup.connectStep === 'host') setup.host = setup.host.slice(0, -1);
      else setup.code = setup.code.slice(0, -1);
      setup.error = undefined;
      return;
    }

    if (isPrintable(key)) {
      if (setup.connectStep === 'host') {
        if (key !== ' ') setup.host += key;
      } else {
        setup.code += key;
      }
      setup.error = undefined;
      return;
    }

    if (key !== 'enter') return;

    if (setup.connectStep === 'host') {
      const host = setup.host.trim();
      if (!host) {
        setup.error = t('hôte requis');
        return;
      }
      void this.act(async () => {
        try {
          const info = await this.client.probe(host);
          setup.host = host;
          setup.fingerprint = info.fingerprint;
          setup.connectStep = 'fingerprint';
        } catch (error) {
          setup.error = message(error);
        }
      });
      return;
    }

    const host = setup.host.trim();
    const code = setup.code.trim();
    if (!code) {
      setup.error = t('code d’appairage requis');
      return;
    }

    void this.act(async () => {
      try {
        await this.client.pair(host, host, code, setup.fingerprint);
        this.state.context = this.client.contextName;
        this.state.remote = this.client.isRemote;
        this.state.unlocked = false;
        this.clearData();
        setup.code = '';
        setup.step = 'prefs';
        this.toast(t('coffre « {nom} » appairé', { nom: host }), 'ok');
      } catch (error) {
        setup.error = message(error);
      }
    });
  }

  private handleSetupPrefs(key: string): void {
    const setup = this.state.setup;
    if (key === 'up' || key === 'k') {
      setup.prefsSel = Math.max(0, setup.prefsSel - 1) as 0 | 1 | 2;
      return;
    }
    if (key === 'down' || key === 'j') {
      setup.prefsSel = Math.min(2, setup.prefsSel + 1) as 0 | 1 | 2;
      return;
    }
    if (key === 'left' || key === 'h' || key === 'right' || key === 'l') {
      const delta = key === 'left' || key === 'h' ? -1 : 1;
      if (setup.prefsSel === 0) setup.autoLockMinutes = nextAutoLock(setup.autoLockMinutes, delta);
      else if (setup.prefsSel === 1) setup.clipboardSeconds = this.cycleClipboard(setup.clipboardSeconds, delta);
      else {
        setup.lang = setup.lang === 'fr' ? 'en' : 'fr';
        // Live preview: the rest of the setup switches language immediately.
        setLocale(setup.lang);
      }
      return;
    }
    if (key === 'enter') void this.finishSetup();
    if (key === 'esc') this.toast(t('le coffre est déjà créé — ↵ pour terminer'), 'info');
  }

  private cycleClipboard(current: number, delta: number): number {
    const list = CLIPBOARD_CHOICES as readonly number[];
    const exact = list.indexOf(current);
    const index = exact >= 0 ? exact : 0;
    const next = index + delta;
    return list[Math.max(0, Math.min(list.length - 1, next))]!;
  }

  private finishSetup(): void {
    const setup = this.state.setup;
    const autoLockSeconds = setup.autoLockMinutes * 60;
    const clipboardSeconds = setup.clipboardSeconds;

    void this.act(async () => {
      savePreferences(this.client.home, {
        autoLockSeconds,
        clipboardClearSeconds: clipboardSeconds,
        lang: this.state.setup.lang,
        // Rien n'est « nouveau » pour qui vient d'arriver.
        lastVersion: VERSION,
      });
      // Appliqué à chaud au démon, pas seulement au prochain lancement.
      setLocale(this.state.setup.lang || null);
      this.clipboard.setDelay(clipboardSeconds);
      await this.client.setAutoLock(autoLockSeconds);
      if (!this.client.isRemote) process.env.HUSH_AUTO_LOCK = String(autoLockSeconds);

      this.state.modal = null;
      // Un coffre local qu'on vient de créer : on souhaite la bienvenue et on
      // propose un premier jeton avant d'ouvrir la liste.
      if (this.state.unlocked && !this.client.isRemote) {
        await this.refresh();
        this.state.setup.step = 'agent';
        return;
      }
      this.leaveSetup();
      if (this.state.unlocked) {
        await this.refresh();
        this.toast(t('coffre prêt'), 'ok');
      } else {
        this.openUnlock();
        this.toast(t('réglages enregistrés — entre le mot de passe maître'), 'ok');
      }
    });
  }

  private handleSettings(key: string): void {
    switch (key) {
      case 'up':
      case 'k':
        this.state.settingsSel = clamp(this.state.settingsSel - 1, 0, SETTINGS_ITEMS.length - 1);
        break;
      case 'down':
      case 'j':
        this.state.settingsSel = clamp(this.state.settingsSel + 1, 0, SETTINGS_ITEMS.length - 1);
        break;
      case 'left':
      case 'h':
      case 'right':
      case 'l': {
        const item = SETTINGS_ITEMS[this.state.settingsSel];
        if (item) this.adjustSetting(key === 'left' || key === 'h' ? -1 : 1);
        break;
      }
      case 'enter':
        this.activateSetting();
        break;
      case 'esc':
        this.state.screen = 'main';
        break;
      case 'ctrl+l':
        this.lockNow();
        break;
      case '?':
        this.openHelp();
        break;
      case 'q':
        this.quit();
        break;
    }
  }

  private handleMain(key: string): void {
    if (this.state.filtering) {
      if (key === 'esc') {
        this.state.filtering = false;
        this.state.filter = '';
        this.state.sel = 0;
        this.state.listOffset = 0;
      } else if (key === 'enter') {
        this.state.filtering = false;
      } else if (key === 'backspace') {
        this.state.filter = this.state.filter.slice(0, -1);
      } else if (key === 'ctrl+u') {
        this.state.filter = '';
      } else if (isPrintable(key)) {
        this.state.filter += key;
      } else {
        return;
      }

      this.state.sel = 0;
      this.state.listOffset = 0;
      this.clampSelection();
      return;
    }

    switch (key) {
      case 'up':
      case 'k':
        this.move(-1);
        break;
      case 'down':
      case 'j':
        this.move(1);
        break;
      case 'pgup':
        this.move(-this.pageSize());
        break;
      case 'pgdown':
        this.move(this.pageSize());
        break;
      case 'home':
        this.state.sel = 0;
        this.clampSelection();
        break;
      case 'end':
        this.state.sel = Math.max(0, visibleItems(this.state).length - 1);
        this.clampSelection();
        break;
      case 'left':
      case 'h':
        this.setFolder(cycleFolder(this.state, -1));
        break;
      case 'right':
      case 'l':
        this.setFolder(cycleFolder(this.state, 1));
        break;
      case 'enter':
        this.openSelected();
        break;
      case 'n':
        this.openAddForm();
        break;
      case 'e':
        this.editSelected();
        break;
      case 'x':
      case 'delete':
        this.deleteSelected();
        break;
      case 'r':
        // Dans la corbeille, « r » restaure ; après une lecture ratée, il la relance partout.
        if (this.state.folder === 'trash' && this.state.list !== 'failed') this.restoreSelected();
        else void this.act(() => this.refresh());
        break;
      case 'y':
        this.copySelected();
        break;
      case 'v':
        void this.showNextRequest(true);
        break;
      case 'ctrl+l':
        this.lockNow();
        break;
      case '/':
        this.state.filtering = true;
        this.state.filter = '';
        this.state.sel = 0;
        this.state.listOffset = 0;
        break;
      case 'esc':
        if (this.state.filter) {
          this.state.filter = '';
          this.state.sel = 0;
          this.state.listOffset = 0;
          this.clampSelection();
        }
        break;
      case 'q':
        this.quit();
        break;
    }
  }

  private handleDetail(key: string): void {
    switch (key) {
      case 'g':
        this.state.revealed = !this.state.revealed;
        break;
      case 'y':
        if (this.state.detail) this.copyValue(this.state.detail.value);
        break;
      case 'e':
        if (this.state.detail) this.editItem(this.state.detail.name);
        break;
      case 'h':
        if (this.state.detail) this.openHistory(this.state.detail.name);
        break;
      case 'x':
      case 'delete':
        if (this.state.detail) this.confirmRemove(this.state.detail.name);
        break;
      case 'up':
      case 'k':
        this.stepDetail(-1);
        break;
      case 'down':
      case 'j':
        this.stepDetail(1);
        break;
      case 'pgup':
        this.scrollDetail(-1, true);
        break;
      case 'pgdown':
        this.scrollDetail(1, true);
        break;
      case 'esc':
        this.state.screen = 'main';
        this.state.detail = null;
        this.state.revealed = false;
        break;
      case 'ctrl+l':
        this.lockNow();
        break;
      case 'q':
        this.quit();
        break;
    }
  }

  /** Fait défiler la fiche : d'une page au clavier, d'une rangée à la molette. */
  private scrollDetail(direction: -1 | 1, page = false): void {
    const { cols, rows } = terminalSize();
    const body = detailBody(this.state, cols, rows);
    const step = page ? Math.max(1, body.view - 1) : 1;
    this.state.detailScroll = clamp(body.offset + direction * step, 0, body.max);
  }

  private handleTokens(key: string): void {
    const tokens = this.state.tokens;

    // Le panneau de détail défile avant la liste : à 56×15 il ne montre que
    // trois champs sur sept, et `… n de plus` n'offrait aucun moyen de voir
    // les autres. `j`/`↓` reste la navigation de liste quand tout tient.
    const detailRows = 7;
    const { cols, rows } = terminalSize();
    const capacity = tokenPanel(cols, rows, this.state.tokens.length).capacity;
    if (detailRows > capacity && (key === 'down' || key === 'j' || key === 'up' || key === 'k')) {
      const max = detailRows - capacity;
      const step = key === 'down' || key === 'j' ? 1 : -1;
      this.state.tokenOffset = clamp(this.state.tokenOffset + step, 0, max);
      return;
    }

    switch (key) {
      case 'up':
      case 'k':
        this.state.tokenSel = clamp(this.state.tokenSel - 1, 0, Math.max(0, tokens.length - 1));
        this.state.tokenOffset = 0;
        break;
      case 'down':
      case 'j':
        this.state.tokenSel = clamp(this.state.tokenSel + 1, 0, Math.max(0, tokens.length - 1));
        this.state.tokenOffset = 0;
        break;
      case 'x': {
        const token = tokens[this.state.tokenSel];
        if (!token) return;
        if (isRevoked(token.status)) {
          this.toast(t('ce jeton est déjà révoqué'), 'info');
          return;
        }
        this.state.modal = {
          kind: 'confirm',
          title: t('révoquer un jeton'),
          message: t('Révoquer « {name} » ? Ses clés emballées seront détruites immédiatement.', { name: token.name }),
          action: { kind: 'revoke-token', id: token.id, name: token.name },
        };
        break;
      }
      case 'n':
        this.openTokenCreate();
        break;
      case 'o':
        this.rotateSelectedToken();
        break;
      case 'C':
        this.confirmPurgeTokens();
        break;
      case 'r':
        void this.act(async () => {
          this.state.tokens = await this.client.tokens();
          this.state.tokenSel = clamp(this.state.tokenSel, 0, Math.max(0, this.state.tokens.length - 1));
        });
        break;
      case 'esc':
        this.state.screen = 'main';
        break;
      case 'ctrl+l':
        this.lockNow();
        break;
      case 'q':
        this.quit();
        break;
    }
  }

  private handleClients(key: string): void {
    const clients = this.state.clients;

    switch (key) {
      case 'up':
      case 'k':
        this.state.clientSel = clamp(this.state.clientSel - 1, 0, Math.max(0, clients.length - 1));
        break;
      case 'down':
      case 'j':
        this.state.clientSel = clamp(this.state.clientSel + 1, 0, Math.max(0, clients.length - 1));
        break;
      case 'enter':
      case 'x': {
        const client = clients[this.state.clientSel];
        if (!client) return;
        this.state.modal = {
          kind: 'confirm',
          title: t('révoquer un appareil'),
          message: t('Révoquer « {label} » ? Il ne pourra plus parler à ce coffre.', { label: client.label }),
          action: { kind: 'unpair', id: client.id, label: client.label },
        };
        break;
      }
      case 'r':
        void this.act(async () => {
          this.state.clients = await this.client.clients();
        });
        break;
      case 'esc':
        this.state.screen = 'main';
        break;
      case 'ctrl+l':
        this.lockNow();
        break;
      case 'q':
        this.quit();
        break;
    }
  }

  private handleContexts(key: string): void {
    const contexts = this.state.contexts;

    switch (key) {
      case 'up':
      case 'k':
        this.state.ctxSel = clamp(this.state.ctxSel - 1, 0, Math.max(0, contexts.length - 1));
        break;
      case 'down':
      case 'j':
        this.state.ctxSel = clamp(this.state.ctxSel + 1, 0, Math.max(0, contexts.length - 1));
        break;
      case 'enter': {
        const entry = contexts[this.state.ctxSel];
        if (entry) this.useContext(entry.name);
        break;
      }
      case 'n':
        this.state.modal = { kind: 'connect', step: 'host', host: '', code: '' };
        break;
      case 'r':
        this.openRename();
        break;
      case 'a': {
        const local = contexts.find((entry) => entry.name === 'local');
        if (local && local.fingerprint !== '—') {
          this.toast(t('un coffre local existe déjà'), 'info');
          break;
        }
        this.state.modal = { kind: 'init', password: '', confirm: '', focus: 0 };
        break;
      }
      case 'i':
        void this.act(async () => {
          const invite = await this.client.invite();
          this.state.modal = {
            kind: 'invite',
            words: invite.words,
            expiresAt: invite.expires_at,
          };
        });
        break;
      case 'x': {
        const entry = contexts[this.state.ctxSel];
        if (!entry) return;
        if (!entry.remote) {
          this.toast(t('le contexte local ne peut pas être supprimé'), 'info');
          return;
        }
        this.state.modal = {
          kind: 'confirm',
          title: t('oublier un coffre'),
          message: t('Oublier le contexte « {name} » ? Le coffre distant gardera l’appareil appairé jusqu’à « unpair ».', { name: entry.name }),
          action: { kind: 'disconnect', name: entry.name },
        };
        break;
      }
      case 'esc':
        this.state.screen = 'main';
        break;
      case 'ctrl+l':
        this.lockNow();
        break;
    }
  }

  // ---------------------------------------------------------------- actions

  private openUnlock(): void {
    this.state.modal = { kind: 'unlock', input: '' };
  }

  private openHelp(): void {
    this.helpReturn = this.state.screen;
    this.state.helpOffset = 0;
    this.state.screen = 'help';
  }

  private openTokens(): void {
    this.state.screen = 'tokens';
    this.state.tokenSel = 0;
    void this.act(async () => {
      this.state.tokens = await this.client.tokens();
    });
  }

  /** 500 dernières entrées : de quoi remonter loin sans charger un journal entier. */
  private async loadAudit(): Promise<void> {
    this.state.audit = await this.client.audit({ limit: 500, outcome: this.state.auditDenied ? 'denied' : null });
    this.state.auditSel = clamp(this.state.auditSel, 0, Math.max(0, this.state.audit.entries.length - 1));
  }

  /**
   * Écrit tout le journal (pas seulement les 500 lignes affichées) dans
   * `<dossier Hush>/exports/`, sur cette machine, même pour un coffre distant.
   */
  private exportAudit(): void {
    if (this.state.screen !== 'audit') return;
    void this.act(async () => {
      const denied = this.state.auditDenied;
      const report = await this.client.audit({ limit: 0, outcome: denied ? 'denied' : null });
      const doc = buildAuditExport(report, {
        context: this.client.contextName,
        version: VERSION,
        filters: { limit: 0, denied },
      });
      const dir = join(this.client.home, 'exports');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
      const file = join(dir, `hush-audit-${stamp}.json`);
      writeAuditExport(file, doc);
      this.state.modal = {
        kind: 'notice',
        title: t('journal exporté'),
        lines: [
          t('{n} entrées — en clair, sans valeur de secret', { n: doc.entries.length }),
          shortenPath(file, 56),
          '',
          t('Donne ce fichier à ton agent pour le faire auditer.'),
        ],
      };
    });
  }

  private openAudit(): void {
    this.state.screen = 'audit';
    this.state.auditSel = 0;
    void this.act(() => this.loadAudit());
  }

  private toggleAuditDenied(): void {
    if (this.state.screen !== 'audit') return;
    this.state.auditDenied = !this.state.auditDenied;
    this.state.auditSel = 0;
    void this.act(() => this.loadAudit());
  }

  private handleAudit(key: string): void {
    const count = this.state.audit?.entries.length ?? 0;
    const last = Math.max(0, count - 1);
    switch (key) {
      case 'up':
      case 'k':
        this.state.auditSel = clamp(this.state.auditSel - 1, 0, last);
        break;
      case 'down':
      case 'j':
        this.state.auditSel = clamp(this.state.auditSel + 1, 0, last);
        break;
      case 'pgup':
        this.state.auditSel = clamp(this.state.auditSel - 10, 0, last);
        break;
      case 'pgdown':
        this.state.auditSel = clamp(this.state.auditSel + 10, 0, last);
        break;
      case 'home':
        this.state.auditSel = 0;
        break;
      case 'end':
        this.state.auditSel = last;
        break;
      case 'd':
        this.toggleAuditDenied();
        break;
      case 'e':
        this.exportAudit();
        break;
      case 'r':
        void this.act(() => this.loadAudit());
        break;
      case 'esc':
        this.state.screen = 'main';
        break;
      case 'ctrl+l':
        this.lockNow();
        break;
      case 'q':
        this.quit();
        break;
    }
  }

  private openClients(): void {
    this.state.screen = 'clients';
    this.state.clientSel = 0;
    void this.act(async () => {
      this.state.clients = await this.client.clients();
    });
  }

  /** Page d'accueil : le coffre de ce poste ou l'un des distants. */
  private openHome(): void {
    this.state.contexts = this.client.contexts();
    const current = this.state.contexts.findIndex((entry) => entry.current);
    this.state.ctxSel = current >= 0 ? current : 0;
    this.state.modal = null;
    this.state.screen = 'home';
  }

  private handleHome(key: string): void {
    const total = this.state.contexts.length;
    switch (key) {
      case 'up':
      case 'k':
        this.state.ctxSel = clamp(this.state.ctxSel - 1, 0, Math.max(0, total - 1));
        return;
      case 'down':
      case 'j':
        this.state.ctxSel = clamp(this.state.ctxSel + 1, 0, Math.max(0, total - 1));
        return;
      case 'enter':
        this.chooseHome(this.state.ctxSel);
        return;
      case 'n':
        this.state.modal = { kind: 'connect', step: 'host', host: '', code: '' };
        return;
      case 'r':
        this.openRename();
        return;
      case '?':
        this.openHelp();
        return;
      case 'q':
        this.quit();
        return;
    }
    if (/^[1-9]$/.test(key)) {
      const index = Number(key) - 1;
      if (index < total) {
        this.state.ctxSel = index;
        this.chooseHome(index);
      }
    }
  }

  private clickHome(hit: Hit | null): void {
    if (hit?.action !== 'folder' || !hit.key.startsWith('home:')) return;
    const index = Number(hit.key.slice('home:'.length));
    if (!Number.isInteger(index) || index < 0 || index >= this.state.contexts.length) return;
    this.state.ctxSel = index;
    this.chooseHome(index);
  }

  /** Ouvre le coffre choisi : session déjà ouverte, sinon mot de passe. */
  private chooseHome(index: number): void {
    const entry = this.state.contexts[index];
    if (!entry) return;

    if (entry.name !== this.client.contextName) {
      // Le choix de l'accueil est celui de cette session : il ne change pas le
      // coffre que prennent les agents et les scripts.
      this.useContext(entry.name, false);
      return;
    }

    this.state.screen = 'main';
    if (this.state.unlocked) {
      void this.act(async () => {
        await this.refresh();
      });
    } else if (!this.client.hasLocalVault && !this.client.isRemote) {
      this.enterOnboarding();
    } else {
      this.openUnlock();
    }
  }

  /** Renomme le coffre sélectionné. Celui de ce poste garde « local » : c'est un identifiant. */
  private openRename(): void {
    const entry = this.state.contexts[this.state.ctxSel];
    if (!entry) return;
    if (!entry.remote) {
      this.toast(t('le coffre de ce poste ne se renomme pas'), 'info');
      return;
    }
    this.state.modal = { kind: 'rename', from: entry.name, input: entry.name };
  }

  private modalRename(modal: Extract<Modal, { kind: 'rename' }>, key: string): void {
    if (key === 'esc') {
      this.state.modal = null;
      return;
    }
    if (key === 'backspace') {
      modal.input = modal.input.slice(0, -1);
      modal.error = undefined;
      return;
    }
    if (isPrintable(key)) {
      modal.input += key;
      modal.error = undefined;
      return;
    }
    if (key !== 'enter') return;

    try {
      const name = this.client.renameContext(modal.from, modal.input.trim());
      this.state.contexts = this.client.contexts();
      this.state.ctxSel = Math.max(0, this.state.contexts.findIndex((entry) => entry.name === name));
      this.state.context = this.client.contextName;
      this.state.modal = null;
      this.toast(t('« {from} » s’appelle maintenant « {to} »', { from: modal.from, to: name }), 'ok');
    } catch (error) {
      modal.error = message(error);
    }
  }

  private openContexts(): void {
    this.state.contexts = this.client.contexts();
    const current = this.state.contexts.findIndex((entry) => entry.current);
    this.state.ctxSel = current >= 0 ? current : 0;
    this.state.screen = 'contexts';
  }

  private useContext(name: string, persist = true): void {
    void this.act(async () => {
      this.client.useContext(name, persist);
      this.state.context = this.client.contextName;
      this.state.remote = this.client.isRemote;
      this.state.unlocked = false;
      this.clearData();
      this.state.screen = 'main';

      if (!this.client.hasLocalVault && !this.client.isRemote) {
        this.enterOnboarding();
        return;
      }

      this.openUnlock();
      await this.refresh();
    });
  }

  private lockNow(): void {
    void this.act(async () => {
      // Le presse-papiers d'abord : il survit à la fermeture du coffre.
      const cleared = this.clipboard.flush();
      await this.client.lock();
      this.state.unlocked = false;
      this.clearData();
      this.clearScrollback();
      this.state.screen = 'main';
      if (this.state.modal?.kind !== 'recovery') this.openUnlock();
      this.toast(
        cleared === false
          ? t('coffre verrouillé — une valeur copiée peut rester dans le presse-papiers')
          : t('coffre verrouillé'),
        'info',
      );
    });
  }

  private openSelected(): void {
    const item = this.selected();
    if (!item) return;

    if (item.deleted_at !== null) {
      this.toast(t('dans la corbeille : r pour restaurer, x pour purger'), 'info');
      return;
    }

    void this.act(async () => {
      this.state.detail = await this.client.get(item.name);
      this.state.revealed = false;
      this.state.detailScroll = 0;
      this.state.screen = 'detail';
    });
  }

  private stepDetail(delta: number): void {
    const list = visibleItems(this.state);
    if (list.length === 0) return;

    this.state.sel = clamp(this.state.sel + delta, 0, list.length - 1);
    this.clampSelection();
    const item = list[this.state.sel];
    if (!item || item.deleted_at !== null) return;

    void this.act(async () => {
      this.state.detail = await this.client.get(item.name);
      this.state.revealed = false;
      this.state.detailScroll = 0;
    });
  }

  private openAddForm(): void {
    this.state.modal = { kind: 'form', mode: 'add', fields: emptyFields(), focus: 0 };
  }

  private editSelected(): void {
    const item = this.selected();
    if (!item) return;
    if (item.deleted_at !== null) {
      this.toast(t('restaure-le avant de le modifier'), 'info');
      return;
    }
    this.editItem(item.name);
  }

  private editItem(name: string): void {
    void this.act(async () => {
      const item = await this.client.get(name);
      this.state.modal = {
        kind: 'form',
        mode: 'edit',
        original: item.name,
        fields: {
          name: item.name,
          type: item.type as ItemType,
          value: item.value,
          username: item.username ?? '',
          url: item.url ?? '',
          tags: item.tags.join(', '),
          notes: item.notes ?? '',
        },
        focus: 0,
      };
    });
  }

  private deleteSelected(): void {
    const item = this.selected();
    if (!item) return;

    if (this.state.folder === 'trash') {
      this.state.modal = {
        kind: 'confirm',
        title: t('suppression définitive'),
        message: t('Supprimer définitivement « {name} » et tout son historique ?', { name: item.name }),
        action: { kind: 'purge', name: item.name },
      };
      return;
    }

    this.confirmRemove(item.name);
  }

  private confirmRemove(name: string): void {
    this.state.modal = {
      kind: 'confirm',
      title: t('corbeille'),
      message: t('Déplacer « {name} » dans la corbeille ? Il restera restaurable.', { name }),
      action: { kind: 'rm', name },
    };
  }

  private restoreSelected(): void {
    const item = this.selected();
    if (!item) return;

    void this.act(async () => {
      await this.client.restore(item.name);
      this.toast(t('{nom} restauré', { nom: item.name }), 'ok');
      await this.refresh();
    });
  }

  private copySelected(): void {
    const item = this.selected();
    if (!item) return;

    if (item.deleted_at !== null) {
      this.toast(t('un item en corbeille ne se lit plus'), 'info');
      return;
    }

    void this.act(async () => {
      const full = await this.client.get(item.name);
      this.copyValue(full.value);
    });
  }

  private copyValue(value: string): void {
    void this.act(async () => {
      const delay = await this.clipboard.copy(value);
      if (delay === null) this.toast(t('presse-papiers indisponible'), 'err');
      else this.toast(delay > 0 ? t('valeur copiée — effacée dans {n} s', { n: delay }) : t('valeur copiée dans le presse-papiers'), 'ok');
    });
  }

  private openHistory(name: string): void {
    void this.act(async () => {
      const history = await this.client.history(name);
      this.state.modal = {
        kind: 'history',
        name,
        versions: history.versions,
        sel: 0,
      };
    });
  }

  // ---------------------------------------------------------------- modales

  private handleModal(modal: Modal, key: string): void {
    switch (modal.kind) {
      case 'unlock':
        this.modalUnlock(modal, key);
        break;
      case 'form':
        this.modalForm(modal, key);
        break;
      case 'proposal':
        this.modalProposal(modal, key);
        break;
      case 'request':
        this.modalRequest(modal, key);
        break;
      case 'confirm':
        if (key === 'y' || key === 'enter') {
          this.state.modal = null;
          this.runAction(modal.action);
        } else if (key === 'n' || key === 'esc') {
          this.state.modal = null;
        }
        break;
      case 'history':
        this.modalHistory(modal, key);
        break;
      case 'token':
        if (key === 'y') {
          void this.act(async () => {
            const delay = await this.clipboard.copy(modal.token);
            if (delay === null) this.toast(t('presse-papiers indisponible'), 'err');
            else this.toast(delay > 0 ? t('jeton copié — effacé dans {n} s', { n: delay }) : t('jeton copié'), 'ok');
          });
        } else if (key === 'esc' || key === 'enter') {
          this.state.modal = null;
        }
        break;
      case 'invite':
        if (key === 'esc' || key === 'enter') this.state.modal = null;
        break;
      case 'recovery': {
        // Si la clé ne tient pas à l'écran, aucune touche ne doit la perdre :
        // elle n'est affichée qu'une fois, l'utilisateur doit d'abord agrandir.
        const { cols, rows } = terminalSize();
        if (!recoveryFits(cols, rows, modal.words)) break;
        // « n » (noté) seulement, après un délai : un Entrée tenu pendant la
        // vérification du mot de passe fermait la clé avant qu'on la voie.
        if (key !== 'n' && key !== 'N') {
          if (key === 'enter' || key === 'esc') this.toast(t('note les 24 mots, puis n'), 'info');
          break;
        }
        if (Date.now() - modal.openedAt < RECOVERY_ARM_MS) break;
        closeModal(this.state);
        if (this.state.screen === 'onboarding' && this.state.setup.step === 'recovery') {
          this.state.setup.step = 'prefs';
          break;
        }
        this.state.screen = 'main';
        // Verrouillé pendant la lecture des mots : retour à l'écran de déverrouillage.
        if (!this.state.unlocked) this.openUnlock();
        else void this.act(() => this.refresh());
        break;
      }
      case 'init':
        this.modalInit(modal, key);
        break;
      case 'connect':
        this.modalConnect(modal, key);
        break;
      case 'rename':
        this.modalRename(modal, key);
        break;
      case 'notice':
        if (key === 'esc' || key === 'enter') this.state.modal = null;
        break;
      case 'news':
        if (key === 'esc' || key === 'enter') this.state.modal = null;
        else if (key === 's') this.followNews(modal, 'site');
        else if (key === 'g') this.followNews(modal, 'github');
        break;
      case 'token-create':
        this.modalTokenCreate(modal, key);
        break;
      case 'passwd':
        this.modalPasswd(modal, key);
        break;
      case 'recover':
        this.modalRecover(modal, key);
        break;
      case 'recovery-key':
        this.modalRecoveryKey(modal, key);
        break;
      case 'doctor':
        this.modalDoctor(modal, key);
        break;
    }
  }

  private modalTokenCreate(modal: Extract<Modal, { kind: 'token-create' }>, key: string): void {
    const last = TOKEN_FIELD_COUNT - 1;
    if (key === 'esc') {
      this.state.modal = null;
      return;
    }
    if (key === 'tab' || key === 'down') {
      modal.focus = (modal.focus + 1) % (last + 1);
      modal.error = undefined;
      return;
    }
    if (key === 'shift+tab' || key === 'up') {
      modal.focus = (modal.focus + last) % (last + 1);
      modal.error = undefined;
      return;
    }
    if (key === 'left' || key === 'right' || key === 'h' || key === 'l') {
      if (modal.focus >= 3) {
        const delta = key === 'left' || key === 'h' ? -1 : 1;
        this.cycleTokenField(modal, delta);
        return;
      }
      // Tags et items : proposer ceux qui existent déjà, sans interdire d'en écrire un.
      if ((key === 'left' || key === 'right') && (modal.focus === 1 || modal.focus === 2)) {
        const delta = key === 'left' ? -1 : 1;
        if (modal.focus === 1) modal.fields.tags = cycleList(modal.fields.tags, this.state.tags, delta);
        else modal.fields.items = cycleList(modal.fields.items, this.state.items.map((item) => item.name), delta);
        modal.error = undefined;
        return;
      }
      if (key === 'left' || key === 'right') return;
    }
    if (key === 'enter') {
      if (modal.focus < last) {
        modal.focus += 1;
        modal.error = undefined;
        return;
      }
      void this.submitToken(modal);
      return;
    }
    if (modal.focus >= 3) return;
    const fields = modal.fields;
    const write = (_current: string, next: string): void => {
      if (modal.focus === 0) fields.name = next;
      else if (modal.focus === 1) fields.tags = next;
      else fields.items = next;
      modal.error = undefined;
    };
    const current = [fields.name, fields.tags, fields.items][modal.focus] ?? '';
    if (key === 'backspace') write(current, current.slice(0, -1));
    else if (key === 'ctrl+u') write(current, '');
    else if (isPrintable(key)) write(current, current + key);
  }

  private cycleTokenField(modal: Extract<Modal, { kind: 'token-create' }>, delta: number): void {
    const fields = modal.fields;
    modal.error = undefined;
    if (modal.focus === 3) {
      const choices = ['', ...ITEM_TYPES] as const;
      const next = cycleChoice(choices, fields.types, delta);
      fields.types = next;
      return;
    }
    if (modal.focus === 4) fields.ttl = cycleChoice(TOKEN_TTL_CHOICES, fields.ttl, delta);
    else if (modal.focus === 5) fields.uses = cycleChoice(tokenUseChoices(), fields.uses, delta);
    else fields.sensitive = fields.sensitive === 'oui' ? '' : 'oui';
  }

  private async submitToken(modal: Extract<Modal, { kind: 'token-create' }>): Promise<void> {
    const fields = modal.fields;
    const name = fields.name.trim() || 'agent';
    const tags = parseTags(fields.tags);
    const items = parseTags(fields.items);
    const types = parseTags(fields.types);
    if (tags.length === 0 && items.length === 0) {
      modal.error = t('au moins un tag ou un item');
      return;
    }
    const unknown = types.find((type) => !isItemType(type));
    if (unknown) {
      modal.error = t('type inconnu : {unknown}', { unknown });
      return;
    }
    let ttlSeconds: number;
    try {
      ttlSeconds = parseTtl(fields.ttl.trim() || '1h');
    } catch (error) {
      modal.error = message(error);
      return;
    }
    const rawUses = fields.uses.trim();
    const uses =
      rawUses === '' || rawUses === 'illimité' || rawUses === 'unlimited' ? null : Number(rawUses);
    if (uses !== null && (!Number.isInteger(uses) || uses < 1)) {
      modal.error = t('usages : un entier, ou vide pour illimité');
      return;
    }

    this.state.busy = true;
    this.render();
    try {
      const created = await this.client.createToken({
        name,
        tags,
        types,
        items,
        ttlSeconds,
        uses,
        sensitiveOk: fields.sensitive === 'oui',
      });
      this.state.tokens = await this.client.tokens();
      this.state.modal = {
        kind: 'token',
        title: t('jeton créé'),
        name: created.name,
        token: created.token,
        expiresAt: created.expires_at,
        wrapped: created.items_wrapped,
        sensitive: created.sensitive,
        sensitiveCovered: created.sensitive_covered === true,
      };
    } catch (error) {
      modal.error = message(error);
    } finally {
      this.state.busy = false;
      this.render();
    }
  }

  private modalPasswd(modal: Extract<Modal, { kind: 'passwd' }>, key: string): void {
    if (key === 'esc') {
      if (modal.forced) {
        this.toast(t('choisis ton mot de passe pour continuer'), 'info');
        return;
      }
      this.state.modal = null;
      return;
    }
    if (key === 'tab' || key === 'down' || key === 'up' || key === 'shift+tab') {
      const delta = key === 'up' || key === 'shift+tab' ? -1 : 1;
      modal.focus = ((modal.focus + delta + 3) % 3) as 0 | 1 | 2;
      modal.error = undefined;
      return;
    }
    if (key === 'enter') {
      if (modal.focus < 2) {
        modal.focus = (modal.focus + 1) as 0 | 1 | 2;
        return;
      }
      if (!modal.current || !modal.next) {
        modal.error = t('mot de passe requis');
        return;
      }
      if (modal.next !== modal.confirm) {
        modal.error = t('les deux saisies ne correspondent pas');
        return;
      }
      const current = modal.current;
      const next = modal.next;
      void this.act(async () => {
        try {
          const words = await this.client.changePassword(current, next);
          modal.current = '';
          modal.next = '';
          modal.confirm = '';
          this.state.modal = null;
          if (words) {
            // Coffre installé par un agent : la clé de secours est neuve, et vue d'abord par son propriétaire.
            this.state.modal = { kind: 'recovery', words, fingerprint: t('remplace l’ancienne'), openedAt: Date.now() };
            this.toast(t('mot de passe choisi'), 'ok');
            return;
          }
          this.toast(
            next.length < 12
              ? t('mot de passe changé — il est court')
              : t('mot de passe changé'),
            next.length < 12 ? 'info' : 'ok',
          );
        } catch (error) {
          modal.error = message(error);
        }
      });
      return;
    }
    this.editSecret(modal, key);
  }

  private editSecret(
    modal: { current?: string; next?: string; confirm?: string; password?: string; focus?: number; error?: string },
    key: string,
  ): void {
    const focus = modal.focus ?? 0;
    const field = modal.password !== undefined && modal.current === undefined
      ? 'password'
      : focus === 0
        ? 'current'
        : focus === 1
          ? 'next'
          : 'confirm';
    const value = (modal as Record<string, string | undefined>)[field] ?? '';
    if (key === 'backspace') {
      (modal as Record<string, string>)[field] = value.slice(0, -1);
      modal.error = undefined;
    } else if (isPrintable(key)) {
      (modal as Record<string, string>)[field] = value + key;
      modal.error = undefined;
    }
  }

  private modalRecover(modal: Extract<Modal, { kind: 'recover' }>, key: string): void {
    if (key === 'esc') {
      this.state.modal = null;
      return;
    }
    if (key === 'tab' || key === 'down' || key === 'up' || key === 'shift+tab') {
      const delta = key === 'up' || key === 'shift+tab' ? -1 : 1;
      modal.focus = ((modal.focus + delta + 4) % 4) as 0 | 1 | 2 | 3;
      modal.error = undefined;
      return;
    }
    if ((key === 'left' || key === 'right' || key === 'h' || key === 'l') && modal.focus === 3) {
      modal.replace = !modal.replace;
      return;
    }
    if (key === 'enter') {
      if (modal.focus < 3) {
        modal.focus = (modal.focus + 1) as 0 | 1 | 2 | 3;
        return;
      }
      if (!modal.phrase.trim() || !modal.next) {
        modal.error = t('clé de secours et nouveau mot de passe requis');
        return;
      }
      if (modal.next !== modal.confirm) {
        modal.error = t('les deux saisies ne correspondent pas');
        return;
      }
      const phrase = modal.phrase;
      const next = modal.next;
      const replace = modal.replace;
      void this.act(async () => {
        try {
          const words = await this.client.recover(phrase, next, replace);
          modal.phrase = '';
          modal.next = '';
          modal.confirm = '';
          if (words) {
            // Un coffre provisoire change de clé maîtresse, ce qui ferme la session
            // du démon : les mots doivent survivre à ce verrouillage.
            this.state.modal = { kind: 'recovery', words, fingerprint: t('remplace l’ancienne'), openedAt: Date.now() };
          } else {
            this.state.modal = null;
            this.toast(t('coffre récupéré — nouveau mot de passe en place'), 'ok');
          }
        } catch (error) {
          modal.error = message(error);
        }
      });
      return;
    }
    if (modal.focus === 3) return;
    const value = modal.focus === 0 ? modal.phrase : modal.focus === 1 ? modal.next : modal.confirm;
    const next = key === 'backspace' ? value.slice(0, -1) : isPrintable(key) ? value + key : null;
    if (next === null) return;
    if (modal.focus === 0) modal.phrase = next;
    else if (modal.focus === 1) modal.next = next;
    else modal.confirm = next;
    modal.error = undefined;
  }

  private modalRecoveryKey(modal: Extract<Modal, { kind: 'recovery-key' }>, key: string): void {
    if (key === 'esc') {
      this.state.modal = null;
      return;
    }
    if (key === 'enter') {
      if (!modal.password) {
        modal.error = t('mot de passe requis');
        return;
      }
      const password = modal.password;
      void this.act(async () => {
        try {
          const words = await this.client.rotateRecovery(password);
          modal.password = '';
          this.state.modal = { kind: 'recovery', words, fingerprint: t('remplace l’ancienne'), openedAt: Date.now() };
        } catch (error) {
          modal.error = message(error);
        }
      });
      return;
    }
    if (key === 'backspace') {
      modal.password = modal.password.slice(0, -1);
      modal.error = undefined;
    } else if (isPrintable(key)) {
      modal.password += key;
      modal.error = undefined;
    }
  }

  private modalDoctor(modal: Extract<Modal, { kind: 'doctor' }>, key: string): void {
    if (key === 'esc') {
      modal.password = '';
      this.state.modal = null;
      return;
    }
    if (modal.report) {
      if (key === 's' && modal.report.integrity !== 'ok') {
        const password = modal.password;
        this.state.modal = {
          kind: 'confirm',
          title: 'resceller',
          message: t('Accepter l’état actuel du coffre comme référence ? Seulement si le changement est connu.'),
          action: { kind: 'reseal', password },
        };
      }
      return;
    }
    if (key === 'enter') {
      if (!modal.password) {
        modal.error = t('mot de passe requis');
        return;
      }
      const password = modal.password;
      void this.act(async () => {
        try {
          modal.report = await this.client.doctor(password);
          modal.error = undefined;
        } catch (error) {
          modal.error = message(error);
        }
      });
      return;
    }
    if (key === 'backspace') {
      modal.password = modal.password.slice(0, -1);
      modal.error = undefined;
    } else if (isPrintable(key)) {
      modal.password += key;
      modal.error = undefined;
    }
  }

  /**
   * Coffre installé par un agent (`hush init --provisional`) : la première
   * connexion impose de choisir son propre mot de passe, sans écran intermédiaire.
   */
  private enforceOwnerPassword(known = ''): void {
    if (!this.state.unlocked || this.state.modal || !this.client.isProvisional()) return;
    this.state.modal = { kind: 'passwd', current: known, next: '', confirm: '', focus: known ? 1 : 0, forced: true };
    this.toast(t('coffre provisoire : choisis ton mot de passe'), 'info');
  }

  private modalUnlock(modal: Extract<Modal, { kind: 'unlock' }>, key: string): void {
    if (key === 'esc') {
      this.state.modal = null;
      return;
    }

    if (key === 'backspace') {
      modal.input = modal.input.slice(0, -1);
      modal.error = undefined;
      return;
    }

    if (key === 'enter') {
      const password = modal.input;
      if (!password) {
        modal.error = t('mot de passe requis');
        return;
      }

      void this.act(async () => {
        try {
          await this.client.unlock(password);
          modal.input = '';
          this.state.unlocked = true;
          this.state.modal = null;
          this.toast(
            this.client.isRemote
              ? t('connecté à {nom}', { nom: this.client.contextName })
              : t('coffre déverrouillé'),
            'ok',
          );
          await this.refresh();
          this.enforceOwnerPassword(password);
          this.offerNews();
        } catch (error) {
          modal.error = message(error);
          modal.input = '';
        }
      });
      return;
    }

    if (isPrintable(key)) {
      modal.input += key;
      modal.error = undefined;
    }
  }

  private modalForm(modal: Extract<Modal, { kind: 'form' }>, key: string): void {
    const last = FORM_LABELS.length - 1;

    if (key === 'esc') {
      this.state.modal = null;
      return;
    }

    if (key === 'tab' || key === 'down') {
      modal.focus = (modal.focus + 1) % (last + 1);
      modal.error = undefined;
      return;
    }

    if (key === 'shift+tab' || key === 'up') {
      modal.focus = (modal.focus + last) % (last + 1);
      modal.error = undefined;
      return;
    }

    if (key === 'left' || key === 'right') {
      const delta = key === 'right' ? 1 : -1;
      if (modal.focus === 1) {
        const index = ITEM_TYPES.indexOf(modal.fields.type);
        modal.fields.type = ITEM_TYPES[(index + delta + ITEM_TYPES.length) % ITEM_TYPES.length]!;
      } else if (modal.focus === 5) {
        // Les tags qui existent déjà, ou rien pour en écrire un nouveau.
        modal.fields.tags = cycleList(modal.fields.tags, this.state.tags, delta);
        modal.error = undefined;
      }
      return;
    }

    if (key === 'enter') {
      if (modal.focus < last) {
        modal.focus += 1;
        modal.error = undefined;
        return;
      }
      void this.submitForm(modal);
      return;
    }

    if (this.editField(modal.fields, modal.focus, key)) modal.error = undefined;
  }

  private modalHistory(modal: Extract<Modal, { kind: 'history' }>, key: string): void {
    const rows = modal.versions.slice().reverse();

    if (key === 'esc') {
      this.state.modal = null;
      return;
    }

    if (key === 'up' || key === 'k') {
      modal.sel = clamp(modal.sel - 1, 0, Math.max(0, rows.length - 1));
      return;
    }

    if (key === 'down' || key === 'j') {
      modal.sel = clamp(modal.sel + 1, 0, Math.max(0, rows.length - 1));
      return;
    }

    if (key === 'enter') {
      const version = rows[modal.sel];
      if (!version) return;
      if (version.current) {
        this.toast(t('c’est déjà la version courante'), 'info');
        return;
      }

      this.state.modal = {
        kind: 'confirm',
        title: 'rollback',
        message: t('Revenir à la version {version} de « {name} » ? Une nouvelle version sera créée.', { version: version.version, name: modal.name }),
        action: { kind: 'rollback', name: modal.name, version: version.version },
      };
    }
  }

  private modalInit(modal: Extract<Modal, { kind: 'init' }>, key: string): void {
    if (key !== 'enter') modal.weak = undefined;
    if (key === 'esc') {
      this.state.modal = null;
      return;
    }

    if (key === 'tab' || key === 'up' || key === 'down' || key === 'shift+tab') {
      modal.focus = modal.focus === 0 ? 1 : 0;
      modal.error = undefined;
      return;
    }

    if (key === 'enter') {
      if (modal.focus === 0) {
        modal.focus = 1;
        return;
      }

      if (!modal.password) {
        modal.error = t('mot de passe requis');
        return;
      }
      if (modal.password !== modal.confirm) {
        modal.error = t('les deux saisies ne correspondent pas');
        return;
      }
      if (warnShortPassword(modal)) return;

      void this.act(async () => {
        try {
          const created = await this.client.initLocal(modal.password);
          modal.password = '';
          modal.confirm = '';
          this.state.unlocked = true;
          this.state.context = this.client.contextName;
          this.state.remote = this.client.isRemote;
          this.state.screen = 'main';
          this.state.modal = {
            kind: 'recovery',
            words: created.words,
            fingerprint: created.fingerprint,
            openedAt: Date.now(),
          };
          await this.refresh();
        } catch (error) {
          modal.error = message(error);
        }
      });
      return;
    }

    if (key === 'backspace') {
      if (modal.focus === 0) modal.password = modal.password.slice(0, -1);
      else modal.confirm = modal.confirm.slice(0, -1);
      modal.error = undefined;
      return;
    }

    if (isPrintable(key)) {
      if (modal.focus === 0) modal.password += key;
      else modal.confirm += key;
      modal.error = undefined;
    }
  }

  private modalConnect(modal: Extract<Modal, { kind: 'connect' }>, key: string): void {
    if (key === 'esc') {
      this.state.modal = null;
      return;
    }

    if (modal.step === 'fingerprint') {
      if (key === 'enter') {
        modal.step = 'code';
        modal.error = undefined;
      }
      return;
    }

    if (key === 'backspace') {
      if (modal.step === 'host') modal.host = modal.host.slice(0, -1);
      else modal.code = modal.code.slice(0, -1);
      modal.error = undefined;
      return;
    }

    if (isPrintable(key)) {
      if (modal.step === 'host') modal.host += key;
      else modal.code += key;
      modal.error = undefined;
      return;
    }

    if (key !== 'enter') return;

    if (modal.step === 'host') {
      const host = modal.host.trim();
      if (!host) {
        modal.error = t('hôte requis');
        return;
      }

      void this.act(async () => {
        try {
          const info = await this.client.probe(host);
          modal.host = host;
          modal.fingerprint = info.fingerprint;
          modal.step = 'fingerprint';
        } catch (error) {
          modal.error = message(error);
        }
      });
      return;
    }

    const host = modal.host.trim();
    const code = modal.code.trim();
    const fp = modal.fingerprint ?? '';
    if (!code) {
      modal.error = t('code d’appairage requis');
      return;
    }

    void this.act(async () => {
      try {
        await this.client.pair(host, host, code, fp);
        this.state.context = this.client.contextName;
        this.state.remote = this.client.isRemote;
        this.state.unlocked = false;
        this.state.screen = 'main';
        this.clearData();
        this.state.modal = { kind: 'unlock', input: '' };
        this.toast(t('coffre « {nom} » appairé — entre le mot de passe maître', { nom: host }), 'ok');
      } catch (error) {
        modal.error = message(error);
      }
    });
  }

  /** Met à jour le champ focalisé. Renvoie false si la touche n'édite pas. */
  private editField(fields: FormFields, focus: number, key: string): boolean {
    if (key === 'backspace') {
      switch (focus) {
        case 0:
          fields.name = fields.name.slice(0, -1);
          break;
        case 2:
          fields.value = fields.value.slice(0, -1);
          break;
        case 3:
          fields.username = fields.username.slice(0, -1);
          break;
        case 4:
          fields.url = fields.url.slice(0, -1);
          break;
        case 5:
          fields.tags = fields.tags.slice(0, -1);
          break;
        case 6:
          fields.notes = fields.notes.slice(0, -1);
          break;
      }
      return true;
    }

    if (key === 'ctrl+u') {
      switch (focus) {
        case 0:
          fields.name = '';
          break;
        case 2:
          fields.value = '';
          break;
        case 3:
          fields.username = '';
          break;
        case 4:
          fields.url = '';
          break;
        case 5:
          fields.tags = '';
          break;
        case 6:
          fields.notes = '';
          break;
      }
      return true;
    }

    if (!isPrintable(key) || focus === 1) return false;

    switch (focus) {
      case 0:
        fields.name += key;
        break;
      case 2:
        fields.value += key;
        break;
      case 3:
        fields.username += key;
        break;
      case 4:
        fields.url += key;
        break;
      case 5:
        fields.tags += key;
        break;
      case 6:
        fields.notes += key;
        break;
    }
    return true;
  }

  private async submitForm(modal: Extract<Modal, { kind: 'form' }>): Promise<void> {
    const fields = modal.fields;
    const name = fields.name.trim();
    const type = fields.type;

    if (!name) {
      modal.error = t('le nom est requis');
      return;
    }

    if (!fields.value && type !== 'note') {
      modal.error = t('la valeur est requise');
      return;
    }

    const tags = parseTags(fields.tags);
    this.state.busy = true;
    this.render();

    try {
      if (modal.mode === 'add') {
        await this.client.add({
          name,
          type,
          value: fields.value,
          tags,
          ...(fields.username ? { username: fields.username } : {}),
          ...(fields.url ? { url: fields.url } : {}),
          ...(fields.notes ? { notes: fields.notes } : {}),
        });
        this.toast(t('{nom} ajouté', { nom: name }), 'ok');
      } else {
        await this.client.edit(modal.original ?? name, {
          name,
          type,
          value: fields.value,
          username: fields.username || null,
          url: fields.url || null,
          notes: fields.notes || null,
          tags,
        });
        this.toast(t('{nom} mis à jour', { nom: name }), 'ok');
      }

      this.state.modal = null;
      await this.refresh();

      if (this.state.screen === 'detail') {
        this.state.detail = await this.client.get(name).catch(() => null);
        this.state.revealed = false;
      }
    } catch (error) {
      modal.error = message(error);
    } finally {
      this.state.busy = false;
      this.render();
    }
  }

  // ---------------------------------------------------------------- actions (confirmées)

  private runAction(action: PendingAction): void {
    switch (action.kind) {
      case 'rm':
        void this.act(async () => {
          await this.client.remove(action.name);
          this.toast(t('{nom} dans la corbeille', { nom: action.name }), 'ok');
          if (this.state.screen === 'detail') {
            this.state.screen = 'main';
            this.state.detail = null;
          }
          await this.refresh();
        });
        break;
      case 'purge':
        void this.act(async () => {
          await this.client.purge(action.name);
          this.toast(t('{nom} supprimé définitivement', { nom: action.name }), 'ok');
          await this.refresh();
        });
        break;
      case 'restore':
        void this.act(async () => {
          await this.client.restore(action.name);
          this.toast(t('{nom} restauré', { nom: action.name }), 'ok');
          await this.refresh();
        });
        break;
      case 'revoke-token':
        void this.act(async () => {
          await this.client.revokeToken(action.id);
          this.toast(t('jeton {nom} révoqué', { nom: action.name }), 'ok');
          this.state.tokens = await this.client.tokens();
        });
        break;
      case 'purge-tokens':
        void this.act(async () => {
          const result = await this.client.purgeTokens();
          this.state.tokens = await this.client.tokens();
          this.state.tokenSel = clamp(this.state.tokenSel, 0, Math.max(0, this.state.tokens.length - 1));
          this.toast(t('{n} jeton(s) effacé(s)', { n: result.removed }), 'ok');
        });
        break;
      case 'rotate-token':
        void this.act(async () => {
          const token = this.state.tokens.find((entry) => entry.id === action.id);
          if (!token) return;
          const created = await this.client.rotateToken(token);
          this.state.tokens = await this.client.tokens();
          this.state.modal = {
            kind: 'token',
            title: t('jeton renouvelé'),
            name: created.name,
            token: created.token,
            expiresAt: created.expires_at,
            wrapped: created.items_wrapped,
            sensitive: created.sensitive,
            sensitiveCovered: created.sensitive_covered === true,
          };
        });
        break;
      case 'unpair':
        void this.act(async () => {
          await this.client.unpair(action.id);
          this.toast(t('appareil {nom} révoqué', { nom: action.label }), 'ok');
          this.state.clients = await this.client.clients();
        });
        break;
      case 'disconnect':
        void this.act(async () => {
          this.client.disconnect(action.name);
          this.state.context = this.client.contextName;
          this.state.remote = this.client.isRemote;
          this.state.unlocked = false;
          this.clearData();
          this.state.screen = 'main';
          this.state.contexts = this.client.contexts();
          if (!this.client.hasLocalVault && !this.client.isRemote) {
            this.enterOnboarding();
          } else {
            await this.refresh();
            this.openUnlock();
          }
        });
        break;
      case 'reseal':
        void this.act(async () => {
          const report = await this.client.doctor(action.password, true);
          this.state.modal = { kind: 'doctor', password: '', report };
          this.toast(report.integrity === 'ok' ? t('coffre rescellé') : t('sceau recalculé'), 'ok');
        });
        break;
      case 'rollback':
        void this.act(async () => {
          await this.client.rollback(action.name, action.version);
          this.toast(t('{nom} revenu à la version {version}', { nom: action.name, version: action.version }), 'ok');
          await this.refresh();
          if (this.state.screen === 'detail') {
            this.state.detail = await this.client.get(action.name).catch(() => null);
          }
        });
        break;
    }
  }
}

export async function runTui(options: TuiOptions): Promise<void> {
  const app = new TuiApp(options.home, options.context);
  await app.run();
}
