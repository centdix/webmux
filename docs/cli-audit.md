# Refonte du CLI `webmux` : audit et plan

> **Statut :** ce plan a été implémenté dans la pile `cli-refonte/*` (couches 1 à 10). Le reste du document est conservé comme trace ; la source de vérité du CLI final est `bin/src/commands.ts` et `webmux help`.
>
> **Mise à jour :** `webmux init` a depuis été supprimé (pile `onboarding/*`), comme l'envisageait la section 6. `webmux project add` écrit la config par défaut, et la vérification des dépendances se fait dans `serve` et `service install`. Les mentions d'`init` ci-dessous décrivent l'état de l'époque.

État de `main` au 2026-11-29 (après #116 et #117). Lecteur principal du CLI : **un agent** qui pilote webmux en shell ; les humains s'en servent surtout pour `open`. Pas de compatibilité arrière à garder.

Sources : `bin/src/commands.ts` (table des commandes), `bin/src/webmux.ts` (parsing racine), `bin/src/worktree-commands.ts`, `bin/src/oneshot.ts`, `bin/src/project-commands.ts`, `bin/src/service.ts`, `backend/src/services/port-prompt.ts` (texte injecté aux agents).

Tout ce qui suit fait partie du plan, sauf `init` (section 6).

---

## 1. État actuel

| Commande                | Utilité                                                                                               | Syntaxe actuelle                                                                                                                                 | Stdout en cas de succès                                                        | Erreurs / exit                                                                                            |
| ----------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `serve`                 | Lance le serveur et le dashboard                                                                      | `webmux [--port N] [--app] [--debug] serve`                                                                                                      | logs `[BE] …` en continu                                                       | code de sortie du backend                                                                                 |
| `init`                  | Setup interactif d'un projet (`.webmux.yaml`)                                                         | `webmux init`                                                                                                                                    | prompts clack                                                                  | interactif uniquement                                                                                     |
| `service`               | Installe/pilote le service systemd/launchd                                                            | `webmux service install\|uninstall\|restart\|status\|logs [--port N] [--yes] [--env K=V] [--no-auto-env]`                                        | sortie clack                                                                   | **exit 0 même en cas d'erreur**                                                                           |
| `update`                | `git pull --ff-only`, `bun install` et `bun run build` dans le checkout, puis rafraîchit les services | `webmux update`                                                                                                                                  | logs                                                                           | code 1 si le checkout est sale ou pas un dépôt git, sinon code de l'étape qui échoue                      |
| `add`                   | Crée un worktree                                                                                      | `webmux add [branch] [--existing] [--base B] [--profile P] [--agent ID]… [--prompt T] [--env K=V]… [-d] [--from-linear ID]` (+ `--branch` caché) | phases, `Created worktree <b>`, puis **bascule le client tmux** sauf avec `-d` | `Error: …`, exit 1                                                                                        |
| `oneshot`               | Exécute un agent de bout en bout en streamant la conversation                                         | `webmux oneshot [branch] --prompt T […]` / `webmux oneshot --resume <b> --prompt T`                                                              | `[hh:mm:ss] [role] …`, `[event] …`                                             | 0 = PR / l'utilisateur a pris la main / worktree supprimé ; 1 = fini sans PR **ou** erreur ; 130 = Ctrl-C |
| `list`                  | Liste les worktrees                                                                                   | `webmux list [--all\|--archived] [--search T] [--all-projects]`                                                                                  | tableau aligné avec des espaces                                                | exit 1 si un projet échoue                                                                                |
| `open`                  | Ouvre la session tmux                                                                                 | `webmux open <branch>`                                                                                                                           | `Opened worktree <b>` + **bascule/attache tmux**                               | `Error: Worktree not found: <b>`                                                                          |
| `close`                 | Ferme la session                                                                                      | `webmux close <branch>`                                                                                                                          | `Closed worktree <b>`                                                          | idem                                                                                                      |
| `refresh`               | Relance le terminal agent depuis le chat sauvegardé                                                   | `webmux refresh <branch>`                                                                                                                        | `Refreshed agent terminal for <b>`                                             | idem                                                                                                      |
| `archive` / `unarchive` | Masque / ré-affiche dans `list`                                                                       | `webmux archive\|unarchive <branch>`                                                                                                             | `Archived worktree <b>` / `Restored worktree <b>`                              | idem                                                                                                      |
| `label`                 | Pose ou efface un label                                                                               | `webmux label <b> <mots…>` / `--label T` / `--clear`                                                                                             | `Labeled worktree <b> as "<l>"`                                                | idem                                                                                                      |
| `profile`               | Change le profil                                                                                      | `webmux profile <b> <p>` / `--profile P`                                                                                                         | `Switched <b> to profile …`                                                    | idem                                                                                                      |
| `remove`                | Supprime le worktree **et sa branche**                                                                | `webmux remove <branch>`                                                                                                                         | `Removed worktree <b>`                                                         | **force même si dirty/unpushed, sans confirmation**                                                       |
| `merge`                 | Merge en local dans main puis supprime (absent du frontend)                                           | `webmux merge <branch>`                                                                                                                          | `Merged <b> into <main>`                                                       | 409 si dirty                                                                                              |
| `send`                  | Envoie un prompt à l'agent d'un worktree                                                              | `webmux send <b> <prompt>` / `--prompt T` `[--preamble T]`                                                                                       | `Sent prompt to <b>`                                                           | idem                                                                                                      |
| `tab`                   | Onglets agent                                                                                         | `webmux tab <b> [list\|new\|switch <id>\|close <id>]`                                                                                            | `★ label  tabId` / phrases                                                     | idem                                                                                                      |
| `port`                  | Réserve un port de dev-server                                                                         | `webmux port <label> [--port N] [--keep] [--worktree B]` / `port ls` / `port rm <label>`                                                         | port seul / tableau / phrase                                                   | idem                                                                                                      |
| `artifact`              | Enregistre un fichier pour le dashboard                                                               | `webmux artifact <path> [--title T] [--worktree B]` / `ls` / `rm <id\|path>`                                                                     | id seul / tableau / phrase                                                     | idem                                                                                                      |
| `prune`                 | Supprime les worktrees fermés                                                                         | `webmux prune`                                                                                                                                   | `Pruned N worktrees: …`                                                        | **prompt de confirmation, impossible à passer**                                                           |
| `restore`               | Ré-ouvre les sessions sauvegardées (seul déclencheur, absent du dashboard)                            | `webmux restore`                                                                                                                                 | `Restored <b>`…, puis **bascule tmux**                                         | exit 1 si un échec                                                                                        |
| `project`               | Projets servis                                                                                        | `webmux project ls\|list\|add [path]\|rm\|remove <prefix>`                                                                                       | `● prefix\tname\tpath` / phrases                                               | message brut, usage sur stderr, exit 1                                                                    |
| `completion`            | Script de complétion                                                                                  | `webmux completion bash\|zsh`                                                                                                                    | script                                                                         | —                                                                                                         |

Options globales : `--port N` (+ variable d'env `PORT`), `--app`, `--debug`, `-V/--version`, `-h/--help`.

---

## 2. Problèmes constatés

1. **Aucune sortie lisible par une machine.** Les listes sont des tableaux alignés avec des espaces, des `★`/`●`, de l'ANSI et des colonnes optionnelles. Les écritures renvoient des phrases. Aucune commande ne lit un seul worktree : `list` n'affiche ni le chemin, ni les PR, ni `dirty`.
2. **Les codes de sortie ne veulent rien dire.** `service` sort en 0 sur erreur. Usage, not-found, serveur injoignable et conflit donnent tous 1. `oneshot` confond « fini sans PR » et « crash ».
3. **Format d'erreur différent par commande** : `Error: …`, message brut + usage, `[hh:mm:ss] [error]`, clack.
4. **Trois façons de désigner un worktree** (branche positionnelle, `--worktree`, `--resume`), toujours par nom de branche alors que l'agent connaît `$WEBMUX_WORKTREE_ID`. Si deux worktrees ont la même branche, `findWorktreeOrNull` en choisit un en silence.
5. **Sous-commandes de grammaires différentes** : action après la cible (`tab`), action par défaut avec les noms réservés `ls`/`rm` (`port`, `artifact`), alias (`project`), `list` contre `ls`.
6. **Effets de bord sur tmux** : `add`, `open` et `restore` déplacent le terminal de l'utilisateur. `attach-session` bloque hors de tmux.
7. **Prompt interactif sans échappatoire** dans `prune`.
8. **`remove` détruit sans garde-fou** (force, branche supprimée), alors que `merge` refuse si dirty et que `prune` confirme.
9. **Les gros textes passent en argument** (prompts multi-lignes, quoting fragile).
10. **Trois `--port` qui veulent dire trois choses**, et `PORT` est lu ou ignoré selon le contexte.
11. **Doubles syntaxes** : `label`, `send`, `profile`, `add --branch` caché, `oneshot --resume`.
12. **Aide incomplète** : `serve`, `init`, `update` et `completion` n'ont pas d'usage ; `service` et `project` ont leur propre aide et leur propre parser, hors de `COMMANDS`. Le texte injecté aux agents ne couvre que `port` et `artifact`.
13. **Commandes sans utilité en CLI**, présentes uniquement à cause de la règle de parité : `tab`, `refresh`, `archive`/`unarchive`, `profile`. Et `merge`, absente du frontend, qui permet de merger sans PR.
14. **Bug** : au Ctrl-C, `oneshot` conseille `webmux oneshot --resume <b>`, qui échoue parce que `--prompt` est obligatoire en reprise.

---

## 3. Règles transverses

### 3.1 Sortie

- Option globale `--json` sur toutes les commandes.
  - Succès : un seul objet JSON sur stdout, avec la ressource telle que l'API la renvoie, jamais une phrase.
  - Échec : `{"error": {"code": "<usage|not_found|conflict|unreachable|failed>", "message": "…"}}` sur stdout, pour que l'agent n'ait qu'un flux à lire.
  - Les messages de progression (phases de `add`, setup de `project add`) vont sur stderr.
  - `oneshot --json` sort du NDJSON (section 4.3).
- Texte par défaut : colonnes séparées par des tabulations, sans glyphes, sans ANSI hors TTY, mêmes champs que le JSON.
- Exceptions sans `--json` : `port get` affiche le port seul, pour que `$(…)` marche ; `artifact add` affiche l'id puis, sur une deuxième ligne, le lien du viewer.

### 3.2 Codes de sortie

Table unique, affichée dans `webmux --help` :

| Code  | Sens                                                                                               |
| ----- | -------------------------------------------------------------------------------------------------- |
| 0     | succès                                                                                             |
| 1     | échec d'exécution (git, tmux, erreur serveur 5xx)                                                  |
| 2     | erreur d'usage (argument manquant/inconnu, HTTP 400)                                               |
| 3     | cible introuvable (HTTP 404, worktree/port/artifact/projet inconnu)                                |
| 4     | conflit / refus (HTTP 409 : dirty, port pris, plusieurs worktrees correspondent, agent pas ouvert) |
| 5     | serveur webmux injoignable                                                                         |
| 10–12 | résultats de `oneshot` (section 4.3)                                                               |
| 130   | interrompu                                                                                         |

Implémentation : une fonction unique qui transforme une erreur (`CommandUsageError`, statut HTTP de l'API, erreur de connexion) en code et en message.

### 3.3 Erreurs

Une seule fonction de sortie d'erreur pour tout le CLI : `error: <message>` sur stderr. Pour une erreur d'usage, on ajoute une ligne `usage: <synopsis de la commande>`, jamais l'aide entière. Avec `--json`, on sort l'objet décrit en 3.1.

### 3.4 Désigner un worktree

- L'argument `<wt>` accepte un nom de branche **ou** un id.
- C'est le premier argument positionnel des commandes qui agissent sur un worktree, et il est obligatoire pour `open`, `close`, `remove` et `send`. Les commandes destructives n'ont jamais de défaut.
- Les ressources de soi (`port`, `artifact`) prennent `-w, --worktree <wt>`, avec par défaut `$WEBMUX_WORKTREE_ID`, puis la branche git courante.
- Si plusieurs worktrees correspondent : code 4, avec la liste des ids.

### 3.5 Grammaire

- Les verbes du cycle de vie des worktrees restent au premier niveau : `add`, `show`, `list`, `open`, `close`, `label`, `remove`, `prune`, `send`, `oneshot`.
- Les ressources secondaires suivent `webmux <nom> <verbe>`, avec toujours les mêmes verbes (`ls`, `add`, `rm`, plus `get` pour `port`). Pas d'action par défaut, pas d'alias, pas de noms réservés.
- `ls` partout, sauf la commande de premier niveau `list`, qui garde son nom de verbe.

### 3.6 Arguments

- Un identifiant obligatoire (worktree, label de port, chemin, id, prefix, profil de création) est **positionnel**.
- Un texte libre (prompt, preamble, titre, label de worktree) passe par une **option nommée** (`--prompt`, `--preamble`, `--title`, `--text`).
- Une seule forme par donnée. Les doubles syntaxes disparaissent, dont le `--branch` caché de `add`.
- Toute option à texte libre accepte `-`, qui veut dire lire stdin.

### 3.7 Focus tmux

Une seule option, `--focus` / `--no-focus` ; `-d/--detach` disparaît. Chaque `--help` affiche le défaut.

- `add` : **pas de focus** par défaut, parce que c'est surtout un agent qui l'utilise.
- `open` : **focus** par défaut, parce que c'est surtout un humain qui l'utilise.

### 3.8 Pas de prompt hors TTY

`--yes` sur toute commande qui demande une confirmation (`prune`, `service install`). Hors TTY et sans `--yes` : code 2 avec le message `pass --yes`.

### 3.9 Destructions protégées

- `remove` refuse (code 4) si le worktree est `dirty` ou `unpushed`, sauf avec `--force`. La suppression de la branche devient explicite : on la supprime par défaut, `--keep-branch` la garde, et le retour indique si elle a été supprimée.
- `prune` ignore les worktrees dirty ou unpushed et les liste dans `skipped`.
- Ces deux points demandent un changement côté serveur : `force` et `keepBranch` dans le body de `removeWorktree`, et la même vérification dans `pruneWorktrees`.

### 3.10 Port du serveur

- L'option globale `--port` devient `--server <port>`, avec la variable d'env `WEBMUX_PORT`. `PORT` n'est plus jamais lu par le CLI, ce qui supprime la règle implicite « ignoré dans un worktree ».
- `--port` ne garde qu'un seul sens : le port applicatif de `port get`.
- `service install --port` devient `service install --server <port>`.

### 3.11 Aide

- Tout passe par `COMMANDS`, sous-commandes comprises (`service`, `project`, `port`, `artifact`). `project` et `service` utilisent `parseCommandArgs` et perdent leur aide écrite à la main.
- Chaque entrée déclare ses options, ses sorties (champs JSON) et ses codes de sortie possibles, affichés dans `--help`.
- Les options de `serve` (`--server`, `--app`, `--debug`) appartiennent à `serve`.
- Nouvelle commande `webmux help --json`, qui renvoie la table entière : un agent découvre le CLI d'un seul appel.

### 3.12 Parité

On assouplit la règle d'AGENTS.md : « parité CLI pour ce qui sert à piloter des worktrees en shell ; les fonctions purement visuelles du dashboard (onglets, rafraîchissement du terminal, archivage, changement de profil) restent dans l'interface ».

---

## 4. Commandes cibles

### 4.1 Worktrees

| Commande                                                                                                                              | Changements                                                                                                                              | Retour `--json`                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `webmux add [<branch>] [--existing] [--base B] [--profile P] [--agent ID]… [--prompt T\|-] [--env K=V]… [--from-linear ID] [--focus]` | sans focus par défaut ; suppression de `-d` et de `--branch` ; phases sur stderr                                                         | `{ worktrees: Snapshot[] }`                                                               |
| `webmux show <wt>`                                                                                                                    | **nouvelle** : le snapshot complet (statut, chemin, PR, services, `dirty`/`unpushed`, résultat oneshot), avec ses ports et ses artifacts | `Snapshot & { ports, artifacts }`                                                         |
| `webmux list [--search T] [--all-projects]`                                                                                           | affiche tout, archivés compris, avec une colonne d'état ; suppression de `--all`/`--archived`                                            | `{ worktrees: Snapshot[] }` / `{ projects: [{ prefix, name, path, worktrees, error? }] }` |
| `webmux open <wt> [--prompt T\|-] [--no-focus]`                                                                                       | focus par défaut ; `--prompt` exposé (l'API `openWorktree` le prend déjà)                                                                | `Snapshot`                                                                                |
| `webmux close <wt>`                                                                                                                   | —                                                                                                                                        | `Snapshot`                                                                                |
| `webmux label <wt> --text T\|-` / `webmux label <wt> --clear`                                                                         | une seule forme ; `--text` et `--clear` s'excluent mutuellement                                                                          | `{ label: string\|null }`                                                                 |
| `webmux remove <wt> [--force] [--keep-branch]`                                                                                        | garde-fous de la section 3.9                                                                                                             | `{ removed: id, branchDeleted: bool }`                                                    |
| `webmux prune [--dry-run] [--yes]`                                                                                                    | `--dry-run` exposé (l'API le prend déjà), `--yes`, worktrees dirty ou unpushed ignorés                                                   | `{ removed: [], skipped: [{branch, reason}], failed: [] }`                                |

### 4.2 Agents

| Commande                                           | Changements                                                                                 | Retour `--json`                |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------ |
| `webmux send <wt> --prompt T\|- [--preamble T\|-]` | une seule forme ; code 4 avec le message `run webmux open <wt>` si l'agent n'est pas ouvert | `{ sent: true, worktree: id }` |

### 4.3 `oneshot`

- Syntaxe : `webmux oneshot [<wt>] --prompt T|- [--agent ID] [--base B] [--profile P] [--env K=V]… [--keep-open]`.
- Si le worktree existe, on le reprend ; sinon, on le crée. `--resume` disparaît : il faisait doublon avec l'argument positionnel. Le premier événement indique si c'est une reprise (`resumed: true|false`).
- Le message du Ctrl-C devient `resume with: webmux oneshot <branch> --prompt "…"` (corrige le bug 14).
- Codes de sortie :

| Code  | Sens                                              |
| ----- | ------------------------------------------------- |
| 0     | l'agent a fini en ouvrant une PR                  |
| 10    | l'agent a fini sans ouvrir de PR                  |
| 11    | l'utilisateur a pris la main depuis le navigateur |
| 12    | session fermée ou worktree supprimé avant la fin  |
| 1 / 5 | erreur / serveur injoignable                      |
| 130   | interrompu (le worktree continue de tourner)      |

- `--json` sort du NDJSON, un événement par ligne : `{"type":"started", worktree, branch, resumed}`, `{"type":"message", role, kind, text}`, `{"type":"pr", number, url, state}`, `{"type":"outcome", kind, prOpened, prs, exitCode}`. Le dernier événement est toujours `outcome`, que l'agent peut lire sans parser le reste.
- L'aide précise que `--agent` est unique ici : un oneshot correspond à un seul agent.

### 4.4 Ressources du worktree courant

| Commande                                             | Changements                                                       | Retour `--json`                  |
| ---------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------- |
| `webmux port get <label> [--port N] [--keep] [-w W]` | verbe explicite ; port seul en texte                              | `{ label, port, keep, running }` |
| `webmux port ls [-w W]`                              | —                                                                 | `{ ports: [...] }`               |
| `webmux port rm <label> [-w W]`                      | introuvable : code 3                                              | `{ released: label }`            |
| `webmux artifact add <path> [--title T\|-] [-w W]`   | verbe explicite (supprime la règle sur `./ls`) ; id seul en texte | `Artifact`                       |
| `webmux artifact ls [-w W]`                          | —                                                                 | `{ artifacts: [...] }`           |
| `webmux artifact rm <id\|path> [-w W]`               | introuvable : code 3 ; ambiguïté entre id et chemin : code 4      | `{ removed: id }`                |

Erreurs de `port get` : `conflict` (port déjà enregistré) donne le code 4, `exhausted` le code 1. Le service fait déjà la différence entre les deux.

### 4.5 Serveur, projets, machine

| Commande                                                                                                     | Changements                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webmux serve [--server N] [--app] [--debug]`                                                                | options propres à `serve`, visibles dans `serve --help`                                                                                             |
| `webmux service install\|uninstall\|restart\|status\|logs [--server N] [--env K=V]… [--no-auto-env] [--yes]` | passe par `COMMANDS` ; code non nul sur erreur ; les options inconnues sont rejetées (elles sont ignorées en silence aujourd'hui) ; `status --json` |
| `webmux update`                                                                                              | code 1 si le rafraîchissement d'un service échoue                                                                                                   |
| `webmux project ls\|add [<path>]\|rm <prefix>`                                                               | passe par `COMMANDS` ; suppression des alias `list`/`remove` ; format d'erreur commun ; `--json` partout                                            |
| `webmux completion bash\|zsh`                                                                                | générée depuis la table à jour                                                                                                                      |
| `webmux help [--json]`                                                                                       | nouvelle                                                                                                                                            |

### 4.6 Restauration automatique des sessions

- La commande `restore` disparaît. Le serveur restaure lui-même les sessions sauvegardées au démarrage de chaque projet, avec `restoreOpenSessions`, la fonction qu'appelle déjà la route d'aujourd'hui.
- Les sessions déjà ouvertes sont ignorées. C'est déjà le cas avec la raison `already open`, ce qui couvre un `service restart` pendant que tmux tourne encore.
- La route `restoreSessions` disparaît si plus rien ne l'appelle.
- Le résultat (restaurées, ignorées, échouées) est écrit dans les logs du serveur.

### 4.7 Commandes supprimées

| Commande                | Raison                                                                                        | Côté serveur                      |
| ----------------------- | --------------------------------------------------------------------------------------------- | --------------------------------- |
| `tab`                   | fonction visuelle du dashboard (onglets forkés, 39bb904)                                      | routes gardées (frontend)         |
| `refresh`               | bouton du terminal périmé (`agentTerminalStale`, `Terminal.svelte`)                           | route gardée (frontend)           |
| `archive` / `unarchive` | rangement visuel du dashboard ; `list`/`show` affichent toujours `archived`                   | route gardée (frontend)           |
| `profile`               | changement rare et humain, déjà dans le dashboard ; le profil se choisit avec `add --profile` | route gardée (frontend)           |
| `merge`                 | absente du frontend ; merge en local sans PR, ce qui permettrait de contourner la review      | route `mergeWorktree` supprimée   |
| `restore`               | remplacée par la restauration au démarrage (section 4.6)                                      | route `restoreSessions` supprimée |

On supprime aussi leurs tests, leur complétion et leurs mentions dans le README.

### 4.8 Texte injecté aux agents

`port-prompt.ts` couvre `port get`, `artifact add`, l'option `--json` et la table des codes de sortie. Il précise qu'il faut passer `--no-focus` à `open`, et que `webmux help --json` décrit tout le CLI.

---

## 5. Grammaire cible

```
webmux [--server N] [--json] [--debug] <commande> …

# worktrees
webmux add [<branch>] [--existing] [--base B] [--profile P] [--agent ID]… [--prompt T|-] [--env K=V]… [--from-linear ID] [--focus]
webmux show <wt>
webmux list [--search T] [--all-projects]
webmux open <wt> [--prompt T|-] [--no-focus]
webmux close <wt>
webmux label <wt> (--text T|- | --clear)
webmux remove <wt> [--force] [--keep-branch]
webmux prune [--dry-run] [--yes]
webmux send <wt> --prompt T|- [--preamble T|-]
webmux oneshot [<wt>] --prompt T|- [--agent ID] [--base B] [--profile P] [--env K=V]… [--keep-open]

# ressources
webmux port     get <label> [--port N] [--keep] [-w <wt>] | ls [-w <wt>] | rm <label> [-w <wt>]
webmux artifact add <path> [--title T|-] [-w <wt>]        | ls [-w <wt>] | rm <id|path> [-w <wt>]
webmux project  ls | add [<path>] | rm <prefix>
webmux service  install|uninstall|restart|status|logs [--server N] [--env K=V]… [--no-auto-env] [--yes]

# divers
webmux serve [--server N] [--app] [--debug]
webmux init          # inchangé (section 6)
webmux update
webmux completion bash|zsh
webmux help [--json]
```

---

## 6. Hors périmètre : `init`

On ne touche pas à `init` pour l'instant, on y reviendra plus tard. Il fait double emploi avec `project add`, qui génère aussi le `.webmux.yaml`, côté serveur. Piste : supprimer `init`, garder `project add`, et déplacer la vérification des dépendances (bun, git, gh…) dans `serve` / `service install`.

---

## 7. Découpage en PR (stack)

1. **Suppressions** : `tab`, `refresh`, `archive`/`unarchive`, `profile`, `merge` (et sa route), assouplissement de la règle de parité dans AGENTS.md. C'est la PR la plus simple, et elle allège toutes les suivantes.
2. **Socle** : codes de sortie, sortie d'erreur unifiée, `service` et `project` dans `COMMANDS` et `parseCommandArgs`, code de sortie de `update`, `help [--json]`.
3. **`--json` global**, texte en colonnes stables, et nouvelle commande `show`.
4. **Ciblage** : `<wt>` accepte une branche ou un id, `-w` uniforme, code 4 si plusieurs worktrees correspondent.
5. **Grammaire et arguments** : doubles syntaxes (follow-up d'origine), `port get|ls|rm`, `artifact add|ls|rm`, alias de `project`, `-` pour stdin, `list` sans filtres d'état.
6. **Sécurité et focus** : `remove --force/--keep-branch` (serveur et CLI), `prune --dry-run/--yes` et worktrees dirty ignorés, `--focus`/`--no-focus`.
7. **Port du serveur** : `--server` / `WEBMUX_PORT`, `PORT` n'est plus lu.
8. **`oneshot`** : suppression de `--resume`, codes 10 à 12, NDJSON, message du Ctrl-C.
9. **Restauration automatique** au démarrage, suppression de `restore` et de sa route.
10. **Texte injecté aux agents et README.**

Chaque PR met à jour les tests du CLI, et ceux du frontend et du backend quand l'API change.
