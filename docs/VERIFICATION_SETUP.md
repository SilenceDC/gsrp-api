# GSRP account verification

## Implemented flow

- Discord: members run `/verify` in the configured verification channel, enter their Roblox username, add the ten-minute code to their Roblox profile description, and press the confirmation button.
- Website: members sign in with Discord at `/verify/`, enter their Roblox username, add the code to their profile description, and confirm.
- Both flows verify the public Roblox profile through Roblox's Users API, save one Discord-to-Roblox mapping in Turso, and assign the test server's Verified role.
- Temporary OAuth state and verification sessions/codes live in the shared Cloudflare KV namespace and expire after ten minutes.
- The database enforces one Discord account per Roblox account and one Roblox account per Discord account.

## Discord application settings

Set the Interactions Endpoint URL to:

`https://gsrp-discord-bot.gsrp.workers.dev/interactions`

Add this OAuth2 redirect URL:

`https://gsrp-api.gsrp.workers.dev/auth/discord/callback`

The bot invite needs `bot` and `applications.commands`. The bot needs Manage Roles, and its highest role must be above the GSRP Verified role.

## GitHub Actions secrets

The existing deployment secrets remain required:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`
- `TURSO_DATABASE_URL`
- `TURSO_AUTH_TOKEN`
- `DISCORD_PUBLIC_KEY`
- `DISCORD_BOT_TOKEN`

Website Discord OAuth additionally requires:

- `DISCORD_CLIENT_ID` — Discord application's Client ID.
- `DISCORD_CLIENT_SECRET` — Discord application's Client Secret.
- `SESSION_SECRET` — a long random secret (at least 32 random bytes, encoded as hex or base64).

For automatic guild slash-command registration, set `DISCORD_APPLICATION_ID` to the same Discord application ID. If it is omitted, the workflow falls back to `DISCORD_CLIENT_ID`.

Never commit these values or paste them into source files. The workflow installs them as Cloudflare Worker secrets. The Client ID is not itself confidential, but the workflow reads it from Actions Secrets for a consistent setup.

## Test server configuration

The Worker configuration currently targets only the test guild:

- Guild: `1578838853706449027`
- Verification channel: `1578843470968266764`
- Verified role: `1578843367066968174`

No ER:LC API key is used by this verification feature. Agency role IDs are not assigned by account verification.

## First-time deployment

After merging this branch to `main`, the deployment workflow deploys both Workers and registers the guild-scoped `/verify` command when the application ID and bot token are configured. Add the OAuth redirect URL in the Discord Developer Portal and configure the three website OAuth/session secrets before enabling website login.

The verification database table is created on first successful verification; the matching SQL migration is also included at `migrations/0001_verified_accounts.sql`.
