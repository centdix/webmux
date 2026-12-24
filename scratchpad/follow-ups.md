# Follow-ups

_Points ouverts, laissés hors périmètre des PR qui les ont relevés. Chacun mérite sa propre PR. Retirer un point une fois traité._

## Performance

- **Pousser l'état du dashboard par SSE** au lieu du polling : voir [le plan](sse-plan.md).
- **Deux appels `gh` par dépôt et par minute pour les mêmes PR** : la synchro d'affichage (PR ouvertes) et la suppression au merge (`--state all`) interrogent `gh` chacune de leur côté. Les fusionner diviserait ces appels par deux (`pr-service.ts`).

## Petites dettes

- **Fixture de test partagée** : le littéral `WorktreeSnapshot` est recopié dans de nombreux fichiers de test. Un `makeWorktreeSnapshot` commun retirerait ces copies.
- **`apiAddProject` valide son corps à la main** au lieu de `parseJsonBody(AddProjectRequestSchema)`. Changer modifie le message d'erreur et accepte un chemin fait d'espaces.
- **`pullMain` parse son corps à la main** : passer à `parseOptionalJsonBody` ferait d'un JSON invalide une 400 au lieu d'un corps vide.
- **Uploads jamais nettoyés** : les fichiers de `/tmp/webmux-uploads/<worktree>` s'accumulent, rien ne les supprime (`routes/upload-routes.ts`).
- **Versions majeures à monter** : zod 4 (touche tout le contrat d'API) et TypeScript 7.
- **Bun seul pour le frontend** (sans Vite ni Vitest) : spikes sur les branches locales `spike/bun-only-frontend` et `spike/bun-only-frontend-1-5`.

## Jira

- **`acli` sera déprécié**, sans date annoncée par Atlassian. Tous les appels sont dans `backend/src/adapters/acli.ts`, pour pouvoir le remplacer.
- **Login expiré non vérifié** : l'aide à la connexion ne s'affiche que si l'erreur commence par `unauthorized`, ce que dit `acli` déconnecté. Personne n'a vu le message d'un login expiré.
- **Une création qui échoue ferme le dialogue** et perd les instructions saisies (toutes les créations, pas seulement depuis Jira).

## Chat (ACP)

- **Chat dans les worktrees Docker** : lancer l'adaptateur dans le conteneur, piloté par `docker exec` en stdio.
- **Chat pour les agents custom**, avec une option `acpCommand`.
- **Onglets d'agent en chat** : une session ACP par onglet.
