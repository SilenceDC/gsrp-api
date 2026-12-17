import { CollaborativeDocument } from "./collaborative-document";
import { authorizeDocumentCollaboration, handleGovernmentApi, syncVerifiedAgencyRanks } from "./government";
import { createClient } from "@libsql/client/web";
import { handleBotAdminApi } from "./bot-admin";
import { checkCadReadiness, handleCadOperations, scheduledCadOperations } from "./cad-operations";
import type { CadOpsEnv } from "./cad-operations-store";
import { audit as auditCad } from "./cad-operations-store";
import { CadRadio } from "./cad-radio";

interface KVNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

interface Env extends CadOpsEnv {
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
  PLATFORM_ADMIN_DISCORD_IDS?: string;
  ERLC_SERVER_KEY?: string;
  COLLABORATIVE_DOCUMENTS: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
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

async function beginDiscordLogin(request: Request, env: Env): Promise<Response> {
  if (!env.DISCORD_CLIENT_ID || !env.DISCORD_REDIRECT_URI) return json({ ok: false, error: "Discord website login is not configured." }, 503);
  const requestUrl = new URL(request.url);
  const requestedNext = requestUrl.searchParams.get("next") || "/verify/";
  const next = requestedNext.startsWith("/") && !requestedNext.startsWith("//") ? requestedNext : "/verify/";
  const isDesktop = requestUrl.searchParams.get("desktop") === "1";
  const desktopState = requestUrl.searchParams.get("desktop_state") || "";
  const codeChallenge = requestUrl.searchParams.get("code_challenge") || "";
  if (isDesktop && (!/^[A-Za-z0-9_-]{43,128}$/.test(desktopState) || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge))) {
    return json({ ok: false, error: "Desktop sign-in request is invalid." }, 400);
  }
  const state = randomToken();
  const savedState = isDesktop ? { next, desktopState, codeChallenge } : { next };
  await env.VERIFY_SESSIONS.put(`oauth-state:${state}`, JSON.stringify(savedState), { expirationTtl: 600 });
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
  const stateValue = await env.VERIFY_SESSIONS.get(stateKey);
  if (!stateValue) return json({ ok: false, error: "Login state expired. Please try again." }, 400);
  await env.VERIFY_SESSIONS.delete(stateKey);
  let returnTo = "/verify/";
  let savedState: { next?: string; desktopState?: string; codeChallenge?: string } = {};
  try {
    savedState = JSON.parse(stateValue) as { next?: string; desktopState?: string; codeChallenge?: string };
    if (savedState.next?.startsWith("/") && !savedState.next.startsWith("//")) returnTo = savedState.next;
  } catch { /* Older verification login states default to /verify/. */ }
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
  if (savedState.desktopState && savedState.codeChallenge) {
    const oneTimeCode = randomToken(32);
    await env.VERIFY_SESSIONS.put(
      `desktop-auth-code:${oneTimeCode}`,
      JSON.stringify({ discordId: user.id, codeChallenge: savedState.codeChallenge }),
      { expirationTtl: 120 }
    );
    const appCallback = new URL("gsrp://auth");
    appCallback.searchParams.set("code", oneTimeCode);
    appCallback.searchParams.set("state", savedState.desktopState);
    return Response.redirect(appCallback.toString(), 302);
  }
  const payload = JSON.stringify({ discordId: user.id, expiresAt: Date.now() + 86400000 });
  const signed = await signSession(payload, env.SESSION_SECRET);
  return new Response(null, {
    status: 302,
    headers: {
      location: returnTo,
      "set-cookie": `gsrp_session=${signed}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=86400`,
      "cache-control": "no-store"
    }
  });
}

async function exchangeDesktopAuth(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return json({ ok: false, error: "Method not allowed." }, 405);
  if (!env.SESSION_SECRET) return json({ ok: false, error: "Desktop sign-in is not configured." }, 503);

  let body: { code?: string; verifier?: string };
  try { body = await request.json() as { code?: string; verifier?: string }; }
  catch { return json({ ok: false, error: "Invalid desktop sign-in request." }, 400); }

  const code = String(body.code || "");
  const verifier = String(body.verifier || "");
  if (!/^[A-Za-z0-9_-]{43}$/.test(code) || !/^[A-Za-z0-9_-]{43,128}$/.test(verifier)) {
    return json({ ok: false, error: "Desktop sign-in code is invalid or expired." }, 400);
  }

  const codeKey = `desktop-auth-code:${code}`;
  let raw: string | null;
  try { raw = await env.VERIFY_SESSIONS.get(codeKey); }
  catch { return json({ ok: false, error: "Desktop sign-in is temporarily unavailable." }, 503); }
  if (!raw) return json({ ok: false, error: "Desktop sign-in code expired. Please sign in again." }, 400);

  try { await env.VERIFY_SESSIONS.delete(codeKey); }
  catch { return json({ ok: false, error: "Desktop sign-in is temporarily unavailable." }, 503); }

  let saved: { discordId?: string; codeChallenge?: string };
  try { saved = JSON.parse(raw) as { discordId?: string; codeChallenge?: string }; }
  catch { return json({ ok: false, error: "Desktop sign-in code is invalid." }, 400); }

  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = base64url(digest);
  const expectedChallenge = String(saved.codeChallenge || "");
  if (!saved.discordId || challenge.length !== expectedChallenge.length) {
    return json({ ok: false, error: "Desktop sign-in proof did not match." }, 401);
  }
  let mismatch = 0;
  for (let index = 0; index < challenge.length; index++) {
    mismatch |= challenge.charCodeAt(index) ^ expectedChallenge.charCodeAt(index);
  }
  if (mismatch !== 0) return json({ ok: false, error: "Desktop sign-in proof did not match." }, 401);

  const expiresAt = Date.now() + 86400000;
  const signed = await signSession(JSON.stringify({ discordId: saved.discordId, expiresAt }), env.SESSION_SECRET);
  return json({ ok: true, session: signed, expiresAt });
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
  const mappedAgencyRanks = await syncVerifiedAgencyRanks(env, discordId, true).catch(() => 0);
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID || !env.DISCORD_VERIFIED_ROLE_ID) return json({ ok: false, error: "Verified account saved, but Discord role assignment is not configured." }, 503);
  const role = await fetch(`https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/members/${discordId}/roles/${env.DISCORD_VERIFIED_ROLE_ID}`, {
    method: "PUT", headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }
  });
  if (!role.ok) return json({ ok: false, error: "Account saved, but Discord could not assign the Verified role. Contact staff." }, 502);
  await env.VERIFY_SESSIONS.delete(key);
  await env.VERIFY_SESSIONS.delete(`web-verify-code:${sessionId}`);
  const rankMessage = mappedAgencyRanks ? " " + mappedAgencyRanks + " department rank assignment" + (mappedAgencyRanks === 1 ? " has" : "s have") + " been synced to your CAD roster." : "";
  return json({ ok: true, message: "Successfully verified Roblox account @" + session.username + ". Your Discord Verified role has been assigned." + rankMessage });
}

async function fetchWithRetry(
  input: RequestInfo | URL,
  init: RequestInit,
  attempts = 2,
  timeoutMs = 9000
): Promise<Response> {
  let lastError: unknown = new Error("Upstream request failed.");
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      const retryable = response.status === 408 || response.status === 429 ||
        response.status === 500 || response.status === 502 ||
        response.status === 503 || response.status === 504;
      // A server-directed cooldown must be honored. In particular, ER:LC warns
      // that continuing after a 429 can cause a much longer temporary block.
      if (!retryable || response.status === 429 || response.headers.has("retry-after") || attempt === attempts - 1) {
        return response;
      }
      try { await response.body?.cancel(); } catch {}
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
  throw lastError;
}

const LIVE_CACHE_SECONDS = 5;
const LIVE_STALE_CACHE_SECONDS = 60;
const LIVE_MAX_STALE_SECONDS = 45;

function parseRetryAfterSeconds(response: Response, body?: { retry_after?: unknown; retryAfter?: unknown }): number {
  const header = response.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds);
    const dateMs = Date.parse(header);
    if (Number.isFinite(dateMs)) return Math.max(1, Math.ceil((dateMs - Date.now()) / 1000));
  }
  const bodySeconds = Number(body?.retry_after ?? body?.retryAfter);
  return Number.isFinite(bodySeconds) && bodySeconds > 0 ? Math.ceil(bodySeconds) : 0;
}

function recommendedLiveRefreshSeconds(response: Response): number {
  const remainingHeader = response.headers.get("x-ratelimit-remaining");
  if (!remainingHeader) return LIVE_CACHE_SECONDS;
  const remaining = Number(remainingHeader);
  const resetHeader = response.headers.get("x-ratelimit-reset");
  const reset = resetHeader ? Number(resetHeader) : Number.NaN;
  if (Number.isFinite(remaining)) {
    if (remaining <= 1 && Number.isFinite(reset) && reset > 0) {
      const resetAtMs = reset > 1_000_000_000_000 ? reset : reset * 1000;
      return Math.max(LIVE_CACHE_SECONDS, Math.ceil((resetAtMs - Date.now()) / 1000));
    }
    if (remaining <= 2) return 30;
    if (remaining <= 5) return 15;
    if (remaining <= 10) return 10;
  }
  return LIVE_CACHE_SECONDS;
}

function liveErlcFailure(error: string, status = 503, upstreamStatus?: number, retryAfterSeconds = 0): Response {
  const response = json({
    ok: false,
    error,
    ...(upstreamStatus ? { upstreamStatus } : {}),
    ...(retryAfterSeconds > 0 ? { retryAfterSeconds } : {})
  }, status);
  if (retryAfterSeconds > 0) response.headers.set("retry-after", String(retryAfterSeconds));
  return response;
}

async function staleErlcResponse(
  edgeCache: Cache | null,
  staleCacheKey: Request,
  reason: string,
  retryAfterSeconds = 0
): Promise<Response | null> {
  if (!edgeCache) return null;
  try {
    const cached = await edgeCache.match(staleCacheKey);
    if (!cached) return null;
    const payload = await cached.json() as { fetchedAt?: string; [key: string]: unknown };
    const fetchedAtMs = Date.parse(String(payload.fetchedAt ?? ""));
    if (!Number.isFinite(fetchedAtMs)) return null;
    const ageSeconds = Math.max(0, Math.floor((Date.now() - fetchedAtMs) / 1000));
    if (ageSeconds > LIVE_MAX_STALE_SECONDS) return null;

    const refreshAfterSeconds = retryAfterSeconds > 0 ? retryAfterSeconds : LIVE_CACHE_SECONDS;
    const response = json({
      ...payload,
      ok: true,
      stale: true,
      staleAgeSeconds: ageSeconds,
      staleReason: reason,
      refreshAfterSeconds,
      ...(retryAfterSeconds > 0 ? { retryAfterSeconds } : {})
    });
    if (retryAfterSeconds > 0) response.headers.set("retry-after", String(retryAfterSeconds));
    return response;
  } catch {
    return null;
  }
}

async function liveErlcData(env: Env): Promise<Response> {
  if (!env.ERLC_SERVER_KEY) {
    return json({ ok: false, error: "ER:LC server key is not configured on the GSRP API Worker." }, 503);
  }

  const cacheKey = new Request("https://gsrp-cache.internal/api/v1/erlc/live");
  const staleCacheKey = new Request("https://gsrp-cache.internal/api/v1/erlc/live-stale");
  let edgeCache: Cache | null = null;
  try { edgeCache = (caches as unknown as { default: Cache }).default; } catch {}

  try {
    if (edgeCache) {
      try {
        const cached = await edgeCache.match(cacheKey);
        if (cached) return cached;
      } catch {
        // Continue to ER:LC if the edge cache is unavailable.
      }
    }

    const upstream = await fetchWithRetry(
      "https://api.erlc.gg/v2/server?Players=true&EmergencyCalls=true",
      {
        headers: { "server-key": env.ERLC_SERVER_KEY, accept: "application/json" }
      },
      2,
      3000
    );

    let errorPayload: {
      code?: number | string;
      errorCode?: number | string;
      error?: string;
      message?: string;
      retry_after?: unknown;
      retryAfter?: unknown;
    } = {};
    if (!upstream.ok) {
      try { errorPayload = await upstream.clone().json() as typeof errorPayload; } catch {}
    }

    const upstreamCode = Number(errorPayload.code ?? errorPayload.errorCode);
    const permanentCodes = [2000, 2001, 2002, 2003, 2004, 2005, 9998, 9999];
    const isPermanentFailure = upstream.status === 401 || upstream.status === 403 ||
      permanentCodes.includes(upstreamCode);

    if (!upstream.ok && !isPermanentFailure) {
      const retryAfter = parseRetryAfterSeconds(upstream, errorPayload);
      const isTemporary = upstream.status === 408 || upstream.status === 429 ||
        upstream.status >= 500 || [0, 1001, 1002, 3002, 4001].includes(upstreamCode);
      if (isTemporary) {
        const delay = retryAfter || LIVE_CACHE_SECONDS;
        const stale = await staleErlcResponse(
          edgeCache,
          staleCacheKey,
          upstream.status === 429 || upstreamCode === 4001
            ? "ER:LC rate limit cooldown"
            : "ER:LC temporarily unavailable",
          delay
        );
        if (stale) return stale;
        return liveErlcFailure(
          "ER:LC is temporarily unavailable. The CAD will retry after the server cooldown.",
          503,
          upstream.status,
          delay
        );
      }
      return liveErlcFailure(
        "ER:LC rejected the live data request. Check the ERLC_API_KEY secret.",
        502,
        upstream.status
      );
    }

    if (!upstream.ok) {
      const error = upstreamCode === 9999
        ? "The ER:LC private server module is outdated. Update it by restarting the server after players leave."
        : "ER:LC rejected the server key. Check the ERLC_API_KEY secret.";
      return liveErlcFailure(error, 502, upstream.status);
    }

    const payload = await upstream.json() as {
      Name?: string;
      CurrentPlayers?: number;
      MaxPlayers?: number;
      Players?: unknown;
      EmergencyCalls?: unknown;
      error?: string;
      message?: string;
      code?: number | string;
      errorCode?: number | string;
      retry_after?: unknown;
      retryAfter?: unknown;
    };

    const payloadCode = Number(payload.code ?? payload.errorCode);
    if (payload.error || payload.message) {
      const isPermanentPayloadError = permanentCodes.includes(payloadCode);
      if (!isPermanentPayloadError) {
        const delay = parseRetryAfterSeconds(upstream, payload) || LIVE_CACHE_SECONDS;
        const stale = await staleErlcResponse(
          edgeCache,
          staleCacheKey,
          payloadCode === 4001 ? "ER:LC rate limit cooldown" : "ER:LC temporarily unavailable",
          delay
        );
        if (stale) return stale;
        return liveErlcFailure(
          "ER:LC returned a temporary API error. The CAD will retry automatically.",
          503,
          upstream.status,
          delay
        );
      }
      const error = payloadCode === 9999
        ? "The ER:LC private server module is outdated. Update it by restarting the server after players leave."
        : payloadCode >= 2000 && payloadCode <= 2005
          ? "ER:LC rejected the server key. Check the ERLC_API_KEY secret."
          : "ER:LC returned an API error.";
      return liveErlcFailure(error, 502, upstream.status);
    }

    const refreshAfterSeconds = recommendedLiveRefreshSeconds(upstream);
    const body = JSON.stringify({
      ok: true,
      stale: false,
      fetchedAt: new Date().toISOString(),
      refreshAfterSeconds,
      server: {
        Name: payload.Name ?? "ER:LC private server",
        CurrentPlayers: payload.CurrentPlayers ?? (Array.isArray(payload.Players) ? payload.Players.length : 0),
        MaxPlayers: payload.MaxPlayers ?? null
      },
      players: Array.isArray(payload.Players) ? payload.Players : [],
      completeEmergencyCalls: Array.isArray(payload.EmergencyCalls),
      emergencyCalls: Array.isArray(payload.EmergencyCalls) ? payload.EmergencyCalls : []
    });
    const cachedResponse = new Response(body, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=" + refreshAfterSeconds + ", s-maxage=" + refreshAfterSeconds,
        "x-content-type-options": "nosniff"
      }
    });
    if (edgeCache) {
      try {
        await edgeCache.put(cacheKey, cachedResponse.clone());
        const staleResponse = new Response(body, {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "public, max-age=" + LIVE_STALE_CACHE_SECONDS + ", s-maxage=" + LIVE_STALE_CACHE_SECONDS,
            "x-content-type-options": "nosniff"
          }
        });
        await edgeCache.put(staleCacheKey, staleResponse);
      } catch {
        // Live data still returns when edge caching is unavailable.
      }
    }
    return cachedResponse;
  } catch {
    const stale = await staleErlcResponse(edgeCache, staleCacheKey, "ER:LC connection failed", LIVE_CACHE_SECONDS);
    return stale ?? liveErlcFailure(
      "Could not contact ER:LC. The CAD will retry automatically.",
      503,
      undefined,
      LIVE_CACHE_SECONDS
    );
  }
}

async function officialMapImage(): Promise<Response> {
  try {
    const upstream = await fetchWithRetry("https://api.erlc.gg/maps/snow_postals.png", {
      headers: { accept: "image/png,image/*;q=0.9,*/*;q=0.8" }
    }, 2, 10000);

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
    const upstream = await fetchWithRetry("https://api.erlc.gg/maps", {
      headers: { accept: "application/json" }
    }, 2, 10000);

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


const CAD_BACKUP_TYPES = new Set([
  "Police", "Fire / Rescue", "EMS", "SWAT", "Air support", "Multiple departments", "Other"
]);
const CAD_INCIDENT_TYPES = new Set(["General", "Traffic Stop"]);

async function openCadDatabase(request: Request, env: Env): Promise<
  { ok: true; discordId: string; db: ReturnType<typeof createClient> } |
  { ok: false; response: Response }
> {
  const discordId = await readSession(request, env);
  if (!discordId) return { ok: false, response: json({ ok: false, error: "Sign in with Discord to access shared CAD incidents." }, 401) };
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) {
    return { ok: false, response: json({ ok: false, error: "Shared CAD storage is not configured." }, 503) };
  }

  const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  try {
    const account = await db.execute({
      sql: "SELECT discord_id FROM verified_accounts WHERE discord_id = ? LIMIT 1",
      args: [discordId]
    });
    if (!account.rows.length) {
      db.close();
      return { ok: false, response: json({ ok: false, error: "Verify your Roblox account before accessing shared CAD incidents." }, 403) };
    }
    const schemaReady = await env.VERIFY_SESSIONS.get("cad-incidents-location-v3");
    if (!schemaReady) {
      await db.execute(`CREATE TABLE IF NOT EXISTS cad_incidents (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        incident_type TEXT NOT NULL DEFAULT 'General',
        priority TEXT NOT NULL CHECK (priority IN ('low', 'medium', 'high')),
        backup_required INTEGER NOT NULL DEFAULT 0,
        backup_type TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '',
        map_x REAL NOT NULL,
        map_y REAL NOT NULL,
        postal_code TEXT,
        street_name TEXT,
        coordinate_x REAL,
        coordinate_z REAL,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      const columns = await db.execute("PRAGMA table_info(cad_incidents)");
      const names = new Set(columns.rows.map(row => String(row.name)));
      for (const [name, type] of [["incident_type", "TEXT NOT NULL DEFAULT 'General'"], ["postal_code", "TEXT"], ["street_name", "TEXT"], ["coordinate_x", "REAL"], ["coordinate_z", "REAL"]] as const) {
        if (!names.has(name)) await db.execute(`ALTER TABLE cad_incidents ADD COLUMN ${name} ${type}`);
      }
      await db.execute("CREATE INDEX IF NOT EXISTS idx_cad_incidents_status_created ON cad_incidents(status, created_at DESC)");
      await env.VERIFY_SESSIONS.put("cad-incidents-location-v3", "ready");
    }
    return { ok: true, discordId, db };
  } catch (error) {
    db.close();
    return { ok: false, response: json({ ok: false, error: error instanceof Error ? error.message : "Could not open shared CAD storage." }, 503) };
  }
}

function incidentFromRow(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    title: String(row.title),
    incidentType: String(row.incident_type ?? "General"),
    priority: String(row.priority),
    backup: Number(row.backup_required) === 1,
    backupType: String(row.backup_type),
    details: String(row.details ?? ""),
    x: Number(row.map_x),
    y: Number(row.map_y),
    postalCode: row.postal_code == null ? "" : String(row.postal_code),
    streetName: row.street_name == null ? "" : String(row.street_name),
    coordinateX: row.coordinate_x == null ? null : Number(row.coordinate_x),
    coordinateZ: row.coordinate_z == null ? null : Number(row.coordinate_z),
    status: String(row.status),
    createdAt: String(row.created_at)
  };
}

async function auditExistingCad(db: ReturnType<typeof createClient>, actor: string, action: string, entity: string, details: Record<string, unknown> = {}) {
  try { await auditCad(db, actor, action, entity, details); }
  catch { console.error("Could not record CAD audit event", action); }
}

async function cadIncidents(request: Request, env: Env): Promise<Response> {
  const access = await openCadDatabase(request, env);
  if (!access.ok) return access.response;
  const { db, discordId } = access;
  try {
    if (request.method === "GET") {
      const result = await db.execute(
        "SELECT id, title, incident_type, priority, backup_required, backup_type, details, map_x, map_y, postal_code, street_name, coordinate_x, coordinate_z, status, created_at FROM cad_incidents ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, created_at DESC LIMIT 200"
      );
      return json({ ok: true, incidents: result.rows.map((row) => incidentFromRow(row as Record<string, unknown>)) });
    }

    if (request.method === "POST") {
      let body: {
        title?: string;
        incidentType?: string;
        priority?: string;
        backup?: boolean;
        backupType?: string;
        details?: string;
        x?: number;
        y?: number;
        postalCode?: string;
        streetName?: string;
        coordinateX?: number;
        coordinateZ?: number;
      };
      try { body = await request.json() as typeof body; }
      catch { return json({ ok: false, error: "Invalid incident data." }, 400); }

      const title = String(body.title ?? "").trim();
      const incidentType = String(body.incidentType ?? "General");
      const priority = String(body.priority ?? "medium").toLowerCase();
      const backup = body.backup === true;
      const backupType = String(body.backupType ?? "Police");
      const details = String(body.details ?? "").trim();
      const x = Number(body.x);
      const y = Number(body.y);
      const postalCode = String(body.postalCode ?? "").trim().slice(0, 12);
      const streetName = String(body.streetName ?? "").trim().slice(0, 100);
      const coordinateX = body.coordinateX === undefined ? null : Number(body.coordinateX);
      const coordinateZ = body.coordinateZ === undefined ? null : Number(body.coordinateZ);
      if (!title || title.length > 90) return json({ ok: false, error: "Incident title must be between 1 and 90 characters." }, 400);
      if (!CAD_INCIDENT_TYPES.has(incidentType)) return json({ ok: false, error: "Choose a valid incident type." }, 400);
      if (!["low", "medium", "high"].includes(priority)) return json({ ok: false, error: "Choose a valid incident priority." }, 400);
      if (!CAD_BACKUP_TYPES.has(backupType)) return json({ ok: false, error: "Choose a valid backup type." }, 400);
      if (details.length > 1000) return json({ ok: false, error: "Incident notes must be 1000 characters or fewer." }, 400);
      const hasWorldLocation = Number.isFinite(coordinateX) && Number.isFinite(coordinateZ);
      if (!postalCode && !streetName && !hasWorldLocation) return json({ ok: false, error: "Add a postal code, street name, or map location for the incident." }, 400);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 100 || y < 0 || y > 100) {
        return json({ ok: false, error: "Incident map position is invalid." }, 400);
      }
      if ((body.coordinateX === undefined) !== (body.coordinateZ === undefined) || (body.coordinateX !== undefined && !Number.isFinite(coordinateX)) || (body.coordinateZ !== undefined && !Number.isFinite(coordinateZ))) {
        return json({ ok: false, error: "Incident world coordinates must be finite numbers." }, 400);
      }

      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      await db.execute({
        sql: "INSERT INTO cad_incidents (id, title, incident_type, priority, backup_required, backup_type, details, map_x, map_y, postal_code, street_name, coordinate_x, coordinate_z, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)",
        args: [id, title, incidentType, priority, backup ? 1 : 0, backupType, details, x, y, postalCode || null, streetName || null, coordinateX, coordinateZ, discordId, createdAt, createdAt]
      });
      await auditExistingCad(db, discordId, "incident.created", id, { incidentType, priority });
      return json({
        ok: true,
        incident: { id, title, incidentType, priority, backup, backupType, details, x, y, postalCode, streetName, coordinateX, coordinateZ, status: "open", createdAt }
      }, 201);
    }

    return json({ ok: false, error: "Method not allowed." }, 405);
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : "Could not access shared incidents." }, 500);
  } finally { db.close(); }
}

async function updateCadIncident(request: Request, env: Env, incidentId: string): Promise<Response> {
  const access = await openCadDatabase(request, env);
  if (!access.ok) return access.response;
  const { db, discordId } = access;
  try {
    let body: { status?: string };
    try { body = await request.json() as { status?: string }; }
    catch { return json({ ok: false, error: "Invalid incident update." }, 400); }
    const status = String(body.status ?? "");
    if (status !== "open" && status !== "resolved") return json({ ok: false, error: "Incident status must be open or resolved." }, 400);
    const result = await db.execute({
      sql: "UPDATE cad_incidents SET status = ?, updated_at = ? WHERE id = ?",
      args: [status, new Date().toISOString(), incidentId]
    });
    if (result.rowsAffected === 0) return json({ ok: false, error: "Incident was not found." }, 404);
    await auditExistingCad(db, discordId, "incident.updated", incidentId, { status });
    return json({ ok: true, id: incidentId, status, updatedBy: discordId });
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : "Could not update incident." }, 500);
  } finally { db.close(); }
}


const CAD_UNIT_STATUS_KEY = "cad-unit-statuses-v1";
const CAD_UNIT_STATUSES = new Set(["available", "unavailable", "busy", "enroute", "on-scene"]);

async function cadUnitStatus(request: Request, env: Env): Promise<Response> {
  const discordId = await readSession(request, env);
  if (!discordId) return json({ ok: false, error: "Sign in with Discord to update your CAD status." }, 401);

  const readStatuses = async () => {
    try {
      const raw = await env.VERIFY_SESSIONS.get(CAD_UNIT_STATUS_KEY);
      const value = raw ? JSON.parse(raw) as Record<string, { status?: string; updatedAt?: string }> : {};
      const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
      return Object.fromEntries(Object.entries(value).filter(([, item]) =>
        item && CAD_UNIT_STATUSES.has(String(item.status)) &&
        Number.isFinite(Date.parse(String(item.updatedAt || ""))) &&
        Date.parse(String(item.updatedAt)) >= cutoff
      ));
    } catch { return {}; }
  };

  if (request.method === "GET") return json({ ok: true, statuses: await readStatuses() });
  if (request.method !== "POST") return json({ ok: false, error: "Method not allowed." }, 405);

  let body: { status?: string };
  try { body = await request.json() as { status?: string }; }
  catch { return json({ ok: false, error: "Invalid CAD status update." }, 400); }
  const status = String(body.status || "");
  if (!CAD_UNIT_STATUSES.has(status)) return json({ ok: false, error: "Choose Available, Unavailable, Busy, Enroute, or On-scene." }, 400);
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) {
    return json({ ok: false, error: "Roblox verification storage is not configured." }, 503);
  }

  const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  let robloxUserId = "";
  try {
    const account = await db.execute({
      sql: "SELECT roblox_user_id FROM verified_accounts WHERE discord_id = ? LIMIT 1",
      args: [discordId]
    });
    if (!account.rows.length) return json({ ok: false, error: "Verify your Roblox account before setting a CAD status." }, 403);
    robloxUserId = String(account.rows[0].roblox_user_id || "");
    if (!robloxUserId) return json({ ok: false, error: "Your verified Roblox account does not have a user ID." }, 409);
  } catch {
    return json({ ok: false, error: "Could not verify your Roblox account for this status update." }, 503);
  } finally { db.close(); }

  const statuses = await readStatuses();
  const updatedAt = new Date().toISOString();
  statuses[robloxUserId] = { status, updatedAt };
  try {
    await env.VERIFY_SESSIONS.put(CAD_UNIT_STATUS_KEY, JSON.stringify(statuses), { expirationTtl: 60 * 24 * 60 * 60 });
  } catch {
    return json({ ok: false, error: "Could not save your CAD status right now." }, 503);
  }
  const auditDb = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  try { await auditExistingCad(auditDb, discordId, "unit.status", robloxUserId, { status }); }
  finally { auditDb.close(); }
  return json({ ok: true, status, updatedAt, statuses });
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

export { CollaborativeDocument, CadRadio };

export default {
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await scheduledCadOperations(env, () => liveErlcData(env));
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/dashboard" || url.pathname === "/dashboard/" || url.pathname === "/dashboard/index.html") {
      const discordId = await readSession(request, env);
      if (!discordId) return Response.redirect(new URL("/auth/discord?next=%2Fdashboard%2F", request.url), 302);
      const isOwner = (env.PLATFORM_ADMIN_DISCORD_IDS ?? "").split(",").map(value => value.trim()).filter(Boolean).includes(discordId);
      if (!isOwner) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
      return env.ASSETS.fetch(new Request(new URL("/dashboard/index.html", request.url), request));
    }
    if (request.method === "GET" && url.pathname === "/auth/discord") return beginDiscordLogin(request, env);
    if (request.method === "GET" && url.pathname === "/auth/discord/callback") return completeDiscordLogin(request, env);
    if (request.method === "POST" && url.pathname === "/api/v1/desktop-auth/exchange") {
      return exchangeDesktopAuth(request, env);
    }
    if (request.method === "GET" && url.pathname === "/api/v1/me") {
      const discordId = await readSession(request, env);
      if (!discordId) return json({ ok: false, authenticated: false }, 401);
      if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) return json({ ok: true, authenticated: true, verified: false });
      const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
      try {
        const result = await db.execute({ sql: "SELECT roblox_username, roblox_user_id, verified_at FROM verified_accounts WHERE discord_id = ?", args: [discordId] });
        const platformAdmin = (env.PLATFORM_ADMIN_DISCORD_IDS ?? "").split(",").map(value => value.trim()).filter(Boolean).includes(discordId);
        return json({ ok: true, authenticated: true, discordId, platformAdmin, verified: result.rows.length > 0, account: result.rows[0] ?? null });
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

    const collaborationMatch = url.pathname.match(/^\/api\/v1\/documents\/([A-Za-z0-9_-]{1,80})\/collaboration$/);
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket" && collaborationMatch) {
      const discordId = await readSession(request, env);
      if (!discordId) return json({ ok: false, error: "Sign in with Discord to edit government documents." }, 401);
      const documentId = collaborationMatch[1];
      const permission = await authorizeDocumentCollaboration(env, discordId, documentId);
      if (!permission.allowed) return json({ ok: false, error: permission.error }, permission.status);
      const id = env.COLLABORATIVE_DOCUMENTS.idFromName(documentId);
      const stub = env.COLLABORATIVE_DOCUMENTS.get(id);
      const headers = new Headers(request.headers);
      headers.set("x-gsrp-user", discordId);
      headers.set("x-gsrp-document", documentId);
      return stub.fetch(new Request(request, { headers }));
    }

    const discordId = await readSession(request, env);
    const cadOperationsResponse = await handleCadOperations(request, env, discordId, () => liveErlcData(env));
    if (cadOperationsResponse) return cadOperationsResponse;
    const botAdminResponse = await handleBotAdminApi(request, env, discordId);
    if (botAdminResponse) return botAdminResponse;
    const governmentResponse = await handleGovernmentApi(request, env, discordId);
    if (governmentResponse) return governmentResponse;

    if (url.pathname === "/api/v1/cad/unit-status" || url.pathname.startsWith("/api/v1/cad/incidents") ||
      url.pathname === "/api/v1/erlc/live") {
      const readiness = await checkCadReadiness(env, discordId);
      if (readiness) return readiness;
    }

    if ((request.method === "GET" || request.method === "POST") && url.pathname === "/api/v1/cad/unit-status") {
      return cadUnitStatus(request, env);
    }
    if (request.method === "GET" && url.pathname === "/api/v1/cad/access") {
      const access = await openCadDatabase(request, env);
      if (!access.ok) return access.response;
      access.db.close();
      return json({ ok: true, authenticated: true, canUseCad: true });
    }
    if ((request.method === "GET" || request.method === "POST") && url.pathname === "/api/v1/cad/incidents") {
      return cadIncidents(request, env);
    }
    const incidentMatch = url.pathname.match(/^\/api\/v1\/cad\/incidents\/([A-Za-z0-9-]{1,64})$/);
    if (request.method === "PATCH" && incidentMatch) {
      return updateCadIncident(request, env, incidentMatch[1]);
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
