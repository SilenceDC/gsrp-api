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

Discord secrets will be added when the Discord application is configured.

## API smoke tests

- `GET /health`
- `GET /api/v1/status` (includes a live Turso connection check once Worker secrets are installed)

No legacy project code, database data, or secrets should be copied into this repository.
