# Plan : artifacts par worktree

## Objectif

Aujourd'hui : on demande à l'agent d'écrire un `.md`, puis on ouvre VS Code pour le lire.

Cible :

1. L'agent écrit un fichier, puis l'enregistre comme artifact du worktree : `webmux artifact docs/plan.md`.
2. Dans le dashboard, le worktree affiche ses artifacts. Un clic ouvre une visionneuse : rendu Markdown, rendu HTML, ou texte brut pour le reste.
3. La visionneuse se met à jour quand l'agent réécrit le fichier.

On reprend la forme de `webmux port`, qui est déjà une ressource par worktree enregistrée par l'agent via la CLI.

## Modèle

```ts
// backend/src/domain/artifacts.ts
export type ArtifactKind = "markdown" | "html" | "text";

export interface WorktreeArtifact {
  id: string;          // slug stable dérivé du basename, dédupliqué (plan, plan-2…)
  path: string;        // chemin absolu, résolu côté CLI depuis son cwd
  title: string;       // --title, sinon le basename
  kind: ArtifactKind;  // déduit de l'extension : .md/.markdown → markdown, .html/.htm → html, sinon text
  createdAt: string;
  updatedAt: string;   // date du dernier enregistrement
}

// renvoyé par l'API : on stat le fichier à la lecture
export interface WorktreeArtifactView extends WorktreeArtifact {
  exists: boolean;
  mtimeMs: number | null;
  size: number | null;
}
```

- **Stockage** : `artifacts.json` dans le dossier webmux du worktree, à côté de `meta.json` (`getWorktreeStoragePaths`). On utilise un fichier séparé pour ne pas entrer en concurrence avec les écritures de `meta.json`. Il disparaît avec le worktree, donc pas de nettoyage à prévoir.
- **Clé = chemin** : réenregistrer le même chemin met à jour `title` et `updatedAt`, sans créer de doublon.
- **Validation à l'enregistrement** (côté serveur, donc sur l'hôte) :
  - le fichier doit exister et être un fichier régulier, sinon 404 ;
  - le message explicite au passage le cas du sandbox docker : un fichier écrit hors du worktree dans le conteneur n'existe pas sur l'hôte.
- **Pas de restriction au worktree** : le serveur sert déjà des terminaux avec les droits de l'utilisateur, donc lire un chemin arbitraire n'ouvre aucun accès nouveau. Un plafond de taille pour le contenu servi (5 Mo) suffit.

## Contrat API (`packages/api-contract`)

| Méthode | Chemin | Corps | Réponse |
|---|---|---|---|
| `POST` | `/worktrees/:id/artifacts` | `{ path, title? }` | `WorktreeArtifactView` |
| `GET` | `/worktrees/:id/artifacts` | — | `{ artifacts: WorktreeArtifactView[] }` |
| `DELETE` | `/worktrees/:id/artifacts/:artifactId` | — | `{ ok: true }` |
| `GET` | `/worktrees/:id/artifacts/:artifactId/content` | — | octets bruts en `text/plain` (+ `nosniff`, CSP `sandbox`) quel que soit le kind, pour que le HTML ne soit jamais servi comme page same-origin ; en-tête `X-Artifact-Mtime` ; 413 au-delà de 5 Mo |

- Pas de champ dans le snapshot : le menu charge la liste au changement de worktree et à chaque ouverture.
- `DELETE` désenregistre l'artifact. Il ne supprime **jamais** le fichier.

## Rendu côté frontend

- **Markdown** : `marked` + `DOMPurify` (deux nouvelles dépendances frontend), stylé avec un bloc `prose` maison dans le thème existant.
- **HTML** : `<iframe sandbox="allow-scripts" srcdoc=…>`, **sans** `allow-same-origin`. La page de l'agent tourne ainsi dans une origine opaque : elle n'a accès ni aux cookies, ni à l'API, ni au token webmux.
- **Texte** : `<pre>`.
- **Rafraîchissement** :
  - tant que la visionneuse est ouverte, elle relit la liste toutes les 2 s ;
  - elle ne recharge le contenu que si `mtimeMs` a changé ;
  - un bouton « recharger » permet de forcer.
- **Placement** (décidé) :
  - une icône « Artifacts » dans la `TopBar`, à côté de la cloche, avec un badge de compte ;
  - au clic, un menu déroulant façon notifications (le composant `TopBarMenu` est partagé avec la cloche) : titre + chemin (relatif au worktree si dedans), tag « missing » si le fichier n'existe plus ;
  - au clic sur un artifact, une modale comme `DiffDialog` (`ArtifactViewerDialog`, chargée paresseusement) : rendu, « Open in <IDE> » et « Copy path » (pas de reload, le polling suffit ; pas de remove).
- **Ajout et retrait** : uniquement via la CLI (choix produit : l'UI sert à lire).

## CLI (`bin/src/worktree-commands.ts`)

Calquée sur `port` : la cible par défaut est le worktree courant (`resolveDefaultPortTarget`), et `--worktree <branche>` permet d'en viser un autre.

```
webmux artifact <path> [--title "Plan sandbox"]   # enregistre, affiche l'id
webmux artifact ls                                # id, kind, titre, chemin, (missing)
webmux artifact rm <id|path>                      # désenregistre
```

- `ls` et `rm` sont des mots réservés. Un fichier qui s'appelle vraiment `ls` s'enregistre via `./ls`.
- Il faut mettre à jour `RootCommand`, `isWorktreeCommand`, l'aide, les complétions (`completions.ts`) et la logique « commande utilisable depuis un shell de worktree » (comme `port`, `webmux.ts:170`).

## Prompt système de l'agent

Ajouter `buildArtifactSystemPrompt()` à côté de `buildPortRegistrationSystemPrompt()` (`backend/src/services/port-prompt.ts`). Il s'injecte aux deux mêmes endroits :

- `lifecycle-service.ts:1240` ;
- `claude-streaming-launch-service.ts`.

> When you write a document meant for the user to read (plan, report, notes, HTML mockup), register it with `webmux artifact <path> [--title "…"]` so it shows up in the webmux dashboard.

## Découpage (stack de 3 PRs, gh-stack, drafts sur le fork)

Ordre décidé : le frontend d'abord, avec des données mock (`frontend/src/lib/artifacts-mock.ts`), pour valider l'UI avant d'écrire le backend.

0. **Frontend sur mock** : `api.ts` expose `fetchWorktreeArtifacts` / `fetchWorktreeArtifactContent` branchés sur le mock ; le backend les rebranche sur le contrat.
1. **`artifacts/1-backend`** : types, `domain/artifacts.ts` (fonctions pures : kind depuis l'extension, slug et dédup, upsert et suppression), adapter de stockage, `artifact-api.ts` (comme `worktree-port-api.ts`), routes dans `server.ts`, contrat et schémas. Tests : domaine pur, API, fichier manquant, plafond de taille.
2. **`artifacts/2-cli-prompt`** : commande `webmux artifact`, complétions, aide, prompt système. Tests dans `worktree-commands.test.ts` et `webmux.test.ts`, sur le modèle des tests de `port`.
3. **Brancher le frontend** : remplacer le mock par les appels `projectApi`, supprimer `artifacts-mock.ts`, déplacer les types frontend vers des réexports du contrat.

Vérification manuelle sur le haut de la stack : un agent écrit `plan.md`, le réécrit, puis enregistre un `mockup.html` avec du JS. On vérifie que le rendu suit et que le JS ne peut pas faire `fetch('/api/...')` avec les credentials.

## Hors scope (→ `artifacts-followups.md` si ça revient)

- Images et assets relatifs dans le Markdown et le HTML (il faudrait servir le dossier du fichier).
- Coloration syntaxique, Mermaid.
- Visionneuse dans la surface mobile (`MobileChatSurface`).
- Notification ou toast quand un nouvel artifact apparaît.
- Détection automatique des fichiers `.md` écrits par l'agent, sans enregistrement.
- Historique des versions d'un artifact.
- Icône de type (Markdown / HTML / texte) à gauche de chaque entrée du menu.
- Sandbox docker : traduire côté serveur les chemins du conteneur vers l'hôte (`/home/webmux/.claude/plans/…` → `$HOME/.claude/plans/…`, `guestPath` → `hostPath` des `sandbox.mounts`). Aujourd'hui seuls les fichiers du worktree (monté au même chemin) sont enregistrables depuis un sandbox ; les autres donnent le 404 explicite.

## Décisions

1. Les chemins hors du worktree (`/tmp/...`) sont acceptés, tant que le fichier existe sur l'hôte.
2. UI : menu façon notifications + modale façon diff (voir plus haut).
3. Les sessions existantes ne reçoivent pas le nouveau prompt, comme pour `port`.
