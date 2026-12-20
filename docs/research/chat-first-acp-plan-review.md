# Critique du plan « chat d'abord sur ACP »

_13 décembre 2026. Relecture de [`chat-first-acp-plan.md`](../chat-first-acp-plan.md), confrontée au code à `aefe5aa`._

## Verdict

La direction est bonne : un client ACP à la place de trois chemins de chat spécifiques, le TUI en secours, et le spike en go / no-go. Trois choses sont à revoir avant de lancer :

1. le relais « bête » de `acp-host` ne tient pas face à un restart en plein tour ;
2. le layout D3-a est plus compliqué que nécessaire, et le doc se contredit sur l'endroit où vit l'hôte ;
3. le découpage livre de la valeur trop tard et embarque Pi sans raison suffisante.

## Les problèmes, par ordre d'importance

### 1. `acp-host` en relais ligne à ligne ne survit pas vraiment à un restart

Le plan fait de l'hôte un tuyau stdio ↔ socket avec un buffer de 16 MiB. ACP est un JSON-RPC bidirectionnel avec état, et un nouveau client qui se branche sur une connexion existante se retrouve avec :

- la réponse à un `session/prompt` dont il n'a jamais émis l'id ;
- des requêtes agent → client en attente (`session/request_permission`, `fs/*`, `terminal/*`) dont l'ancien client était le destinataire ;
- un `initialize` à refaire sur un agent déjà initialisé ;
- des `session/update` rejoués sans le début du tour si le buffer a débordé (« on coupe proprement » n'est pas défini en plein tour).

Le restart en plein tour, avec une permission en attente, est précisément le cas pour lequel l'hôte existe, et c'est celui que le relais gère le moins bien.

**Alternative recommandée : l'hôte est le client ACP.** `webmux acp-host` tient la `ClientSideConnection` et expose au serveur un protocole webmux très simple sur le socket :

- un journal d'événements numérotés, append-only, sur disque (`<webmuxDir>/acp/<worktree>.jsonl`) ;
- `subscribe(fromSeq)` côté serveur, plus quelques commandes (`prompt`, `cancel`, `answerPermission`, `setMode`).

Ce que ça change :

|                                  | Relais (plan)                  | Hôte = client ACP                                           |
| -------------------------------- | ------------------------------ | ----------------------------------------------------------- |
| Restart serveur en plein tour    | état JSON-RPC orphelin         | le serveur relit depuis son curseur                         |
| Permission en attente au restart | perdue ou à reconstituer       | un événement du journal, toujours ouvert                    |
| Dépendance à `session/load`      | forte (risque « replay lent ») | seulement au passage terminal → chat                        |
| Buffer mémoire 16 MiB            | oui                            | non, le journal est sur disque                              |
| Logique dans le CLI              | faible                         | plus forte : la conversion ACP → événements vit dans l'hôte |

Le coût est réel : le code de C2 migre en partie du backend vers `bin/`. Mais il règle deux des quatre risques listés dans le plan.

**Alternative minimale**, si la survie en plein tour n'est pas indispensable : le serveur lance l'adaptateur en enfant direct, un restart perd le tour en cours, et on récupère par `session/load`. Pas d'hôte, pas de socket, C1 disparaît presque. Ça contredit le but « les agents survivent aux restarts », donc c'est à toi de trancher.

### 2. D3-a : trop de mécanique tmux, et une contradiction

Le schéma d'architecture et C3 placent l'hôte dans la fenêtre cachée « agent ». D3-a le place dans la fenêtre principale, puis le sort par `break-pane` dès qu'un autre pane arrive, et le remet par `join-pane` avec restauration du `window_layout`. Les deux ne peuvent pas être vrais.

Proposition : **l'hôte ne vit jamais dans la fenêtre principale.**

- En mode chat, la fenêtre principale ne contient que de vrais panes. Si le profil n'en déclare aucun, elle est créée au premier `pane add` et détruite au dernier `rm`, et le panneau terminal est replié.
- Le seul déplacement de pane a lieu à la bascule de mode : le TUI est lancé dans le slot agent (terminal), ou le slot est retiré (chat).
- `planHostPlacement` et la sauvegarde de layout à chaque `add` / `rm` disparaissent. C4 se réduit à « où ancrer quand il n'y a pas de slot agent ».

Point non traité dans le plan : les **onglets d'agent**. `findAgentSlot` gère déjà le cas où le slot contient le pane d'un onglet non racine. « Une session ACP par worktree » ne dit pas ce que deviennent ces onglets en mode chat.

### 3. Ce que la session ACP hérite de webmux n'est pas spécifié

Aujourd'hui le TUI est lancé avec un prompt système webmux, des variables d'environnement et des hooks. Le plan ne dit pas comment chacun arrive dans une session ACP :

- **Prompt système.** Le texte actuel affirme que l'agent tourne « dans le pane que l'utilisateur regarde », ce qui devient faux en mode chat. C6 dit que le prompt n'a besoin de rien de spécial ; je pense qu'il faut une variante par mode, et vérifier que chaque adaptateur permet d'en injecter un.
- **Hooks.** `agents/claude.ts` installe `Stop` et `Notification` dans les settings. L'adaptateur Claude passe par le SDK, qui charge probablement ces settings : les hooks tireraient alors en plus du cycle de vie « piloté par les tours ACP » (C2). Il faut choisir une seule source et le vérifier au spike.
- **Mode de permission et modèle à la bascule.** D2 ne couvre que l'id de session. Si l'utilisateur passe en plan mode dans le chat puis ouvre le TUI, le TUI démarre-t-il dans le même mode ?

### 4. Le découpage livre tard, et deux piles de chat cohabitent longtemps

Sept couches derrière un flag : rien n'est utilisable avant C5, et l'ancien chemin (`claude -p`, app-server) reste jusqu'à C7.

Proposition : une **tranche verticale d'abord**.

1. **Tranche A — Claude seul, chat seul.** Hôte + session + cartes de permission, branchés sur l'UI de chat actuelle derrière `useWebChatUi`. Pas de bascule de mode, pas de changement de layout. Le gain principal du plan (approbations en web) est livré et l'architecture de l'hôte est validée en usage réel.
2. **Tranche B — Codex**, même chemin. C'est là qu'on voit si l'abstraction tient avec un deuxième adaptateur.
3. **Tranche C — mode par worktree, bascule, layout, nouveau frontend.**
4. **Tranche D — défaut et nettoyage.**

**Sortir Pi du périmètre.** `pi-acp` est en v0.0.36, se décrit comme un MVP, n'a pas de modèle de permission et n'implémente pas `/model`. Il ajoute un tiers de matrice de test pour un chat moins capable que son TUI. Pi reste en terminal, au même titre qu'OpenCode.

### 5. Le spike ne teste pas les bons scénarios de panne

À ajouter aux six points existants :

- restart du client **en plein tour avec une permission en attente** (pas seulement « tuer le client puis `session/load` ») ;
- injection du prompt système et des variables webmux, pour chaque adaptateur ;
- hooks Claude : tirent-ils en mode SDK ?
- parité avec le chat actuel : `AskUserQuestion`, sortie de plan mode, images en pièce jointe, commandes slash ;
- persistance du mode de permission et du modèle à travers une bascule ;
- comment l'usage via l'adaptateur est compté sur l'abonnement Claude. D7 traite la clé API, pas ce point ; je ne sais pas si l'usage SDK et l'usage interactif sont décomptés de la même façon aujourd'hui, c'est à vérifier.

### 6. Points mineurs

- **409 quand l'agent tourne.** On veut souvent le terminal justement quand un tour est bloqué. Proposer « interrompre et basculer » plutôt qu'un refus sec.
- **Épinglage d'un seul côté.** L'adaptateur est fixe, mais le CLI `claude` de l'utilisateur se met à jour tout seul. D1 vérifie une version minimale, pas une version trop récente. Prévoir le message d'erreur et le repli terminal pour ce cas aussi.
- **Double conversion.** C2 convertit `session/update` vers le stream agents-ui existant, puis enrichit le contrat. Autant définir le contrat enrichi d'abord et convertir une seule fois.
- **`webmux approve`.** D'accord avec « plus tard », mais alors `webmux send` vers un worktree en mode chat non-yolo peut rester bloqué sur une permission sans moyen d'y répondre depuis le shell. Le CLI doit au moins l'afficher (`webmux ls`, statut « attend une réponse »).

## Ce que je garderais tel quel

- Le spike comme go / no-go, avec D2 en point de bascule.
- v1 stable seulement, v2 plus tard.
- Adaptateurs en dépendances épinglées, pas de `npx` au runtime.
- Le repli terminal quand un adaptateur manque ou échoue.
- Le mode stocké côté serveur par worktree, à la place du réglage localStorage.

## Décisions qui te reviennent

1. Hôte = client ACP avec journal (recommandé), relais comme dans le plan, ou pas d'hôte du tout ?
2. Pi dans le périmètre ou non ? Je recommande non.
3. Tranche verticale Claude d'abord, ou les sept couches du plan ? Je recommande la tranche.
