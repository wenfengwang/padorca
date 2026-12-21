# Padorca

Build from a clean Git checkout with Node 24.24.0, without runtime credentials:

```sh
corepack enable pnpm
pnpm install --frozen-lockfile --ignore-scripts
pnpm rebuild bun
pnpm run build:padorca-web
pnpm run build:padorca-server
docker build -f config/padorca/Dockerfile -t padorca .
```

Set `PADORCA_ENV_FILE` to a private runtime file outside the checkout containing:

- `PADORCA_CLERK_OAUTH_ISSUER`, `PADORCA_CLERK_OAUTH_CLIENT_ID`, `PADORCA_CLERK_OAUTH_CLIENT_SECRET` for a dedicated Padorca client.
- `PADORCA_CLOUD_API_URL` (including the API prefix), `PADORCA_CONSOLE_URL` and `PADORCA_PADDOCK_BASE_URL` (origins only for the last two).
- `PADORCA_KEY_SECRET`: 32 random bytes as 64 hex digits. Keep it stable across restarts.

Register `<origin>/auth/callback` for OAuth and `<origin>/auth/continue` for the `padorca` project grant. For `https://orca.paddockai.dev`, proxy HTTPS to the loopback port, preserving Host, Origin and WebSocket upgrades:

```sh
docker run --rm --env-file "$PADORCA_ENV_FILE" -v padorca-data:/data -p 127.0.0.1:8080:8080 padorca
```

For a local browser, use a separate loopback registration and run directly on the host:

```sh
PADORCA_PUBLIC_URL=http://127.0.0.1:8080 PADORCA_HOST=127.0.0.1 node --env-file="$PADORCA_ENV_FILE" out/padorca/server.mjs
```
