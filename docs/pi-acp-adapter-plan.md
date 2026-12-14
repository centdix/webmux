# Plan : notre propre adaptateur ACP pour pi

_2026-12-14. Branche de base : `dev`. Remplace `pi-acp` 0.0.36 (communautaire) par un adaptateur maison basé sur le SDK de pi._

## Pourquoi

Aujourd'hui le chat pi passe par trois process : webmux → `pi-acp` → `pi --mode rpc` (→ `pi` enfant pour chaque sous-agent).
Chaque étage ne transmet que ce qu'il connaît :

- les étapes d'un sous-agent ne sont visibles que de `~/.pi/agent/extensions/agents.ts` ;
- `setWidget` / `setStatus` (la progression des sous-agents et des tâches) sont jetés par `pi-acp` ;
- la notification de fin (« agent-done », « task-done ») arrive comme du texte de l'assistant ;
- le prompt système et l'extension webmux passent par un script wrapper (`pi-acp-command.sh`).

Avec un adaptateur à nous qui fait tourner pi **dans son process** via le SDK (`createAgentSession`), on voit tous les événements et on les traduit en ACP comme le chat webmux les attend déjà.

```
webmux (chat) ──ACP──▶ webmux-pi-acp (packages/pi-acp)
                         ├─ session pi principale (SDK)
                         └─ écoute les événements des sous-agents (bus d'événements pi)
```

## Décisions

### D1. Où vit l'adaptateur

`packages/pi-acp`, workspace privé du monorepo (non publié). Dépendances : `@agentclientprotocol/sdk` (déjà utilisé par le backend) et `zod`.
Lancé comme les autres adaptateurs : `AgentAcpSpec.launch` de kind `package` pointant sur ce workspace. `isAdapterGroup` le reconnaît par son chemin d'entrée (le `marker` existe déjà).

### D2. Quelle version du SDK pi

**On charge le pi installé par l'utilisateur**, pas une copie embarquée : l'adaptateur résout le paquet à partir de `cliPath` (`realpath $(which pi)` → racine de `@earendil-works/pi-coding-agent`) et fait `import()` de son `dist/index.js`.

- Même version que le TUI : mêmes fichiers de session, même chargeur d'extensions, `pi --session <id>` reste compatible dans les deux sens.
- Typé à la compilation avec une devDependency pinnée (1.10.0) ; `minCliVersion` refuse un pi trop vieux avec un message clair.
- Risque : l'API du SDK bouge entre versions. Mitigation : toute la surface SDK utilisée passe par un seul module (`pi-sdk.ts`), testé contre la version installée.

### D3. Prompt système et extension webmux

Passés directement au SDK : `DefaultResourceLoader({ additionalExtensionPaths: [webmux-pi-extension.js], appendSystemPrompt })`. Le wrapper `pi-acp-command.sh` et `PI_ACP_PI_COMMAND` disparaissent. `piWebmuxFlags` reste pour le TUI ; la liste des fichiers vient d'une seule fonction partagée (DRY).

### D4. Sous-agents en arrière-plan, au format de Claude

Le sous-agent de `agents.ts` tourne en arrière-plan (`agent_start` rend la main tout de suite, une notification arrive à la fin) : c'est le modèle de `Agent` avec `run_in_background: true` chez Claude. On le garde, et l'adaptateur parle comme `claude-agent-acp`. Enregistrement réel (`claude-background-subagent.jsonl`) : l'appel de lancement passe `completed` à 2,9 s, puis les étapes de l'enfant arrivent marquées `parentToolUseId` jusqu'à `SubagentHandback` à 16,9 s.

**Lien pi → adaptateur : `pi.events`**, le bus inter-extensions natif de pi, inerte quand personne n'écoute (TUI). Rien de spécifique à webmux dans `~/.pi/agent` :

```ts
// agents.ts (dépôt pi-config) — ~15 lignes
pi.events.emit("subagent:start", { toolCallId, id, name, model });
pi.events.emit("subagent:event", { toolCallId, id, event }); // l'événement RPC de l'enfant, déjà parsé
pi.events.emit("subagent:end", { toolCallId, id, state, report });
```

`toolCallId` est celui de l'appel `agent_start` (premier argument de `execute`). L'adaptateur écoute via une extension inline (`extensionFactories`) et émet :

- l'appel `agent_start` tel que pi le vit (terminé tout de suite), avec `_meta.webmux.subagent = { agentType, inBackground: true }` ;
- `subagent:event` → messages ACP normaux (`tool_call`, `tool_call_update`, `agent_message_chunk`) marqués `_meta.webmux.parentToolCallId` ;
- `subagent:end` → la fin du sous-agent avec son rapport (l'équivalent de `SubagentHandback`).

Projection : `readParentToolUseId` accepte aussi `_meta.webmux.parentToolCallId`, le lancement lit `_meta.webmux.subagent`. Le reste (rangement des étapes, résumé, carte) est celui de Claude.

**Phase 0 (faite sur cette branche)** : la carte d'un sous-agent en arrière-plan s'affichait « terminée » dès la fin de l'appel de lancement, avec « Async agent launched… » comme aperçu. `AgentChatSubagent.inBackground` (vrai de `run_in_background` jusqu'au rapport, faux après un rechargement) garde la carte vivante sur l'étape en cours. Sert à Claude aujourd'hui, à pi ensuite.

Plus tard : les sessions de sous-agent d'ACP (proposition qui devient la base de v2), que `claude-agent-acp` sait déjà émettre ; Claude, Codex et pi en profiteraient ensemble.

### D5. Messages custom, widgets, statut

- Message custom affiché (`agent-done`, `task-done`, …) → `agent_message_chunk` avec `_meta.webmux.notice = { customType }`. La projection en fait un item `notice` au lieu de texte de l'assistant.
- `setWidget` / `setStatus` : hors périmètre v1 (phase 5, optionnelle).

### D6. Tests sans login

`@earendil-works/pi-ai` fournit un faux fournisseur (`registerFauxProvider`, `fauxText`, `fauxToolCall`) qui rejoue des réponses scriptées, exécute les vrais outils et émet les vrais événements. Les tests chargent une extension fixture qui enregistre ce fournisseur : aucun code de test dans l'adaptateur. Même fixture pour un profil webmux de démo (captures d'écran). Seul un essai final avec un vrai modèle demande `/login` dans pi.

## Parité avec pi-acp (ce qu'il faut refaire)

| Surface                                                                            | pi-acp 0.0.36 | Nous                                            |
| ---------------------------------------------------------------------------------- | ------------- | ----------------------------------------------- |
| `initialize` (+ `_meta.steering`)                                                  | ✅            | ✅ phase 1                                      |
| `session/new`, `load` (replay), `list`, `close`                                    | ✅            | ✅ phase 1                                      |
| `prompt` (texte, images), `cancel`                                                 | ✅            | ✅ phase 1                                      |
| steering / file d'attente                                                          | ✅            | ✅ phase 1 (`session.steer` / `followUp`)       |
| texte et pensée en streaming                                                       | texte seul    | ✅ phase 1 (pensée séparée en plus)             |
| tool calls : kind, locations, diff edit/write, sortie bash `_meta.terminal_output` | ✅            | ✅ phase 1                                      |
| `usage_update`                                                                     | ✅            | ✅ phase 1                                      |
| options : modèle, niveau de réflexion                                              | ✅            | ✅ phase 1                                      |
| commandes `/` (templates, skills, commandes d'extension, `/compact`)               | ✅            | ✅ phase 2                                      |
| dialogs d'extension `select`/`confirm` → `request_permission`                      | ✅            | ✅ phase 2                                      |
| `input`/`editor`                                                                   | ❌ annulés    | ✅ phase 2 → elicitation (le chat la gère déjà) |
| `notify`                                                                           | texte         | ✅ phase 2 → notice                             |
| sous-agents                                                                        | ❌            | ✅ phase 4                                      |

## Découpage (PRs empilées en brouillon sur `dev`)

0. **`subagent-background-card`** — la carte d'un sous-agent en arrière-plan reste vivante (D4, phase 0). Fait.
1. **`pi-acp-1-core`** — `packages/pi-acp` : D1, D2, D3 et la ligne « phase 1 » du tableau. Tests avec le faux fournisseur. Pas encore branché dans webmux.
2. **`pi-acp-2-commands-ui`** — commandes `/`, dialogs d'extension, `notify`, messages custom (D5).
3. **`pi-acp-3-switch`** — `AgentAcpSpec` de pi pointe sur notre paquet ; suppression de la dépendance `pi-acp` et du wrapper ; fixtures ACP pi enregistrées ; test manuel dans webmux (instance isolée, profil faux fournisseur, captures).
4. **`pi-acp-4-subagents`** — D4 côté adaptateur et projection, fixture sous-agent pi. En parallèle, un commit dans `pi-config` (`agents.ts` émet `subagent:*`).
5. _(optionnel)_ **`pi-acp-5-background`** — widgets/statut dans le chat ; rejouer les étapes d'un sous-agent après rechargement (l'enfant reçoit un `--session-id` choisi d'avance, renvoyé dans les `details` du résultat de `agent_start`, l'adaptateur relit son fichier de session).

Chaque PR : `bun run check`, tests ciblés, revue, corrections.

## Ce qui n'est pas fait

- Pas de modèle de permissions pour pi (pi n'en a pas, comme dans le TUI).
- Pas de délégation fichiers/terminal au client ACP.
- Pas d'ACP v2 (sessions de sous-agent natives) : on reste sur v1 comme Claude et Codex.

## Décidé / ouvert

- D2 (pi installé) et D4 (`pi.events` dans `agents.ts`, mode arrière-plan gardé) : validés.

- **Sandbox Docker** : à vérifier en phase 3 que l'adaptateur trouve le pi du conteneur comme `pi-acp` aujourd'hui.
