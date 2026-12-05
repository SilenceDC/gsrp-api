import { createClient } from "@libsql/client/web";

interface KVNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
  VERIFY_SESSIONS: KVNamespace;
  DISCORD_CLIENT_ID?: string;
  DISCORD_CLIENT_SECRET?: string;
  DISCORD_REDIRECT_URI?: string;
  DISCORD_BOT_TOKEN?: string;
  DISCORD_GUILD_ID?: string;
  DISCORD_VERIFIED_ROLE_ID?: string;
  SESSION_SECRET?: string;
  ERLC_SERVER_KEY?: string;
}

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    }
  });


const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");

async function signSession(payload: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
  return `${base64url(new TextEncoder().encode(payload))}.${base64url(sig)}`;
}

async function readSession(request: Request, env: Env): Promise<string | null> {
  if (!env.SESSION_SECRET) return null;
  const cookie = request.headers.get("cookie") ?? "";
  const token = cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith("gsrp_session="))?.slice("gsrp_session=".length);
  if (!token) return null;
  const [encoded, signature] = token.split(".");
  if (!encoded || !signature) return null;
  try {
    const decode = (value: string) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4)), (ch) => ch.charCodeAt(0));
    const payload = new TextDecoder().decode(decode(encoded));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify("HMAC", key, decode(signature), new TextEncoder().encode(payload));
    if (!valid) return null;
    const session = JSON.parse(payload) as { discordId?: string; expiresAt?: number };
    return session.discordId && session.expiresAt && session.expiresAt > Date.now() ? session.discordId : null;
  } catch { return null; }
}

function randomToken(bytes = 24): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function beginDiscordLogin(env: Env): Promise<Response> {
  if (!env.DISCORD_CLIENT_ID || !env.DISCORD_REDIRECT_URI) return json({ ok: false, error: "Discord website login is not configured." }, 503);
  const state = randomToken();
  await env.VERIFY_SESSIONS.put(`oauth-state:${state}`, "1", { expirationTtl: 600 });
  const params = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID,
    redirect_uri: env.DISCORD_REDIRECT_URI,
    response_type: "code",
    scope: "identify",
    state
  });
  return Response.redirect(`https://discord.com/oauth2/authorize?${params}`, 302);
}

async function completeDiscordLogin(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (!state || !code || !env.DISCORD_CLIENT_ID || !env.DISCORD_CLIENT_SECRET || !env.DISCORD_REDIRECT_URI || !env.SESSION_SECRET) {
    return json({ ok: false, error: "Discord login is missing required configuration or parameters." }, 400);
  }
  const stateKey = `oauth-state:${state}`;
  if (!(await env.VERIFY_SESSIONS.get(stateKey))) return json({ ok: false, error: "Login state expired. Please try again." }, 400);
  await env.VERIFY_SESSIONS.delete(stateKey);
  const tokenResponse = await fetch("https://discord.com/api/v10/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.DISCORD_CLIENT_ID,
      client_secret: env.DISCORD_CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
      redirect_uri: env.DISCORD_REDIRECT_URI
    })
  });
  if (!tokenResponse.ok) return json({ ok: false, error: "Discord login could not be completed." }, 502);
  const token = await tokenResponse.json() as { access_token?: string; token_type?: string };
  if (!token.access_token) return json({ ok: false, error: "Discord did not return an access token." }, 502);
  const userResponse = await fetch("https://discord.com/api/v10/users/@me", {
    headers: { authorization: `${token.token_type ?? "Bearer"} ${token.access_token}` }
  });
  if (!userResponse.ok) return json({ ok: false, error: "Could not read your Discord account." }, 502);
  const user = await userResponse.json() as { id?: string };
  if (!user.id) return json({ ok: false, error: "Discord account ID was missing." }, 502);
  const payload = JSON.stringify({ discordId: user.id, expiresAt: Date.now() + 86400000 });
  const signed = await signSession(payload, env.SESSION_SECRET);
  return new Response(null, {
    status: 302,
    headers: {
      location: "/verify/",
      "set-cookie": `gsrp_session=${signed}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=86400`,
      "cache-control": "no-store"
    }
  });
}

async function verificationStart(request: Request, env: Env): Promise<Response> {
  const discordId = await readSession(request, env);
  if (!discordId) return json({ ok: false, error: "Sign in with Discord first." }, 401);
  let body: { username?: string };
  try { body = await request.json() as { username?: string }; } catch { return json({ ok: false, error: "Invalid JSON." }, 400); }
  const username = body.username?.trim() ?? "";
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) return json({ ok: false, error: "Enter a valid Roblox username." }, 400);
  const lookup = await fetch("https://users.roblox.com/v1/usernames/users", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ usernames: [username], excludeBannedUsers: false })
  });
  if (!lookup.ok) return json({ ok: false, error: "Roblox is temporarily unavailable." }, 502);
  const result = await lookup.json() as { data?: Array<{ id: number; name: string }> };
  const account = result.data?.[0];
  if (!account) return json({ ok: false, error: "Roblox username not found." }, 404);
  const sessionId = randomToken(16);
  const code = `GSRP-${randomToken(5).toUpperCase()}`;
  await env.VERIFY_SESSIONS.put(`web-verify:${sessionId}`, JSON.stringify({ discordId, username: account.name, userId: String(account.id) }), { expirationTtl: 600 });
  await env.VERIFY_SESSIONS.put(`web-verify-code:${sessionId}`, code, { expirationTtl: 600 });
  return json({ ok: true, sessionId, code, username: account.name, profileUrl: `https://www.roblox.com/users/${account.id}/profile`, expiresIn: 600 });
}

async function verificationCheck(request: Request, env: Env): Promise<Response> {
  const discordId = await readSession(request, env);
  if (!discordId) return json({ ok: false, error: "Sign in with Discord first." }, 401);
  let body: { sessionId?: string };
  try { body = await request.json() as { sessionId?: string }; } catch { return json({ ok: false, error: "Invalid JSON." }, 400); }
  const sessionId = body.sessionId ?? "";
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(sessionId)) return json({ ok: false, error: "Invalid verification session." }, 400);
  const key = `web-verify:${sessionId}`;
  const raw = await env.VERIFY_SESSIONS.get(key);
  const expectedCode = await env.VERIFY_SESSIONS.get(`web-verify-code:${sessionId}`);
  if (!raw || !expectedCode) return json({ ok: false, error: "Verification session expired. Start again." }, 410);
  const session = JSON.parse(raw) as { discordId: string; username: string; userId: string };
  if (session.discordId !== discordId) return json({ ok: false, error: "This verification belongs to another Discord account." }, 403);
  const profileResponse = await fetch(`https://users.roblox.com/v1/users/${session.userId}`, { headers: { accept: "application/json" } });
  if (!profileResponse.ok) return json({ ok: false, error: "Could not read your public Roblox profile." }, 502);
  const profile = await profileResponse.json() as { description?: string; name?: string; id?: number };
  if (!(profile.description ?? "").toUpperCase().includes(expectedCode.toUpperCase())) {
    return json({ ok: false, error: "The code is not visible in your Roblox profile description yet." }, 400);
  }
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) return json({ ok: false, error: "Account database is not configured." }, 503);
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
      args: [discordId, session.userId]
    });
    if (existing.rows.length) {
      const row = existing.rows[0];
      if (String(row.discord_id) !== discordId || String(row.roblox_user_id) !== session.userId) {
        return json({ ok: false, error: "This Discord or Roblox account is already linked to a different account." }, 409);
      }
    } else {
      await db.execute({
        sql: "INSERT INTO verified_accounts (discord_id, roblox_user_id, roblox_username, verified_at) VALUES (?, ?, ?, ?)",
        args: [discordId, session.userId, session.username, new Date().toISOString()]
      });
    }
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : "Could not save verified account." }, 500);
  } finally { db.close(); }
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID || !env.DISCORD_VERIFIED_ROLE_ID) return json({ ok: false, error: "Verified account saved, but Discord role assignment is not configured." }, 503);
  const role = await fetch(`https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/members/${discordId}/roles/${env.DISCORD_VERIFIED_ROLE_ID}`, {
    method: "PUT", headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }
  });
  if (!role.ok) return json({ ok: false, error: "Account saved, but Discord could not assign the Verified role. Contact staff." }, 502);
  await env.VERIFY_SESSIONS.delete(key);
  await env.VERIFY_SESSIONS.delete(`web-verify-code:${sessionId}`);
  return json({ ok: true, message: `Successfully verified Roblox account @${session.username}. Your Discord Verified role has been assigned.` });
}

async function liveErlcData(env: Env): Promise<Response> {
  if (!env.ERLC_SERVER_KEY) {
    return json({ ok: false, error: "ER:LC server key is not configured on the GSRP API Worker." }, 503);
  }

  try {
    const upstream = await fetch("https://api.erlc.gg/v2/server?Players=true&EmergencyCalls=true", {
      headers: { "server-key": env.ERLC_SERVER_KEY, accept: "application/json" }
    });

    if (!upstream.ok) {
      return json({ ok: false, error: "ER:LC rejected the live data request.", upstreamStatus: upstream.status }, 502);
    }

    const payload = await upstream.json() as {
      Name?: string;
      CurrentPlayers?: number;
      MaxPlayers?: number;
      Players?: unknown;
      EmergencyCalls?: unknown;
      error?: string;
      message?: string;
    };

    if (payload.error || payload.message) {
      return json({ ok: false, error: "ER:LC returned an API error." }, 502);
    }

    return new Response(JSON.stringify({
      ok: true,
      fetchedAt: new Date().toISOString(),
      server: {
        Name: payload.Name ?? "ER:LC private server",
        CurrentPlayers: payload.CurrentPlayers ?? (Array.isArray(payload.Players) ? payload.Players.length : 0),
        MaxPlayers: payload.MaxPlayers ?? null
      },
      players: Array.isArray(payload.Players) ? payload.Players : [],
      emergencyCalls: Array.isArray(payload.EmergencyCalls) ? payload.EmergencyCalls : []
    }), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff"
      }
    });
  } catch {
    return json({ ok: false, error: "Could not contact the ER:LC API." }, 502);
  }
}

async function officialMapImage(): Promise<Response> {
  try {
    const upstream = await fetch("https://api.erlc.gg/maps/fall_blank.png", {
      headers: { accept: "image/png,image/*;q=0.9,*/*;q=0.8" },
      cf: { cacheTtl: 3600, cacheEverything: true }
    });

    if (!upstream.ok) {
      return json({ ok: false, error: `ER:LC official map image returned HTTP ${upstream.status}.` }, 502);
    }

    const contentType = upstream.headers.get("content-type") || "";
    if (!contentType.toLowerCase().includes("image/")) {
      return json({ ok: false, error: "ER:LC did not return a valid map image." }, 502);
    }

    const headers = new Headers({
      "content-type": contentType,
      "cache-control": "public, max-age=3600, s-maxage=86400",
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "*"
    });
    const length = upstream.headers.get("content-length");
    if (length) headers.set("content-length", length);
    return new Response(upstream.body, { status: 200, headers });
  } catch {
    return json({ ok: false, error: "Could not contact ER:LC to retrieve the official map image." }, 502);
  }
}

async function officialMapImages(): Promise<Response> {
  try {
    const upstream = await fetch("https://api.erlc.gg/maps", {
      headers: { accept: "application/json" }
    });

    if (!upstream.ok) {
      return json({ ok: false, error: "ER:LC official map list is temporarily unavailable." }, 502);
    }

    const payload: unknown = await upstream.json();
    const rawMaps =
      typeof payload === "object" && payload !== null && "maps" in payload
        ? (payload as { maps?: unknown }).maps
        : null;

    if (!Array.isArray(rawMaps)) {
      return json({ ok: false, error: "ER:LC returned an unexpected map list." }, 502);
    }

    const maps = rawMaps
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => {
        try {
          const imageUrl = new URL(
            entry.startsWith("http") ? entry : `https://api.erlc.gg/maps/${entry}`
          );
          if (
            imageUrl.protocol !== "https:" ||
            imageUrl.hostname !== "api.erlc.gg" ||
            !imageUrl.pathname.startsWith("/maps/")
          ) {
            return null;
          }
          return imageUrl.toString();
        } catch {
          return null;
        }
      })
      .filter((entry): entry is string => entry !== null);

    if (maps.length === 0) {
      return json({ ok: false, error: "ER:LC did not publish any usable map images." }, 502);
    }

    return new Response(
      JSON.stringify({
        ok: true,
        source: "ER:LC Official Map Images",
        imageSize: { width: 5355, height: 5355 },
        maps
      }),
      {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "public, max-age=300",
          "x-content-type-options": "nosniff"
        }
      }
    );
  } catch {
    return json({ ok: false, error: "Could not contact ER:LC official map service." }, 502);
  }
}

async function databaseStatus(env: Env): Promise<{
  status: "connected" | "not_configured" | "unavailable";
  message?: string;
}> {
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) {
    return { status: "not_configured", message: "Turso credentials are not bound to this Worker yet." };
  }

  const client = createClient({
    url: env.TURSO_DATABASE_URL,
    authToken: env.TURSO_AUTH_TOKEN
  });

  try {
    await client.execute("SELECT 1 AS gsrp_connection_test");
    return { status: "connected" };
  } catch {
    return { status: "unavailable", message: "The database connection test failed." };
  } finally {
    client.close();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/auth/discord") return beginDiscordLogin(env);
    if (request.method === "GET" && url.pathname === "/auth/discord/callback") return completeDiscordLogin(request, env);
    if (request.method === "GET" && url.pathname === "/api/v1/me") {
      const discordId = await readSession(request, env);
      if (!discordId) return json({ ok: false, authenticated: false }, 401);
      if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) return json({ ok: true, authenticated: true, verified: false });
      const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
      try {
        const result = await db.execute({ sql: "SELECT roblox_username, roblox_user_id, verified_at FROM verified_accounts WHERE discord_id = ?", args: [discordId] });
        return json({ ok: true, authenticated: true, verified: result.rows.length > 0, account: result.rows[0] ?? null });
      } finally { db.close(); }
    }
    if (request.method === "POST" && url.pathname === "/api/v1/verification/start") return verificationStart(request, env);
    if (request.method === "POST" && url.pathname === "/api/v1/verification/check") return verificationCheck(request, env);
    if (request.method === "POST" && url.pathname === "/auth/logout") {
      return new Response(null, { status: 204, headers: { "set-cookie": "gsrp_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0" } });
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return json({
        ok: true,
        service: "GSRP API",
        version: "0.1.0",
        status: "online",
        timestamp: new Date().toISOString()
      });
    }

    if (request.method === "GET" && url.pathname === "/api/v1/erlc/live") return liveErlcData(env);

    if (request.method === "GET" && url.pathname === "/api/v1/map-images") {
      return officialMapImages();
    }

    if (request.method === "GET" && url.pathname === "/api/v1/map-image") {
      return officialMapImage();
    }

    if (request.method === "GET" && url.pathname === "/api/v1/status") {
      const database = await databaseStatus(env);
      return json({
        ok: database.status !== "unavailable",
        service: "GSRP API",
        apiVersion: "v1",
        database
      }, database.status === "unavailable" ? 503 : 200);
    }

    if (url.pathname.startsWith("/api/")) {
      return json({ ok: false, error: "API route not found" }, 404);
    }

    return env.ASSETS.fetch(request);
  }
};
