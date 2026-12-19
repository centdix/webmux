# Audit architecture et performance

_5 décembre 2026 — audit de lecture : manifests, CI, cœur backend (réconciliation, git, tmux, terminal, PR sync) et store frontend. Rien n'a été benchmarké. Mis à jour le même jour après les merges #156 à #164._

## État actuel

- **Structure** : monorepo Bun en workspaces (`backend`, `frontend`, `packages/api-contract`, CLI dans `bin`). Backend en `Bun.serve` avec adapters / services / domain bien séparés, sans framework. Frontend Svelte 5 + Vite 8 + Tailwind 4 + xterm 6.
- **Dépendances** : très peu en runtime (`zod`, `marked`, `diff2html`, `dompurify` ; `yaml` remplacé par `Bun.YAML` en #156), ce qui est sain.
- **Cœur du produit** : git et tmux sont la source de vérité, l'état est reconstruit en mémoire par `ReconciliationService`, et les métadonnées vivent dans des fichiers du git dir. Les terminaux passent par un PTY Bun natif attaché à tmux, puis WebSocket compressé et rendu WebGL.
- **Contrat d'API** : partagé et typé via zod entre backend, frontend et CLI (44 routes).

## Versions

| Lib                      | Déclaré          | Dernière version |
| ------------------------ | ---------------- | ---------------- |
| zod                      | ^3.25            | 4.6              |
| typescript               | ^5               | 7.0              |
| svelte, tailwind, marked | à jour via caret | —                |

Fait : Vite 8, `@sveltejs/vite-plugin-svelte` 7 et Vitest 5 (#163, le chunk xterm passe par `rolldownOptions.output.codeSplitting`), xterm 6 avec `addon-webgl` 0.19, `addon-fit` 0.11 et `addon-web-links` 0.12 (#164 : xterm 6 ne traduit plus Alt+flèche, et le viewport n'est plus un conteneur scrollable, d'où des ajustements du clavier et du scroll tactile).

- **Lockfile** : fait (#160). `bun.lock` est versionné et `@types/bun` épinglé en `1.4.5`, donc `bun install --frozen-lockfile` en CI est enfin reproductible.
- **Tests en CI** : fait (#160). Le CI lance `bun run test` (backend, contrat, CLI, frontend). Deux tests d'auto-naming dépendaient d'une CLI `claude` installée : `Bun.spawn` sans `env` résout l'exécutable avec le PATH du démarrage, donc le faux binaire posé dans `process.env.PATH` n'était jamais utilisé.
- **Doublons** : fait (#160). Les devDependencies du frontend ne sont plus redéclarées à la racine.

## Performance

1. **Polling plutôt que push** : le dashboard interroge le listing de tous les projets toutes les 5 s (1 s pendant une création). Chaque poll peut déclencher une réconciliation (fraîcheur 500 ms pour un projet actif, 30 s pour un inactif). Un canal SSE existe déjà pour les notifications ; pousser des deltas d'état dessus supprimerait l'essentiel de ce trafic.
2. **Réconciliation coûteuse en processus** : le statut git d'un worktree tient maintenant en un seul `git status --porcelain=v2 --branch` (#162, au lieu de `status`, `rev-parse` et `rev-list`) ; le `rev-list --not --remotes=origin` reste pour les branches sans upstream. Restent les sondes de ports et les lectures de fichiers, avec une concurrence de 4 : le coût croît toujours linéairement avec le nombre de worktrees, à chaque cycle. Piste suivante : watchers sur `.git/HEAD` et l'index pour invalider par worktree.
3. **`spawnSync` résiduels** : fait (#161). Le nettoyage des sessions `wm-dash` du terminal et `isGitRepo` (handler `POST /api/projects`) passent par `Bun.spawn`. Il reste des appels synchrones hors des chemins chauds : vérification tmux et locale au démarrage, résolution de la racine git dans `config.ts`, et les hooks des agents opencode et pi.
4. **tmux par processus** : chaque commande tmux est un spawn. Une connexion persistante en control mode (`tmux -C`) donnerait aussi des événements push (fenêtre créée, renommée, fermée) à la place du `listWindows` périodique.
5. **PR sync via `gh` CLI** : un processus par appel. Le backoff et les budgets sont déjà gérés ; un appel HTTP direct avec ETag serait plus léger, mais c'est un gain secondaire.
6. **Bundle frontend** : seul xterm est isolé en chunk, et deux dialogues sont lazy. `marked`, `diff2html` et les gros dialogues (settings, Linear, création) pourraient l'être aussi.

## Architecture

1. **`backend/src/server.ts` fait 2 570 lignes** : il mélange handlers, protocole WebSocket, helpers et bootstrap. C'est le principal point de dette ; un découpage en modules de routes par domaine (worktrees, terminal, agents, PR, Linear) s'impose.
2. **`lifecycle-service.ts` (1 712 lignes) et `App.svelte` (1 308 lignes, ~25 `$state`)** : même symptôme d'objet central. Côté frontend, des stores existent déjà (`worktrees-store`, `worktree-selection`) ; il faut continuer à y sortir l'orchestration.
3. **Modèle d'état hybride** : l'état est recalculé par scan complet au lieu d'être événementiel. C'est robuste, puisque tout changement externe est rattrapé, mais c'est la cause des points de performance 1, 2 et 4. La cible serait des événements (fs watch, tmux control mode, hooks) avec la réconciliation complète en filet de sécurité à basse fréquence.
4. **Pas de linter** : le formatter est en place (`bun fmt`, #159), mais les règles strictes de `backend/CLAUDE.md` (pas de `any`, types de retour explicites) ne sont vérifiées par aucun outil. `bun lint` (Bun 1.5) couvre maintenant le `any`, mais pas les types de retour explicites.

## Remplacements Bun

_Testé avec Bun 1.4.5, la version épinglée en CI._

| Outil ou lib actuel                                                              | Remplacement Bun                                      | Verdict                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `yaml` (backend, `parse`/`stringify` seulement)                                  | `Bun.YAML.parse` / `Bun.YAML.stringify(obj, null, 2)` | Fait (#156) : supprime une dépendance runtime, la sortie reste en block style. Les commentaires étaient déjà perdus à l'écriture. `Bun.YAML.stringify` n'écrit pas de saut de ligne final, d'où un helper `stringifyYaml` dans `backend/src/lib/yaml.ts`. Les chaînes multilignes sont écrites `"a\nb"` au lieu d'un bloc `\|-`.                                                      |
| `tsc --noEmit` (backend, CLI)                                                    | `bun check`                                           | Fait (#157) : mêmes erreurs que `tsc`, 0,5 s au lieu de 11 s sur le backend. `typescript` ne reste que dans le frontend, pour `svelte-check`.                                                                                                                                                                                                                                         |
| `svelte-check` (frontend)                                                        | —                                                     | À garder : `bun check` ignore les types des `.svelte` (une erreur volontaire dans un composant passe inaperçue).                                                                                                                                                                                                                                                                      |
| Aucun formatter                                                                  | `bun fmt`                                             | Fait (#159) : style Prettier en 120 colonnes, la largeur qui touche le moins le code actuel (271 fichiers contre 341 à 80 colonnes). `CHANGELOG.md`, généré par release-please, est exclu via `.prettierignore`. Un test qui lisait `server.ts` par regex a dû être assoupli. `bun fmt --check` est ajouté au CI, et le commit de formatage est dans `.git-blame-ignore-revs` (#160). |
| Aucun linter                                                                     | `bun lint`                                            | Fait : sorti avec Bun 1.5. Config par défaut (règles recommandées ESLint et typescript-eslint) plus `no-control-regex` coupé dans `bunfig.toml`, car le code terminal matche des séquences ANSI exprès. Les 21 warnings existants sont corrigés ; `bun lint --max-warnings=0` tourne en CI et dans le hook pre-commit (avant `bun fmt --staged`). Les `.svelte` ne sont pas lintés.   |
| `jsdom` en plus de `happy-dom` (frontend)                                        | `happy-dom` seul                                      | Non, testé : DOMPurify ne sanitize pas sous happy-dom (4 tests de `markdown.test.ts` et `ArtifactViewerDialog.test.ts` échouent). jsdom reste nécessaire pour ces deux fichiers.                                                                                                                                                                                                      |
| Lancement des deux serveurs dans `dev.sh` (PID, `trap`, `sed` pour les préfixes) | `bun run --parallel`                                  | Fait (#158) : sortie préfixée et arrêt groupé natifs. Le calcul des ports et le chargement de `.env` restent dans le script, parce que Bun ne charge `.env` que depuis le cwd du processus. Différence : si un serveur s'arrête, l'autre est arrêté aussi.                                                                                                                            |
| Vite                                                                             | Bundler Bun + plugin Svelte                           | Faisable (spike) : un seul serveur, HMR et build plus rapides. Pas maintenant : dépend de l'API `vi` de la prochaine release Bun. Vite 8 est en place d'ici là (#163).                                                                                                                                                                                                                |
| Vitest (frontend)                                                                | `bun test`                                            | Pas encore : la doc annonce `vi.mocked`, `vi.hoisted`, `vi.resetModules` et `vi.stubGlobal`, mais ils manquent en 1.4.5 et n'existent qu'en canary (405/410 tests passent avec la canary, voir le spike). Reste aussi jsdom pour 2 fichiers.                                                                                                                                          |
| `marked` + `dompurify`                                                           | `Bun.markdown`                                        | Non : il ne tourne que côté serveur, il faudrait déplacer le rendu et garder une sanitization. Le lazy-load règle la taille du bundle.                                                                                                                                                                                                                                                |
| `zod`, `@ts-rest/core`, `@clack/prompts`, `diff2html`, `xterm`                   | —                                                     | Pas d'équivalent.                                                                                                                                                                                                                                                                                                                                                                     |

Déjà natif Bun : `Bun.serve`, PTY via `Bun.Terminal`, `bun build`, `bun test` (backend, CLI, contrat).

## Bun seul pour le frontend

_Revu le 5 décembre 2026 à partir des notes de Bun 1.4 à 1.4.5 et de la doc actuelle._

**Ce qu'on y gagnerait.** Le backend tourne déjà sur `Bun.serve`. Avec un import HTML (`routes: { "/": index }`, `development: { hmr: true, console: true }`), il servirait le frontend lui-même en dev. Ça supprime le proxy `/api` (WebSocket compris), le plugin de redirection (le backend la fait déjà), le second port et le lancement en parallèle de `dev.sh`. On retirerait aussi `vite`, `vitest`, `@vitest/coverage-v8`, `@sveltejs/vite-plugin-svelte` et `@tailwindcss/vite` (remplacé par `bun-plugin-tailwind`).

**Pourquoi il faut un plugin.** Svelte est un compilateur : les `.svelte` et les modules à runes `.svelte.ts` (7 chez nous) doivent passer par `svelte/compiler`. N'importe quel bundler a besoin d'un plugin pour ça. Avec React, Bun n'en aurait pas besoin (JSX et Fast Refresh natifs), mais réécrire 53 composants pour éviter un plugin n'a pas de sens.

**Ce qui freine.**

1. **Le plugin Svelte.** `bun-plugin-svelte` est officiel mais toujours en 0.0.6 sur npm (mars 2025), et son README dit encore « not published to npm yet ». Limites déclarées : pas de source maps, pas d'import côté serveur, pas de Tailwind dans les `<style>`, Svelte 5 non mentionné. On n'est pas concernés par les limites de code (9 `<style>`, aucun `@apply`, pas d'`enum`), mais dépendre d'un paquet non publié est un risque. Alternatives : `@lostgradient/bun-plugin-svelte` 0.1.0 (août 2026, Svelte 5, HMR, sans source maps), ou un plugin maison d'une centaine de lignes qui appelle `compile()` / `compileModule()` avec `hmr: true`, puisque Svelte 5 génère lui-même le code `import.meta.hot` et gère le TypeScript sans préprocesseur.
2. **Les tests de composants** : voir la ligne Vitest ci-dessus.
3. **Le découpage du bundle** : pas d'équivalent à `manualChunks`, il faudrait compter sur le splitting automatique et des `import()` pour isoler xterm.
4. **La maturité** : la doc du serveur fullstack le dit encore « work in progress », les plugins du serveur ne marchent pas en CLI, et 1.4.3 et 1.4.4 ont corrigé des crashs du dev server et du HMR.

**Spike (5 décembre 2026, branche locale `spike/bun-only-frontend`, commit `94d8828`).** Plugin officiel recopié depuis le dépôt Bun (280 lignes) dans `frontend/bun/`, branché via `[serve.static]` dans `bunfig.toml` ; le backend importe `frontend/index.html` derrière `WEBMUX_BUN_FRONTEND=1`.

| Critère                                | Résultat                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Dev servi par le backend, HMR Svelte 5 | Oui. Page bundlée en 1,75 s au premier appel, rebuild en ~200 ms, modification visible en 280 ms sans rechargement complet (Vite 6 : 473 ms, et 3,3 s de premier chargement contre ~1,1 s). Tailwind, WebSockets et données réelles fonctionnent ; plus de proxy ni de second port.                                                                                                                                                  |
| Build de production                    | Oui. `Bun.build` sur `index.html` en 1,4 s (Vite 6 : 6,5 s), servi tel quel par `WEBMUX_STATIC_DIR` sans erreur. JS +7 % gzippé (256 KB contre 240 KB) faute de chunk xterm, CSS Tailwind 72 KB contre 49 KB. `public/` doit être copié à la main et les liens de `index.html` devenir relatifs.                                                                                                                                     |
| Tests sous `bun test`                  | 405/410 avec Bun canary 1.4.6, 176/410 avec 1.4.5 : **`vi.mocked`, `vi.hoisted`, `vi.resetModules`, `vi.stubGlobal` et `vi.advanceTimersByTimeAsync` n'existent pas en 1.4.5**, la doc décrit `main`. Suite en 13 s contre 18 s pour Vitest. Les 5 échecs restants : 4 tests DOMPurify qui demandent jsdom, et `ArtifactViewerDialog` qui casse aussi sous jsdom (« not a valid instance of Node » au démontage Svelte), non résolu. |

**Ce que le plugin officiel a dû corriger.** (1) `preserveWhitespace: true` par défaut, alors que `vite-plugin-svelte` suit Svelte : les espaces du template fuient dans `textContent` (un test d'`App` cassait, et le rendu de prod diffère). (2) Son cache de CSS virtuel se vide au premier chargement, ce qui casse `bun test --isolate`. Deux correctifs d'une ligne, mais qui confirment qu'il faut garder notre propre copie du plugin plutôt que dépendre du paquet npm 0.0.6.

**Bilan.** Faisable, et l'architecture s'en trouve simplifiée (un seul serveur). Bloquant aujourd'hui : l'API `vi` n'arrive qu'avec la prochaine release de Bun, et jsdom reste à faire marcher pour 2 fichiers. Autres points à régler : `bun --watch` du backend redémarrerait tout le serveur à chaque `.svelte` modifié (il faut `--hot` ou exclure le frontend), l'isolation de xterm via `import()`, et le HMR des modules `.svelte.ts` non testé.

**Décision.** Vite 8 est passé (#163) ; rejouer la migration Bun seul quand la release qui suit 1.4.5 sortira, en partant de la branche du spike.

## Priorités

1. ~~Versionner `bun.lock` et ajouter `bun run test` au CI~~ : fait (#160).
2. ~~Retirer les `spawnSync` du chemin terminal, et passer la réconciliation à un seul `git status --porcelain=v2 --branch`~~ : fait (#161, #162).
3. ~~Découper `server.ts`~~ : fait (#165 à #172, voir [le plan](server-split-plan.md) et [les follow-ups](follow-ups.md)).
4. Pousser l'état par SSE : c'est le vrai gain de performance. Voir [le plan](sse-plan.md).
5. Monter les versions majeures : ~~Vite 8, le plugin Svelte 7, Vitest 5~~ (#163) et ~~xterm 6~~ (#164) sont faits. Restent zod 4 (qui touche tout le contrat) et TypeScript 7. Le spike Bun seul attend la release après 1.4.5.
