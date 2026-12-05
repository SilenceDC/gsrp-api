import { createClient } from "@libsql/client/web";

interface KVNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

interface Env {
  DISCORD_PUBLIC_KEY?: string;
  DISCORD_BOT_TOKEN?: string;
  DISCORD_APPLICATION_ID?: string;
  DISCORD_GUILD_ID: string;
  DISCORD_VERIFY_CHANNEL_ID: string;
  DISCORD_VERIFIED_ROLE_ID: string;
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
  VERIFY_SESSIONS: KVNamespace;
}

type Interaction = {
  id: string;
  application_id: string;
  token: string;
  type: number;
  guild_id?: string;
  channel_id?: string;
  member?: { user?: { id?: string } };
  user?: { id?: string };
  data?: {
    name?: string;
    custom_id?: string;
    components?: Array<{ components?: Array<{ custom_id?: string; value?: string }> }>;
  };
};

type WorkerExecutionContext = { waitUntil(promise: Promise<unknown>): void };

type VerificationSession = {
  discordId: string;
  username: string;
  codeHash: string;
  createdAt: number;
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });

function fromHex(hex: string, expectedBytes: number): Uint8Array<ArrayBuffer> {
  if (hex.length !== expectedBytes * 2 || !/^[0-9a-f]+$/i.test(hex)) throw new Error("Invalid hex");
  const bytes = new Uint8Array(new ArrayBuffer(expectedBytes));
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

async function verifySignature(request: Request, body: string, publicKey: string): Promise<boolean> {
  const signature = request.headers.get("x-signature-ed25519");
  const timestamp = request.headers.get("x-signature-timestamp");
  if (!signature || !timestamp || !/^[0-9a-f]{128}$/i.test(signature)) return false;
  try {
    const key = await crypto.subtle.importKey("raw", fromHex(publicKey, 32), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, fromHex(signature, 64), new TextEncoder().encode(timestamp + body));
  } catch { return false; }
}

const sha256 = async (value: string) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
};

function randomHex(bytes: number): string {
  const value = crypto.getRandomValues(new Uint8Array(bytes));
  return [...value].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}

function response(content: string, components?: unknown[]) {
  return { type: 4, data: { content, flags: 64, ...(components ? { components } : {}) } };
}

async function editOriginal(interaction: Interaction, content: string): Promise<void> {
  await fetch(`https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content, flags: 64 })
  });
}

async function createVerificationSession(env: Env, discordId: string, username: string) {
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) throw new Error("Enter a valid Roblox username (3–20 letters, numbers or underscores).");
  const lookup = await fetch("https://users.roblox.com/v1/usernames/users", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ usernames: [username], excludeBannedUsers: false })
  });
  if (!lookup.ok) throw new Error("Roblox could not be reached. Please try again shortly.");
  const found = await lookup.json() as { data?: Array<{ id: number; name: string }> };
  const account = found.data?.[0];
  if (!account) throw new Error("That Roblox username could not be found.");
  const code = `GSRP-${randomHex(5)}`;
  const sessionId = randomHex(16).toLowerCase();
  const session: VerificationSession = {
    discordId, username: account.name, codeHash: await sha256(code), createdAt: Date.now()
  };
  await env.VERIFY_SESSIONS.put(`verify:${sessionId}`, JSON.stringify(session), { expirationTtl: 600 });
  return { sessionId, code, username: account.name, profileUrl: `https://www.roblox.com/users/${account.id}/profile` };
}

async function assignVerifiedRole(env: Env, discordId: string): Promise<void> {
  if (!env.DISCORD_BOT_TOKEN) throw new Error("Discord role assignment is not configured.");
  const roleResponse = await fetch(
    `https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/members/${discordId}/roles/${env.DISCORD_VERIFIED_ROLE_ID}`,
    { method: "PUT", headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN}` } }
  );
  if (!roleResponse.ok) {
    const raw = await roleResponse.text();
    let detail = raw;
    try {
      const parsed = JSON.parse(raw) as { message?: string; code?: number };
      detail = parsed.message ?? raw;
      if (parsed.code !== undefined) detail += ` (Discord code ${parsed.code})`;
    } catch { /* Keep the raw response when Discord does not return JSON. */ }
    throw new Error(`Discord rejected the Verified role assignment (HTTP ${roleResponse.status}): ${detail.slice(0, 240)}. Check that the bot has Manage Roles and that its highest role is above the Verified role.`);
  }
}

async function verifyRobloxOwnership(env: Env, sessionId: string, discordId: string): Promise<string> {
  const key = `verify:${sessionId}`;
  const raw = await env.VERIFY_SESSIONS.get(key);
  if (!raw) throw new Error("This verification session has expired. Start again with /verify.");
  const session = JSON.parse(raw) as VerificationSession;
  if (session.discordId !== discordId) throw new Error("This verification session belongs to another Discord account.");

  const lookup = await fetch("https://users.roblox.com/v1/usernames/users", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ usernames: [session.username], excludeBannedUsers: false })
  });
  if (!lookup.ok) throw new Error("Roblox is temporarily unavailable. Try again.");
  const found = await lookup.json() as { data?: Array<{ id: number; name: string }> };
  const account = found.data?.[0];
  if (!account) throw new Error("Could not find that Roblox account. Start again.");

  const profileResponse = await fetch(`https://users.roblox.com/v1/users/${account.id}`, {
    headers: { accept: "application/json" }
  });
  if (!profileResponse.ok) {
    const status = profileResponse.status;
    const body = (await profileResponse.text()).replace(/\\s+/g, " ").slice(0, 180);
    if (status === 429) {
      throw new Error("Roblox is rate-limiting profile checks (HTTP 429). Wait 30–60 seconds, then try again.");
    }
    if (status >= 500) {
      throw new Error(`Roblox profile service is temporarily unavailable (HTTP ${status}). Try again shortly.`);
    }
    throw new Error(`Roblox rejected the public profile lookup (HTTP ${status})${body ? `: ${body}` : ""}. Make sure the profile is public, then try again.`);
  }
  const profile = await profileResponse.json() as { description?: string; name?: string; id?: number };
  const description = (profile.description ?? "").toUpperCase();
  const expectedCode = await env.VERIFY_SESSIONS.get(`verify-code:${sessionId}`);
  // The code exists only in KV for this ten-minute verification window.
  if (!expectedCode || !description.includes(expectedCode.toUpperCase())) {
    throw new Error("The code was not found in your Roblox profile description yet.");
  }

  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) throw new Error("Account database is not configured yet.");
  const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  try {
    await db.execute(`CREATE TABLE IF NOT EXISTS verified_accounts (
      discord_id TEXT PRIMARY KEY,
      roblox_user_id TEXT NOT NULL UNIQUE,
      roblox_username TEXT NOT NULL,
      verified_at TEXT NOT NULL
    )`);
    const existing = await db.execute({
      sql: "SELECT discord_id, roblox_user_id FROM verified_accounts WHERE discord_id = ? OR roblox_user_id = ?",
      args: [discordId, String(account.id)]
    });
    if (existing.rows.length) {
      const row = existing.rows[0];
      if (String(row.discord_id) === discordId && String(row.roblox_user_id) === String(account.id)) {
        await assignVerifiedRole(env, discordId);
        await env.VERIFY_SESSIONS.delete(key);
        await env.VERIFY_SESSIONS.delete(`verify-code:${sessionId}`);
        return "Your Discord and Roblox accounts are already linked. The Verified role is now assigned.";
      }
      throw new Error("That Discord or Roblox account is already linked to a different account.");
    }
    await db.execute({
      sql: "INSERT INTO verified_accounts (discord_id, roblox_user_id, roblox_username, verified_at) VALUES (?, ?, ?, ?)",
      args: [discordId, String(account.id), account.name, new Date().toISOString()]
    });
  } finally { db.close(); }

  await assignVerifiedRole(env, discordId);
  await env.VERIFY_SESSIONS.delete(key);
  await env.VERIFY_SESSIONS.delete(`verify-code:${sessionId}`);
  return `Roblox account @${account.name} successfully verified. Your Verified role has been assigned.`;
}

async function handleInteraction(interaction: Interaction, env: Env, ctx: WorkerExecutionContext): Promise<Response> {
  const discordId = interaction.member?.user?.id ?? interaction.user?.id;
  if (!discordId) return json(response("Could not identify your Discord account."));
  if (interaction.guild_id !== env.DISCORD_GUILD_ID) return json(response("Verification is only available in the GSRP test server."));
  if (interaction.type === 2 && interaction.data?.name === "ping") {
    const createdAt = Number((BigInt(interaction.id) >> 22n) + 1420070400000n);
    return json(response(`Pong! Worker response: **${Math.max(0, Date.now() - createdAt)}ms**.`));
  }
  if (interaction.type === 2 && interaction.data?.name === "unlink") {
    if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) {
      return json(response("Account database is not configured."));
    }
    if (!env.DISCORD_BOT_TOKEN) {
      return json(response("Discord role management is not configured."));
    }
    ctx.waitUntil((async () => {
      const db = createClient({ url: env.TURSO_DATABASE_URL!, authToken: env.TURSO_AUTH_TOKEN! });
      try {
        await db.execute(`CREATE TABLE IF NOT EXISTS verified_accounts (
          discord_id TEXT PRIMARY KEY,
          roblox_user_id TEXT NOT NULL UNIQUE,
          roblox_username TEXT NOT NULL,
          verified_at TEXT NOT NULL
        )`);
        const linked = await db.execute({
          sql: "SELECT roblox_username FROM verified_accounts WHERE discord_id = ?",
          args: [discordId]
        });
        if (!linked.rows.length) {
          await editOriginal(interaction, "Your Discord account does not currently have a linked Roblox account.");
          return;
        }
        const roleResponse = await fetch(
          `https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/members/${discordId}/roles/${env.DISCORD_VERIFIED_ROLE_ID}`,
          { method: "DELETE", headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN}` } }
        );
        if (!roleResponse.ok && roleResponse.status !== 404) {
          const detail = (await roleResponse.text()).slice(0, 180);
          throw new Error(`Discord could not remove the Verified role (HTTP ${roleResponse.status}): ${detail}`);
        }
        await db.execute({ sql: "DELETE FROM verified_accounts WHERE discord_id = ?", args: [discordId] });
        await editOriginal(interaction, `Successfully unlinked Roblox account @${String(linked.rows[0].roblox_username)}. Your Verified role has been removed.`);
      } catch (error) {
        await editOriginal(interaction, error instanceof Error ? error.message : "Could not unlink your account.");
      } finally {
        db.close();
      }
    })());
    return json({ type: 5, data: { flags: 64 } });
  }
  if (interaction.type === 2 && interaction.data?.name === "verify") {
    if (interaction.channel_id !== env.DISCORD_VERIFY_CHANNEL_ID) {
      return json(response("Please use the verification channel to verify your account."));
    }
    return json({
      type: 4,
      data: {
        content: "Verify your Roblox account to receive access to GSRP.",
        flags: 64,
        components: [{ type: 1, components: [{ type: 2, style: 1, label: "Start verification", custom_id: "verify:start" }] }]
      }
    });
  }
  if (interaction.type === 3 && interaction.data?.custom_id === "verify:start") {
    return json({
      type: 9,
      data: {
        custom_id: "verify:username",
        title: "Verify Roblox account",
        components: [{ type: 1, components: [{ type: 4, custom_id: "roblox_username", style: 1, label: "Roblox username", placeholder: "Enter your Roblox username", min_length: 3, max_length: 20, required: true }] }]
      }
    });
  }
  if (interaction.type === 5 && interaction.data?.custom_id === "verify:username") {
    const username = interaction.data.components?.[0]?.components?.[0]?.value?.trim();
    if (!username) return json(response("Please enter your Roblox username."));
    ctx.waitUntil((async () => {
      try {
        const session = await createVerificationSession(env, discordId, username);
        await env.VERIFY_SESSIONS.put(`verify-code:${session.sessionId}`, session.code.toUpperCase(), { expirationTtl: 600 });
        await fetch(`https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`, {
          method: "PATCH", headers: { "content-type": "application/json" },
          body: JSON.stringify({
            content: `**Step 1:** Open [your Roblox profile](${session.profileUrl}).\n**Step 2:** Temporarily paste this exact code into your profile description:\n\n` +
              `\`${session.code}\`\n\n**Step 3:** Save your Roblox profile, then click **I've added the code** below. This code expires in 10 minutes.\n\nDo not share this code with anyone.`,
            components: [{ type: 1, components: [{ type: 2, style: 3, label: "I've added the code", custom_id: `verify:check:${session.sessionId}` }] }]
          })
        });
      } catch (error) {
        await editOriginal(interaction, error instanceof Error ? error.message : "Could not start verification.");
      }
    })());
    return json({ type: 5, data: { flags: 64 } });
  }
  if (interaction.type === 3 && interaction.data?.custom_id?.startsWith("verify:check:")) {
    const sessionId = interaction.data.custom_id.slice("verify:check:".length);
    ctx.waitUntil((async () => {
      try {
        await editOriginal(interaction, await verifyRobloxOwnership(env, sessionId, discordId));
      } catch (error) {
        await editOriginal(interaction, error instanceof Error ? error.message : "Verification failed.");
      }
    })());
    return json({ type: 5, data: { flags: 64 } });
  }
  return json(response("Unknown verification action."));
}

export default {
  async fetch(request: Request, env: Env, ctx: WorkerExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return json({ ok: true, service: "GSRP Discord Bot", status: "online", integration: env.DISCORD_PUBLIC_KEY ? "configured" : "awaiting_discord_public_key" });
    }
    if (request.method !== "POST" || url.pathname !== "/interactions") return json({ ok: false, error: "Not Found" }, 404);
    if (!env.DISCORD_PUBLIC_KEY) return json({ ok: false, error: "Discord integration is not configured" }, 503);
    const body = await request.text();
    if (!(await verifySignature(request, body, env.DISCORD_PUBLIC_KEY))) return json({ ok: false, error: "Invalid request signature" }, 401);
    let interaction: Interaction;
    try { interaction = JSON.parse(body) as Interaction; } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    if (interaction.type === 1) return json({ type: 1 });
    return handleInteraction(interaction, env, ctx);
  }
};
