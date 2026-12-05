# Follow-ups

_Points relevés pendant le découpage de `server.ts` (#165 à #172), laissés hors périmètre. Chacun mérite sa propre PR._

## Bugs

- **Deux envois Claude simultanés lancent deux runs.** Sur une conversation encore « pending », deux `POST /agents/worktrees/:id/messages` concurrents passent tous les deux le contrôle « busy », parce que le statut est lu avant que l'un d'eux passe à « running ». Chacun crée sa session, et le dernier `setWorktreeConversationSession` gagne. Piste : une garde « en cours » par worktree, ou passer à « running » avant la chaîne d'`await` (`services/agent-message-service.ts`).
- **`parseParams` décode deux fois les paramètres de route.** Bun décode déjà `req.params`, et `parseParams` (`api-validation.ts`) les redécode : toutes les routes `paramsRoute` / `worktreeRoute` sont touchées. Un id contenant `%25` sort faux, et un `%` isolé fait lever une exception. Le même bug sur `DELETE /api/projects/:prefix` a été corrigé dans #166.
- **`catching` n'attrape pas les erreurs synchrones.** `catching` (`api-route.ts`) ne gère que les promesses rejetées. Un handler qui lève avant son premier `await` coupe la connexion au lieu de renvoyer une 500. Tous les handlers actuels sont `async`, donc le risque est latent.
- **Upload : deux fichiers de même nom dans la même milliseconde s'écrasent.** Le seul préfixe est `Date.now()` (`routes/upload-routes.ts`). Corriger change le format du chemin renvoyé.

## Performance

- **`findAgentsWorktree` construit un snapshot complet du projet** (réconciliation, purge des archives, appel Linear) pour trouver un seul worktree. Les routes et le socket agents en paient le coût à chaque appel (`project-context.ts`).

## Tests instables (déjà sur `main`)

- **`file-lock.test.ts` › « runs holders one at a time and releases the file »** : suppose que le détenteur « a » obtient le verrou avant « b ». Échoue environ 1 fois sur 5 en local. Piste : vérifier l'absence de chevauchement plutôt que l'ordre.
- **`git-adapter.test.ts` › « keeps the event loop free for every read and checkout-moving git command »** : course entre un `setTimeout(0)` et une commande git rapide (`listLiveWorktrees` a échoué en CI sur #169 et #171). Piste : ralentir la commande de façon déterministe, comme le fait le test voisin avec un hook `post-checkout`.

## Petites dettes

- **Fixture de test partagée** : le littéral `WorktreeSnapshot` de 25 champs est recopié dans environ 6 fichiers de test. Un `makeWorktreeSnapshot` commun en retirerait une trentaine de lignes chacun.
- **`apiAddProject` valide son corps à la main** au lieu de `parseJsonBody(AddProjectRequestSchema)`. Changer modifie le message d'erreur et accepte un chemin fait d'espaces.
- **`pullMain` parse son corps à la main** : passer à `parseOptionalJsonBody` ferait d'un JSON invalide une 400 au lieu d'un corps vide.
