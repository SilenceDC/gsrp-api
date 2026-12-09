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
- `PLATFORM_ADMIN_DISCORD_IDS` (comma-separated Discord user IDs that may create and manage agencies and government-wide records)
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


## Government platform foundation

The government API is available under `/api/v1/government`. It includes configurable agencies and memberships, agency application forms and submissions, personnel actions, legislation and official-document records, document comments, version records, approval and publication workflow, and audit-log writes.

Government administration endpoints require a Discord website session and a verified Roblox account. Agency permissions are stored on agency roles. Publicly published documents and public agencies can be read without signing in.

Set the GitHub Actions secret `PLATFORM_ADMIN_DISCORD_IDS` to a comma-separated allow-list of trusted Discord user IDs. This is the bootstrap permission for creating agencies and government-wide records; do not use a public or shared value. The platform does not grant administrator access merely because someone has verified a Roblox account.

The government portal is served at `/government/`. It includes an overview, legislation library, agency/role management, application configuration and submission/review, personnel actions and appeals, and a document editor. Published public documents can be read without signing in. Editing, approval, publishing, agency management, application review and personnel actions require a Discord session, a verified Roblox account, and the relevant platform/agency permissions.

The document editor uses Yjs over a Cloudflare Durable Object WebSocket. Document updates are persisted in the Durable Object's SQLite storage and restored after a restart; the UI currently provides shared plain-text editing, autosave, participant presence, comments and version restore. It is not a rich-text Google Docs replacement and does not yet draw individual text cursors.

Run `npm run migrate` to apply the SQL migrations. CI runs both migrations against a clean temporary SQLite database before accepting changes. The deployment workflow refuses to deploy the government API if the Turso URL/token or `PLATFORM_ADMIN_DISCORD_IDS` secret is missing. Set the latter to one or more trusted Discord user IDs, comma-separated, to bootstrap the first platform administrators. The signed-in Discord ID is included in `GET /api/v1/me`.

### CAD map and incident locations

The CAD uses the official `https://api.erlc.gg/maps/snow_postals.png` image, whose documented raster size is 5355×5355 pixels ([official map-image docs](https://apidocs.erlc.gg/official-map-images)). To calibrate current live `LocationX`/`LocationZ` values, it converts the current map-space transform (`pixel = coordinate × 5.5 + offset`, with X offset 125.9 and Z offset 126.9) from a 29700px square reference into the official raster. Incident clicks use the inverse transform, so saved incident coordinates stay aligned with the same map. This calibration follows the current map conversion described by [ERLC Tools](https://erlc-tools.com/map-api#summer-positions-from-the-er-lc-api); the ER:LC API coordinate example docs describe a different center-origin convention.

CAD incident creation requires a street name or postal code as a readable location reference, and stores the clicked map percentage plus the derived world X/Z values. Background polling pauses when the browser tab is hidden, and the live data, incidents and access checks use reduced intervals and bounded transient-error retries.

The production service has not yet been deployed from this branch. A 24-hour endurance test and validation against a second live player-location sample are still outstanding.
