# Follow-ups

_Points relevés pendant le découpage de `server.ts` (#165 à #172) et les correctifs qui ont suivi (#174 à #178), laissés hors périmètre. Chacun mérite sa propre PR._

## Bugs

- ~~**Deux envois Claude simultanés lancent deux runs**~~ : corrigé (#177). Reste un cas limite : si le worktree manque dans l'état du projet, le contrôle « busy » retombe sur la copie du statut lue au début de la requête, et le nouveau run n'est jamais marqué « running » (`services/agent-message-service.ts`).
- ~~**`parseParams` décode deux fois les paramètres de route**~~ : corrigé (#174).
- ~~**`catching` n'attrape pas les erreurs synchrones**~~ : corrigé (#176).
- ~~**Upload : deux fichiers de même nom dans la même milliseconde s'écrasent**~~ : corrigé (#178).
- **Verrou de fichier repris à un processus mort.** Quand le fichier de verrou est laissé par un processus mort, deux processus en attente peuvent tous les deux le voir mort. Le premier supprime le vieux fichier et prend le verrou ; le second, qui raisonne encore sur l'ancien PID, supprime le nouveau verrou, et les deux le tiennent en même temps (`lib/file-lock.ts`, qui fait passer chacun son tour les lancements Docker). Il faut plusieurs processus et un crash pour le déclencher.
- **La surveillance des oneshots peut lire un état périmé (à vérifier).** Elle lit `session.exists` et le statut de l'agent en mémoire, qui ne sont rafraîchis que par une réconciliation. Une fenêtre tmux fermée à la main, sans événement d'agent, peut rester vue comme ouverte tant que ni le dashboard ni la CLI ne lisent l'état (`services/oneshot-watcher-service.ts`). Voir [le plan SSE](sse-plan.md).

## Performance

- **Deux appels `gh` par dépôt et par minute pour les mêmes PR** : la synchro d'affichage (PR ouvertes) et la suppression au merge (`--state all`) interrogent `gh` chacune de leur côté. Les fusionner diviserait ces appels par deux (`pr-service.ts`).
- **`findAgentsWorktree` construit un snapshot complet du projet** (réconciliation, purge des archives, appel Linear) pour trouver un seul worktree. Les routes et le socket agents en paient le coût à chaque appel (`project-context.ts`).

## Tests instables

- ~~**`file-lock.test.ts` › « runs holders one at a time and releases the file »**~~ : corrigé (#175), le test vérifie l'absence de chevauchement au lieu de l'ordre.
- **`git-adapter.test.ts` › « keeps the event loop free for every read and checkout-moving git command »** : course entre un `setTimeout(0)` et une commande git rapide. Il échoue régulièrement en CI : sur #169 et #171 (`listLiveWorktrees`), puis le 5 décembre sur #175 et sur `main` après #174 (`resolveWorktreeGitDir` et `listLiveWorktrees`), alors qu'aucune de ces PR ne touche au git. Il casse le CI de `main` sans raison. Piste : ralentir la commande de façon déterministe, comme le fait le test voisin avec un hook `post-checkout`, ou supprimer le test s'il ne protège rien de visible.

## Petites dettes

- **Fixture de test partagée** : le littéral `WorktreeSnapshot` de 25 champs est recopié dans environ 6 fichiers de test. Un `makeWorktreeSnapshot` commun en retirerait une trentaine de lignes chacun.
- **`apiAddProject` valide son corps à la main** au lieu de `parseJsonBody(AddProjectRequestSchema)`. Changer modifie le message d'erreur et accepte un chemin fait d'espaces.
- **`pullMain` parse son corps à la main** : passer à `parseOptionalJsonBody` ferait d'un JSON invalide une 400 au lieu d'un corps vide.
- **Uploads jamais nettoyés** : les fichiers de `/tmp/webmux-uploads/<worktree>` s'accumulent, rien ne les supprime (`routes/upload-routes.ts`).
