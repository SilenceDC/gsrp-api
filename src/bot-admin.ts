import { createClient } from "@libsql/client/web";

type Env = {
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
  PLATFORM_ADMIN_DISCORD_IDS?: string;
  DISCORD_BOT_TOKEN?: string;
};
type Db = ReturnType<typeof createClient>;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
const now = () => new Date().toISOString();
const isOwner = (env: Env, discordId: string | null) => !!discordId &&
  (env.PLATFORM_ADMIN_DISCORD_IDS ?? "").split(",").map(value => value.trim()).filter(Boolean).includes(discordId);
const validId = (value: string) => /^\d{17,20}$/.test(value);
const permissions = new Set(["promotion.create", "infraction.create"]);

async function discordGet(env: Env, path: string): Promise<any> {
  if (!env.DISCORD_BOT_TOKEN) throw new Error("The Discord bot is not configured on the API.");
  const response = await fetch("https://discord.com/api/v10" + path, {
    headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, accept: "application/json" }
  });
  if (!response.ok) throw new Error(`Discord API returned HTTP ${response.status} for server setup.`);
  return response.json();
}

export async function handleBotAdminApi(request: Request, env: Env, discordId: string | null): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/v1/bot-admin/")) return null;
  if (!discordId) return json({ ok: false, error: "Sign in with Discord to open the owner dashboard." }, 401);
  if (!isOwner(env, discordId)) return json({ ok: false, error: "Owner dashboard access is restricted." }, 403);
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) return json({ ok: false, error: "Dashboard storage is unavailable." }, 503);
  const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  try {
    if (request.method === "GET" && url.pathname === "/api/v1/bot-admin/servers") {
      const result = await db.execute("SELECT guild_id, guild_name, setup_status, requested_by_discord_id, confirmed_by_discord_id, promotion_channel_id, infraction_channel_id, created_at, updated_at FROM discord_guild_setups ORDER BY updated_at DESC");
      return json({ ok: true, servers: result.rows });
    }
    const match = url.pathname.match(/^\/api\/v1\/bot-admin\/servers\/(\d{17,20})(?:\/(confirm|options|settings|permissions))?$/);
    if (!match) return json({ ok: false, error: "Dashboard route not found." }, 404);
    const guildId = match[1];
    const action = match[2] ?? "";
    const setup = await db.execute({ sql: "SELECT setup_status FROM discord_guild_setups WHERE guild_id = ?", args: [guildId] });
    if (!setup.rows.length) return json({ ok: false, error: "Run /connect in the Discord server before configuring it here." }, 404);
    if (action === "confirm" && request.method === "POST") {
      if (String(setup.rows[0].setup_status) !== "pending") return json({ ok: false, error: "This server is not waiting for confirmation." }, 409);
      const guild = await discordGet(env, `/guilds/${guildId}`);
      await db.execute({ sql: "UPDATE discord_guild_setups SET guild_name = ?, setup_status = 'active', confirmed_by_discord_id = ?, updated_at = ? WHERE guild_id = ?", args: [String(guild.name ?? "").slice(0, 100), discordId, now(), guildId] });
      return json({ ok: true, server: { guildId, guildName: guild.name, status: "active" } });
    }
    if (action === "options" && request.method === "GET") {
      if (String(setup.rows[0].setup_status) !== "active") return json({ ok: false, error: "Confirm this server before choosing channels and roles." }, 409);
      const [roles, channels] = await Promise.all([discordGet(env, `/guilds/${guildId}/roles`), discordGet(env, `/guilds/${guildId}/channels`)]);
      return json({ ok: true, roles: Array.isArray(roles) ? roles.filter((role: any) => role.id !== guildId && !role.managed).map((role: any) => ({ id: role.id, name: role.name, position: role.position })) : [], channels: Array.isArray(channels) ? channels.filter((channel: any) => channel.guild_id === guildId && [0, 5].includes(channel.type)).map((channel: any) => ({ id: channel.id, name: channel.name, type: channel.type })) : [] });
    }
    if (action === "settings" && request.method === "PUT") {
      if (String(setup.rows[0].setup_status) !== "active") return json({ ok: false, error: "Confirm this server before saving settings." }, 409);
      const body = await request.json() as Record<string, unknown>;
      const promotion = String(body.promotionChannelId ?? "");
      const infraction = String(body.infractionChannelId ?? "");
      const channels = await discordGet(env, `/guilds/${guildId}/channels`);
      const allowed = new Set(Array.isArray(channels) ? channels.filter((channel: any) => channel.guild_id === guildId && [0, 5].includes(channel.type)).map((channel: any) => String(channel.id)) : []);
      if (!allowed.has(promotion) || !allowed.has(infraction)) return json({ ok: false, error: "Choose valid text channels from this server for both log types." }, 400);
      await db.execute({ sql: "UPDATE discord_guild_setups SET promotion_channel_id = ?, infraction_channel_id = ?, updated_at = ? WHERE guild_id = ?", args: [promotion, infraction, now(), guildId] });
      return json({ ok: true });
    }
    if (action === "permissions" && request.method === "PUT") {
      if (String(setup.rows[0].setup_status) !== "active") return json({ ok: false, error: "Confirm this server before saving role access." }, 409);
      const body = await request.json() as Record<string, unknown>;
      if (!Array.isArray(body.roles) || body.roles.length > 200) return json({ ok: false, error: "Invalid role access list." }, 400);
      const availableRoles = await discordGet(env, `/guilds/${guildId}/roles`);
      const knownIds = new Set(Array.isArray(availableRoles) ? availableRoles.filter((role: any) => role.id !== guildId && !role.managed).map((role: any) => String(role.id)) : []);
      const assignments: Array<{ roleId: string; permission: string }> = [];
      for (const raw of body.roles) {
        const item = raw as Record<string, unknown>;
        const roleId = String(item.roleId ?? "");
        if (!validId(roleId) || !knownIds.has(roleId) || !Array.isArray(item.permissions)) return json({ ok: false, error: "Role selection contains a role not found in this server." }, 400);
        for (const permission of item.permissions) {
          const key = String(permission);
          if (!permissions.has(key)) return json({ ok: false, error: "Unknown bot permission." }, 400);
          assignments.push({ roleId, permission: key });
        }
      }
      await db.execute({ sql: "DELETE FROM discord_guild_role_permissions WHERE guild_id = ?", args: [guildId] });
      if (assignments.length) await db.batch(assignments.map(item => ({ sql: "INSERT INTO discord_guild_role_permissions (guild_id, role_id, permission) VALUES (?, ?, ?)", args: [guildId, item.roleId, item.permission] })), "write");
      await db.execute({ sql: "UPDATE discord_guild_setups SET updated_at = ? WHERE guild_id = ?", args: [now(), guildId] });
      return json({ ok: true, savedRolePermissions: assignments.length });
    }
    if (!action && request.method === "GET") {
      const result = await db.execute({ sql: "SELECT guild_id, guild_name, setup_status, promotion_channel_id, infraction_channel_id FROM discord_guild_setups WHERE guild_id = ?", args: [guildId] });
      const roleRows = await db.execute({ sql: "SELECT role_id, permission FROM discord_guild_role_permissions WHERE guild_id = ?", args: [guildId] });
      return json({ ok: true, server: result.rows[0], roles: roleRows.rows });
    }
    return json({ ok: false, error: "Dashboard route not found." }, 404);
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : "Could not update Discord server settings." }, 502);
  } finally { db.close(); }
}
