# CAD operations setup

The new tools appear in the CAD sidebar after the database migration and Worker deployment. Existing CAD map and incident tools remain available. Settings that change behavior start disabled. The platform owner configures them in **CAD settings**.

## Setup

1. Confirm the Discord server in Government and invite the bot with access to the intended text channels. The existing `PLATFORM_ADMIN_DISCORD_IDS` secret contains individual Discord user IDs. Those users can open CAD settings and manage the platform.
2. In **Role permissions**, choose a confirmed server and add a role and permission. For record access, warrants and shouts, choose a department to limit that grant. **All departments** grants access across the platform. Dispatch and radio permissions are platform-wide. Discord role membership is checked with the bot token and cached for up to 10 seconds.
3. Set department shout channels, call numbering, and any optional automation in **Settings**. In **Radio and codes**, create channels, groups, frequencies and 10-codes with optional tones. In **Templates**, create report fields and optionally associate each template with a department.
4. Configure webhooks in **Webhooks** for the events you want to send. Call events include a call summary. Other events include identifiers and event details. Delivery is best effort. Use the audit log to review actions.

## Services and behavior

- Turso stores calls, assignments, records, templates, settings, audit entries and recording metadata. The existing KV namespace stores automation and access requirement flags alongside CAD status data. Flag changes can take time to reach all locations.
- Cloudflare Durable Objects signal voice connections for up to eight people per channel. Browsers request microphone access when joining. A session closes after 15 minutes so access can be checked again. The default STUN service may not connect all networks. To support restrictive networks, set the optional Worker secret `RADIO_ICE_SERVERS` to a JSON array of WebRTC ICE server objects that includes a TURN server. These credentials are sent to authorized radio clients. Use appropriately scoped credentials.
- Bodycam recording is off by default. Dispatch, radio, and other CAD tools deploy without R2. To opt in, enable R2 in the correct Cloudflare account, create a **private** bucket named `gsrp-cad-bodycams`, give the deployment token access to bind it, and set the GitHub Actions repository variable `GSRP_BODYCAM_STORAGE` to `true`. R2 storage and requests can incur charges. Redeploy after changing the variable. Before turning storage back off, disable the bodycam access requirement in CAD settings so officers aren't locked out; previously stored recordings are not deleted.
- Bodycam capture uses the browser's screen or window picker and requires user consent. It stops after five minutes or near 25 MB. Recordings are private until their owner shares them with users granted `bodycam.view`. Owners can delete their own recordings. Set a retention policy for the bucket if needed and account for the matching database metadata. The CAD heartbeat indicates an active client session and cannot prove that a screen was recorded.
- Workers AI is used only when enabled and a radio user requests a draft. The user reviews the draft before sending it. AI usage may incur charges.
- Automatic dispatch uses fresh ER:LC data, available units and straight-line distance. Matching department names must agree with ER:LC team names. It does not calculate road routes. Automation checks once a minute and skips stale or incomplete feeds.
- Automatic civilian profiles and vehicle registration require linked Roblox accounts. Vehicle registration uses the spawned vehicles returned by ER:LC and creates roleplay licenses in the CAD. It does not issue licenses in the game. Vehicle requests honor upstream cooldowns.
- Clock-in and bodycam requirements apply to CAD tools when enabled. Setup and civilian self-service remain available so users can meet the requirements. Test with a non-owner account before enabling either setting for everyone.

## Verification

Run `npm install`, `npm run build`, `npm run typecheck`, `node scripts/check-migrations.mjs`, `node scripts/check-cad-operations.mjs`, `node scripts/check-cad.mjs`, and `node scripts/check-map.mjs`. The operations test uses an in-memory database. After deployment, test two Discord accounts on different networks for voice, a short private recording and share if R2 was enabled, a scoped role, a test call and a department shout. Confirm the selected Discord channel permissions and review the audit log.
