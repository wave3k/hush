// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * La nouvelle TUI (OpenTUI), activée par HUSH_TUI=next ; la TUI classique reste
 * le défaut, et garde le premier lancement, les coffres distants, la clé de
 * secours et le rescellement.
 *
 * Deux règles pour rester fluide : une touche n'attend jamais le coffre, et la
 * page s'affiche avant que ses données soient arrivées.
 *
 * N'importer ce module qu'après `prepareOpenTui` (voir native.ts).
 */
import { createCliRenderer, FrameBufferRenderable } from '@opentui/core';
import { ClipboardGuard, clipboardClearSeconds } from '../clipboard.ts';
import { envVar } from '../env.ts';
import { HushError } from '../errors.ts';
import { findLauncher } from '../approvalWindow.ts';
import { loadConfig, savePreferences } from '../config.ts';
import { markVersionSeen, openNews, pendingNews } from '../news.ts';
import { doctorLines } from '../doctor.ts';
import { getLocale, localeForced, setLocale, t } from '../i18n.ts';
import { formatDate } from '../output.ts';
import type { Proposal } from '../proposals.ts';
import { safeText } from '../text.ts';
import { TuiClient } from '../tui/client.ts';
import { GRANT_TTL_CHOICES, GRANT_USES_CHOICES, onlyDeleted, sameRequestView } from '../tui/state.ts';
import { itemForm, itemOptions, newPassword, passwordForm, read, tokenOptions, type Form } from './forms.ts';
import { clampSelection, forget, goTo, handleKey, initialState, isToggle, open, paste, PAGES, TOGGLES, visible, type Act, type Command, type Modal, type Page, type State, type Toggle } from './model.ts';
import { setMotion } from './motion.ts';
import { Painter } from './painter.ts';
import { nextRequest, openRequest, sheet, type RequestView } from './request.ts';
import { animating, paint, type Zone } from './screens.ts';

const STAMP_MS = 1100;
const FRAME_MS = 16;

const message = (error: unknown): string => safeText(error instanceof Error ? error.message : String(error));

export async function runTuiNext(home: string, context?: string): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new HushError(t('la TUI demande un terminal interactif (TTY absent)'));

  const client = new TuiClient(home, context);
  if (client.isRemote) throw new HushError(t('la nouvelle TUI ne gère que le coffre local pour l’instant'));
  if (!client.hasLocalVault) throw new HushError(t('aucun coffre ici : crée-le avec « hush init »'));

  const clipEnv = envVar('CLIPBOARD_CLEAR');
  const clipDelay = clipEnv ? clipboardClearSeconds() : (client.config.preferences.clipboardClearSeconds ?? clipboardClearSeconds());
  const clipboard = new ClipboardGuard(clipDelay);

  const state: State = initialState(client.contextName);
  state.settings.clipboardSeconds = clipDelay;
  const saved = client.config.preferences;
  for (const id of TOGGLES) state.settings[id] = saved[id];
  setMotion(saved.animations);
  let closed = false;
  let zones: Zone[] = [];
  let frameTimer: ReturnType<typeof setTimeout> | null = null;
  let done: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => (done = resolve));

  const renderer = await createCliRenderer({
    exitOnCtrlC: true,
    consoleMode: 'disabled',
    maxFps: 60,
    useMouse: saved.mouse,
    onDestroy: () => {
      closed = true;
      clearInterval(ticker);
      if (frameTimer) clearTimeout(frameTimer);
      clipboard.flush();
      done();
    },
  });
  process.once('exit', () => clipboard.flush());

  const frame = new FrameBufferRenderable(renderer, { id: 'hush', width: renderer.width, height: renderer.height });
  renderer.root.add(frame);
  const painter = new Painter(frame.frameBuffer);
  const size = () => ({ cols: renderer.width, rows: renderer.height });

  /** Peint maintenant ; tant que quelque chose bouge, programme l'image suivante. */
  const draw = (): void => {
    if (closed) return;
    const now = Date.now();
    zones = paint(painter, state, now);
    renderer.requestRender();
    if (animating(state, now) && !frameTimer) {
      frameTimer = setTimeout(() => {
        frameTimer = null;
        draw();
      }, FRAME_MS);
    }
  };

  const say = (text: string, tone: 'green' | 'red' | 'dim' = 'dim'): void => {
    state.toast = { text, tone, at: Date.now(), until: Date.now() + 3000 };
  };
  /** Une réponse arrivée après un verrouillage ne doit rien ramener à l'écran. */
  let session = 0;

  const lockScreen = (): void => {
    session += 1;
    const cleared = clipboard.flush();
    forget(state);
    if (cleared === false) state.error = t('coffre verrouillé — une valeur copiée peut rester dans le presse-papiers');
  };

  const loadItems = async (): Promise<void> => {
    const mine = session;
    state.loading = !state.items.length;
    draw();
    try {
      const [items, everything] = await Promise.all([client.list(false), client.list(true)]);
      if (mine !== session) return;
      // La liste est triée par date de changement : la sélection suit le secret, pas la ligne.
      const selected = visible(state)[state.sel]?.id;
      state.items = items;
      state.trash = onlyDeleted(everything);
      const at = visible(state).findIndex((item) => item.id === selected);
      if (at >= 0) state.sel = at;
      clampSelection(state);
    } finally {
      if (mine === session) state.loading = false;
    }
  };

  /** Les données d'une page. Celles déjà là restent affichées pendant la relecture. */
  const load = async (page: Page): Promise<void> => {
    const mine = session;
    if (page === 'secrets') return loadItems();
    if (page === 'tokens') {
      const list = await client.tokens();
      if (mine === session) state.tokens = list;
    } else if (page === 'devices') {
      const list = await client.clients();
      if (mine === session) state.clients = list;
    } else if (page === 'audit') {
      const denied = state.auditDenied;
      const report = await client.audit({ limit: 500, outcome: denied ? 'denied' : null });
      // Le filtre a pu changer pendant la lecture.
      if (mine === session && denied === state.auditDenied) state.audit = report;
    }
    if (mine === session) clampSelection(state);
  };

  const enter = async (): Promise<void> => {
    state.locked = false;
    state.unlockingAt = null;
    state.unlockedAt = Date.now();
    state.pageAt = Date.now();
    await loadItems();
    if (state.recoveryLost && !state.modal && !state.locked) {
      state.recoveryLost = false;
      notice(t('Nouvelle clé de secours'), [
        { text: t('Le coffre s’est verrouillé avant que tu notes les 24 mots : ils ont été effacés.'), tone: 'amber' },
        { text: t('L’ancienne clé ne vaut plus rien. Fais-en une autre : hush recovery-key'), tone: 'text' },
      ]);
    }
    // Coffre installé par un agent : la première connexion propose de choisir son mot de passe.
    if (!state.modal && client.isProvisional()) {
      open(state, passwordForm(true));
      say(t('coffre provisoire : choisis ton mot de passe'));
    }
    // Une fois par version, si rien d'autre n'attend une réponse.
    if (!state.modal && !state.locked) {
      const news = pendingNews(client.home);
      if (news) open(state, { kind: 'news', news, failed: null });
      markVersionSeen(client.home);
      client.config = loadConfig(client.home);
    }
    // Lus d'avance : ces pages s'ouvrent alors sans attente. Pas le journal, dont la lecture est consignée.
    void Promise.all([load('tokens'), load('devices')]).catch(() => undefined);
  };

  const showProposal = (proposal: Proposal): void =>
    open(state, { kind: 'proposal', proposal, value: null, openedAt: Date.now(), busy: false, error: null });

  let polling = false;
  const poll = async (): Promise<void> => {
    if (polling || closed || state.locked) return;
    polling = true;
    const mine = session;
    try {
      const status = await client.status();
      if (mine !== session) return;
      if (!status?.unlocked) {
        lockScreen();
        return;
      }
      state.expiresInSeconds = status.expires_in_seconds;
      state.settings.autoLockMinutes = Math.round(status.auto_lock_seconds / 60);
      if (status.items !== null && !state.loading && status.items !== state.items.length) await loadItems();

      // Zéro annoncé : rien à relire. Un coffre distant n'annonce rien (null).
      const pending = status.pending_requests === 0 ? [] : await client.requests(true);
      const proposals = status.pending_requests === 0 ? [] : await client.proposals();
      if (mine !== session) return;
      const open = state.request;
      if (open) {
        if (!open.decision && !pending.some((request) => request.id === open.view.request.id)) {
          state.request = null;
          say(t('cette demande a déjà été traitée'));
        }
        return;
      }
      // Pas pendant une saisie ni par-dessus une fenêtre : une lettre tapée ne doit pas
      // décider, et un jeton affiché une seule fois ne doit pas être recouvert.
      const held = !state.settings.requestPopup && !state.reviewing;
      const busy = state.searching || state.modal !== null || held;
      const next = busy ? undefined : nextRequest(pending, state.later);
      state.waiting = busy ? [...pending, ...proposals].filter((entry) => !state.later.has(entry.id)).length : 0;
      const proposal = busy || next ? undefined : proposals.reverse().find((entry) => !state.later.has(entry.id));
      if (proposal) showProposal(proposal);
      if (!busy && !next && !proposal) state.reviewing = false;
      if (next) state.request = { view: openRequest(next), decision: null, decidedAt: null };
    } catch (error) {
      say(message(error), 'red');
    } finally {
      polling = false;
      draw();
    }
  };

  const decide = async (view: RequestView, decision: 'approve' | 'deny'): Promise<void> => {
    if (decision === 'deny') {
      await client.deny(view.request.id);
    } else {
      // Relire juste avant d'accorder : un secret ajouté entre-temps ne doit pas passer sans être vu.
      const fresh = (await client.requests(true)).find((request) => request.id === view.request.id);
      if (!fresh) {
        state.request = null;
        say(t('cette demande a déjà été traitée'));
        return;
      }
      if (!sameRequestView(view.request, fresh)) {
        view.request = fresh;
        view.openedAt = Date.now();
        view.error = t('la demande a changé — relis-la avant de décider');
        return;
      }
      if (!sheet(view, renderer.width, renderer.height).warningFits) {
        view.error = t('l’avertissement ne tient pas à l’écran — agrandis le terminal');
        return;
      }
      await client.approve(fresh.id, fresh.digest, GRANT_TTL_CHOICES[view.ttlSel]!, GRANT_USES_CHOICES[view.usesSel]!, fresh.sensitive.length > 0);
    }

    const open = state.request;
    if (!open || open.view !== view) return;
    open.decision = decision;
    open.decidedAt = Date.now();
    draw();
    await Bun.sleep(STAMP_MS);
    if (state.request !== open) return;
    state.request = null;
    const nom = safeText(view.request.requester);
    say(decision === 'approve' ? t('accès accordé à {nom}', { nom }) : t('demande de {nom} refusée', { nom }), decision === 'approve' ? 'green' : 'dim');
  };

  const notice = (title: string, lines: Extract<Modal, { kind: 'notice' }>['lines'], copy: string | null = null): void =>
    open(state, { kind: 'notice', title, lines, copy });

  const showToken = (created: Awaited<ReturnType<TuiClient['createToken']>>): void => {
    notice(
      t('jeton créé'),
      [
        { text: safeText(created.name), tone: 'bright' },
        { text: t('Jeton — affiché une seule fois :'), tone: 'dim' },
        { text: created.token, tone: 'bright' },
        { text: '', tone: 'dim' },
        { text: t('{n} clés d’items emballées · expire {date}', { n: created.items_wrapped, date: formatDate(created.expires_at).slice(0, 10) }), tone: 'dim' },
        ...(created.sensitive.length && !created.sensitive_covered
          ? [{ text: t('non couverts (sensibles) : {list}', { list: created.sensitive.map(safeText).join(', ') }), tone: 'amber' as const }]
          : []),
      ],
      created.token,
    );
  };

  const submit = async (form: Form): Promise<void> => {
    const mine = session;
    form.busy = true;
    form.error = null;
    draw();
    const close = () => {
      if (state.modal === form) state.modal = null;
    };
    try {
      const action = form.submit;
      if (action.type === 'add') {
        const options = itemOptions(form);
        await client.add(options);
        close();
        say(t('{nom} ajouté', { nom: safeText(options.name) }), 'green');
        await loadItems();
      } else if (action.type === 'edit') {
        const options = itemOptions(form);
        await client.edit(action.original, { ...options, username: options.username ?? null, url: options.url ?? null, notes: options.notes ?? null });
        close();
        say(t('{nom} mis à jour', { nom: safeText(options.name) }), 'green');
        await loadItems();
        const summary = state.items.find((item) => item.name === options.name);
        if (state.detail && summary) {
          const full = await client.get(options.name);
          if (mine === session) state.detail = { summary, full, revealedAt: null };
        }
      } else if (action.type === 'token') {
        const created = await client.createToken(tokenOptions(form));
        if (mine !== session) return;
        close();
        showToken(created);
        await load('tokens');
      } else if (action.type === 'passwd') {
        const { current, next } = newPassword(form);
        const words = await client.changePassword(current, next);
        // Coffre provisoire : la clé de secours vient d'être remplacée.
        if (mine !== session) {
          // Verrouillé entre-temps : les mots ne reviennent pas à l'écran.
          if (words) state.recoveryLost = true;
          return;
        }
        close();
        if (words) open(state, { kind: 'recovery', words, openedAt: Date.now() });
        say(next.length < 12 ? t('mot de passe changé — il est court') : t('mot de passe changé'), 'green');
      } else {
        const report = await client.doctor(read(form, 'password'));
        if (mine !== session) return;
        const lines = doctorLines(report).map((line) => ({
          text: line.text,
          tone: line.level === 'ok' ? ('text' as const) : line.level === 'warn' ? ('amber' as const) : ('red' as const),
        }));
        if (report.integrity !== 'ok') lines.push({ text: t('Pour accepter cet état : « hush doctor --reseal ».'), tone: 'amber' });
        close();
        notice(t('diagnostic'), lines);
      }
    } catch (error) {
      form.error = message(error);
    } finally {
      form.busy = false;
    }
  };

  const perform = async (act: Act): Promise<void> => {
    const name = safeText(act.name);
    switch (act.type) {
      case 'trash':
        await client.remove(act.name);
        state.detail = null;
        say(t('{nom} dans la corbeille', { nom: name }), 'green');
        return loadItems();
      case 'restore':
        await client.restore(act.name);
        say(t('{nom} restauré', { nom: name }), 'green');
        return loadItems();
      case 'purge':
        await client.purge(act.name);
        say(t('{nom} supprimé définitivement', { nom: name }), 'green');
        return loadItems();
      case 'rollback':
        await client.rollback(act.name, act.version);
        say(t('{nom} revenu à la version {version}', { nom: name, version: act.version }), 'green');
        if (state.detail?.summary.name === act.name) state.detail = { ...state.detail, full: await client.get(act.name), revealedAt: null };
        return loadItems();
      case 'revoke':
        await client.revokeToken(act.id);
        say(t('jeton de {nom} révoqué', { nom: name }), 'green');
        return load('tokens');
      case 'rotate': {
        const token = state.tokens?.find((entry) => entry.id === act.id);
        if (!token) return;
        const mine = session;
        const created = await client.rotateToken(token);
        if (mine !== session) return;
        showToken(created);
        return load('tokens');
      }
      case 'unpair':
        await client.unpair(act.id);
        say(t('appareil {nom} révoqué', { nom: name }), 'green');
        return load('devices');
    }
  };

  const applySetting = async (id: 'autolock' | 'clipboard' | 'language' | Toggle): Promise<void> => {
    if (id === 'autolock') {
      const minutes = state.settings.autoLockMinutes;
      await client.setAutoLock(minutes * 60);
      // Pour un redémarrage ultérieur du démon dans ce processus.
      process.env.HUSH_AUTO_LOCK = String(minutes * 60);
      return say(minutes ? t('auto-lock réglé sur {n} min', { n: minutes }) : t('auto-lock désactivé'), 'green');
    }
    if (isToggle(id)) {
      const on = state.settings[id];
      savePreferences(client.home, { [id]: on });
      if (id === 'animations') {
        setMotion(on);
        if (envVar('MOTION')) say(t('HUSH_MOTION l’emporte sur ce réglage'));
      } else if (id === 'mouse') {
        renderer.useMouse = on;
        if (!on) say(t('souris coupée : le terminal peut sélectionner du texte'));
      } else if (id === 'requestPopup' && !on) {
        say(t('les demandes attendent : « v » pour les ouvrir'));
      } else if (id === 'approvalWindow' && on) {
        const launcher = findLauncher();
        say(
          launcher.ok
            ? t('au moindre doute, ferme cette fenêtre et lance « hush review »')
            : t('elle ne peut pas s’ouvrir ici : {reason}', { reason: launcher.reason }),
        );
      }
    } else if (id === 'clipboard') {
      savePreferences(client.home, { clipboardClearSeconds: state.settings.clipboardSeconds });
      clipboard.setDelay(state.settings.clipboardSeconds);
    } else {
      const next = getLocale() === 'fr' ? 'en' : 'fr';
      savePreferences(client.home, { lang: next });
      setLocale(next);
      if (localeForced()) {
        say(t('langue réglée : {lang} — au prochain lancement, HUSH_LANG l’emporte', { lang: next === 'fr' ? 'Français' : 'English' }));
      }
    }
    client.config = loadConfig(client.home);
  };

  let deciding = false;
  const run = async (command: Command): Promise<void> => {
    const mine = session;
    switch (command.kind) {
      case 'quit':
        return renderer.destroy();
      case 'unlock':
        try {
          await client.unlock(command.password);
          await enter();
          await poll();
        } catch (error) {
          state.unlockingAt = null;
          state.error = message(error);
        }
        return;
      case 'lock':
        lockScreen();
        draw();
        await client.lock();
        return;
      case 'refresh':
        client.touch();
        await load(state.page);
        await poll();
        return;
      case 'load':
        // La page est déjà à l'écran ; ses données la rejoignent.
        if (command.page !== 'settings' && command.page !== 'secrets') await load(command.page);
        return;
      case 'edit': {
        const full = await client.get(command.name);
        if (mine === session && !state.modal && !state.request) open(state, itemForm(full));
        return;
      }
      case 'history': {
        const modal: Modal = { kind: 'history', name: command.name, versions: null, sel: 0 };
        open(state, modal);
        draw();
        try {
          const { versions } = await client.history(command.name);
          if (mine === session) modal.versions = [...versions].reverse();
        } catch (error) {
          if (state.modal === modal) state.modal = null;
          throw error;
        }
        return;
      }
      case 'copy-text': {
        const seconds = await clipboard.copy(command.text);
        // Verrouillé pendant l’écriture : la garde a déjà retiré la valeur.
        if (mine !== session || closed) return;
        if (seconds === null) return say(t('presse-papiers indisponible'), 'red');
        state.copied = { name: '', at: Date.now(), seconds };
        return say(t('jeton copié'), 'green');
      }
      case 'invite': {
        const invite = await client.invite();
        if (mine !== session) return;
        const words = invite.words.map((word, i) => `${String(i + 1).padStart(2)}. ${word}`);
        notice(t('code d’appairage'), [
          { text: t('À saisir sur l’autre machine, une seule fois :'), tone: 'dim' },
          ...Array.from({ length: Math.ceil(words.length / 3) }, (_, i) => ({ text: words.slice(i * 3, i * 3 + 3).map((w) => w.padEnd(16)).join(''), tone: 'bright' as const })),
          { text: '', tone: 'dim' },
          { text: t('expire {expiresAt}', { expiresAt: formatDate(invite.expires_at) }), tone: 'amber' },
        ]);
        return;
      }
      case 'submit':
        if (state.modal?.kind === 'form' && !state.modal.busy) await submit(state.modal);
        return;
      case 'act':
        return perform(command.act);
      case 'proposal': {
        const modal = state.modal;
        if (modal?.kind !== 'proposal' || modal.busy) return;
        const { id, digest, name, requester } = modal.proposal;
        modal.busy = true;
        try {
          if (command.action === 'reveal') {
            const value = await client.revealProposal(id);
            if (mine === session && state.modal === modal) modal.value = value;
            return;
          }
          if (command.action === 'accept') await client.acceptProposal(id, digest);
          else await client.rejectProposal(id);
        } catch (error) {
          modal.error = message(error);
          return;
        } finally {
          modal.busy = false;
        }
        if (mine !== session) return;
        if (state.modal === modal) state.modal = null;
        if (command.action === 'accept') {
          say(t('« {name} » ajouté au coffre', { name: safeText(name) }), 'green');
          await loadItems();
        } else say(t('demande de {nom} refusée', { nom: safeText(requester) }));
        return;
      }
      case 'news': {
        const modal = state.modal;
        if (modal?.kind !== 'news') return;
        if (await openNews(client.home, command.link, modal.news.version)) say(t('changelog ouvert dans le navigateur'), 'green');
        else modal.failed = command.link;
        return;
      }
      case 'setting':
        return applySetting(command.id);
      case 'open': {
        const summary = state.items.find((item) => item.name === command.name);
        if (!summary) return;
        // La fiche s'ouvre tout de suite ; la valeur la rejoint.
        state.detail = { summary, full: null, revealedAt: null };
        state.pageAt = Date.now();
        draw();
        const opened = state.detail;
        try {
          const full = await client.get(command.name);
          if (mine === session && state.detail === opened) opened.full = full;
        } catch (error) {
          if (state.detail === opened) state.detail = null;
          throw error;
        }
        return;
      }
      case 'copy': {
        const open = state.detail?.summary.name === command.name ? state.detail.full : null;
        const value = (open ?? (await client.get(command.name))).value;
        if (mine !== session) return;
        const seconds = await clipboard.copy(value);
        if (mine !== session || closed) return;
        if (seconds === null) return say(t('presse-papiers indisponible'), 'red');
        state.copied = { name: command.name, at: Date.now(), seconds };
        say(t('{nom} copié', { nom: safeText(command.name) }), 'green');
        return;
      }
      case 'decide': {
        if (deciding || !state.request) return;
        deciding = true;
        const { view } = state.request;
        try {
          await decide(view, command.decision);
        } catch (error) {
          view.error = message(error);
        } finally {
          deciding = false;
        }
        return;
      }
    }
  };

  /** Lance sans attendre : la touche suivante est lue tout de suite. */
  const dispatch = (command: Command): void => {
    if (command.kind === 'none') return;
    if (command.kind !== 'redraw') {
      void run(command)
        .catch((error) => say(message(error), 'red'))
        .finally(draw);
    }
    draw();
  };

  renderer.keyInput.on('keypress', (key) => {
    if (closed) return;
    dispatch(handleKey(state, key, size()));
  });
  // Un mot de passe collé (gestionnaire de mots de passe) arrive en un bloc.
  renderer.keyInput.on('paste', (event) => {
    if (paste(state, new TextDecoder().decode(event.bytes), size())) draw();
  });

  const hit = (x: number, y: number): Zone | undefined => zones.find((zone) => zone.y === y && x >= zone.x && x < zone.x + zone.w);
  frame.onMouseDown = (event) => {
    const zone = hit(event.x, event.y);
    if (!zone) return;
    if (zone.kind === 'page') {
      const page = PAGES[zone.index]!;
      goTo(state, page, Date.now());
      return dispatch({ kind: 'load', page });
    }
    if (zone.kind === 'site' || zone.kind === 'github') return dispatch({ kind: 'news', link: zone.kind });
    if (zone.kind === 'folder') Object.assign(state, { folder: zone.index, sel: 0, pageAt: Date.now() });
    else if (zone.kind === 'row') {
      if (state.page !== 'secrets') state.rows[state.page] = zone.index;
    } else if (state.sel === zone.index) return dispatch(handleKey(state, { name: 'return', sequence: '\r' }, size()));
    else state.sel = zone.index;
    draw();
  };
  frame.onMouseScroll = (event) => {
    if (state.locked || state.request || state.modal || !event.scroll) return;
    const name = event.scroll.direction === 'up' ? 'up' : 'down';
    dispatch(handleKey(state, { name, sequence: '' }, size()));
  };

  renderer.on('resize', () => {
    frame.width = renderer.width;
    frame.height = renderer.height;
    frame.frameBuffer.resize(renderer.width, renderer.height);
    draw();
  });

  const ticker = setInterval(() => {
    void poll();
    draw();
  }, 1000);

  draw();
  const status = await client.status().catch(() => null);
  const envPassword = envVar('PASSWORD');
  if (status?.unlocked) {
    await enter();
    await poll();
  } else if (envPassword) {
    state.unlockingAt = Date.now();
    draw();
    await run({ kind: 'unlock', password: envPassword });
  }
  draw();
  await finished;
  await clipboard.settle();
}
