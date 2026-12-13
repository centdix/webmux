# Plan : worktrees « chat d'abord » sur ACP, terminal à la demande

_13 décembre 2026, d'après `main` à `aefe5aa`. Fait suite à [la recherche sur ACP](research/acp-state-2026-12.md) et à [la critique de la première version](research/chat-first-acp-plan-review.md). Le [spike](research/acp-spike.md) est fait : les deux go / no-go passent, et ses résultats sont intégrés ci-dessous._

## Le but

Pour Claude et Codex sur le runtime host, l'agent d'un worktree se pilote par défaut depuis un **chat web** : messages en streaming, tool calls, diffs, plans, cartes d'approbation. Un bouton **« Terminal »** reprend la même session dans le TUI de l'agent. Tout ce qui sort de l'agent (dev servers, shells, panes `webmux pane`) reste dans tmux et s'affiche comme aujourd'hui.

Ce qu'on garde de l'approche terminal :

- les nouveautés upstream restent utilisables, en un clic via le TUI ;
- n'importe quel agent CLI continue de marcher en mode terminal ;
- en mode terminal, l'agent survit aux restarts de webmux.

Ce qu'on accepte de perdre : **en mode chat, un restart du serveur coupe le tour en cours.** La session reste intacte et se reprend.

### Hors périmètre de ce plan

- Les worktrees Docker, Pi, OpenCode et les agents custom : ils restent en mode terminal, sans changement.
- `oneshot` : il reste en mode terminal (voir D6).
- Les onglets d'agent supplémentaires : seul l'agent racine passe en chat, les autres onglets restent des TUI dans tmux.
- `webmux approve` depuis un shell.
- Un rendu natif des panes côté web (tmux control mode).

## Ce qui existe déjà (et ce qu'on remplace)

| Morceau                            | Aujourd'hui                                                                                                                                                          | Après ce plan                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Envoyer un message depuis le web   | Claude : run `claude -p` possédé par le serveur (`claude-conversation-stream-service.ts`). Codex : app-server (`adapters/codex-app-server.ts`). Docker : `send-keys` | une session ACP par worktree en mode chat                                          |
| Historique du chat                 | relu depuis les transcripts `.jsonl` (`claude-conversation-service.ts`, `codex-session-log-service.ts`)                                                              | rejoué par ACP (`session/load`) dans une projection côté serveur                   |
| Deux écrivains sur une session     | TUI dans le pane + run web : flag `agentTerminalStale`, bannière, bouton Refresh, gate « busy »                                                                      | supprimé : un seul mode actif à la fois                                            |
| Approbations                       | impossibles en web hors `yolo` (`permissionMode` vaut `bypassPermissions` ou `null`)                                                                                 | `session/request_permission` → cartes dans le chat                                 |
| Statut de l'agent, détection de PR | hooks de l'agent → `webmux-agentctl`                                                                                                                                 | terminal : inchangé. Chat : tiré du flux ACP, les événements de hooks sont ignorés |
| Panes lancés par l'agent           | `webmux pane add                                                                                                                                                     | ls                                                                                 | read | rm` (#192, #193), ancré sur le slot agent | inchangé en terminal ; en chat il n'y a pas de slot agent (couche 2) |
| Réglage UI                         | `useWebChatUi` en localStorage (`App.svelte:197`)                                                                                                                    | remplacé par un mode par worktree, côté serveur                                    |

## L'architecture cible

```
serveur webmux
└── AcpSessionService ── stdio ──► adaptateur ACP (claude-agent-acp / codex-acp), processus enfant
        │                                  └── lance le CLI de l'agent dans le worktree
        ├──► stream agents-ui ──► chat web
        └──► permissions en attente ──► cartes

tmux session du worktree
└── fenêtre principale ── panes du profil + panes `webmux pane`   ← xterm web (tmux dessine)
                          + slot agent (TUI) en mode terminal seulement
```

- **Mode chat** : le serveur lance l'adaptateur en processus enfant et lui parle en ACP sur stdio (SDK TS 2.x, point d'entrée stable, protocole v1). Il n'y a ni TUI ni pane d'agent dans tmux.
- **Mode terminal** : le TUI tourne avec `--resume <session>` dans le slot agent de la fenêtre principale, exactement comme aujourd'hui. L'adaptateur est arrêté.
- Un seul des deux écrit dans la session à un instant donné.

## Décisions

**D1. Les adaptateurs officiels, versions épinglées.**

- `@agentclientprotocol/claude-agent-acp` et `@agentclientprotocol/codex-acp`, déclarés en dépendances du backend avec une version fixe et lancés depuis `node_modules`. Pas de `npx` au runtime.
- **Un seul binaire d'agent pour les deux modes : le CLI installé.** Chaque adaptateur embarque son propre CLI (Claude Code 2.1.341, Codex 0.177.4), et le Codex embarqué migre la base partagée `~/.codex`. On lance donc l'adaptateur avec `CLAUDE_CODE_EXECUTABLE` / `CODEX_PATH` pointés sur le CLI du `PATH`, le même que le TUI.
- Au démarrage de l'adaptateur, on vérifie la version du CLI (Claude ≥ 2.1.328). Si un adaptateur manque, échoue au démarrage ou refuse la version du CLI, le worktree retombe en mode terminal avec un message clair.

**D2. Le même identifiant de session des deux côtés.** Confirmé par le spike, dans les deux sens et pour les deux agents : l'id de session ACP est celui du TUI (`claude --resume`, `codex resume`).

**D3. Le cycle de vie de l'adaptateur.**

- Il est lancé au premier attach web ou au premier message, puis fait `session/load` (ou `session/new`).
- Il est arrêté après 15 minutes sans tour en cours ni permission en attente.
- L'adaptateur est lancé `detached` et on tue toujours son groupe de processus, jamais son seul pid : au spike, le `claude` enfant a survécu une seconde et a écrit dans la session pendant qu'un autre adaptateur la chargeait. On attend la fin du groupe avant tout `session/load`. Le helper `codex-code-mode` a son propre groupe : à suivre à part.
- À l'arrêt du serveur, les tours sont annulés (`session/cancel`) et les adaptateurs tués ainsi. Le service systemd tourne en `KillMode=process` (#195), donc sans ça ils survivraient en orphelins.
- Chaque session Claude coûte environ 300 Mo (un CLI par session), d'où l'arrêt sur inactivité.
- Les pids sont notés dans un fichier ; au démarrage, le serveur tue ceux qui restent d'un arrêt brutal.

**D4. Le restart en plein tour.**

- `webmux update` et le restart du service préviennent quand des tours de chat sont en cours et demandent `--force`.
- Après le restart, le chat affiche « tour interrompu par un redémarrage » avec un bouton **Continuer**. Rien n'est relancé automatiquement.
- Le serveur persiste lui-même « un tour est en cours » pour chaque session : le replay ne suffit pas, Codex en retire le tool call coupé. Au chargement, un tool call resté `pending` ou `in_progress` (Claude) devient un bloc interrompu.

**D5. Le mode de chaque worktree.**

- `agentMode: "chat" | "terminal"` est stocké dans les métadonnées du worktree.
- La valeur par défaut est `chat` si l'agent a la capacité `acp` et que le runtime est host. Le profil peut la forcer avec `defaultAgentMode`.
- Le réglage local `useWebChatUi` disparaît.
- Le mode de permission et le modèle ne sont pas transportés d'un mode à l'autre : chaque bascule repart du réglage du profil (`yolo` ou non).

**D6. `oneshot` reste en terminal.** Il tourne longtemps sans surveillance, un restart le tuerait en mode chat, et il est en `yolo` donc n'a pas besoin des approbations.

**D7. La fenêtre tmux en mode chat.**

- La fenêtre principale ne contient que de vrais panes (profil et `webmux pane`). Si le profil n'en déclare aucun, elle est créée au premier `pane add` et détruite au dernier `rm`.
- Passage en terminal : le TUI est ajouté comme slot agent (la fenêtre est créée si besoin). Retour en chat : le slot est retiré.
- `webmux open` sur un worktree en chat ouvre la fenêtre si elle existe ; sinon il affiche l'URL du chat et suggère `webmux mode <worktree> terminal`.

**D8. Parité CLI (AGENTS.md).**

- `webmux add --mode chat|terminal` ;
- `webmux mode <worktree> [chat|terminal]` : sans argument, affiche le mode courant ;
- `webmux send` passe par ACP en mode chat, sans changement côté CLI ;
- `webmux ls` affiche « attend une approbation » quand une permission est en attente.

**D9. Approbations et modes de permission.**

- On expose seulement les modes que l'adaptateur annonce (`configOptions.mode`), sans en simuler aucun. Le mode de départ vient de la config de l'utilisateur (Claude : `auto`, Codex : `agent`).
- Le `yolo` du profil devient `bypassPermissions` (Claude) ou `agent-full-access` (Codex).
- On expose aussi `collaboration_mode` de Codex : son outil de question n'existe qu'en mode plan.
- Le client déclare la capacité `elicitation` : sans elle, `AskUserQuestion` est désactivé côté Claude. Les questions arrivent en `elicitation/create`, la sortie de plan mode en `request_permission` de kind `switch_mode`.

**D10. Hooks.** Le code des hooks reste : Pi, OpenCode, Docker et les agents custom n'ont que ça. En mode chat, le serveur ignore les événements de hooks du worktree et tire du flux ACP le statut (tours), l'attente (permissions) et la détection de PR (tool calls). Le spike confirme que les hooks Claude tirent aussi via l'adaptateur, donc ce filtre est nécessaire.

**D11. Authentification.** Les adaptateurs utilisent le login existant de l'agent. On ne passe jamais `ANTHROPIC_API_KEY` à l'adaptateur sauf si l'utilisateur l'a configuré, parce que cette clé fait basculer Claude sur la facturation API.

## Couche 0 : spike (fait)

Résultats dans [`research/acp-spike.md`](research/acp-spike.md), flux enregistrés dans `research/acp-spike-fixtures/`.

- **Go** sur les deux points décisifs : même id de session en ACP et dans le TUI ; session saine après un adaptateur tué en plein tour avec une permission en attente.
- `session/load` prend environ 1 s sur de vraies sessions de 7 à 8 Mo. Le replay Claude pèse 4,4 Mio pour 132 tool calls.
- Codex perd les commandes shell de l'historique pour les sessions écrites par Codex ≤ 0.145.
- `webmux pane add` depuis une session ACP n'a pas été exécuté, seulement analysé : il échoue en 409 sans fenêtre tmux, ce que la couche 2 traite.
- L'usage via l'adaptateur compte sur les limites de l'abonnement Claude, comme `claude -p`.

## Les couches (stack de PRs en draft)

Chaque couche est une PR avec ses tests. Jusqu'à la couche 4, tout est derrière un flag serveur `WEBMUX_ACP=1`.

### Couche 1 : session ACP et chat côté serveur

- **`agents/types.ts`** : capacité `acp: { command: string[] } | null`, renseignée pour claude et codex.
- **Contrat** (`packages/api-contract`) : messages enrichis (`tool_call` avec kind, titre, statut, contenu et diff ; `plan` ; `permission_request` avec ses options ; `elicitation` pour les questions ; `turn_interrupted`), commandes slash disponibles, modes annoncés. Il est défini d'abord, et `session/update` est converti une seule fois vers lui.
- **`adapters/acp-process.ts`** : lance l'adaptateur, renvoie une `ClientSideConnection`, tient le fichier de pids, tue le groupe de processus (D3).
- **`services/acp-session-service.ts`** : une session par worktree en mode chat.
  - Lancement à la demande, arrêt après inactivité, nettoyage à l'arrêt et au démarrage du serveur (D3).
  - `session/update` alimente le stream agents-ui (`agents-ui-stream-service.ts`). Un tool call inconnu reste un bloc générique avec son input et son output.
  - Le convertisseur regroupe les chunks par `messageId`, garde le dernier `content` d'un diff Claude, lit la sortie shell de Codex (`terminal` et `_meta.terminal_output_delta` / `terminal_exit`), et accepte des `session/update` hors tour (tâches de fond Claude).
  - L'historique est envoyé au navigateur par pages : un replay complet est trop lourd pour un seul message.
  - Une projection en mémoire est reconstruite par `session/load`.
  - Les permissions en attente sont gardées côté serveur, donc survivent à un rechargement de la page.
  - Statut, attente et détection de PR viennent du flux ACP ; les événements de hooks sont ignorés pour ce worktree (D10).
  - Un tour coupé par un restart est marqué `turn_interrupted` (D4).
- **Routes** (`routes/agents-routes.ts`) : envoi, interruption (`session/cancel`), `POST …/permissions/:id {optionId}`, réponse à une question, changement de mode ou de modèle si l'adaptateur l'annonce.
- **Tests** : un faux agent ACP (côté agent du SDK), la conversion update → contrat (pure, sur les fixtures du spike), le cycle des permissions, l'arrêt sur inactivité, le nettoyage des orphelins, la reconstruction après restart.

### Couche 2 : le mode du worktree, la bascule et la fenêtre tmux

- **Métadonnées** : `agentMode` ; profil : `defaultAgentMode`. `oneshot` force `terminal` (D6).
- **Lifecycle** (`lifecycle-service.ts`) :
  - Création ou ouverture en mode chat : pas de pane d'agent ; la fenêtre n'est créée que si le profil déclare des panes (D7).
  - Chat → terminal : si un tour est en cours, l'API renvoie 409 sauf avec `interrupt: true`, qui l'annule d'abord. Puis on arrête l'adaptateur et on lance le TUI avec `--resume` dans le slot agent.
  - Terminal → chat : même règle si l'agent tourne. Puis on arrête le TUI, on retire le slot, et l'adaptateur sera lancé à la demande.
- **Panes** (`worktree-pane-service.ts`, `domain/worktree-panes.ts`) : placement de `pane add` quand il n'y a pas de slot agent, création et destruction de la fenêtre (D7).
- **Restart** : `webmux update` et le restart du service vérifient les tours en cours et demandent `--force` (D4).
- **CLI** (`bin/src/worktree-commands.ts`) : `webmux add --mode`, `webmux mode`, `webmux open` et `webmux ls` selon D7 et D8, avec l'aide et la complétion. `webmux send` passe par le service de la couche 1 quand le mode est chat.
- **Tests** : les transitions de mode (pures), le placement sans slot agent, le parsing CLI, et l'e2e de bascule et de `pane add` / `rm` en mode chat dans un tmux isolé (`scripts/run-with-isolated-tmux.sh`).

### Couche 3 : le frontend chat d'abord

- **Desktop** :
  - chat à gauche (`WorktreeConversationPanel`, enrichi des tool calls, diffs et plan) ;
  - à droite, le `Terminal` existant attaché à la fenêtre principale, repliable, absent quand la fenêtre n'existe pas, et qui s'ouvre tout seul quand un pane apparaît ;
  - un toggle **Chat / Terminal** dans la barre du worktree, avec confirmation « interrompre et basculer » quand un tour est en cours.
- **Cartes d'approbation** : un composant commun aux cartes de question et de permission, extrait de `AskUserQuestionCard` (règle DRY), avec la règle « toujours refusable ».
- **Tour interrompu** : la carte avec le bouton Continuer (D4).
- **Mobile** : `PaneBar` affiche un onglet « Chat » plus les panes. `MobileChatSurface` reprend le même stream, et le polling d'une seconde disparaît pour les sessions ACP.
- **`types.ts` / `api.ts`** : les nouveaux appels (mode, permissions).
- **Tests** : les composants (tool call inconnu, carte de permission, carte d'interruption, toggle) et la logique de layout.

### Couche 4 : activer par défaut

Le flag `WEBMUX_ACP` est retiré. Le mode par défaut devient `chat` pour claude et codex sur host. Le README est mis à jour.

### Couche 5 : nettoyage (après une à deux semaines d'usage)

On supprime :

- les runs `claude -p` possédés par le serveur (`claude-conversation-stream-service.ts`, `claude-streaming-launch-service.ts`, la partie chat de `adapters/claude-cli.ts`) ;
- le chemin chat direct vers l'app-server Codex ;
- `agentTerminalStale` et sa bannière ;
- la gate « busy » de `agent-message-service.ts`.

Restent : la découverte des sessions sur disque (le TUI en a besoin pour reprendre) et les hooks (D10).

## L'ordre et le parallélisme

```
C0 spike ─► C1 ─┬─► C2 ─┐
                └─► C3 (mocks, puis vrais appels) ─┴─► C4 ─► C5
```

- C3 démarre en parallèle de C2 sur le contrat de C1, avec des données mockées.
- La livraison suit le mode habituel : stack `gh stack` en drafts sur le fork, un agent par couche, une review puis un fix par PR. Tu valides à la fin.

## Les risques

- **Retard des adaptateurs sur upstream.** Atténué par la bascule terminal en un clic et par les versions épinglées. La mise à jour des adaptateurs devient une tâche explicite.
- **ACP v2 encore en Preview.** On se limite au protocole v1 stable.
- **Hooks Codex.** Ils ne tirent qu'une fois approuvés dans le TUI (hash dans `~/.codex/config.toml`), en terminal comme via ACP. Sans effet sur le mode chat, qui ne s'en sert pas.
- **Historique Codex incomplet** pour les vieilles sessions (commandes shell absentes du replay). Accepté ; le TUI reste disponible pour les relire.
- **Tours perdus au restart.** Accepté ; atténué par l'avertissement avant restart et le bouton Continuer (D4).

## Après

- **Docker** : l'adaptateur dans le conteneur, piloté par `docker exec` en stdio.
- **Pi** quand `pi-acp` sortira du stade MVP, **OpenCode** (`opencode acp`, natif) et les agents custom avec une option `acpCommand`.
- Les onglets d'agent en chat (une session ACP par onglet).
- `webmux approve` et le changement de modèle depuis le chat.
- Le rendu natif des panes côté web, via tmux control mode.
