# Hush : notes de conception

Comment Hush est construit et pourquoi : les principes, la hiérarchie des clés,
les jetons d'agent et le flux d'approbation, le résumé du modèle de menace et la
feuille de route. Ce document décrit l'intention autant que l'implémentation
actuelle ; pour ce qui marche aujourd'hui, voir le [README](../README.fr.md) et le
[CHANGELOG](../CHANGELOG.md).

*[English version](DESIGN.md)*

---

## 1. L'idée

Les agents IA ont changé la donne. Des trucs comme **Hermes Agent** (Nous Research),
**OpenClaw**, Claude Code, OpenCode ou Codex CLI tournent en continu sur des machines
que l'on contrôle, avec de la mémoire, des skills, des tâches planifiées et des
dizaines d'outils. Ils ont un problème très concret : **il leur faut des secrets**.

Clés API, tokens, mots de passe, accès SSH, identifiants de bases de données,
seed phrases. Aujourd'hui, ces secrets finissent en variables d'environnement, dans
des fichiers `.env` en clair, dans l'historique d'un terminal, ou carrément collés
dans un prompt.

Les coffres existants — 1Password, Bitwarden — sont conçus pour **un humain devant
une interface**. Ils ne savent pas dire à un agent : « tu peux lire ce secret, une
fois, pendant dix minutes, et je garde une trace ». Et les solutions auto-hébergées
sont des applications web, pas des outils de machine.

**Hush comble ce vide : un coffre local, agent-native, avec une porte pour
l'humain et une porte pour la machine.**

### La phrase qui résume

> Hush n'est pas un coffre qu'on ouvre, c'est un coffre qui répond.

L'humain et l'agent frappent à la même porte, mais pas avec les mêmes droits.

---

## 2. Pourquoi maintenant

- Les agents personnels auto-hébergés sont passés de curiosité à usage quotidien.
- Ils tournent sur du matériel que l'on possède et accèdent déjà au système de
  fichiers, au shell et au réseau.
- Le secret est devenu le maillon faible de cette chaîne : on leur donne tout, ou
  on les empêche de travailler.
- Aucun outil ne propose aujourd'hui un **contrôle d'accès aux secrets pour agents**
  qui soit local, auditable et simple.

---

## 3. Ce que c'est / ce que ce n'est pas

### C'est

- Un **binaire local** qui détient un coffre chiffré.
- Un **client** qui peut créer un coffre local ou s'appairer à un coffre distant.
- Un **CLI** complet pour l'humain, et une **TUI** plein écran pour piloter le coffre.
- Un **serveur MCP** et une API scriptable pour les agents.
- Un système de **demandes d'accès** avec approbation humaine, portée limitée et
  expiration.
- Des **jetons d'agent** autonomes : périmètre par tag et par type, durée, quota,
  révocables.
- Un **journal d'audit** local de toutes les lectures.
- Un outil de **sauvegarde et de récupération** vérifiable.
- Un successeur spirituel de **QVault** (l'import des coffres existants est prévu).

### Ce n'est pas

- Un service cloud ou un SaaS.
- Une application web à la QVault (du moins pas au départ).
- Un gestionnaire de secrets d'équipe multi-utilisateurs (v0.1).
- Un coffre qui « répare » un hôte compromis.
- Un produit qui téléphone à la maison : aucune télémétrie.

---

## 4. Principes

1. **Local-first.** Le coffre vit chez son propriétaire. Le réseau est optionnel.
2. **Zero-knowledge.** Le mot de passe maître ne quitte jamais la machine et n'est
   jamais stocké. Sans lui ni clé de secours, les données sont illisibles.
3. **Default deny.** Un agent ne voit rien par défaut, pas même une valeur.
4. **Human in the loop.** Toute élévation de privilège passe par une décision
   humaine, ou par une session explicitement déverrouillée.
5. **Auditable.** Chaque accès est tracé localement, de façon append-only.
6. **Portable.** Un fichier, un binaire, aucune dépendance à un fournisseur.
7. **Récupérable.** Une sauvegarde et une clé de secours, testées, restauration
   documentée.
8. **Agent-native.** Le protocole machine est un citoyen de première classe, pas un
   ajout après coup.
9. **Un binaire, des contextes.** La même commande pilote un coffre local ou un
   coffre distant, sans code différent.

---

## 5. Modèle mental

```
                        ┌──────────────────────────────┐
   humain (TUI/CLI) ───▶│                              │
                        │        hush             │
   agent (CLI/MCP)  ───▶│  broker + coffre chiffré     │──▶  secrets
                        │  appairage + politique       │
   app / extension  ───▶│  audit                       │
   (v0.5)               └──────────────────────────────┘
                                   │
                                   ▼
                        ~/.hush/vault.db
                        ~/.hush/audit.log
                        ~/.hush/config.toml
```

Un seul coffre, une seule source de vérité, plusieurs portes d'entrée.

Le binaire est le même partout. Ce qui change, c'est **à quoi il est connecté** :

- sur la machine du coffre, il parle au coffre **en local** ;
- sur une autre machine, il parle au même coffre **à travers SSH**.

Un coffre local n'est donc qu'un contexte particulier : une cible `local`. Le
reste du code ne fait pas la différence.

En **v0.1**, le démon est interne au binaire : le CLI, la TUI et le serveur MCP
parlent au même cœur par un socket Unix local. Il n'y a **pas de serveur réseau à
exposer** — SSH suffit pour l'accès distant.

---

## 6. Utilisateurs et scénarios

### L'humain au terminal

```bash
hush init
hush add github --type password --username enzo
hush get github --copy
hush list --tag dev
hush lock
```

### L'humain depuis une autre machine

```bash
hush            # premier lancement : créer ici, ou se connecter
hush connect    # coller le code d'appairage, puis l'adresse une fois
hush            # la TUI s'ouvre sur le coffre distant
```

Une fois appairé, le CLI et la TUI pilotent le coffre du VPS exactement comme s'ils
tournaient dessus.

### L'agent via CLI ou MCP

L'agent lance `hush get github --json` en local, ou `ssh vps hush get
github --json` à distance. Ou il lance `hush mcp` en stdio, découvre les
outils, et demande un secret.

Par défaut la demande est refusée. Elle apparaît côté humain ; une approbation la
transforme en accès limité et expirant.

### L'humain en app et au navigateur (v0.5)

La même source de vérité, mais avec une interface graphique et une extension Chrome
pour remplir les formulaires — un peu comme 1Password ou Bitwarden, mais branché
sur ton propre démon.

---

## 7. Architecture

### v0.1 — un binaire, un coffre

| Élément | Choix | Raison |
| --- | --- | --- |
| Langage | **TypeScript** | Proche de l'écosystème QVault, itération rapide |
| Runtime | **Bun** | `bun:sqlite`, `Bun.password` (Argon2id), compilation en binaire unique |
| Stockage | **SQLite** local | Transactions, recherche, historique, backup cohérent |
| Chiffrement | **AES-256-GCM** | Standard, rapide, déjà utilisé par QVault |
| Dérivation | **Argon2id** | Meilleur que le PBKDF2 de QVault pour les nouveaux coffres |
| Transport agent | **CLI (`--json`)** puis **MCP stdio** | MCP est un adaptateur, le CLI est l'API réelle |
| Accès distant | **SSH** | Aucun démon réseau, aucune auth maison à inventer |
| Appairage | **Code de 12 mots**, usage unique | Simple à dicter, sûr, sans adresse encodée |
| Jeton d'agent | **Trousseau partiel** (clés emballées) | Autonome sans jamais donner la VMK |
| Interface humaine | **TUI** + CLI | Un seul binaire, deux rendus selon le TTY |
| Sorties | **JSON** (`--json`) | Scriptable, stable, testable |

> Le format historique de QVault (`v2:600000`, PBKDF2) reste **lisible en import
> uniquement**. Les nouveaux écritures utilisent le format Hush.

### Contextes et appairage

Le binaire ne connaît pas « un » coffre : il connaît une liste de **contextes**.

```bash
hush init                    # crée un coffre local → contexte `local`
hush invite                  # génère un code d'appairage (sur le coffre)
hush connect                 # appaire cette machine à un coffre distant
hush contexts                # liste les coffres connus
hush use vps                 # bascule le contexte courant
```

Un contexte retient : un nom, une cible (`local` ou `ssh://…`), l'identité locale
appairée, et l'empreinte du coffre. Il vit dans `~/.hush/config.toml`, pas
dans le coffre.

**Appairage.** `hush invite` produit un code de 12 mots (128 bits, usage
unique, expiration 10 minutes). Sur le client, `hush connect` demande le code
**puis l'adresse une seule fois** (`vps.example.com` ou une IP). Le code ne sert
qu'à autoriser la première poignée de main ; il n'est jamais réutilisé.

À l'appairage :

- le client affiche l'empreinte du coffre (`bleu-loup-42`), à comparer avec celle
  qu'affiche le coffre ;
- le client présente le code et un identifiant tiré au hasard ; le coffre
  l'enregistre. `hush clients` les liste, `hush unpair <id>` en coupe un.

**Ce qui authentifie vraiment, c'est SSH.** Le client lance `ssh` en
`BatchMode` : un hôte dont la clé n'est pas déjà dans `known_hosts` est refusé.
Connecte-toi donc une première fois à la main et vérifie la clé d'hôte.
L'empreinte du coffre, elle, est dérivée d'un identifiant public : elle repère
une **erreur** (mauvais hôte, mauvais coffre), pas un serveur malveillant qui
recopierait cet identifiant. L'identifiant client n'est pas un secret non plus.
`unpair` ferme la porte de Hush, mais une machine qui garde un accès SSH au
compte peut lire le fichier du coffre : **révoque aussi sa clé SSH**. Une vraie
paire de clés par client, signée par le coffre, est envisagée pour plus tard.

Le code reste volontairement **sans adresse** : 128 bits ne peuvent pas contenir un
nom de domaine et une clé. L'adresse est saisie une fois, puis mémorisée dans le
contexte.

### Jetons d'agent

Un agent qui tourne en continu ne peut pas attendre qu'un humain approuve chaque
lecture. Il reçoit un **jeton**, créé une fois par l'humain, qui porte son
périmètre et sa durée de vie.

```bash
hush token create --for claude-code \
  --tag dev --type api_token,password \
  --ttl 7d --uses 200
```

Le jeton est un secret de 128 bits, affiché **une seule fois**, stocké haché
(SHA-256 salé) côté coffre. L'agent le présente à chaque appel.

**Ce qu'il déverrouille — et ce qu'il ne déverrouille pas.** Le jeton ne donne
jamais la VMK. À sa création, le coffre emballe la clé de chaque item autorisé avec
une clé dérivée du jeton (`KEK_jeton`). L'agent obtient donc un **trousseau
partiel** : il peut déchiffrer exactement son périmètre, et rien d'autre. Le reste
du coffre est, pour lui, du bruit chiffré.

**Périmètre.** Un jeton est limité par :

- des **tags** (`--tag dev`) et/ou des items nommés ;
- des **types** (`--type api_token,password`) — un jeton ne doit pas pouvoir
  atteindre un `crypto_seed`, même mal taggé ;
- une **durée** (`--ttl 7d`) ;
- un **quota d'usages** (`--uses 200`).

**Échéance et révocation.** À l'expiration, le coffre **supprime** les clés
emballées : ce n'est pas un refus, c'est le chiffrement qui disparaît. Et comme
un agent a pu garder en mémoire une clé déjà déballée, la clé de contenu des items
concernés est **renouvelée** : il ne lira aucune valeur écrite ensuite, même avec
une copie du fichier. La date est
aussi vérifiée à chaque usage, pour qu'une restauration de sauvegarde antérieure
ne ressuscite pas un jeton mort. La révocation est immédiate, pour la même raison.

**Le piège du tag.** Un périmètre par tag est dynamique : ajouter `dev` à un secret
l'expose à tous les jetons `tag:dev` sans quota d'usages (un jeton créé avec
`--uses` ne détient que ce qui correspondait à sa création). Les types sensibles (mots de passe, jetons
d'API, clés SSH, seeds, fichiers env, TOTP) font exception : un tag seul ne les
accorde jamais. Crée le jeton avec `--allow-sensitive` pour les accepter, tag après
tag, ou nomme un secret avec `--item`. Le filtre par type reste la garde-fou.

Sans `--ttl`, un jeton vit une heure. Le reste de son cycle de vie :

```bash
hush lend --for opencode            # choisir secrets ou tags dans une liste, obtenir un jeton court
hush get deploy-key --wait 120 --reason "deploy"   # sans jeton : demander, puis attendre l'accord
hush token revoke --for opencode    # tous les jetons d'un agent
hush token purge                    # effacer les jetons révoqués, expirés ou épuisés
```

Pour utiliser un secret sans jamais l'afficher :

```bash
# git push avec un jeton GitHub stocké, que l'agent ne voit jamais à l'écran
hush exec --item gh-github --env GH_TOKEN -- \
  git -c credential.helper= \
      -c credential.helper='!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f' push

hush check gh-github --require repo   # est-il valide, et peut-il écrire ?
```

`hush exec` évite les fuites accidentelles (historique du shell, transcription de
l'agent, fichier temporaire). Il n'arrête pas un agent qui décide d'afficher la
variable : la commande reçoit la valeur. `hush check` est la seule commande qui
envoie un secret à l'extérieur : à `api.github.com`, et seulement pour une valeur
en forme de jeton GitHub. Les jetons « fine-grained » n'exposent pas leurs droits :
seule leur validité est vérifiable.

Un agent peut demander ce que son jeton couvre avec `hush whoami`. Un jeton se
présente à l'agent par une seule variable :

```bash
HUSH_TOKEN=hush_9f2a... hush get github --json
```

### Transport distant

Le client n'ouvre aucun port : il exécute `ssh <hôte> hush __rpc` et lui
envoie une requête JSON sur stdin. Le distant répond sur stdout.

- Une seule chose à installer : le même binaire.
- Pas de démon réseau, pas de TLS à gérer, pas d'authentification maison.
- Chaque requête porte l'identifiant du client appairé ; un client révoqué est
  refusé **avant** de toucher au coffre.
- Chaque requête distante porte le mot de passe, qui voyage dans le tunnel SSH le
  temps d'une commande. Un client appairé ne profite **jamais** du démon
  déverrouillé du serveur : sans mot de passe, refus.
- Seules les opérations sur les secrets, les jetons et les appareils passent à
  distance ; `unlock`, `lock` et `shutdown` restent locaux.

### Hiérarchie des clés

```
mot de passe maître ──Argon2id──▶ KEK_master ──┐
                                               ├──▶ VMK (clé maîtresse du coffre)
clé de secours (24 mots BIP39) ────────────────┘
                                                        │
                        ┌───────────────────────────────┤
                        ▼                               ▼
          clé de contenu de l'item           clé d'historique de l'item
          (aléatoire, emballée par la VMK,   (dérivée de la VMK, jamais
           renouvelable, donnée aux jetons)   donnée à un jeton)
                        │                               │
                        ▼                               ▼
                 valeur courante                    versions
```

- La **VMK** protège tout. Elle est emballée deux fois : par le mot de passe maître
  et par la clé de secours.
- Chaque item a une **clé de contenu** aléatoire, emballée par la VMK, qui chiffre
  sa valeur courante. C'est elle, et elle seule, qu'un jeton d'agent reçoit.
- Les **versions** sont chiffrées par une clé d'historique distincte, liée au
  numéro de version : un jeton ne lit jamais l'historique, et deux versions ne
  sont pas interchangeables.
- **Rotation.** Quand un jeton perd l'accès à un item (révocation, expiration,
  quota épuisé, tag ou type retiré), la clé de contenu de l'item est renouvelée
  et réemballée pour les jetons restants. Si la VMK n'est pas disponible à ce
  moment (balayage côté agent), la rotation est notée et faite au déverrouillage
  suivant, **avant toute nouvelle écriture**.
- Les coffres créés avant le schéma 5 (clé d'item dérivée de la VMK) sont mis à
  niveau automatiquement, historique compris, à la première opération.
- Changer le mot de passe maître ne réemballe que la première enveloppe ; les
  secrets ne sont pas réécrits.
- Les noms, dossiers et tags sont chiffrés comme le reste (hérité du travail récent
  de QVault), y compris le périmètre des jetons (nom de l'agent, tags, noms de
  secrets visés). Restent en clair : les dates, le nombre d'items et de versions,
  et le nom d'hôte des appareils appairés.
- L'enveloppe « mot de passe » de la VMK authentifie les paramètres Argon2id et le
  sel : les modifier dans le fichier fait échouer le déverrouillage. Des paramètres
  hors bornes sont refusés avant tout calcul.
- Un **sceau d'intégrité** (HMAC sous une clé dérivée de la VMK) couvre les items
  et leur historique. Il est vérifié avant chaque opération : une suppression, une
  sortie de corbeille, une valeur remplacée ou une version retirée hors de
  Hush sont refusées. `hush doctor` les décrit ; `--reseal` accepte
  l'état actuel quand le changement est connu.

### Clés d'un jeton d'agent

```
jeton (128 bits)
   ├──SHA-256(sel ‖ jeton)──▶ hash d'authentification (stocké)
   └──HKDF──────────────────▶ KEK_jeton (jamais stockée)
                                   │
                                   ▼
                             SK (clé de portée, aléatoire)
                                   │
                                   ├──▶ clé item A emballée
                                   ├──▶ clé item B emballée
                                   └──▶ clé item C emballée

SK est elle-même emballée deux fois : par la VMK (pour que le coffre puisse
emballer les nouveaux items) et par KEK_jeton (pour que l'agent puisse la
déballer). À l'échéance, les clés d'items et les deux enveloppes sont supprimées.
```

Pourquoi une clé de portée intermédiaire ? Parce qu'un périmètre par tag est
**dynamique** : quand tu ajoutes un secret tagué `dev`, le coffre doit l'emballer
pour les jetons `tag:dev` — sans connaître leur jeton. La SK, emballée par la VMK,
le lui permet.

Le hachage du jeton est un SHA-256 salé, pas Argon2id : le jeton fait déjà 128 bits
d'aléa, il n'y a rien à étirer, et un KDF lent sur chaque lecture ruinerait l'usage
en continu.

### Journal d'audit

Chaque accès laisse une entrée : **qui** (session, mot de passe local, appareil
distant, jeton d'agent), **quoi** (`get`, `edit`, `token.create`, `unlock`…),
**sur quel secret**, **quand**, et le **résultat** — refus et échecs compris :
mot de passe faux, jeton inconnu ou hors périmètre, session absente, appareil
non appairé. Jamais de valeur de secret, ni de jeton : des noms et des
identifiants.

```
écrivains sans VMK (agent, tentative ratée)       lecteur avec VMK
          │                                              │
          ▼                                              ▼
 clé publique d'audit (X25519) ──boîte scellée──▶ entrée chiffrée
                                                         │
 clé privée d'audit ◀──emballée sous la VMK──────────────┘

 hash n = SHA-256(seq ‖ date ‖ hash n-1 ‖ chiffré)      chaîne
 ancre  = HMAC_VMK(dernier seq ‖ hash ‖ clé publique)   posée par chaque
                                                        opération humaine
```

Un agent lit avec son jeton, sans VMK : il ne pourrait pas chiffrer sous une clé
dérivée de la VMK. Les entrées sont donc chiffrées vers une **clé publique**
d'audit ; seule la VMK ouvre la clé privée. Le numéro et la date restent en
clair.

Une lecture réussie et son entrée sont écrites **dans la même transaction** :
pas de lecture sans trace. Chaque opération qui détient la VMK **ancre** la
chaîne, après avoir vérifié l'ancre précédente — un journal altéré n'est jamais
cautionné. `hush audit` et `hush doctor` signalent toute rupture.

Hors journal, volontairement : `list` par un humain (la TUI liste à chaque
rafraîchissement), les inventaires (`clients`, `token list`) et les lectures de
statut. Les `list` d'un agent, eux, sont consignés.

### Où se fait le déchiffrement

En v0.1, **côté coffre**. Le client envoie le mot de passe dans le tunnel SSH ; la
machine qui détient le coffre dérive la VMK, déchiffre et renvoie la valeur.

C'est le choix le plus simple et il garde les grants et l'audit là où sont les
données. Le déchiffrement côté client (le coffre renvoie du chiffré, le poste
déchiffre) est une évolution possible, pas un prérequis.

### Modèle de données (esquisse)

Dans le coffre (`vault.db`) :

- `vaults` — coffres
- `items` — secrets typés, métadonnées chiffrées
- `item_versions` — historique
- `trash` — corbeille avec purge différée
- `requests` — demandes d'accès : contenu chiffré vers la clé d'audit, jeton
  accordé chiffré vers la clé éphémère du demandeur (schéma 7) ; un accès
  accordé est un jeton (`tokens`)
- `clients` — appareils appairés (clé publique, nom, empreinte)
- `pairing_codes` — codes d'appairage en attente
- `tokens` — jetons d'agent (nom, hash, portée, types, échéance, quota)
- `token_keys` — clés d'items emballées par jeton (supprimées à l'échéance)
- `audit` — journal append-only, chaîné par hash, entrées chiffrées vers la clé
  publique d'audit (schéma 6)
- `settings` — configuration locale

Côté client (`~/.hush/config.toml`) :

- `contexts` — coffres connus (nom, cible, identité, empreinte)
- `default` — contexte courant
- `preferences` — réglages du poste, choisis au setup ou dans les réglages :

```toml
[preferences]
auto_lock_seconds = 900        # 0 = jamais ; 1 jour au plus
clipboard_clear_seconds = 30   # 0 = jamais ; 1 heure au plus
# Les lignes suivantes ne sont écrites que si elles diffèrent du défaut.
lang = "en"                    # français si absente
approval_window = true         # un terminal s'ouvre sur la demande d'un agent (non)
request_popup = false          # les demandes attendent `v` dans la TUI (oui)
mouse = false                  # clics et molette dans la TUI (oui)
animations = false             # nouvelle TUI seulement (oui)
whats_new = false              # le panneau montré après une mise à jour (oui)
last_version = "0.2.6"         # dernière version ouverte ici
```

  Une valeur hors bornes retombe sur le défaut. Les variables
  `HUSH_AUTO_LOCK` et `HUSH_CLIPBOARD_CLEAR`, si elles sont posées,
  l'emportent sur ces réglages.

Types d'items : `password`, `api_token`, `note`, `link`, `totp` (stocke le secret ;
la génération de codes est prévue), `crypto_seed`, `recovery_code`, `ssh_key`, `env`.

**Versions.** Chaque écriture ajoute un instantané chiffré dans `item_versions`.
`rollback` ne réécrit pas l'historique : il crée une nouvelle version avec
l'ancien contenu. `rm` déplace l'item en corbeille (`deleted_at`), `restore` le
ramène, `purge` supprime l'item et son historique.

---

## 8. Surfaces

### 8.1 TUI

Lancer `hush` sans argument, avec un terminal, ouvre l'interface plein écran
(ou `hush tui --context <nom>`). Elle rend les mêmes opérations que le CLI,
mais navigables :

- **setup guidé** au premier lancement : créer un coffre ici ou se connecter à un
  coffre distant, noter la clé de secours, choisir l'auto-lock et l'effacement du
  presse-papiers ;
- liste, recherche, détail d'un item ;
- copie d'une valeur dans le presse-papiers, effacée après le délai choisi ;
- ajout, édition, historique et rollback, corbeille ;
- jetons d'agents : création (périmètre, durée, quota), liste, révocation, rotation ;
- coffres connus : bascule, appairage, code d'invitation ; appareils appairés ;
- **journal d'audit** (`a`) : état de la chaîne, qui a fait quoi, détail de
  chaque entrée, filtre des refus (`d`) ;
- **réglages** (`s`) : auto-lock (appliqué tout de suite et persisté),
  effacement du presse-papiers, langue, interrupteurs (ouverture des demandes,
  fenêtre d'approbation, souris, nouveautés), changement de mot de passe, nouvelle
  clé de secours, mot de passe oublié (`f` depuis l'écran verrouillé), diagnostic et
  rescellement. Les actions sur la clé maîtresse se font sur la machine du coffre.

- **nouveautés** : la première ouverture après une mise à jour montre quelques lignes
  sur la version, une seule fois. `s` ouvre le changelog complet sur le site, `g` la
  release GitHub ; par SSH ou sans navigateur, l'adresse s'affiche à la place. Les
  phrases sont dans le programme (`src/news.ts`) : rien n'est téléchargé ;
- **demandes d'accès des agents** : elles s'ouvrent d'elles-mêmes (sauf réglage), avec l'agent,
  le secret visé et sa raison ; `o` accorde (durée et usages réglables avec
  `← →`), `x` refuse, `esc` repousse, `v` rouvre. Jamais Entrée, et aucune
  touche n'est prise pendant 1,5 s après l'ouverture : une frappe en cours
  n'accorde rien. La modale propose un usage et dix minutes par défaut, et
  affiche l'expiration de la demande. Les types à identifiants du périmètre
  (mots de passe, jetons d'API, `env`, TOTP, clés, seeds, codes de secours)
  sont signalés.

Prévu ensuite : génération TOTP.

La TUI est un client comme un autre : elle parle au contexte courant, local ou
distant. Sans TTY, `hush` bascule en mode machine.

### 8.2 CLI

| Commande | Rôle |
| --- | --- |
| `init` | Créer le coffre, le mot de passe maître, la clé de secours |
| `invite` | Générer un code d'appairage (exécuté sur le coffre) |
| `connect` | Appairer cette machine à un coffre distant |
| `contexts` / `use` | Lister et sélectionner les coffres connus |
| `clients` / `unpair` | Appareils appairés et révocation |
| `token` | Créer, lister, révoquer, faire tourner un jeton d'agent |
| `unlock` / `lock` / `status` | Gérer la session en mémoire |
| `passwd` | Changer le mot de passe maître (secrets non réécrits) |
| `recover` | Mot de passe oublié : la clé de secours pose un nouveau mot de passe |
| `recovery-key` | Générer une nouvelle clé de secours, l'ancienne devient invalide |
| `add` / `get` / `edit` / `rm` | CRUD des secrets (`rm` = corbeille) |
| `list` | Lister les secrets (métadonnées) ; filtres `--tag`, `--trash` |
| `history` / `rollback` | Versions d'un secret et retour arrière |
| `restore` / `purge` | Restaurer depuis la corbeille, supprimer définitivement |
| `audit` | Journal d'audit : qui a lu ou changé quoi, refus compris ; filtres `--item`, `--action`, `--actor`, `--denied` ; `--out <fichier.json>` exporte tout le journal (avec `--since`, `--until`, `--force`) |
| `audit retention` / `export` / `prune` | Rétention du journal : montrer le plan, écrire une archive déchiffrée, puis purger ce que l'archive couvre |
| `backup` / `backup verify` / `restore-backup` | Sauvegarde vérifiée, relecture, restauration |
| `pending` / `requests` / `approve` / `deny` | Demandes d'accès des agents : en attente, toutes, accorder (`--ttl`, `--uses`), refuser |
| `review` | Répondre aux demandes une par une : accorder (durée, usages), refuser, plus tard |
| `window` | Fenêtre d'approbation : `on`, `off`, `test` ; désactivée par défaut |
| `doctor` | Diagnostic : intégrité, lisibilité, journal, droits des fichiers ; `--reseal`, `--fix-permissions` |
| `mcp` | Démarrer le serveur MCP (stdio) |
| `disconnect` | Oublier un contexte |
| `daemon stop` | Arrêter le démon de session sans verrouiller |
| `version` | Afficher la version |

**Prévu, pas encore implémenté :** `search` en CLI (la TUI filtre déjà), `totp`
(génération de codes), `generate` (mot de passe ou seed phrase), `health` (audit
de force et de réutilisation), `import qvault`.

Noms : comparés sans la casse, normalisés en NFC (« café » composé ou
décomposé est le même secret), sans caractère invisible ni de contrôle. Les
formes de compatibilité (pleine largeur, ligatures) et les mélanges
latin/cyrillique/grec sont refusés. Les noms de contexte suivent les mêmes
règles. Tags : NFC, **sensibles à la casse** (`dev` ne couvre pas `Dev`).
Bornes : nom 256
caractères, 32 tags de 64, valeur 1 Mio, notes 64 Kio, périmètre de jeton 128
items. Une valeur passe de préférence par `--value-stdin` (ou `--value -`) ou
la saisie masquée : `--value <v>` reste visible dans `ps` et l'historique.

Conventions : `--json` partout, `--copy` pour le presse-papiers, masquage par défaut,
codes de sortie stables.

### 8.3 MCP

`hush mcp` démarre un serveur MCP en stdio (JSON-RPC, une ligne par message).
Outils exposés :

| Outil | Description |
| --- | --- |
| `hush_status` | Mode d'accès (jeton ou demandes), accès actifs, demandes en attente |
| `hush_list` | Secrets accessibles **maintenant** : noms, types, tags — jamais les valeurs |
| `hush_get_secret` | Valeur d'un secret ; sans accès, crée une demande et attend la décision |
| `hush_request_access` | Demande un secret (`item`) ou un tag (`tag`), avec une justification |
| `hush_add_secret` | Propose un nouveau secret : une valeur, ou une commande dont la sortie devient la valeur sans être rendue |
| `hush_list_grants` | Demandes de l'agent depuis son démarrage, accès accordés et usages restants |

Les noms utilisent `_` et non `.` : certaines API d'outils refusent les points.

MCP est un **adaptateur**, pas le cœur. Il sert aux clients qui ne savent pas lancer
de commande shell. Un agent capable d'exécuter `hush get --json` n'a pas besoin
de MCP. Le serveur lit le coffre par défaut : directement s'il est local, par SSH avec
l'appareil appairé s'il est distant. Pour un coffre distant, le serveur reste sur ce
poste. Une demande d'accès se dépose sur le coffre (`request.create`,
`request.poll` : appareil appairé, ni mot de passe ni jeton, 20 en attente au plus),
l'humain approuve d'ici (`hush approve`, TUI) ou de là-bas, et le jeton accordé
revient scellé pour la clé du demandeur, qui ne quitte jamais ce poste.
`hush_exec` lance sa commande ici, jamais sur la machine du coffre. Lancer le
serveur sur la machine du coffre reste possible : `ssh vps hush mcp`.

Déclarer le serveur dans un client MCP, par exemple Claude Code :

```bash
claude mcp add hush -- hush mcp
```

Avec `HUSH_TOKEN` dans l'environnement du serveur, le jeton d'agent sert
directement, dans son périmètre ; hors périmètre, l'agent doit donner une raison
pour solliciter l'humain.

### 8.4 Flux d'autorisation

```
agent ──hush_get_secret(github, "déployer")──▶ hush mcp
                                                 │  demande 8b59a686, chiffrée
                                                 │  vers la clé d'audit
                                                 ▼
                                   TUI (s'ouvre d'elle-même) / hush pending
                                                 │
                         humain ──o ou hush approve 8b59a686 --ttl 10m --uses 1
                                                 │
                                   jeton limité, chiffré vers la clé
                                   éphémère du serveur MCP + audit
                                                 │
agent ◀──────────── valeur ──────────────────────┘
```

`hush approve` affiche la demande et demande confirmation (en script, `--yes` avec le
`--digest` affiché par `hush pending`).
L'accord est lié à ce qui a été lu : si la demande ou la clé du demandeur change
entre-temps dans le fichier, il est refusé.

`hush review` traite les demandes en attente une par une. Avec `hush window on`,
`hush mcp` l'ouvre dans un nouveau terminal à chaque demande déposée, jamais pendant
l'attente de la réponse. Le réglage est `approval_window` dans `config.toml`, relu à
chaque demande ; `hush_status` l'indique. La fenêtre traite le coffre que lit le
serveur, local ou distant, sur la machine où tourne `hush mcp`.

- Une **approbation est un jeton d'agent** ordinaire, limité à ce qui est
  demandé (un secret, ou un tag) : périmètre, quota, expiration, destruction des
  clés et révocation (`hush token revoke`) viennent des jetons, et chaque usage
  écrit une entrée d'audit.
- Le serveur MCP tire une **paire de clés éphémère** au démarrage, gardée en
  mémoire. Le jeton accordé est chiffré vers elle : il n'est utilisable que par
  ce processus, pas par un autre qui lirait le fichier.
- Ce qui est demandé, et pourquoi, est chiffré vers la **clé publique d'audit** :
  seul l'humain, coffre ouvert, le lit. Les noms de secrets ne sont pas en clair.
- Défauts : **10 minutes**, **1 usage** pour un secret, usages illimités pour un
  tag. Une demande sans réponse expire au bout de 10 minutes.
- Sans jeton ni accès accordé : **refus**. Un coffre déverrouillé par l'humain
  n'ouvre rien à un agent : il doit demander.
- L'agent attend la décision (`wait_seconds`, 60 s par défaut, 600 au plus), ou
  reçoit « en attente » et rappelle plus tard.
- La TUI n'affiche les demandes en direct que pour le coffre de la machine (via
  le démon de session) ; pour un coffre distant : `hush pending --context vps`.
- Les **secrets proposés** (`hush_add_secret`) suivent le même chemin : chiffrés vers la
  clé d'audit, traités dans la TUI, `hush review`, `hush approve` ou `hush deny`, et liés
  à ce qui a été lu. Accepter demande le mot de passe maître, comme une approbation. Ils
  ont leur propre table : une version qui ne les connaît pas ne peut pas les prendre pour
  des demandes d'accès. Ils attendent 24 heures, 10 au plus.
- Pas encore de `hush_get_totp` : il viendra avec les codes TOTP.

### 8.5 Session

- `unlock` démarre un **démon de session local** et lui confie le mot de passe ;
  le démon dérive la VMK et la garde **en mémoire uniquement**.
- En échange, le démon remet un **jeton de session** (`hushs_…`), comme `ssh-agent` :
  `eval "$(hush unlock)"` l'exporte dans `HUSH_SESSION` pour ce shell
  (`--shell fish` pour fish, `--shell powershell` pour PowerShell ; `hush lock` accepte la même option). La TUI n'en hérite pas : elle demande le mot de
  passe et garde sa propre session en mémoire.
- Une session remise à un shell **n'accorde rien** : `approve`, `token.create`,
  `token.rotate`, `proposal.accept`, `proposal.reveal`, `audit.export`,
  `audit.prune` et `auto-lock` portent aussi le mot de passe maître, vérifié par le démon (et
  compté par la limitation des tentatives). Seule la session de la TUI en est
  dispensée.
- **Sans jeton de session, le démon refuse** tout ce qui touche aux secrets, même
  déverrouillé : un agent lancé ailleurs sous le même compte n'obtient rien. Il
  lui faut un jeton d'agent. Limite : un processus lancé depuis le shell qui
  détient la session hérite de la variable.
- Le CLI ne reçoit jamais la clé : il demande des opérations sur un socket Unix
  (`~/.hush/session.sock`, `0600`) et le démon répond.
- `unlock` sur un coffre déjà ouvert revérifie le mot de passe avant de remettre
  une nouvelle session ; `lock` invalide toutes les sessions.
- Auto-lock après inactivité : 15 min par défaut, réglable au setup ou dans
  `[preferences]`, ou par `HUSH_AUTO_LOCK` (prioritaire). `0` désactive
  l'auto-lock ; une valeur illisible retombe sur 15 min.
- `lock` remet la clé à zéro et ferme le démon : plus aucun processus ne détient
  de secret.
- Le dossier `~/.hush/` est en `0700`, le coffre en `0600`.
- Jamais de VMK ni de clé dérivée écrite sur disque.
- Option future : clé matérielle / passkey pour un second facteur au déverrouillage.

---

## 9. Sécurité et modèle de menace

### Protégé

- Les secrets **au repos**, y compris si le fichier du coffre fuit.
- Un PC perdu ou volé **verrouillé**.
- Les sauvegardes, déjà chiffrées.
- L'accès agent non autorisé : default deny.
- L'accès distant non appairé : code d'appairage à usage unique, puis clé.
- L'accès d'un agent au-delà de son périmètre : il ne détient que les clés de ses
  items, jamais la VMK.
- La résurrection d'un jeton expiré depuis une sauvegarde : date vérifiée à l'usage.
- La traçabilité des accès : journal chiffré, chaîné et ancré sous la VMK. Une
  entrée ancrée ne peut être modifiée, supprimée ou réordonnée sans que
  `hush audit` et `hush doctor` le voient.
- Les modifications du fichier hors de Hush : items, corbeille, historique
  (sceau d'intégrité) et paramètres du déverrouillage (enveloppe authentifiée).

### Non protégé

- Un hôte compromis avec accès mémoire pendant qu'une session est déverrouillée.
- **Un agent qui tourne sous ton compte peut écrire le fichier du coffre.** Il
  n'obtient aucun secret hors de son périmètre (état des jetons authentifié sous
  la VMK, schéma 8), mais il peut dépasser son quota ou son échéance pour lire
  ce qu'il détient déjà, jusqu'à la prochaine opération humaine. Pour une vraie
  frontière, faire tourner l'agent sous un autre compte : voir
  [THREAT-MODEL.md](../THREAT-MODEL.md).
- Un agent à qui l'on a accordé un accès : il peut faire ce que l'accès permet,
  pendant sa durée.
- Un processus qui détient la mémoire du serveur MCP (clé éphémère) : il peut
  utiliser les accès accordés à ce serveur.
- Un mot de passe maître faible ou réutilisé.
- Le presse-papiers, les logs de shell, les captures d'écran.
- Les métadonnées d'accès (heures, volume), même si les contenus sont chiffrés.
- Changer le mot de passe maître ne change pas la VMK : qui connaissait l'ancien
  mot de passe **et** peut écrire le fichier peut y remettre l'ancienne
  enveloppe. Après une fuite du mot de passe, restaurer une sauvegarde sûre et
  faire tourner les secrets.
- Un coffre très ancien (enveloppe v1) est scellé tel qu'il est à son premier
  déverrouillage (confiance au premier usage).
- Le remplacement du fichier **entier** par une copie plus ancienne : elle est
  cohérente avec son propre sceau. Seule une référence externe pourrait le voir.
- Les entrées du journal **postérieures à la dernière ancre** (lectures d'agents,
  tentatives ratées depuis la dernière opération humaine) : qui peut écrire le
  fichier peut les effacer, ou en ajouter de fausses, puisque la clé d'audit
  est publique. Elles sont ancrées à la prochaine opération humaine.
- Un code d'appairage volé **avant** utilisation : il ne sert qu'à qui a déjà un
  accès SSH au compte du coffre.
- Un serveur SSH usurpé, si sa clé d'hôte n'a pas été vérifiée : l'empreinte du
  coffre ne le détecte pas.
- Une machine dés-appairée qui garde sa clé SSH : `unpair` ne suffit pas.
- Un **jeton autonome** plus le fichier du coffre : les secrets de son périmètre
  sont lisibles sans intervention humaine. C'est le prix du 24/7.
- Un jeton mal taggé : `--tag dev` sans `--type` peut atteindre un `crypto_seed`
  tagué `dev`. La CLI prévient à la création.

### Recommandations

- Chiffrement intégral du disque sur la machine hôte.
- Mot de passe maître long et unique.
- TTL courts par défaut ; approbation à l'usage plutôt qu'en gros bloc. Un jeton
  vit au plus 365 jours.
- Une valeur copiée est effacée du presse-papiers après 30 s (réglable au setup,
  dans `[preferences]` ou par `HUSH_CLIPBOARD_CLEAR` ; 0 pour désactiver)
  et à la sortie de la TUI. Le CLI n'a pas ce minuteur : `hush get --copy` copie
  sans effacer, et `hush get` refuse sur un vrai terminal une valeur contenant
  des caractères de contrôle (utilise `--copy` ou une redirection).
- La TUI oublie le mot de passe d'un coffre distant après `HUSH_AUTO_LOCK`
  secondes d'inactivité (15 min par défaut).
- Ne jamais stocker la clé de secours sur la même machine que le coffre.
- Vérifier périodiquement qu'une sauvegarde se restaure réellement.
- Vérifier la clé d'hôte SSH à la première connexion, puis comparer l'empreinte
  du coffre au premier appairage.
- Après `unpair`, retirer aussi la clé SSH de la machine concernée.
- Jetons courts, périmètre minimal, révocation dès qu'un agent ne sert plus.

---

## 10. Récupération et sauvegardes

Il n'y a pas de magie : deux choses doivent survivre à la perte du PC.

1. **Le fichier du coffre** — déjà chiffré, donc copiable sans risque.
2. **Une clé pour l'ouvrir** — mot de passe maître ou clé de secours.

Le mot de passe maître n'est jamais stocké, donc jamais récupéré. La **clé de
secours** (24 mots BIP39, affichée une seule fois à l'`init`) est l'échappatoire
prévue.

### Le kit de récupération

- La clé de secours, sur papier, hors de la machine.
- Une sauvegarde chiffrée (`hush backup`), idéalement ailleurs.
- La procédure de restauration, écrite et testée.

### Scénarios

| Situation | Résultat |
| --- | --- |
| Disque mort, sauvegarde à jour | `restore-backup`, puis nouveau mot de passe maître |
| PC volé, coffre verrouillé | Fichier illisible ; restaurer ailleurs ; rotation si doute |
| PC volé, session ouverte | Considérer les secrets exposés et les faire tourner |
| Mot de passe oublié, clé de secours disponible | `hush recover`, puis nouveau mot de passe |
| Clé de secours exposée ou utilisée | `hush recovery-key` : les anciens mots ne valent plus rien |
| Mot de passe à changer | `hush passwd` (le mot de passe actuel est exigé) |
| Mot de passe oublié et clé perdue | **Données définitivement perdues** |
| Clé de secours seule, sans fichier | **Rien à récupérer** |
| Appareil appairé perdu | `hush unpair <id>` ; le coffre reste intact |

### Mécanique

- `hush recover` : demande les 24 mots (sans écho), ouvre le coffre avec, puis
  pose un nouveau mot de passe maître. `--new-recovery-key` remplace aussi la clé
  de secours. Hors terminal : mots sur stdin, nouveau mot de passe dans
  `HUSH_NEW_PASSWORD`.
- `hush passwd` et `recovery-key` ne réemballent que l'enveloppe concernée de
  la VMK : aucun secret n'est réécrit. `passwd` renouvelle aussi le sel Argon2id
  et applique les paramètres par défaut actuels.
- Ces trois commandes se lancent sur la machine qui détient le coffre.
- `hush backup [fichier]` : copie du coffre (défaut : `~/.hush/backups/`). Le
  fichier est déjà chiffré : la copie s'ouvre avec le mot de passe en vigueur
  au moment de la sauvegarde, ou avec la clé de secours. L'instantané est fait
  par `VACUUM INTO`, cohérent même si un agent écrit au même moment, puis
  **relu aussitôt** avec la VMK : sceau, chaque item et chaque version, journal.
  Une copie qui ne se relit pas est supprimée. Hush prévient si elle est sur le
  même disque que le coffre.
- `hush backup verify <fichier>` : relit une sauvegarde avec son mot de passe,
  sur une copie temporaire — le fichier n'est pas modifié.
- `hush backup auto` : la copie qu'un timer peut faire **sans mot de passe**. Le
  coffre est déjà chiffré : `VACUUM INTO` le lit en `readonly` et en tire un
  instantané cohérent, puis la copie est contrôlée comme base SQLite (structure,
  identifiant du coffre, schéma, taille). Ce n'est **pas** un contrôle
  cryptographique — le sceau exige la VMK, qu'un compte de service ne doit pas
  détenir — donc le rapport dit `kind: "cold"` et `healthy: null`, jamais `true`.
  Garde 14 fichiers par défaut (`--keep`, `HUSH_BACKUP_KEEP`) et ne supprime que
  les fichiers qu'il a lui-même nommés. Fourni avec
  `contrib/systemd/hush-backup.{service,timer}` ; voir [docs/DEPLOY.md](DEPLOY.md).
- `hush restore-backup <fichier>` : vérifie la sauvegarde, ferme la session,
  garde le coffre actuel à côté (`vault.db.avant-restauration-…`), puis le
  remplace. Marche aussi sur une machine neuve. La restauration est consignée
  dans le journal du coffre restauré. Un coffre abîmé est gardé tel quel sous ce
  nom ; pendant un délai après des mots de passe faux, rien n'est remplacé.
- Après une restauration, un jeton révoqué **après** la sauvegarde redevient
  valable : Hush liste les jetons actifs pour qu'on les révoque.
- Mot de passe oublié **et** coffre perdu : `restore-backup` exige le mot de
  passe de la sauvegarde. Copier le fichier à la main dans `~/.hush/vault.db`,
  puis `hush recover` avec la clé de secours.
- La configuration du poste (contextes, préférences) n'est pas sauvegardée :
  aucun secret, elle se refait avec `hush connect`.

---

## 11. Parité avec QVault

QVault est l'application web dont Hush reprend l'ADN. Objectif : retrouver
**toutes** ses fonctionnalités utiles, sous une autre forme.

> État : types de secrets, tags, recherche dans la TUI, historique et corbeille
> sont faits. Générateurs, codes TOTP, audit de force/réutilisation et import
> QVault ne sont **pas encore implémentés** (voir la feuille de route).

### Portées directement

- Types de secrets : mots de passe, liens, notes, TOTP, seeds crypto, codes de
  récupération
- Générateur de mots de passe et de seed phrases (BIP39)
- Coffres multiples, dossiers, tags, favoris, recherche, historique
- Corbeille avec purge différée
- Audit local de force et de réutilisation
- Import/export chiffré, **import des sauvegardes `.qvault`**
- Noms de coffres, dossiers et tags chiffrés

### Transformées

| QVault | Hush |
| --- | --- |
| Comptes + e-mail vérifié | Identité locale, multi-utilisateur plus tard |
| Sessions web | Sessions de déverrouillage avec auto-lock |
| 2FA TOTP à la connexion | Second facteur au déverrouillage (TOTP, passkey, clé matérielle) |
| Token d'extension révocable | Appareils appairés révocables + tokens d'agent à portée limitée |
| PBKDF2 (600 000 itérations) | Argon2id pour les nouveaux coffres, legacy en lecture seule |
| Interface FR/EN | Messages CLI localisables |

### Abandonnées

Page Support et liens d'affiliation, SEO, `llms.txt`, sitemap, vérification e-mail,
déploiement Vercel, sessions serveur. Ce sont des besoins de site web, pas de
coffre local.

---

## 12. Feuille de route

Chaque phase doit être utilisable seule.

### v0.1 — Le cœur

- [x] Binaire unique, `init`, `add` / `get` / `list`
- [x] Chiffrement Argon2id + AES-256-GCM, clé de secours BIP-39
- [x] Types de base : mot de passe, note, token
- [x] Binaire compilé (`bun build --compile`)
- [x] Tests crypto, coffre, CLI
- [x] `unlock` / `lock` / `status`, démon de session, auto-lock
- [x] Tests de session (refus verrouillé, auto-lock, shutdown)
- [x] `edit` / `rm` / `restore` / `purge`, versions et `rollback`
- [x] Migration de schéma (v1 → v2 sans perte)
- [x] **Contextes**, `invite` / `connect`, accès distant par SSH
- [x] Appareils appairés, révocation, empreinte vérifiée
- [x] **Jetons d'agent autonomes** : périmètre tag/type, TTL, quota, destruction à
  l'échéance, révocation, rotation
- [x] Serveur MCP et flux d'autorisation : demandes chiffrées, approbation dans la TUI ou `hush approve`, accès = jeton limité
- [x] Journal d'audit : chiffré vers une clé publique, chaîné, ancré sous la VMK ; `hush audit`
- [x] **TUI** : liste, recherche, détail, copie, édition, versions, corbeille,
  jetons, contextes et appareils
- [x] Tests : sessions, refus par défaut, approbation, appairage
- [x] Premier lancement guidé dans la TUI, deux langues d'interface (fr/en)

### v0.2 — Les agents au travail

- [x] `exec`, `check`, `lend`, `whoami`, `get --wait`, ménage des jetons
- [x] Périmètres de jetons et sceau d'intégrité resserrés
- [x] Sauvegardes automatiques, rétention du journal d'audit
- [x] Nouvelles couleurs, et une TUI expérimentale sous OpenTUI

### v0.3 — Parité fonctionnelle

- Tous les types (TOTP, seeds, recovery codes, SSH, env)
- Générateurs, dossiers, tags, favoris, recherche, historique, corbeille
- Métadonnées chiffrées
- Audit de force/réutilisation
- TUI complète (édition, génération, audit)

### v0.4 — Confiance et portabilité

- ~~Sauvegardes vérifiées, restauration testée~~ — fait en avance (`hush backup`, `restore-backup`)
- ~~`doctor`~~ — fait
- import `.qvault` (pas encore fait)
- Durcissement, documentation de sécurité, tests d'intrusion internes

### v0.5 — Les autres portes

- App graphique (desktop et/ou mobile)
- Extension Chrome appairée au démon
- Accès réseau optionnel (tailnet, HTTPS) et démon séparé, si SSH ne suffit plus

### v0.6 — Mutualisation

- Extraction d'un cœur partagé `crypto` / `vault` / `items` avec QVault
- Multi-utilisateur local si le besoin existe

---

## 13. Hors périmètre

- SaaS, hébergement managed, comptes cloud
- Synchronisation multi-appareils au début
- Partage de secrets entre utilisateurs
- Marketing, SEO, page d'affiliation
- Télémétrie ou analytics

---

## 14. Décisions prises

| Date | Décision |
| --- | --- |
| 2026-11-03 | Le produit est **CLI-first**, pas une web app |
| 2026-11-03 | Il tourne **chez l'utilisateur** (PC, homelab, VPS) |
| 2026-11-03 | Trois portes à terme : terminal, app, extension — plus l'agent |
| 2026-11-03 | Accès agent via **MCP ou CLI** |
| 2026-11-03 | Deux modes : **autorisation** à portée limitée, ou **session déverrouillée** par le mot de passe maître |
| 2026-11-03 | **Default deny** : l'agent ne lit rien sans décision |
| 2026-11-03 | v0.1 limitée au **CLI + agent** |
| 2026-11-03 | Cible de parité : **toutes les fonctionnalités utiles de QVault** |
| 2026-11-04 | Un binaire, plusieurs **contextes** de coffre (local ou distant) |
| 2026-11-04 | Accès distant par **SSH** dès la v0.1, pas de démon réseau |
| 2026-11-04 | **Appairage par code de 12 mots**, usage unique ; l'adresse est saisie une fois |
| 2026-11-04 | **TUI** comme interface humaine par défaut, CLI pour le script |
| 2026-11-04 | MCP est un **adaptateur optionnel** au-dessus du CLI |
| 2026-11-04 | Déchiffrement **côté coffre** en v0.1 |
| 2026-11-09 | Licence **AGPL-3.0-or-later** (code), CC BY 4.0 (docs), marque réservée ; DCO, pas de CLA |
| 2026-11-04 | Un coffre déverrouillé n'accorde rien à un agent sans grant |
| 2026-11-04 | **Mode B** : le jeton d'agent est une vraie clé, il travaille sans humain |
| 2026-11-04 | Le jeton ne reçoit jamais la VMK : **trousseau partiel** de clés emballées |
| 2026-11-04 | Périmètre d'un jeton : **tag + type + TTL + quota** |
| 2026-11-04 | À l'échéance, les clés emballées sont **supprimées** (pas seulement refusées) |
| 2026-11-05 | Démon déverrouillé : accès réservé aux détenteurs d'un **jeton de session** (façon ssh-agent) |
| 2026-11-05 | Accès distant : **mot de passe à chaque requête**, liste blanche d'opérations |
| 2026-11-05 | Clé de contenu **aléatoire et renouvelable** par item ; historique sous une clé séparée (schéma 5) |
| 2026-11-05 | Périmètre des jetons chiffré ; enveloppe VMK v2 (paramètres authentifiés) ; **sceau d'intégrité** des items |
| 2026-11-05 | **Journal d'audit** chiffré vers une clé publique (les agents écrivent sans VMK), chaîné, ancré sous la VMK ; `hush audit` |
| 2026-11-05 | **Sauvegarde** = copie du coffre chiffré, relue aussitôt ; restauration qui garde l'ancien coffre |
| 2026-11-08 | **État des jetons authentifié** sous la VMK (schéma 8, sceau v3) : la rotation ne crée jamais de droit ; `rm` révoque ; modèle de menace « même compte » documenté |
| 2026-11-06 | **MCP** : une approbation crée un jeton limité, chiffré vers la clé éphémère du serveur MCP ; demandes chiffrées vers la clé d'audit |
| 2026-11-05 | Le projet devient **Hush** (ex-ColdVault), palette **Braise** ; compatibilité avec les anciens noms |

## 15. Questions ouvertes

1. **Sauvegardes** : manuelles vers un support externe, ou automatiques dès le
   départ ?
2. **App** : application native (Tauri), ou interface web servie par le démon ?
3. **Extension** : native messaging ou localhost avec contrôle d'origine ?
4. **Multi-utilisateur** : jamais, ou plus tard ?
5. **Cœur partagé** avec QVault : dès la v0.3 ou après stabilisation ?
6. **Langue du CLI** : anglais uniquement, ou FR/EN ?
7. **Notification des demandes** hors TUI : e-mail, webhook, ou polling seul ?

*Tranchées le 2026-11-04 : ordre de livraison (phases successives), accès distant
(SSH + appairage), interface humaine (TUI d'abord, app graphique en v0.5).*

---

## 16. Conventions

- Nom du produit : **Hush**
- Nom du binaire : `hush`
- Identité : logo « Chut » et palette Signal (noir, blanc, jaune) ; fichiers dans `assets/brand/` (avec nom, et symbole seul)
- Dossier de données : `~/.hush/` (surchargeable par `HUSH_HOME`)
- Configuration client : `~/.hush/config.toml` (contextes, préférences)
- Format de sauvegarde : `.hush`
- Ancien nom : **ColdVault**. Les variables `COLDVAULT_*`, le dossier
  `~/.coldvault` et les jetons `cv_…` restent acceptés ; les libellés internes
  `coldvault/…` du chiffrement sont des identifiants de protocole et ne changent
  pas (les changer rendrait les coffres existants illisibles)
- Code d'appairage : 12 mots, usage unique, expiration 10 minutes
- Sorties machine : JSON stable, une ligne par objet
- Codes de sortie : `0` succès, `1` erreur, `2` refus d'autorisation

---

## 17. Références

- **QVault** — l'application web d'origine, même auteur, licence MIT
- **Hermes Agent** (Nous Research) — agent auto-hébergé, mémoire, skills, cron
- **OpenClaw** — passerelle auto-hébergée entre applis de chat et agents
- **Model Context Protocol (MCP)** — protocole d'outils pour agents
- **Claude Code, OpenCode, Codex CLI** — agents de terminal visés

---

## 18. Licence

- **Code** : [AGPL-3.0-or-later](../LICENSE). Si tu modifies Hush et que tu le
  proposes en service réseau, tu publies tes modifications.
- **Documentation** : CC BY 4.0.
- **Nom et logo** : réservés, voir [TRADEMARK.md](../TRADEMARK.md).
- Contribuer : [CONTRIBUTING.md](../CONTRIBUTING.md) (DCO, pas de CLA). Signaler une
  faille : [SECURITY.md](../SECURITY.md). Composants tiers : [NOTICE](../NOTICE).

---

*Document vivant. Il décrit l'intention, pas un état d'implémentation.*
