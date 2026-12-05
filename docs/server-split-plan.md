# Plan : découper `backend/src/server.ts`

_5 décembre 2026, d'après `main` à `a4f5d96` (2 571 lignes). Suite de la priorité 3 de [l'audit](architecture-audit.md)._

## Le problème

`server.ts` mélange deux niveaux, et presque tout le volume est dans le second :

- **Le niveau serveur, environ 400 lignes** : démarrage, routes communes à tous les projets (liste des projets, agents custom, notifications), suivi des WebSockets ouverts. Une partie de cet état est en variables globales modifiables (`manager`, `server`, `apps`…).
- **Le niveau projet, environ 1 950 lignes** : une seule fonction, `createProjectApp`, qui contient tout le reste. On y trouve une soixantaine de handlers, la table des routes, les deux protocoles WebSocket (terminal et chat agent), les tâches de fond (PR, Linear, oneshot, auto-pull, snapshots) et pas mal de logique métier, surtout le streaming des conversations Claude.

Comme tout vit dans une seule closure, chaque handler voit tous les services. On ne peut tester aucun handler isolément, et on ne voit pas de quoi chacun dépend.

## L'architecture cible

```
server.ts                  ~150 l.  démarrage seulement : bind du port, auto-ajout du cwd, signaux
hub-routes.ts                       routes communes à tous les projets : projets, agents custom, notifications
project-app.ts             ~150 l.  assemble un projet : contexte + modules de routes + sockets + tâches de fond
project-context.ts                  le type des dépendances d'un projet, construit une seule fois

routes/                             un fichier par domaine, chacun exporte createXRoutes(ctx)
  project-routes.ts                 config, branches, projet, liste des worktrees
  worktree-routes.ts                create, delete, open, close, prune, archive, label, profile, prompt, upload, onglets
  worktree-resource-routes.ts       ports, artifacts, diff
  agents-routes.ts                  conversation agent : attach, historique, envoi, interruption
  integration-routes.ts             Linear, auto-remove, pull main, logs CI, notifications, événements runtime

sockets/
  protocol.ts                       types des données WebSocket, parse et envoi des messages
  terminal-socket.ts                attach, resize, detach
  agents-socket.ts                  abonnement au flux de conversation

services/
  project-background-service.ts     startLight / stopLight, plus les interrupteurs Linear et auto-remove
  agent-message-service.ts          la logique Claude streaming, sortie des handlers
```

## Les principes

1. **Dépendances explicites.** Chaque module de routes reçoit un `ProjectContext` typé (runtime, services, résolveurs de worktree) au lieu de piocher dans une closure. Les dépendances de chaque fichier se lisent dans sa signature, et un test peut les remplacer.
2. **Des handlers fins.** Un handler valide l'entrée, appelle un service, renvoie la réponse. La logique métier qui traîne dans les handlers (Claude streaming, environ 300 lignes) part dans un service testé, conformément à `backend/CLAUDE.md`.
3. **Plus d'état global modifiable.** Les `let` globaux deviennent un objet d'état serveur créé au démarrage et passé explicitement. Les interrupteurs du projet (`linearAutoCreateEnabled`, `autoRemoveOnMergeEnabled`) vivent dans le service des tâches de fond, avec des setters.
4. **Une table de routes déclarative.** Chaque module renvoie sa part de la table, et `project-app.ts` les fusionne en refusant les doublons de clé. Le contrat d'API et les chemins ne bougent pas.
5. **Une structure plate.** Un seul niveau de dossier, comme `services/` et `adapters/` aujourd'hui.
6. **On améliore ce qu'on déplace.** Chaque extraction est l'occasion de critiquer le code : logique simplifiée, code mort supprimé, doublons fusionnés, noms et types plus précis, fonctions trop longues découpées. Le comportement visible (dashboard, CLI, API) ne change pas.
7. **Moins de tests, mais des tests utiles.** On en profite pour supprimer les tests qui ne vérifient aucun comportement observable : ceux qui lisent le code source par regex, ceux qui ne font que vérifier qu'un mock a été appelé, ceux qui recopient l'implémentation, et les doublons. Un test reste s'il échouerait quand un utilisateur (dashboard, CLI, API) verrait une régression.

## Le déroulé

Chaque PR doit passer `bun run test` et `bun check`, et se lit en deux ou trois commits :

- un déplacement pur, sans changement de comportement, pour que la relecture reste lisible ;
- un commit d'amélioration du code extrait (principe 6) ;
- si un vrai bug est trouvé, un commit `fix:` séparé avec son test, plutôt qu'une correction cachée dans l'amélioration.

Les étapes :

1. **Niveau serveur** : sortir `hub-routes.ts`, `sockets/protocol.ts` et l'objet d'état serveur. `server.ts` ne garde que le démarrage.
2. **`ProjectContext` et `project-background-service.ts`** : c'est l'étape qui débloque le reste.
3. **Les deux sockets** (terminal et agents).
4. **Les modules de routes**, domaine par domaine.
5. **`agent-message-service.ts`**, avec des tests. La logique sort des handlers, et c'est là que les tests ajoutés ont le plus de valeur.

Dans chaque PR, on passe en revue les tests du code déplacé, et on supprime ceux qui ne testent rien d'utile (voir le principe 7). La description de la PR liste les tests supprimés et pourquoi, pour que la revue reste simple. La description liste aussi la critique du code extrait : ce qui a été amélioré, et ce qui a été vu mais laissé, avec la raison.

## Le résultat attendu

- `server.ts` et `project-app.ts` font chacun environ 150 lignes, et aucun fichier de routes ne dépasse 400 lignes.
- Chaque handler est testable avec un `ProjectContext` factice.
- La suite de tests est plus courte, et chaque test protège un comportement visible.
- Ce découpage prépare l'étape suivante de l'audit : on branchera le SSE dans `project-app.ts` sans toucher aux routes.
