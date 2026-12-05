# Plan : pousser l'état du dashboard par SSE

_5 décembre 2026, d'après `main` à `3f56f68`. Suite de la priorité 4 de [l'audit](architecture-audit.md), préparée par [le découpage de `server.ts`](server-split-plan.md)._

## Le problème

Le dashboard demande la liste de tous les worktrees de tous les projets toutes les 5 s, et toutes les secondes pendant une création (`WorktreesStore`, `GET /api/projects/worktrees`). Chaque onglet ouvert fait ses propres appels, et le serveur renvoie la liste complète même quand rien n'a changé.

En lisant le code, on voit que cet appel fait trois choses à la fois :

1. **Il récupère l'état** pour afficher la sidebar.
2. **Il déclenche le travail côté serveur.** La réconciliation (git status, tmux, ports) n'a lieu que parce que quelqu'un demande la liste. Elle est relancée si l'état a plus de 500 ms pour le projet affiché, et plus de 30 s pour les autres (`hubReconcileOptions`).
3. **Il signale que le dashboard est ouvert.** Chaque appel nourrit `DashboardActivityTracker`, qui règle le rythme de la synchro des PR. Si aucun appel n'arrive pendant 15 s, le dashboard est considéré comme fermé.

Le SSE doit reprendre ces trois rôles, pas seulement le premier.

## Les boucles qui tournent aujourd'hui côté serveur

Toutes passent par `startSerializedInterval` : si un tour n'est pas fini, le suivant est sauté, donc deux tours ne se chevauchent jamais.

| Boucle                                         | Rythme                                       | Dépend du dashboard ?    | Rôle                                                                                                                                         |
| ---------------------------------------------- | -------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Nettoyage des ports (`server.ts`)              | 15 s, une seule pour le serveur              | Non                      | Libère les ports de `webmux port get` sur lesquels rien n'écoute depuis 5 min (sauf `--keep`).                                               |
| Synchro des PR pour l'affichage (`pr-service`) | 10 s                                         | **Oui**                  | Appelle `gh` pour l'état des PR et de la CI affiché dans la sidebar. 10 s pour le projet affiché, 60 s pour les autres, rien sans dashboard. |
| Suppression au merge (`pr-service`)            | 60 s                                         | Non                      | Si l'option est activée, supprime les worktrees dont la PR est mergée. Fait son propre appel `gh`.                                           |
| Création depuis Linear                         | 60 s (`LINEAR_AUTO_CREATE_POLL_INTERVAL_MS`) | Non                      | Si l'option est activée, crée un worktree et lance un oneshot pour chaque nouveau ticket « Todo ».                                           |
| Surveillance des oneshots                      | 3 s                                          | Non (voulu, pour la CLI) | Détecte la fin d'un agent oneshot, note le résultat, ferme la session si `autoCloseOnDone`.                                                  |
| Auto-pull                                      | `autoPull.intervalSeconds`                   | Non                      | Si l'option est activée, met à jour la branche principale depuis `origin`.                                                                   |
| Sauvegarde des sessions                        | 30 s                                         | Non                      | Enregistre les worktrees qui ont une fenêtre tmux, pour les rouvrir au redémarrage. Désactivée en dev isolé.                                 |

Les boucles par projet tournent pour **chaque projet connu**, actif ou non (`project-background-service.ts`).

S'ajoutent quelques minuteries ponctuelles qui ne sont pas des boucles : le `: ping` toutes les 30 s du flux de notifications, l'oubli des conversations Claude terminées, et les délais d'attente sur `gh`, tmux, docker et les appels LLM.

### Observations

1. **La réconciliation n'est pas une boucle.** Elle ne tourne que quand on en a besoin : le polling du dashboard, une lecture par la CLI, une action (création, suppression… qui la forcent dans `lifecycle-service.ts`), ou un événement envoyé par un agent (`applyRuntimeEvent`). Sans dashboard ni CLI, l'état n'est rafraîchi que par les événements des agents.
2. **Une seule boucle dépend du dashboard** : la synchro des PR pour l'affichage. C'est la seule à rebrancher.
3. **La surveillance des oneshots lit l'état en mémoire** (`session.exists`, statut de l'agent), qui n'est rafraîchi que par une réconciliation. Une fenêtre tmux fermée à la main, sans événement d'agent, peut donc rester vue comme ouverte tant que personne ne lit l'état. **À vérifier** ; hors de ce plan, mais la boucle serveur ajoutée ici ne le corrigerait que quand un dashboard est ouvert.
4. **Deux appels `gh` par dépôt et par minute pour les mêmes PR** : la synchro d'affichage (PR ouvertes) et la suppression au merge (`--state all`). On pourrait les fusionner un jour ; hors de ce plan.
5. **La synchro d'affichage tourne toutes les 10 s même pour rien** : c'est la barrière qui saute les tours. Le coût est négligeable, on ne change rien.

## L'architecture cible

```
Navigateur                                  Serveur
  une connexion qui reste ouverte
  GET /api/stream?focus=X  ───────────────►  1. envoie l'état de chaque projet
                                             2. une boucle relit l'état des projets
                                                tant qu'au moins un onglet écoute
                                             3. après chaque action, relit tout de suite
                                                le projet concerné
  ◄── event: project          (un projet entier, seulement s'il a changé)
  ◄── event: project-removed  (un projet retiré)
  ◄── event: initial / notification / dismiss  (les notifications, comme aujourd'hui)
  ◄── : ping                  (toutes les 30 s)
```

### Ce qu'on ajoute

**Backend**

- **`services/worktree-state-publisher.ts`**, un diffuseur d'état pour tout le serveur :
  - il garde la liste des onglets connectés, chacun avec son projet affiché ;
  - sa boucle relit chaque projet avec la même fréquence qu'aujourd'hui : 1 s pour un projet affiché par au moins un onglet, 5 s pour les autres. Les règles de fraîcheur de la réconciliation (500 ms et 30 s) ne changent pas ;
  - pour chaque projet relu, il compare un hash de la liste (`Bun.hash` du JSON) au dernier envoyé, et n'envoie l'événement `project` que s'il diffère ;
  - à chaque tour, il appelle `dashboardActivity.touch(focus)` pour chaque onglet connecté. `DashboardActivityTracker` ne change pas, il est juste nourri par les connexions au lieu des appels ;
  - la boucle s'arrête quand le dernier onglet se déconnecte et redémarre au suivant ;
  - `nudge(prefix)` relit un projet tout de suite, hors du rythme de la boucle.
- **La logique de comparaison et de rythme est pure et testée à part**, la boucle et le flux ne font que l'appeler (`backend/CLAUDE.md`).
- **Les relances après action** : `project-app.ts` enveloppe une seule fois toutes les routes qui modifient quelque chose (POST, PUT, PATCH, DELETE) pour appeler `nudge(prefix)` après la réponse. On fait de même après `applyRuntimeEvent` et après une synchro des PR. Inutile d'instrumenter chaque mutation : la boucle rattrape ce qui manque.
- **Une route de flux unique**, `GET /api/stream?focus=X`, qui porte l'état et les notifications. `NotificationHub` garde sa logique, et le flux mélange ses événements à ceux du diffuseur.
- **Dans le contrat d'API** : le chemin `/api/stream`, et les schémas zod des événements `project` (le même `ProjectWorktreeList` que la liste actuelle) et `project-removed`.

**Frontend**

- `WorktreesStore` ouvre une `EventSource` et remplace la liste d'un projet à chaque événement `project`. `mergeProjectWorktrees` reste : un projet en erreur garde ses derniers worktrees.
- Les notifications passent par le même flux, donc une seule connexion par onglet.

### Ce qu'on enlève

**Frontend**

- Le `setInterval` de `WorktreesStore`, `DEFAULT_POLL_INTERVAL_MS`, `ACTIVE_CREATE_POLL_INTERVAL_MS` et `setPollInterval`.
- L'accélération du rythme pendant une création dans `App.svelte` : le serveur pousse la création dès qu'elle avance.
- Les compteurs qui empêchent une vieille réponse d'écraser une plus récente (`#lastRequest`, `#lastApplied`) : les événements d'un flux arrivent dans l'ordre.
- La plupart des ~20 `refresh()` appelés après une action, rendus inutiles par les relances. On les retire dans une PR à part, pour garder les autres lisibles.
- `subscribeNotifications` sur `/api/notifications/stream`, remplacé par le flux unique.

**Backend**

- `/api/notifications/stream`, une fois le frontend passé au flux unique.
- Le `touch` de `listAllProjectWorktrees` : l'activité vient des connexions.

**On garde** `GET /api/projects/worktrees` : c'est un secours simple, il sert aux tests, et il ne coûte rien.

## Les principes

1. **La réconciliation à la demande reste.** Les routes de lecture (`fetchWorktrees`, `readProjectSnapshot`…) continuent de réconcilier elles-mêmes. La boucle du diffuseur s'ajoute, elle ne remplace rien. Sinon la CLI lirait un état périmé dès qu'aucun dashboard n'est ouvert. Un test le vérifie : sans onglet connecté, une lecture après un changement git voit le changement.
2. **Rien ne change pour la CLI.** Elle n'utilise que les routes de chaque projet, en requête-réponse. Le SSE ne change que la façon dont le dashboard reçoit l'état : ce n'est pas une capacité utilisable depuis un shell, donc la règle de parité d'`AGENTS.md` ne s'applique pas.
3. **Pas d'onglet, pas de coût.** Sans connexion, la boucle du diffuseur est à l'arrêt, et le serveur fait exactement ce qu'il fait aujourd'hui sans dashboard.
4. **Le projet entier, pas un delta.** On envoie un projet complet quand il change. C'est l'essentiel du gain, sans la complexité d'un diff champ par champ.
5. **Toujours renvoyer tout l'état à la connexion.** Une reconnexion (veille du laptop, redémarrage du serveur, mobile) ne doit jamais laisser une sidebar figée.
6. **Le même coût de réconciliation qu'aujourd'hui pour un onglet**, moins pour plusieurs. Le gain sur git et tmux viendra de la phase suivante (voir « Hors périmètre »).

## Les cas à traiter

- **Onglet caché** : on ferme le flux, et on le rouvre quand l'onglet revient, ce qui renvoie tout l'état. C'est le comportement actuel du polling.
- **Utilisateur inactif** (pas de clic ni de touche pendant 60 s) : même chose, comme aujourd'hui.
- **Changement de projet affiché** : le frontend rouvre le flux avec le nouveau `focus`. Ça arrive rarement, et renvoyer tout l'état coûte peu. On n'ajoute pas de route `POST /focus` tant que rien ne le justifie.
- **Projet ajouté ou retiré** : le diffuseur envoie `project` ou `project-removed`. `WorktreesStore.drop` reste pour le retrait local immédiat.
- **Mises à jour optimistes** : `patch` et les flags (`removing`, `opening`, `archiving`) restent. Un événement `project` remplace la liste comme le faisait un poll, donc le comportement ne change pas.
- **Plusieurs onglets sur des projets différents** : chaque projet affiché par au moins un onglet passe au rythme rapide.
- **Bun et les proxies** : le `: ping` toutes les 30 s garde la connexion sous le délai d'inactivité de Bun. Le proxy Vite transmet déjà le flux des notifications. Un reverse proxy comme nginx peut bufferiser le SSE : on ajoute l'en-tête `X-Accel-Buffering: no`.
- **Limite de 6 connexions HTTP/1.1 par domaine** : le flux unique n'en occupe qu'une, comme aujourd'hui.

## Ce qui est touché

| Zone                                                        | Changement                                                     |
| ----------------------------------------------------------- | -------------------------------------------------------------- |
| `backend/src/services/worktree-state-publisher.ts`          | Nouveau : diffuseur, boucle, comparaison                       |
| `backend/src/hub-routes.ts`                                 | Route `/api/stream`, retrait de l'ancien flux de notifications |
| `backend/src/services/notification-hub-service.ts`          | Ses événements passent dans le flux unique                     |
| `backend/src/project-app.ts`                                | Enveloppe des routes de mutation pour `nudge`                  |
| `backend/src/routes/integration-routes.ts`, `pr-service.ts` | `nudge` après un événement d'agent et une synchro des PR       |
| `backend/src/services/all-projects-worktrees-service.ts`    | Plus de `touch`                                                |
| `backend/src/server-state.ts`                               | Le diffuseur rejoint l'état du serveur                         |
| `packages/api-contract`                                     | Chemin du flux et schémas des événements                       |
| `frontend/src/lib/worktrees-store.svelte.ts`                | Abonnement au lieu du polling                                  |
| `frontend/src/lib/api.ts`                                   | Abonnement au flux unique                                      |
| `frontend/src/App.svelte`                                   | Retrait du rythme de polling et des `refresh()` après action   |
| CLI (`bin/`)                                                | Rien                                                           |

## Le déroulé

Des PR empilées, chacune passant `bun run test`, `bun check`, `bun fmt --check` et `bun run check` dans le frontend :

1. **Le diffuseur et le flux, côté backend.** `worktree-state-publisher.ts` avec ses tests (comparaison, rythme, arrêt sans onglet, état complet à la connexion), la route `/api/stream`, les schémas du contrat. Le diffuseur nourrit déjà `DashboardActivityTracker`. Le frontend n'y touche pas : le polling marche toujours.
2. **Les relances après action.** L'enveloppe des routes de mutation dans `project-app.ts`, et les `nudge` après un événement d'agent et une synchro des PR. Test : une création apparaît dans le flux sans attendre la boucle.
3. **Le frontend passe au flux.** `WorktreesStore` s'abonne, le polling et son rythme disparaissent, les notifications passent par le flux unique. On retire `/api/notifications/stream` et le `touch` de la liste.
4. **Le ménage.** Retrait des `refresh()` après action devenus inutiles dans `App.svelte`.

Chaque PR liste ce qu'elle a mesuré et ce qu'elle a laissé, avec la raison.

## Comment on mesure

Avant la PR 1 et après la PR 3, avec 1 puis 3 onglets ouverts sur un projet de 10 worktrees :

- le nombre de requêtes HTTP par minute ;
- le nombre de processus `git` et `tmux` lancés par minute (compteur temporaire dans les adapters) ;
- le délai entre un `webmux add` lancé depuis la CLI et son apparition dans le dashboard.

Résultat attendu : beaucoup moins de requêtes, à peu près le même nombre de processus pour 1 onglet et trois fois moins pour 3, et un délai qui passe de « jusqu'à 5 s » à moins d'une seconde.

## Hors périmètre

- **Réconcilier sur événement** : des watchers sur `.git/HEAD` et l'index, puis `tmux -C`, pour ne relire un projet que quand quelque chose a changé. C'est là qu'on gagnera vraiment sur git et tmux. Le diffuseur est conçu pour : un watcher n'aura qu'à appeler `nudge`.
- Les autres pollings du frontend : le chat mobile (`MobileChatSurface`, 1 s) et la visionneuse d'artifacts (2 s).
- La fusion des deux appels `gh` (observation 4) et la vérification de l'observation 3 : à noter dans [les follow-ups](follow-ups.md).
