# CollaborativeIA Web

La version web de Conduit : le même moteur React/TypeScript que le client
bureau (`dbenoot33/hermes-conduit-desktop`), servi comme une page web
standard, avec un adaptateur qui parle directement à la gateway Hermes.

## Technos

- **React 19 + TypeScript + Vite 8** (inchangés depuis le fork Windows)
- **Adaptateur `window.conduit`** (`src/renderer/web/bridge.ts`) : mêmes
  méthodes que le preload Electron, mais réimplémentées en `fetch` + `WebSocket`
  natifs vers la gateway (`?host=`, sinon origine courante)
- **Gateway** : JSON-RPC sur `ws(s)://…/api/ws`, ticket à usage unique passé en
  `Sec-WebSocket-Protocol: hermes-gateway-ticket.<ticket>` (le tunnel de
  `POST /api/auth/ws-ticket`) — prouvé 101 Switching Protocols contre une
  gateway réelle
- **Rien d'autre** : aucune dépendance ajoutée, aucun fichier du renderer
  modifié

## Ce qui est coupé dans le navigateur

Les fonctions qui vivent sur l'ordinateur n'existent pas ici (même posture
que la démo publique) : mise à jour automatique, raccourcis globaux, tray,
fenêtres natives, animaux de compagnie, verrouillage système, Studio.
Les écrans restent intacts : ils lisent `window.conduit` comme avant.

## Construire

```bash
pnpm install
pnpm build:web        # -> out/web
GATEWAY=http://127.0.0.1:9119 pnpm dev:web   # dev, proxy /api vers la gateway
```

## Servir

N'importe quel serveur de fichiers statiques convient ; il faut en plus un
reverse proxy qui forward `/api` et `/auth` (et le WebSocket `/api/ws`) vers la
gateway Hermes, sinon le navigateur est bloqué par la règle same-origin.
Voir `deploy/Caddyfile` pour un exemple Caddy.

## Sécurité

La page est `noindex`, sert une CSP stricte, et n'embarque aucun secret : le
cookie de session de la gateway reste sur son propre domaine (proxy) ou se
pose via `?host=` quand les deux partagent une origine.
