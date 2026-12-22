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

Optional GitHub HTTPS access requires a **separate Padorca GitHub App**. Set its callback URL to `<origin>/auth/github/callback`, enable expiring user tokens, leave webhooks off and grant only repository Contents (read and write) and mandatory Metadata (read). Do not give the app branch protection bypass rights. Install it on your own GitHub account for selected repositories. Padorca does not use a personal access token or the GitHub CLI.

```dotenv
PADORCA_GITHUB_APP_ID=
PADORCA_GITHUB_APP_SLUG=
PADORCA_GITHUB_CLIENT_ID=
PADORCA_GITHUB_CLIENT_SECRET=
PADORCA_GITHUB_PRIVATE_KEY=
```

Use the app's private PEM with literal `\n` between lines in the private runtime file. Leave all five unset to disable this integration. Partial configuration is a startup error. In Integrations, sign in and select one personal repository per host. Organization installations are not supported. The short-lived installation token is restricted to that repository, with write access only when requested and authorized. Active connections recheck permissions and renew it. Disconnect removes this host's access, not the GitHub App installation, other hosts or existing clones.

Only use a personal E2B host in a **trusted project**. E2B injects Basic authentication for `github.com` outside the sandbox, but anyone able to run code on the host can exercise the access. Domain binding is not project isolation. Disconnect before changing providers or sharing the project: Padorca cannot lock out external project administrators during a provider change. Recreating a lost sandbox keeps the same agent and access. Deleting the host clears its local credentials and stops renewal. Without a live Padorca connection the installation token can remain usable until its GitHub expiry (up to one hour).

Register `<origin>/auth/callback` for OAuth and `<origin>/auth/continue` for the `padorca` project grant. For `https://orca.paddockai.dev`, proxy HTTPS to the loopback port, preserving Host, Origin and WebSocket upgrades:

```sh
docker run --rm --env-file "$PADORCA_ENV_FILE" -v padorca-data:/data -p 127.0.0.1:8080:8080 padorca
```

For a local browser, use a separate loopback registration and run directly on the host:

```sh
PADORCA_PUBLIC_URL=http://127.0.0.1:8080 PADORCA_HOST=127.0.0.1 node --env-file="$PADORCA_ENV_FILE" out/padorca/server.mjs
```
