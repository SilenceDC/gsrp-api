interface Env {
  DISCORD_PUBLIC_KEY?: string;
}

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });

function fromHex(hex: string, expectedBytes: number): Uint8Array<ArrayBuffer> {
  if (hex.length !== expectedBytes * 2 || !/^[0-9a-f]+$/i.test(hex)) {
    throw new Error("Invalid hexadecimal value");
  }
  const bytes = new Uint8Array(new ArrayBuffer(expectedBytes));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function verifySignature(request: Request, body: string, publicKey: string): Promise<boolean> {
  const signature = request.headers.get("x-signature-ed25519");
  const timestamp = request.headers.get("x-signature-timestamp");
  if (!signature || !timestamp || !/^[0-9a-f]{128}$/i.test(signature)) return false;

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      fromHex(publicKey, 32),
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      fromHex(signature, 64),
      new TextEncoder().encode(timestamp + body)
    );
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return json({
        ok: true,
        service: "GSRP Discord Bot",
        status: "online",
        integration: env.DISCORD_PUBLIC_KEY ? "configured" : "awaiting_discord_public_key"
      });
    }

    if (request.method !== "POST" || url.pathname !== "/interactions") {
      return json({ ok: false, error: "Not Found" }, 404);
    }

    if (!env.DISCORD_PUBLIC_KEY) {
      return json({ ok: false, error: "Discord integration is not configured" }, 503);
    }

    const body = await request.text();
    if (!(await verifySignature(request, body, env.DISCORD_PUBLIC_KEY))) {
      return json({ ok: false, error: "Invalid request signature" }, 401);
    }

    let interaction: { type?: number };
    try {
      interaction = JSON.parse(body) as { type?: number };
    } catch {
      return json({ ok: false, error: "Invalid JSON" }, 400);
    }

    if (interaction.type === 1) return json({ type: 1 });

    return json({
      type: 4,
      data: {
        content: "GSRP bot endpoint is online. Government command modules are not installed yet.",
        flags: 64
      }
    });
  }
};
