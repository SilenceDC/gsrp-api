import { createClient } from "@libsql/client/web";

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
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

    if (request.method === "GET" && url.pathname === "/health") {
      return json({
        ok: true,
        service: "GSRP API",
        version: "0.1.0",
        status: "online",
        timestamp: new Date().toISOString()
      });
    }

    if (request.method === "GET" && url.pathname === "/api/v1/map-images") {
      return officialMapImages();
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
