# Georgia State Roleplay (GSRP)

Fresh GSRP platform repository. This repository is intentionally independent of previous roleplay projects.

## Services

- `gsrp-api`: API Worker and Workers Static Assets host for the public site and CAD frontend.
- `gsrp-discord-bot`: Discord interactions Worker.
- Turso: primary SQL database, connected using Worker secrets.

## Local development

1. Install Node.js 22 or later.
2. Run `npm install`.
3. Run `npm run typecheck`.
4. Run `npx wrangler dev` for the API and static assets.
5. Run `npx wrangler dev --config bot/wrangler.jsonc` for the Discord endpoint.

## Required GitHub Actions secrets

- `TURSO_DATABASE_URL`
- `TURSO_AUTH_TOKEN`
- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`

- `DISCORD_PUBLIC_KEY`
- `DISCORD_BOT_TOKEN`
- `DISCORD_APPLICATION_ID` (or `DISCORD_CLIENT_ID`)
- `DISCORD_CLIENT_SECRET`
- `SESSION_SECRET`
- `ERLC_API_KEY` (existing ER:LC private-server API key; required for ER:LC commands)

## ER:LC Discord commands

The Discord Worker uses the official ER:LC v2 API with the server key stored as the `ERLC_SERVER_KEY` Cloudflare Worker secret. The deployment workflow installs it from the existing GitHub Actions repository secret named `ERLC_API_KEY`.

Available read-only commands:

- `/erlc-info` — server name, player count, join code, and server settings.
- `/erlc-players` — current players and teams.
- `/erlc-join-logs` — recent joins and leaves.
- `/erlc-kill-logs` — recent kill logs.
- `/erlc-command-logs` — recent in-game command logs.
- `/erlc-mod-calls` — recent moderator calls.
- `/erlc-bans` — server ban list.

ER:LC commands are restricted to Discord members with Administrator or Manage Server permissions. Do not commit or share the ER:LC server key.

## API smoke tests

- `GET /health`
- `GET /api/v1/status` (includes a live Turso connection check once Worker secrets are installed)

No legacy project code, database data, or secrets should be copied into this repository.
