<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/hush-logo-dark.png">
    <img src="assets/brand/hush-logo-light.png" alt="Hush" width="420">
  </picture>
</p>

<p align="center"><strong>Le coffre de secrets auto-hébergé, pensé pour les humains et pour leurs agents IA.</strong></p>

<p align="center">
  <a href="https://github.com/wave3k/hush/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/wave3k/hush/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/wave3k/hush/releases/latest"><img alt="Dernière release" src="https://img.shields.io/github/v/release/wave3k/hush"></a>
  <a href="LICENSE"><img alt="Licence : AGPL-3.0-or-later" src="https://img.shields.io/badge/licence-AGPL--3.0--or--later-blue"></a>
</p>

<p align="center"><a href="README.md">English version</a></p>

Hush garde tes clés d'API, jetons, mots de passe et clés SSH dans un seul fichier
chiffré, sur une machine qui t'appartient : ton PC, un homelab ou un VPS. Tu le
pilotes au terminal. Les agents IA comme Claude Code, OpenCode, Codex CLI, Hermes
ou OpenClaw n'obtiennent que **ce que tu leur accordes, le temps que tu leur
accordes**, et chaque lecture est écrite dans un journal d'audit. Pas de cloud,
pas de compte chez un tiers, pas de télémétrie.

> **Non audité.** Hush n'a pas fait l'objet d'une revue de sécurité externe. Lis
> [THREAT-MODEL.md](THREAT-MODEL.md) avant de lui confier ce que tu ne pourrais
> pas renouveler en une après-midi.

## Pourquoi

Les agents qui tournent sur tes machines ont besoin de secrets, et ces secrets
finissent dans des fichiers `.env`, dans l'historique du shell ou collés dans un
prompt. Les gestionnaires de mots de passe sont faits pour un humain devant un
écran : ils ne savent pas dire « cet agent peut lire ce secret-là, une fois,
pendant dix minutes, et on garde une trace ».

Hush est un coffre qui **répond**, plutôt qu'un coffre qu'on ouvre. Par défaut,
un agent ne voit rien, pas même une valeur :

```text
agent ── « il me faut github, pour déployer » ──▶ Hush
                                                   │  rien n'est accordé par défaut
                                                   ▼
                          tu approuves, dans la TUI ou avec `hush approve`
                                                   │  portée : un secret · 10 minutes · 1 usage
agent ◀────────────── valeur ──────────────────────┘  chaque usage va au journal d'audit
```

## Ce que tu obtiens

- **Un chiffrement solide au repos.** Argon2id et AES-256-GCM, avec une clé de
  secours BIP-39 de 24 mots. Le mot de passe maître ne quitte jamais la machine.
- **Des secrets typés, avec historique.** Mots de passe, jetons d'API, notes,
  clés SSH, phrases de récupération, fichiers env ; versions, retour en arrière
  et corbeille.
- **Deux portes pour les agents.** Des demandes d'accès que tu approuves une par
  une, et des jetons autonomes limités par tag et par type, avec une durée, un
  quota et la révocation. Un jeton ne détient que les clés de ce qu'il peut lire,
  jamais la clé maîtresse.
- **`hush exec`.** Lance une commande avec un secret dans son environnement ou sur
  son entrée standard, sans l'afficher ni l'écrire sur disque.
- **Un serveur MCP** pour les clients qui ne savent pas lancer une commande shell
  (`hush mcp`).
- **Un journal d'audit chiffré et chaîné** de chaque lecture, refus compris.
- **Un coffre sur un VPS, piloté par SSH.** Appairage par un code de 12 mots ;
  aucun port à ouvrir, aucun démon exposé au réseau.
- **Des sauvegardes vérifiables.** Sauvegardes contrôlées, copies à froid
  automatiques, restauration, et `hush doctor` pour l'intégrité.
- **Un seul binaire.** CLI avec `--json` partout, TUI plein écran, français et
  anglais (`HUSH_LANG=en`).

## Installer

Une commande. Sous Linux et macOS (x64 et arm64) :

```bash
curl -fsSL https://raw.githubusercontent.com/wave3k/hush/main/install.sh | sh
```

Sous Windows (x64), dans PowerShell :

```powershell
irm https://raw.githubusercontent.com/wave3k/hush/main/install.ps1 | iex
```

Les deux téléchargent le binaire de ta plateforme depuis la dernière release et le
comparent au `SHA256SUMS` de la release avant d'installer quoi que ce soit. Le
script shell installe dans `/usr/local/bin` (en root) ou `~/.local/bin` ; il
n'utilise jamais sudo et ne touche pas à tes fichiers de shell. Le script
PowerShell installe `hush.exe` dans `%LOCALAPPDATA%\Programs\Hush`, ajoute ce
dossier à ton PATH utilisateur (pas à celui de la machine ; `HUSH_NO_MODIFY_PATH=1`
l'évite) et ne demande jamais les droits administrateur. Lis-les d'abord si tu
veux : [install.sh](install.sh) et [install.ps1](install.ps1). Fixe une version
avec `HUSH_VERSION=0.3.4`, ou le dossier avec `HUSH_INSTALL_DIR`.

Pour vérifier le téléchargement à la main : chaque release publie un binaire par
plateforme (`hush-linux-x64`, `hush-linux-arm64`, `hush-darwin-arm64`,
`hush-darwin-x64`, `hush-windows-x64.exe`), un fichier `SHA256SUMS`, un SBOM et une attestation de
provenance du build. **Vérifie le téléchargement avant de l'installer.**
L'exemple ci-dessous est pour Linux x64 ; sous macOS, prends le nom
correspondant et `shasum -a 256 -c SHA256SUMS` ; sous Windows,
`Get-FileHash -Algorithm SHA256 hush-windows-x64.exe`.

**Windows est nouveau dans la 0.2.2.** La suite de tests y passe (14 tests qui reposent sur POSIX sont sautés), mais Hush
ne peut pas y contrôler les droits des fichiers (il n'y a pas de bits 0600 ; le
dossier de ton profil est privé par défaut, et `hush doctor` dit qu'il n'a rien
vérifié), et le chemin des coffres distants par `ssh.exe` est couvert par moins de
tests que sous Linux. Dis-nous ce que tu trouves.

```bash
VERSION=0.3.4
curl -fLO "https://github.com/wave3k/hush/releases/download/v$VERSION/hush-linux-x64"
curl -fLO "https://github.com/wave3k/hush/releases/download/v$VERSION/SHA256SUMS"
sha256sum -c SHA256SUMS                # doit afficher : hush-linux-x64: OK
sudo install -m 0755 hush-linux-x64 /usr/local/bin/hush
hush version
```

La somme prouve seulement que le fichier correspond à la page de release. Pour
vérifier que le workflow de ce dépôt l'a bien construit, utilise la CLI GitHub
(`gh auth login` d'abord) :

```bash
gh attestation verify hush-linux-x64 --repo wave3k/hush
```

Ou depuis les sources (il faut [Bun](https://bun.sh)) :

```bash
git clone https://github.com/wave3k/hush.git
cd hush
bun install --frozen-lockfile
bun run build                       # → dist/hush, autonome (embarque Bun)
sudo install -m 0755 dist/hush /usr/local/bin/hush
```

Tu viens de la 0.1.0 ? Fais une sauvegarde d'abord et lis la section 0.2.0 du
[CHANGELOG](CHANGELOG.md).

## Démarrer

```bash
hush                      # premier lancement : installation guidée (coffre, mot de passe, clé de secours)

hush add github --type api_token --tag dev      # la valeur est demandée sans écho
hush get github                                 # --copy la met dans le presse-papiers
hush list --tag dev

eval "$(hush unlock)"     # une session en mémoire pour ce shell, façon ssh-agent
eval "$(hush lock)"
```

**Ne lance pas un agent depuis un shell déverrouillé.** La session vit dans la
variable d'environnement `HUSH_SESSION`, dont hérite tout programme lancé depuis
ce shell : l'agent pourrait lire tous les secrets, sans mot de passe. Créer ou
renouveler un jeton et approuver une demande y redemandent quand même le mot de
passe maître.

Note la clé de secours et garde-la **hors** de la machine qui porte le coffre. Pour
un coffre jetable le temps d'essayer, définis `HUSH_HOME=/tmp/hush-test`.

### Laisser un agent l'installer

Un agent peut installer Hush et créer le coffre pour toi, avec un mot de passe
que tu remplaceras tout de suite :

```bash
HUSH_PASSWORD=simple hush init --provisional   # sans HUSH_PASSWORD : trois mots au hasard sont affichés
```

Tant que tu n'as pas choisi le tien, le coffre refuse toute écriture, et la clé de
secours n'est montrée à personne. Ouvre `hush` et entre le mot de passe
provisoire : la TUI te demande aussitôt de choisir ton mot de passe, puis montre ta
clé de secours une seule fois (celle de l'installation est remplacée). Le coffre
reçoit aussi une nouvelle clé maîtresse : une copie gardée par celui qui l'a
installé n'ouvre rien de ce que tu ajoutes ensuite. `hush passwd` fait la même chose
en ligne de commande.

### Donner un accès à un agent

```bash
# un jeton court : choisis dans une liste ce que l'agent peut lire
hush lend --for opencode

# ou dis-le explicitement
hush token create --for claude-code --tag dev --type api_token --ttl 1h --uses 20
HUSH_TOKEN=hush_… hush get github --json

# utiliser un secret sans jamais l'afficher
hush exec --item github --env GH_TOKEN -- gh api user

# un agent sans jeton demande, puis attend ta décision
hush get github --wait 120 --reason "déploiement"
```

Pour un client MCP, par exemple Claude Code :

```bash
claude mcp add hush -- hush mcp
```

Le serveur propose d'abord `hush_exec`, qui lance une commande avec le secret sans
rendre la valeur à l'agent, puis `hush_get_secret` pour les cas où l'agent doit la
lire.

**Approuver `hush_exec` revient à donner le secret à l'agent.** La valeur est
masquée dans la sortie au mieux : une commande qui la transforme la laisse passer.
La demande d'accès montre la commande que l'agent a annoncée ; lis-la, mais elle
n'est pas imposée, puisque l'accès accordé est un jeton sur le secret et non sur
cette commande. N'accorde que ce que tu accepterais de laisser lire à l'agent.

Les demandes peuvent aussi venir à toi : après `hush window on`, `hush mcp` ouvre une
fenêtre de terminal à chaque nouvelle demande, sous Linux, macOS et Windows. Elle
demande le mot de passe maître, montre la demande, et tu accordes, refuses ou remets
à plus tard. Elle est désactivée par défaut, car un autre programme de ton compte peut
dessiner une fenêtre semblable ; [le modèle de menace](THREAT-MODEL.md#the-approval-window)
dit ce que ça implique. `hush review` pose les mêmes questions dans le terminal où tu es.

Les agents peuvent aussi proposer de nouveaux secrets, avec `hush_add_secret` : une clé
qu'ils viennent de créer, ou la sortie d'une commande comme `openssl rand -hex 32`, qui
va alors au coffre sans passer par l'agent. Rien n'entre dans le coffre avant que tu
l'acceptes, aux mêmes endroits qu'une demande d'accès, et une proposition ne remplace
jamais un secret existant.

Avec un coffre sur un serveur comme coffre par défaut (`hush use vps`), `hush mcp`
tourne quand même sur ton PC et lit ce coffre par SSH. Les demandes d'accès de
l'agent arrivent sur le serveur, tu les approuves depuis ton PC (`hush approve`, ou
l'interface), et `hush_exec` lance sa commande sur ton PC, jamais sur le serveur. Il
en va de même pour `hush get --wait` et `hush exec --wait`. Pour lancer le serveur
MCP sur le serveur lui-même (`ssh vps hush mcp`), `hush_exec` est coupé tant que tu
n'as pas mis `HUSH_MCP_EXEC=1` là-bas, car il lancerait des commandes sur la machine
du coffre.

Un jeton limité par tag et par type n'atteint que ce qui correspond, et les types
sensibles (mots de passe, jetons d'API, clés SSH, phrases de récupération) ne
viennent jamais d'un tag seul sans `--allow-sensitive`. Un jeton dure une heure
sauf si tu passes `--ttl`.

### Mettre le coffre sur un serveur

```bash
# sur le VPS
hush init
hush invite               # un code de 12 mots, valable 10 minutes

# sur ta machine
hush connect moi@vps vps  # colle le code, compare l'empreinte
hush use vps              # `hush use local` pour revenir
```

Le client lance `ssh <hôte> hush __rpc` : connecte-toi une fois à la main pour
vérifier la clé d'hôte, et utilise une clé SSH (pas de mot de passe demandé). Pour
tenir les agents du serveur à l'écart du fichier du coffre, fais tourner le démon
sous son propre compte : voir [docs/DEPLOY.md](docs/DEPLOY.md).

## La sécurité en bref

**Protégé :** les secrets au repos même si le fichier du coffre fuit ; un PC perdu
et verrouillé ; les agents au-delà de leur portée (refus par défaut, clés propres à
chaque jeton) ; la résurrection d'un jeton expiré depuis une sauvegarde ; une
modification du fichier faite hors de Hush (sceau d'intégrité) ; le journal d'audit
(chiffré, chaîné, ancré).

**Non protégé :** un hôte compromis pendant qu'une session est ouverte ; **un agent
qui tourne sous ton propre compte peut écrire le fichier du coffre** (il n'obtient
toujours aucun secret hors de sa portée, mais fais-le tourner sous un autre compte
pour une vraie frontière) ; ce qu'un agent a reçu, tant que l'accès dure ; un
agent lancé depuis un shell déverrouillé ; un agent de ton compte qui remplace le
programme `hush` ou le masque pour capter ton mot de passe ; un mot de passe
maître faible ; le presse-papiers, les journaux du shell et les captures d'écran.

La liste complète, avec ce que chaque limite signifie en pratique, est dans
[THREAT-MODEL.md](THREAT-MODEL.md). Pour signaler une faille, suis
[SECURITY.md](SECURITY.md) et n'ouvre pas d'issue publique.

## Documentation

| | |
| --- | --- |
| [TESTING.md](TESTING.md) | Un parcours pas à pas pour essayer Hush chez soi |
| [llms.txt](llms.txt) | Pour les agents IA : comment demander un secret à Hush, et les règles à suivre (en anglais) |
| [docs/DEPLOY.md](docs/DEPLOY.md) | Faire tourner Hush en service, avec sauvegardes automatiques |
| [THREAT-MODEL.md](THREAT-MODEL.md) | Ce que Hush protège, et ce qu'il ne protège pas |
| [docs/DESIGN.fr.md](docs/DESIGN.fr.md) | Notes de conception : principes, clés, jetons et flux d'approbation, feuille de route |
| [docs/I18N.md](docs/I18N.md) | Comment fonctionnent les traductions (en anglais) |
| [CHANGELOG.md](CHANGELOG.md) | Ce qui change à chaque release (en anglais) |

## Statut

Version **0.2**. Le cœur fonctionne : chiffrement, coffre, versions et corbeille,
accès distant, jetons d'agent, MCP, journal d'audit, sauvegardes. La nouvelle
interface plein écran (`HUSH_TUI=next hush`) est expérimentale ; la classique reste
celle par défaut.

Ensuite : d'autres types de secrets (TOTP, générateurs), un audit de robustesse et
de réutilisation, l'import depuis QVault, puis une application de bureau et une
extension de navigateur. Voir la feuille de route dans
[docs/DESIGN.fr.md](docs/DESIGN.fr.md). Les releases couvrent Linux et macOS
(x64 et arm64) et Windows (x64).

## Contribuer et licence

Les contributions sont bienvenues : voir [CONTRIBUTING.md](CONTRIBUTING.md) (DCO,
pas de CLA). Hush est sous licence [AGPL-3.0-or-later](LICENSE) ; la documentation
sous CC BY 4.0. Le nom et le logo sont réservés ([TRADEMARK.md](TRADEMARK.md)). Les
composants tiers sont listés dans [NOTICE](NOTICE).
