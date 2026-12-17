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
  APPLICATION_GATEWAY?: ApplicationGatewayNamespace;
}

type Interaction = {
  id: string;
  application_id: string;
  token: string;
  type: number;
  guild_id?: string;
  channel_id?: string;
  member?: { user?: { id?: string }; roles?: string[]; permissions?: string };
  user?: { id?: string };
  data?: {
    name?: string;
    options?: Array<{ name?: string; value?: string | number; type?: number }>;
    custom_id?: string;
    values?: string[];
    components?: Array<{ components?: Array<{ custom_id?: string; value?: string }> }>;
  };
};

type WorkerExecutionContext = { waitUntil(promise: Promise<unknown>): void };
interface ApplicationGatewayStub { fetch(input: Request | string, init?: RequestInit): Promise<Response> }
interface ApplicationGatewayNamespace { idFromName(name: string): unknown; get(id: unknown): ApplicationGatewayStub }
interface ApplicationGatewayStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>>;
  setAlarm(time: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}
interface ApplicationGatewayState { storage: ApplicationGatewayStorage }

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

  const profileResponse = await fetch(`https://users.roblox.com/v1/users/${account.id}?_=${Date.now()}`, {
    headers: { accept: "application/json", "cache-control": "no-cache, no-store" },
    cache: "no-store"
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
  // Validate against the hash stored in the session, not a second eventually consistent KV key.
  const candidates = description.match(/GSRP-[0-9A-F]{10}/g) ?? [];
  const matches = await Promise.all(candidates.map(async code => (await sha256(code)) === session.codeHash));
  if (!matches.some(Boolean)) {
    throw new Error("The code was not found in your Roblox profile description yet. Make sure you saved the latest code and try again shortly.");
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


const GSRP_DEPARTMENTS = ["GSP", "EMS", "Sheriffs Office", "Security Company", "Homeland Security", "FBI", "Fire Department", "US Marshalls"] as const;
const INFRACTION_TYPES = ["Verbal Warning", "Written Warning", "Suspension", "Demotion", "Other"] as const;
function interactionOptions(interaction: Interaction): Record<string, string> {
  return Object.fromEntries((interaction.data?.options ?? []).map(item => [String(item.name ?? ""), String(item.value ?? "")]));
}
function privateReply(content: string): Response {
  return json({ type: 4, data: { content, flags: 64 } });
}
async function discordGuildName(env: Env, guildId: string): Promise<string> {
  if (!env.DISCORD_BOT_TOKEN) throw new Error("The bot is not configured for server setup yet.");
  const response = await fetch(`https://discord.com/api/v10/guilds/${guildId}`, { headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, accept: "application/json" } });
  if (!response.ok) throw new Error("Could not verify this Discord server with the bot.");
  const payload = await response.json() as { name?: string };
  return String(payload.name ?? "Discord server").slice(0, 100);
}
async function requestGuildConnection(interaction: Interaction, env: Env, discordId: string): Promise<string> {
  if (!interaction.guild_id || !env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) throw new Error("Server setup is unavailable.");
  const flags = BigInt(interaction.member?.permissions ?? "0");
  if ((flags & 8n) !== 8n) throw new Error("A server administrator must run /connect.");
  if (!env.DISCORD_BOT_TOKEN) throw new Error("The bot cannot confirm its server connection right now.");
  const guildId = interaction.guild_id;
  const guildName = await discordGuildName(env, guildId);
  const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  try {
    const existing = await db.execute({ sql: "SELECT setup_status FROM discord_guild_setups WHERE guild_id = ?", args: [guildId] });
    if (existing.rows.length && String(existing.rows[0].setup_status) === "active") return `**${guildName}** is already connected. The owner can manage it from the private GSRP dashboard.`;
    await db.execute({
      sql: `INSERT INTO discord_guild_setups (guild_id, guild_name, setup_status, requested_by_discord_id, created_at, updated_at)
        VALUES (?, ?, 'pending', ?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET guild_name = excluded.guild_name, setup_status = 'pending', requested_by_discord_id = excluded.requested_by_discord_id, updated_at = excluded.updated_at
        WHERE discord_guild_setups.setup_status != 'active'`,
      args: [guildId, guildName, discordId, new Date().toISOString(), new Date().toISOString()]
    });
    return `Setup request recorded for **${guildName}**. The GSRP owner must confirm it in the private dashboard before promotion and infraction commands can be used.`;
  } finally { db.close(); }
}
async function createPersonnelEmbed(interaction: Interaction, env: Env, discordId: string, action: "promotion" | "infraction"): Promise<string> {
  const guildId = interaction.guild_id;
  if (!guildId || !env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN || !env.DISCORD_BOT_TOKEN) throw new Error("Personnel logging is not configured.");
  const options = interactionOptions(interaction);
  const targetId = options.person;
  const department = options.department;
  const reason = options.reason?.trim();
  if (!/^\d{17,20}$/.test(targetId) || !GSRP_DEPARTMENTS.includes(department as typeof GSRP_DEPARTMENTS[number]) || !reason || reason.length > 1000) throw new Error("Choose a valid member, department, and reason.");
  if (action === "promotion" && (!options.new_rank?.trim() || options.new_rank.length > 80 || options.previous_rank?.length > 80)) throw new Error("Enter a new rank (80 characters or fewer).");
  if (action === "infraction" && !INFRACTION_TYPES.includes(options.infraction_type as typeof INFRACTION_TYPES[number])) throw new Error("Choose a valid infraction type.");
  const permission = action === "promotion" ? "promotion.create" : "infraction.create";
  const channelColumn = action === "promotion" ? "promotion_channel_id" : "infraction_channel_id";
  const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  let channelId = "";
  try {
    const setup = await db.execute({ sql: `SELECT setup_status, ${channelColumn} AS channel_id FROM discord_guild_setups WHERE guild_id = ? LIMIT 1`, args: [guildId] });
    if (!setup.rows.length || String(setup.rows[0].setup_status) !== "active") throw new Error("This server has not been confirmed in the GSRP owner dashboard yet.");
    channelId = String(setup.rows[0].channel_id ?? "");
    if (!channelId) throw new Error("The owner has not chosen this log channel yet.");
    const grants = await db.execute({ sql: "SELECT role_id FROM discord_guild_role_permissions WHERE guild_id = ? AND permission = ?", args: [guildId, permission] });
    const memberRoles = interaction.member?.roles ?? [];
    if (!grants.rows.some(row => memberRoles.includes(String(row.role_id)))) throw new Error(`Your Discord roles are not allowed to create ${action} records in this server.`);
  } finally { db.close(); }
  const fields: Array<{ name: string; value: string; inline?: boolean }> = [
    { name: "Department", value: department, inline: true },
    { name: "Member", value: `<@${targetId}>`, inline: true }
  ];
  if (action === "promotion") {
    fields.push({ name: "Previous rank", value: options.previous_rank?.trim() || "Not specified", inline: true });
    fields.push({ name: "New rank", value: options.new_rank.trim(), inline: true });
  } else {
    fields.push({ name: "Infraction", value: options.infraction_type, inline: true });
  }
  fields.push({ name: "Reason", value: reason, inline: false }, { name: "Recorded by", value: `<@${discordId}>`, inline: true });
  const title = action === "promotion" ? "Promotion recorded" : "Infraction recorded";
  const response = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: "POST",
    headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ embeds: [{ title, color: action === "promotion" ? 0x42c99a : 0xf47777, fields, timestamp: new Date().toISOString(), footer: { text: `GSRP Personnel Log • ${department}` } }], allowed_mentions: { parse: [] } })
  });
  if (!response.ok) throw new Error(`Discord could not post the embed (HTTP ${response.status}). Check that the bot can view the log channel and has Send Messages and Embed Links permissions.`);
  return `Your ${action} record for <@${targetId}> was posted in the configured ${action} log channel. The embed in Discord is the personnel log; this action was not written to Turso.`;
}
async function handlePersonnelInteraction(interaction: Interaction, env: Env, ctx: WorkerExecutionContext, discordId: string): Promise<Response> {
  const name = interaction.data?.name;
  if (interaction.type !== 2 || !["connect", "promotion", "infraction"].includes(String(name))) return privateReply("Unknown personnel command.");
  ctx.waitUntil((async () => {
    try {
      const result = name === "connect"
        ? await requestGuildConnection(interaction, env, discordId)
        : await createPersonnelEmbed(interaction, env, discordId, name as "promotion" | "infraction");
      await editOriginal(interaction, result);
    } catch (error) {
      await editOriginal(interaction, error instanceof Error ? error.message : "The personnel action could not be completed.");
    }
  })());
  return json({ type: 5, data: { flags: 64 } });
}

type ApplicationQuestion = { id: string; label: string; type?: string; required?: boolean; options?: string[] };
type ApplicationSession = { formId: string; agencyId: string; agencyName: string; title: string; description?: string; guildId: string; applicantId: string; questions: ApplicationQuestion[]; index: number; answers: Record<string, string>; createdAt: number };
function applicationSessionKey(id: string) { return `apply:${id}`; }
function parseApplicationRoleIds(value:unknown):string[]{try{const parsed=JSON.parse(String(value??"[]"));return Array.isArray(parsed)?parsed.map(String).filter(roleId=>/^\d{17,20}$/.test(roleId)):[];}catch{return [];}}
function applicationRoleRuleMatches(roleIds:string[],memberRoles:Set<string>,mode:unknown):boolean{return !roleIds.length||(String(mode)==="any"?roleIds.some(roleId=>memberRoles.has(roleId)):roleIds.every(roleId=>memberRoles.has(roleId)));}
function actionRow(component: unknown) { return { type: 1, components: [component] }; }
function answerPrompt(sessionId: string, session: ApplicationSession) {
  const question = session.questions[session.index];
  const count = session.questions.length;
  const heading = `**${session.title} · Question ${session.index + 1}/${count}**\n${question.label}${question.required ? " · Required" : " · Optional"}`;
  const stop = actionRow({ type: 2, style: 4, label: "Stop application", custom_id: `apply:stop:${sessionId}` });
  const optionalHint = question.required ? "" : " Reply **skip** to leave this optional answer blank.";
  if (question.type === "role_select") {
    const options = (question.options ?? []).slice(0, 25).map(value => {
      const [roleId, ...name] = value.split("|");
      return (name.join("|") || roleId).slice(0, 45);
    });
    return { content: `${heading}\n\nAvailable roles:\n${options.map((name, index) => `${index + 1}. ${name}`).join("\n")}\n\nReply with a role number or its full name.${optionalHint} Type **stop** at any time to cancel the application.`, components: [stop] };
  }
  const choices = question.type === "yes_no" ? ["Yes", "No"] : question.options;
  if ((question.type === "choice" || question.type === "yes_no") && choices?.length) {
    const listedChoices = choices.slice(0, 25).map((choice, index) => `${index + 1}. ${choice.slice(0, 45)}`).join("\n");
    return { content: `${heading}\n\nOptions:\n${listedChoices}\n\nReply with an option number or its full text.${optionalHint} Type **stop** at any time to cancel the application.`, components: [stop] };
  }
  return { content: `${heading}\n\nType your answer in this DM and send it.${optionalHint} Type **stop** at any time to cancel the application.`, components: [stop] };
}
async function openDmChannel(env: Env, userId: string): Promise<string> {
  if (!env.DISCORD_BOT_TOKEN) throw new Error("Discord messaging is not configured.");
  const dm = await fetch("https://discord.com/api/v10/users/@me/channels", { method: "POST", headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ recipient_id: userId }) });
  if (!dm.ok) throw new Error("I could not start a DM. Please allow direct messages from server members and try /apply again.");
  const channel = await dm.json() as { id: string };
  return channel.id;
}
async function sendDmMessage(env: Env, channelId: string, message: Record<string, unknown>): Promise<void> {
  const sent = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, { method: "POST", headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ ...message, allowed_mentions: { parse: [] } }) });
  if (!sent.ok) throw new Error("Discord could not send the application DM. Check that the bot can send direct messages.");
}
async function dmUser(env: Env, userId: string, message: Record<string, unknown>): Promise<string> {
  const channelId = await openDmChannel(env, userId);
  await sendDmMessage(env, channelId, message);
  return channelId;
}
async function applicationGatewayRequest(env: Env, path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!env.APPLICATION_GATEWAY) throw new Error("Private DM replies are not available yet. Ask an administrator to deploy the current bot update.");
  const id = env.APPLICATION_GATEWAY.idFromName("active-application-dms");
  const response = await env.APPLICATION_GATEWAY.get(id).fetch("https://application-gateway.internal" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const result = await response.json() as Record<string, unknown>;
  if (!response.ok) throw new Error(String(result.error || "The application DM service is unavailable. Try again shortly."));
  return result;
}
async function updateApplicationDiscordRoles(env:Env,guildId:string,discordId:string,addRoleIds:unknown,removeRoleIds:unknown):Promise<boolean>{
 if(!env.DISCORD_BOT_TOKEN||!guildId)return false;
 const additions=Array.isArray(addRoleIds)?[...new Set(addRoleIds.map(String))].filter(roleId=>/^\d{17,20}$/.test(roleId)):[];
 const removals=Array.isArray(removeRoleIds)?[...new Set(removeRoleIds.map(String))].filter(roleId=>/^\d{17,20}$/.test(roleId)&&!additions.includes(roleId)):[];
 try{
  const memberResponse=await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${discordId}`,{headers:{authorization:`Bot ${env.DISCORD_BOT_TOKEN}`,accept:"application/json"},signal:AbortSignal.timeout(5000)});
  if(!memberResponse.ok)return false;
  const member=await memberResponse.json() as {roles?:unknown};
  const roles=new Set(Array.isArray(member.roles)?member.roles.map(String):[]);
  for(const roleId of removals)roles.delete(roleId);
  for(const roleId of additions)roles.add(roleId);
  const result=await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${discordId}`,{method:"PATCH",headers:{authorization:`Bot ${env.DISCORD_BOT_TOKEN}`,"content-type":"application/json"},body:JSON.stringify({roles:[...roles]}),signal:AbortSignal.timeout(5000)});
  return result.ok;
 }catch{return false;}
}
async function startApplication(interaction: Interaction, env: Env, discordId: string, selectionId: string, selectionType: "form" | "agency" = "form"): Promise<void> {
  if (!interaction.guild_id || !env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) throw new Error("Applications are unavailable right now.");
  const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  let session: ApplicationSession;
  try {
    const result = await db.execute({ sql: `SELECT f.id AS form_id,f.agency_id,f.title,f.description,f.questions_json,a.name AS agency_name,f.is_open,f.review_guild_id,f.review_channel_id,f.cooldown_days,f.required_roles_json,f.restricted_roles_json,f.required_roles_match,f.restricted_roles_match
      FROM agency_application_templates f JOIN agencies a ON a.id=f.agency_id
      LEFT JOIN agency_discord_channels c ON c.agency_id=a.id AND c.guild_id=? AND c.event_type='application'
      WHERE f.${selectionType === "agency" ? "agency_id" : "id"}=? AND f.is_open=1 AND a.agency_status='active'
      AND ((f.review_channel_id IS NOT NULL AND f.review_guild_id=?) OR c.channel_id IS NOT NULL) LIMIT 1`, args: [interaction.guild_id, selectionId, interaction.guild_id] });
    if (!result.rows.length) throw new Error("That department is not accepting applications in this server.");
    const row = result.rows[0];
    const requiredRoleIds=parseApplicationRoleIds(row.required_roles_json),restrictedRoleIds=parseApplicationRoleIds(row.restricted_roles_json);
    if(requiredRoleIds.length||restrictedRoleIds.length){
      let memberRoleIds=interaction.member?.roles;
      if(!Array.isArray(memberRoleIds)){
        const memberResponse=await fetch(`https://discord.com/api/v10/guilds/${interaction.guild_id}/members/${discordId}`,{headers:{authorization:`Bot ${env.DISCORD_BOT_TOKEN}`,accept:"application/json"},signal:AbortSignal.timeout(5000)});
        if(!memberResponse.ok)throw new Error("The bot could not confirm your Discord roles. Try again shortly.");
        const member=await memberResponse.json() as {roles?:unknown};
        memberRoleIds=Array.isArray(member.roles)?member.roles.map(String):[];
      }
      const currentRoles=new Set(memberRoleIds.map(String));
      if(!applicationRoleRuleMatches(requiredRoleIds,currentRoles,row.required_roles_match))throw new Error("You do not have the Discord role required for this application.");
      const restrictedMatch=restrictedRoleIds.length&&(String(row.restricted_roles_match)==="any"?restrictedRoleIds.some(roleId=>currentRoles.has(roleId)):restrictedRoleIds.every(roleId=>currentRoles.has(roleId)));
      if(restrictedMatch)throw new Error("Your Discord roles do not meet this application's eligibility rules.");
    }
    const account=await db.execute({sql:"SELECT roblox_username FROM verified_accounts WHERE discord_id=?",args:[discordId]});
    if(!account.rows.length)throw new Error("Verify your Roblox account on the CAD website before applying.");
    const cooldownDays=Number(row.cooldown_days)||0;
    if(cooldownDays>0){
      const recent=await db.execute({sql:"SELECT updated_at FROM agency_applications WHERE agency_id=? AND form_id=? AND applicant_discord_id=? AND application_status IN ('accepted','rejected') ORDER BY updated_at DESC LIMIT 1",args:[String(row.agency_id),String(row.form_id),discordId]});
      const reviewedAt=recent.rows[0]?.updated_at?Date.parse(String(recent.rows[0].updated_at)):NaN;
      if(Number.isFinite(reviewedAt)&&reviewedAt>Date.now()-cooldownDays*86400000)throw new Error(`You can apply to this form again after the ${cooldownDays} day cooldown.`);
    }
    const pending=await db.execute({sql:"SELECT id FROM agency_applications WHERE agency_id=? AND form_id=? AND applicant_discord_id=? AND application_status IN ('submitted','under_review') LIMIT 1",args:[String(row.agency_id),String(row.form_id),discordId]});
    if(pending.rows.length)throw new Error("You already have an application awaiting review for this form.");
    let questions = JSON.parse(String(row.questions_json)) as ApplicationQuestion[];
    if (!questions.length || questions.length > 20) throw new Error("This application form has no valid questions yet.");
    const allowedRoleIds=[...new Set(questions.filter(question=>question.type==="role_select").flatMap(question=>question.options??[]))];
    if(allowedRoleIds.length){
      const rolesResponse=await fetch(`https://discord.com/api/v10/guilds/${interaction.guild_id}/roles`,{headers:{authorization:`Bot ${env.DISCORD_BOT_TOKEN}`,accept:"application/json"}});
      if(!rolesResponse.ok)throw new Error("The bot could not load Discord roles for this application. Ask an administrator to check its server access.");
      const roles=await rolesResponse.json() as Array<{id?:string;name?:string}>;
      const names=new Map(roles.map(role=>[String(role.id),String(role.name??role.id)]));
      if(allowedRoleIds.some(roleId=>!names.has(roleId)))throw new Error("A role option in this application no longer exists. Ask the department to update the form.");
      questions=questions.map(question=>question.type==="role_select"?{...question,options:(question.options??[]).map(roleId=>roleId+"|"+names.get(roleId))}:question);
    }
    session = { formId: String(row.form_id), agencyId: String(row.agency_id), agencyName: String(row.agency_name), title: String(row.title), description: String(row.description ?? ""), guildId: interaction.guild_id, applicantId: discordId, questions, index: 0, answers: {}, createdAt: Date.now() };
  } finally { db.close(); }
  const sessionId = randomHex(12).toLowerCase();
  const sessionKey = applicationSessionKey(sessionId);
  await env.VERIFY_SESSIONS.put(sessionKey, JSON.stringify(session), { expirationTtl: 7200 });
  try {
    const channelId = await openDmChannel(env, discordId);
    await applicationGatewayRequest(env, "/sessions/start", { sessionId, applicantId: discordId, channelId, expiresAt: Date.now() + 7200000 });
    const firstQuestion = answerPrompt(sessionId, session);
    await sendDmMessage(env, channelId, { ...firstQuestion, content: `**${session.agencyName}** · ${session.title}\nYour answers are private.${session.description ? `\n\n${session.description}` : ""}\n\n${firstQuestion.content}` });
  } catch (error) {
    await env.VERIFY_SESSIONS.delete(sessionKey);
    await applicationGatewayRequest(env, "/sessions/stop", { sessionId }).catch(() => {});
    throw error;
  }
}
async function saveApplicationAnswer(env: Env, sessionId: string, answer: string | null, gateway?: ApplicationGateway): Promise<string> {
  const key = applicationSessionKey(sessionId);
  const raw = await env.VERIFY_SESSIONS.get(key);
  if (!raw) throw new Error("This application session expired. Run /apply again to restart.");
  const session = JSON.parse(raw) as ApplicationSession;
  const question = session.questions[session.index];
  const answerText = (answer ?? "").trim();
  if (question.required && !answerText) throw new Error("This question needs an answer. Type a response here to continue.");
  if (answerText.length > 1800) throw new Error("Please keep each answer under 1,800 characters.");
  session.answers[question.id] = answerText;
  session.index++;
  if (session.index < session.questions.length) {
    await env.VERIFY_SESSIONS.put(key, JSON.stringify(session), { expirationTtl: 7200 });
    await dmUser(env, session.applicantId, answerPrompt(sessionId, session));
    if (gateway) await gateway.touchSession(sessionId);
    else await applicationGatewayRequest(env, "/sessions/touch", { sessionId }).catch(() => {});
    return `Saved. Check your DMs for question ${session.index + 1}.`;
  }
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) throw new Error("The application database is unavailable right now.");
  const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  let applicationId = randomHex(12).toLowerCase();
  let channelId = "";
  let robloxName = "";
  let pingRoleIds:string[]=[];
  try {
    const existing = await db.execute({ sql: "SELECT id FROM agency_applications WHERE agency_id=? AND form_id=? AND applicant_discord_id=? AND application_status IN ('submitted','under_review') LIMIT 1", args: [session.agencyId, session.formId, session.applicantId] });
    if (existing.rows.length) throw new Error("You already have an application awaiting review for this form.");
    const formRoute = await db.execute({ sql: "SELECT * FROM agency_application_templates WHERE id=? AND agency_id=?", args: [session.formId, session.agencyId] });
    if(!formRoute.rows[0]||Number(formRoute.rows[0].is_open)!==1)throw new Error("This application form has closed. Your answers were not submitted.");
    pingRoleIds=parseApplicationRoleIds(formRoute.rows[0].ping_roles_json);
    if (formRoute.rows[0]?.review_channel_id && String(formRoute.rows[0].review_guild_id) === session.guildId) {
      const setup = await db.execute({ sql: "SELECT setup_status FROM discord_guild_setups WHERE guild_id=?", args: [session.guildId] });
      if (String(setup.rows[0]?.setup_status ?? "") !== "active") throw new Error("The application review server is no longer confirmed.");
      channelId = String(formRoute.rows[0].review_channel_id);
    } else {
      const channel = await db.execute({ sql: "SELECT channel_id FROM agency_discord_channels WHERE agency_id=? AND guild_id=? AND event_type='application' LIMIT 1", args: [session.agencyId, session.guildId] });
      if (!channel.rows.length) throw new Error("The department has not set an application review channel yet.");
      channelId = String(channel.rows[0].channel_id);
    }
    const account = await db.execute({ sql: "SELECT roblox_username FROM verified_accounts WHERE discord_id=?", args: [session.applicantId] });
    if(!account.rows.length)throw new Error("Your Roblox verification is missing. Verify on the CAD website before applying.");
    robloxName = String(account.rows[0]?.roblox_username ?? "Not linked");
    const cooldownDays=Number(formRoute.rows[0].cooldown_days)||0;
    if(cooldownDays>0){
      const recent=await db.execute({sql:"SELECT updated_at FROM agency_applications WHERE agency_id=? AND form_id=? AND applicant_discord_id=? AND application_status IN ('accepted','rejected') ORDER BY updated_at DESC LIMIT 1",args:[session.agencyId,session.formId,session.applicantId]});
      const reviewedAt=recent.rows[0]?.updated_at?Date.parse(String(recent.rows[0].updated_at)):NaN;
      if(Number.isFinite(reviewedAt)&&reviewedAt>Date.now()-cooldownDays*86400000)throw new Error(`You can apply to this form again after the ${cooldownDays} day cooldown.`);
    }
    const now = new Date().toISOString();
    await db.execute({ sql: "INSERT INTO agency_applications (id,agency_id,form_id,applicant_discord_id,applicant_roblox_username,answers_json,application_status,submitted_at,updated_at) VALUES (?,?,?,?,?,?,'submitted',?,?)", args: [applicationId, session.agencyId, session.formId, session.applicantId, robloxName, JSON.stringify(session.answers), now, now] });
    let pendingRoles:unknown[]=[],removeOnSubmit:unknown[]=[];
    try{pendingRoles=JSON.parse(String(formRoute.rows[0].pending_roles_json||"[]"));}catch{}
    try{removeOnSubmit=JSON.parse(String(formRoute.rows[0].remove_roles_on_submit_json||"[]"));}catch{}
    if(pendingRoles.length||removeOnSubmit.length)await updateApplicationDiscordRoles(env,String(formRoute.rows[0].review_guild_id||session.guildId),session.applicantId,pendingRoles,removeOnSubmit);
  } finally { db.close(); }
  const fields: Array<{ name: string; value: string; inline?: boolean }> = [
    { name: "Applicant", value: `<@${session.applicantId}>`, inline: true },
    { name: "Roblox account", value: robloxName, inline: true },
    { name: "Application ID", value: applicationId, inline: false }
  ];
  session.questions.forEach((item) => {
    const answer = session.answers[item.id] || "No response";
    const pieces = answer.match(/[\s\S]{1,1000}/g) ?? ["No response"];
    pieces.forEach((piece, index) => fields.push({ name: `${item.label.slice(0, 230)}${pieces.length > 1 ? ` · ${index + 1}/${pieces.length}` : ""}`.slice(0, 256), value: piece }));
  });
  const embeds: Array<{ title: string; color: number; fields: typeof fields; timestamp: string; footer: { text: string } }> = [];
  let group: typeof fields = [];
  let total = 0;
  for (const field of fields) {
    const size = field.name.length + field.value.length;
    if (group.length && (group.length >= 25 || total + size > 5200)) { embeds.push({ title: `${session.title} · ${session.agencyName}${embeds.length ? " · Continued" : ""}`.slice(0, 256), color: 0x4d9de0, fields: group, timestamp: new Date().toISOString(), footer: { text: "Application pending review" } }); group = []; total = 0; }
    group.push(field); total += size;
  }
  if (group.length) embeds.push({ title: `${session.title} · ${session.agencyName}${embeds.length ? " · Continued" : ""}`.slice(0, 256), color: 0x4d9de0, fields: group, timestamp: new Date().toISOString(), footer: { text: "Application pending review" } });
  for (let index=0;index<embeds.length;index++) {
    const mentions=index===0?pingRoleIds:[];
    const posted = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, { method: "POST", headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ ...(mentions.length?{content:mentions.map(roleId=>`<@&${roleId}>`).join(" "),allowed_mentions:{roles:mentions}}:{allowed_mentions:{parse:[]}}), embeds: [embeds[index]] }) });
    if (!posted.ok) throw new Error("Your answers were saved, but Discord could not post them to the review channel. Ask an agency administrator to check the bot's channel permissions.");
  }
  await env.VERIFY_SESSIONS.delete(key);
  if (gateway) await gateway.removeSession(sessionId);
  else await applicationGatewayRequest(env, "/sessions/stop", { sessionId }).catch(() => {});
  await dmUser(env, session.applicantId, { content: `Your **${session.title}** for **${session.agencyName}** was submitted for review. The department will contact you after reviewing it.` });
  return `Application submitted for **${session.agencyName}** and sent to its review channel.`;
}
async function handleApplicationInteraction(interaction: Interaction, env: Env, ctx: WorkerExecutionContext, discordId: string): Promise<Response> {
  if (interaction.type === 2 && interaction.data?.name === "apply") {
    if (!interaction.guild_id || !env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) return json(response("Run /apply from the Discord server where the department application is configured."));
    ctx.waitUntil((async () => {
      const db = createClient({ url: env.TURSO_DATABASE_URL!, authToken: env.TURSO_AUTH_TOKEN! });
      try {
        const forms = await db.execute({ sql: `SELECT f.id,f.title,a.name AS agency_name FROM agency_application_templates f JOIN agencies a ON a.id=f.agency_id LEFT JOIN agency_discord_channels c ON c.agency_id=a.id AND c.guild_id=? AND c.event_type='application' WHERE f.is_open=1 AND a.agency_status='active' AND ((f.review_channel_id IS NOT NULL AND f.review_guild_id=?) OR c.channel_id IS NOT NULL) ORDER BY a.name,f.title LIMIT 25`, args: [interaction.guild_id!, interaction.guild_id!] });
        if (!forms.rows.length) { await editOriginal(interaction, "No departments in this server are accepting applications right now."); return; }
        const options = forms.rows.map((row, i) => ({ label: `${String(row.agency_name)} · ${String(row.title)}`.slice(0, 100), value: String(row.id), description: `Application ${i + 1}`.slice(0, 100) }));
        await fetch(`https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "Choose a department. The bot will send the form to you in a private DM.", components: [actionRow({ type: 3, custom_id: "apply:form", placeholder: "Choose an application", min_values: 1, max_values: 1, options })], flags: 64 }) });
      } catch (error) { await editOriginal(interaction, error instanceof Error ? error.message : "Could not load applications."); }
      finally { db.close(); }
    })());
    return json({ type: 5, data: { flags: 64 } });
  }
  const customId = interaction.data?.custom_id ?? "";
  if (interaction.type === 3 && customId.startsWith("apply:agency:")) {
    const agencyId = customId.slice("apply:agency:".length);
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(agencyId)) return json(response("This application panel is invalid."));
    ctx.waitUntil((async () => { try { await startApplication(interaction, env, discordId, agencyId, "agency"); await editOriginal(interaction, "I sent you a DM to start the application."); } catch (error) { await editOriginal(interaction, error instanceof Error ? error.message : "Could not start the application."); } })());
    return json({ type: 5, data: { flags: 64 } });
  }
  if (interaction.type === 3 && customId.startsWith("apply:form:")) {
    const formId = customId.slice("apply:form:".length);
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(formId)) return json(response("This application panel is invalid."));
    ctx.waitUntil((async () => { try { await startApplication(interaction, env, discordId, formId, "form"); await editOriginal(interaction, "I sent you a DM to start the application."); } catch (error) { await editOriginal(interaction, error instanceof Error ? error.message : "Could not start the application."); } })());
    return json({ type: 5, data: { flags: 64 } });
  }
  if (interaction.type === 3 && customId === "apply:form") {
    const formId = interaction.data?.values?.[0];
    if (!formId) return json(response("Choose a department to continue."));
    ctx.waitUntil((async () => { try { await startApplication(interaction, env, discordId, formId); await editOriginal(interaction, "I sent you a DM to start the application."); } catch (error) { await editOriginal(interaction, error instanceof Error ? error.message : "Could not start the application."); } })());
    return json({ type: 6 });
  }
  const match = customId.match(/^apply:(next|answer|choice|skip|stop):([a-f0-9]{24})$/);
  if (!match) return json(response("Unknown application action."));
  const [, action, sessionId] = match;
  if (interaction.type === 3 && action === "stop") {
    const raw = await env.VERIFY_SESSIONS.get(applicationSessionKey(sessionId));
    if (!raw) return json(response("This application session expired."));
    if ((JSON.parse(raw) as ApplicationSession).applicantId !== discordId) return json(response("This application belongs to another Discord account."));
    ctx.waitUntil((async () => {
      try {
        await env.VERIFY_SESSIONS.delete(applicationSessionKey(sessionId));
        await applicationGatewayRequest(env, "/sessions/stop", { sessionId }).catch(() => {});
        await dmUser(env, discordId, { content: "Your application has been stopped. You can start a new one any time." });
        await editOriginal(interaction, "Application stopped.");
      } catch (error) { await editOriginal(interaction, error instanceof Error ? error.message : "Could not stop the application."); }
    })());
    return json({ type: 5, data: { flags: 64 } });
  }
  if (interaction.type === 3 && action === "next") {
    const raw = await env.VERIFY_SESSIONS.get(applicationSessionKey(sessionId));
    if (!raw) return json(response("This application session expired. Run /apply again to restart."));
    const session = JSON.parse(raw) as ApplicationSession;
    if (session.applicantId !== discordId || session.index !== 0) return json(response("This application session is no longer available."));
    ctx.waitUntil(dmUser(env, discordId, answerPrompt(sessionId, session)).catch(async e => { await editOriginal(interaction, e instanceof Error ? e.message : "Could not send the question."); }));
    return json({ type: 6 });
  }
  if (interaction.type === 3 && action === "answer") {
    const raw = await env.VERIFY_SESSIONS.get(applicationSessionKey(sessionId));
    if (!raw) return json(response("This application session expired. Run /apply again to restart."));
    const session = JSON.parse(raw) as ApplicationSession;
    if (session.applicantId !== discordId) return json(response("This application belongs to another Discord account."));
    const question = session.questions[session.index];
    if (!question) return json(response("This application is already complete."));
    return json({ type: 9, data: { custom_id: `apply:text:${sessionId}`, title: `Question ${session.index + 1}/${session.questions.length}`.slice(0, 45), components: [actionRow({ type: 4, custom_id: "answer", style: question.type === "long_text" ? 2 : 1, label: question.label.slice(0, 45), placeholder: "Type your answer", required: question.required !== false, max_length: 1800 })] } });
  }
  if (interaction.type === 5 && customId.startsWith("apply:text:")) {
    const textSessionId = customId.slice("apply:text:".length);
    const raw = await env.VERIFY_SESSIONS.get(applicationSessionKey(textSessionId));
    if (!raw) return json(response("This application session expired. Run /apply again to restart."));
    if ((JSON.parse(raw) as ApplicationSession).applicantId !== discordId) return json(response("This application belongs to another Discord account."));
    const value = interaction.data?.components?.[0]?.components?.[0]?.value ?? "";
    ctx.waitUntil((async () => { try { const result = await saveApplicationAnswer(env, textSessionId, value); await editOriginal(interaction, result); } catch (error) { await editOriginal(interaction, error instanceof Error ? error.message : "Could not save your answer."); } })());
    return json({ type: 5, data: { flags: 64 } });
  }
  if (interaction.type === 3 && action === "choice") {
    const raw = await env.VERIFY_SESSIONS.get(applicationSessionKey(sessionId));
    if (!raw) return json(response("This application session expired. Run /apply again to restart."));
    const session = JSON.parse(raw) as ApplicationSession;
    if (session.applicantId !== discordId) return json(response("This application belongs to another Discord account."));
    const question = session.questions[session.index];
    const selection=interaction.data?.values?.[0]??"";
    let answer:string|undefined;
    if(question?.type==="role_select"){
      const allowed=(question.options??[]).some(option=>option.split("|",1)[0]===selection);
      if(!allowed)return json(response("Choose one of the department's listed roles."));
      answer=`<@&${selection}>`;
    }else{
      const answerIndex=Number(selection),choices=question?.type==="yes_no"?["Yes","No"]:question?.options;
      answer=choices?.[answerIndex];
    }
    ctx.waitUntil((async () => { try { await saveApplicationAnswer(env, sessionId, answer ?? null); } catch (error) { await dmUser(env, discordId, { content: error instanceof Error ? error.message : "Could not save your answer." }); } })());
    return json({ type: 6 });
  }
  if (interaction.type === 3 && action === "skip") {
    ctx.waitUntil((async () => { try { await saveApplicationAnswer(env, sessionId, ""); } catch (error) { await dmUser(env, discordId, { content: error instanceof Error ? error.message : "Could not skip this question." }); } })());
    return json({ type: 6 });
  }
  return json(response("Unknown application action."));
}

async function handleInteraction(interaction: Interaction, env: Env, ctx: WorkerExecutionContext): Promise<Response> {
  const discordId = interaction.member?.user?.id ?? interaction.user?.id;
  if (!discordId) return json(response("Could not identify your Discord account."));
  if (interaction.type === 2 && interaction.data?.name === "apply") return handleApplicationInteraction(interaction, env, ctx, discordId);
  if (interaction.data?.custom_id?.startsWith("apply:")) return handleApplicationInteraction(interaction, env, ctx, discordId);
  if (interaction.type === 2 && ["connect", "promotion", "infraction"].includes(String(interaction.data?.name))) return handlePersonnelInteraction(interaction, env, ctx, discordId);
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

type GatewayApplicationSession = { sessionId: string; applicantId: string; channelId: string; expiresAt: number };
type GatewayPacket = { op?: number; d?: any; s?: number | null; t?: string | null };
const APPLICATION_GATEWAY_RECONNECT_CHECK_MS = 10 * 60 * 1000;
export class ApplicationGateway {
  private socket: WebSocket | null = null;
  private connecting: Promise<void> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private connectionTimeout: ReturnType<typeof setTimeout> | null = null;
  private sequence: number | null = null;
  private heartbeatAckPending = false;
  private ready = false;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((error: Error) => void) | null = null;
  private eventQueue: Promise<void> = Promise.resolve();
  private reconnectDelay = 2000;

  constructor(private state: ApplicationGatewayState, private env: Env) {}

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ ok: false, error: "Method not allowed." }, 405);
    const path = new URL(request.url).pathname;
    let body: Record<string, unknown> = {};
    try { body = await request.json() as Record<string, unknown>; } catch {}
    try {
      if (path === "/sessions/start") {
        const sessionId = String(body.sessionId ?? "");
        const applicantId = String(body.applicantId ?? "");
        const channelId = String(body.channelId ?? "");
        const expiresAt = Number(body.expiresAt) || Date.now() + 7200000;
        if (!/^[a-f0-9]{24}$/.test(sessionId) || !/^\d{17,20}$/.test(applicantId) || !/^\d{17,20}$/.test(channelId)) {
          return json({ ok: false, error: "The application DM session is invalid." }, 400);
        }
        const current = await this.state.storage.list<GatewayApplicationSession>({ prefix: "session:" });
        if ([...current.values()].some(session => session.applicantId === applicantId && session.sessionId !== sessionId && session.expiresAt > Date.now())) {
          return json({ ok: false, error: "You already have an application in progress. Stop it before starting another." }, 409);
        }
        const session = { sessionId, applicantId, channelId, expiresAt };
        await this.state.storage.put("session:" + sessionId, session);
        await this.state.storage.put("channel:" + channelId, sessionId);
        await this.scheduleExpiry();
        await this.connectGateway();
        return json({ ok: true, connected: true });
      }
      if (path === "/sessions/touch") {
        const sessionId = String(body.sessionId ?? "");
        await this.touchSession(sessionId);
        await this.connectGateway();
        return json({ ok: true });
      }
      if (path === "/sessions/stop") {
        await this.removeSession(String(body.sessionId ?? ""));
        return json({ ok: true });
      }
      return json({ ok: false, error: "Not Found" }, 404);
    } catch (error) {
      return json({ ok: false, error: error instanceof Error ? error.message : "The private application DM service is unavailable." }, 503);
    }
  }

  private async connectGateway(): Promise<void> {
    if (this.ready && this.socket?.readyState === WebSocket.OPEN) return;
    if (this.connecting) return this.connecting;
    if (!this.env.DISCORD_BOT_TOKEN) throw new Error("Discord bot messaging is not configured.");
    this.sequence = null;
    const connection = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
      let socket: WebSocket;
      try {
        socket = new WebSocket("wss://gateway.discord.gg/?v=10&encoding=json");
      } catch {
        reject(new Error("Could not connect to Discord for private application replies."));
        return;
      }
      this.socket = socket;
      this.connectionTimeout = setTimeout(() => {
        if (this.ready) return;
        this.rejectReady?.(new Error("Discord's private message connection took too long. Please try /apply again."));
        this.rejectReady = null;
        try { socket.close(4000, "Gateway connection timeout"); } catch {}
      }, 15000);
      socket.addEventListener("message", event => {
        this.eventQueue = this.eventQueue.then(() => this.handleGatewayPacket(socket, String(event.data))).catch(() => {});
      });
      socket.addEventListener("close", () => {
        if (this.socket !== socket) return;
        this.handleGatewayClose();
      });
      socket.addEventListener("error", () => {
        if (!this.ready) this.rejectReady?.(new Error("Discord's private message connection could not be opened."));
      });
    });
    this.connecting = connection;
    try { await connection; }
    finally { if (this.connecting === connection) this.connecting = null; }
  }

  private async handleGatewayPacket(socket: WebSocket, raw: string): Promise<void> {
    let packet: GatewayPacket;
    try { packet = JSON.parse(raw) as GatewayPacket; } catch { return; }
    if (typeof packet.s === "number") this.sequence = packet.s;
    if (packet.op === 10) {
      const interval = Math.max(1000, Number(packet.d?.heartbeat_interval) || 45000);
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      const sendHeartbeat = () => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (this.heartbeatAckPending) { try { socket.close(4000, "Heartbeat acknowledgement missing"); } catch {} return; }
        this.heartbeatAckPending = true;
        socket.send(JSON.stringify({ op: 1, d: this.sequence }));
      };
      this.heartbeatTimer = setInterval(sendHeartbeat, interval);
      setTimeout(sendHeartbeat, Math.random() * interval);
      socket.send(JSON.stringify({
        op: 2,
        d: {
          token: this.env.DISCORD_BOT_TOKEN,
          intents: 1 | (1 << 12),
          properties: { os: "linux", browser: "gsrp-discord-worker", device: "gsrp-discord-worker" }
        }
      }));
      return;
    }
    if (packet.op === 11) { this.heartbeatAckPending = false; return; }
    if (packet.op === 1) {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op: 1, d: this.sequence }));
      return;
    }
    if (packet.op === 7) { try { socket.close(4000, "Discord requested reconnect"); } catch {} return; }
    if (packet.op === 9) {
      setTimeout(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({
            op: 2,
            d: {
              token: this.env.DISCORD_BOT_TOKEN,
              intents: 1 | (1 << 12),
              properties: { os: "linux", browser: "gsrp-discord-worker", device: "gsrp-discord-worker" }
            }
          }));
        }
      }, 1000);
      return;
    }
    if (packet.op !== 0) return;
    if (packet.t === "READY") {
      this.ready = true;
      this.reconnectDelay = 2000;
      if (this.connectionTimeout) clearTimeout(this.connectionTimeout);
      this.connectionTimeout = null;
      this.resolveReady?.();
      this.resolveReady = null;
      this.rejectReady = null;
      return;
    }
    if (packet.t === "MESSAGE_CREATE") await this.handleDirectMessage(packet.d);
  }

  private handleGatewayClose(): void {
    this.ready = false;
    this.socket = null;
    this.heartbeatAckPending = false;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.connectionTimeout) clearTimeout(this.connectionTimeout);
    this.connectionTimeout = null;
    this.rejectReady?.(new Error("Discord's private message connection closed."));
    this.rejectReady = null;
    this.resolveReady = null;
    void this.scheduleExpiry().then(async () => {
      const sessions = await this.state.storage.list<GatewayApplicationSession>({ prefix: "session:" });
      if (sessions.size) {
        const delay = this.reconnectDelay;
        this.reconnectDelay = Math.min(30000, this.reconnectDelay * 2);
        await this.state.storage.setAlarm(Date.now() + delay);
      }
    }).catch(() => {});
  }

  private async handleDirectMessage(message: any): Promise<void> {
    if (!message || message.guild_id || message.author?.bot) return;
    const channelId = String(message.channel_id ?? "");
    const applicantId = String(message.author?.id ?? "");
    const sessionId = await this.state.storage.get<string>("channel:" + channelId);
    if (!sessionId || !applicantId) return;
    const gatewaySession = await this.state.storage.get<GatewayApplicationSession>("session:" + sessionId);
    if (!gatewaySession || gatewaySession.expiresAt <= Date.now()) {
      await this.removeSession(sessionId);
      return;
    }
    if (gatewaySession.applicantId !== applicantId) return;
    const messageId = String(message.id ?? "");
    const lastMessageId = await this.state.storage.get<string>("last:" + channelId);
    try { if (lastMessageId && messageId && BigInt(messageId) <= BigInt(lastMessageId)) return; } catch {}
    if (messageId) await this.state.storage.put("last:" + channelId, messageId);
    const answerText = String(message.content ?? "").trim();
    if (!answerText) return;
    const key = applicationSessionKey(sessionId);
    const raw = await this.env.VERIFY_SESSIONS.get(key);
    if (!raw) {
      await this.removeSession(sessionId);
      await dmUser(this.env, applicantId, { content: "This application expired. Use the department panel to start again." }).catch(() => {});
      return;
    }
    const session = JSON.parse(raw) as ApplicationSession;
    if (session.applicantId !== applicantId) return;
    if (/^(stop|cancel|stop application|cancel application)$/i.test(answerText)) {
      await this.env.VERIFY_SESSIONS.delete(key);
      await this.removeSession(sessionId);
      await dmUser(this.env, applicantId, { content: "Your application has been stopped. You can start a new one any time." }).catch(() => {});
      return;
    }
    if (/^skip$/i.test(answerText)) {
      if (session.questions[session.index]?.required) {
        const prompt = answerPrompt(sessionId, session);
        await dmUser(this.env, applicantId, { content: "This question is required. Type an answer or stop the application.\n\n" + prompt.content, components: prompt.components }).catch(() => {});
        return;
      }
      try { await saveApplicationAnswer(this.env, sessionId, null, this); }
      catch (error) {
        const prompt = answerPrompt(sessionId, session);
        await dmUser(this.env, applicantId, { content: (error instanceof Error ? error.message : "Could not skip this question.") + "\n\n" + prompt.content, components: prompt.components }).catch(() => {});
      }
      return;
    }
    const parsed = typedApplicationAnswer(session, answerText);
    if (parsed.error) {
      await dmUser(this.env, applicantId, { content: parsed.error + "\n\n" + answerPrompt(sessionId, session).content, components: answerPrompt(sessionId, session).components }).catch(() => {});
      return;
    }
    try {
      await saveApplicationAnswer(this.env, sessionId, parsed.answer ?? answerText, this);
    } catch (error) {
      const current = await this.env.VERIFY_SESSIONS.get(key);
      if (!current) { await this.removeSession(sessionId); return; }
      const currentSession = JSON.parse(current) as ApplicationSession;
      const prompt = answerPrompt(sessionId, currentSession);
      await dmUser(this.env, applicantId, { content: (error instanceof Error ? error.message : "Could not save your answer.") + "\n\n" + prompt.content, components: prompt.components }).catch(() => {});
    }
  }

  private async scheduleExpiry(): Promise<void> {
    const sessions = await this.state.storage.list<GatewayApplicationSession>({ prefix: "session:" });
    let nearest = Number.MAX_SAFE_INTEGER;
    for (const [key, session] of sessions) {
      if (session.expiresAt <= Date.now()) {
        await this.state.storage.delete(key);
        if (await this.state.storage.get<string>("channel:" + session.channelId) === session.sessionId) await this.state.storage.delete("channel:" + session.channelId);
      } else nearest = Math.min(nearest, session.expiresAt);
    }
    if (nearest === Number.MAX_SAFE_INTEGER) {
      await this.state.storage.deleteAlarm();
      if (this.socket) {
        const socket = this.socket;
        this.socket = null;
        this.ready = false;
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
        try { socket.close(1000, "No active applications"); } catch {}
      }
    } else await this.state.storage.setAlarm(Math.min(nearest, Date.now() + APPLICATION_GATEWAY_RECONNECT_CHECK_MS));
  }

  async touchSession(sessionId: string): Promise<void> {
    if (!/^[a-f0-9]{24}$/.test(sessionId)) throw new Error("Application session not found.");
    const session = await this.state.storage.get<GatewayApplicationSession>("session:" + sessionId);
    if (!session) throw new Error("Application session expired. Start again from the department panel.");
    session.expiresAt = Date.now() + 7200000;
    await this.state.storage.put("session:" + sessionId, session);
    await this.scheduleExpiry();
  }

  async removeSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    const session = await this.state.storage.get<GatewayApplicationSession>("session:" + sessionId);
    await this.state.storage.delete("session:" + sessionId);
    if (session && await this.state.storage.get<string>("channel:" + session.channelId) === sessionId) {
      await this.state.storage.delete("channel:" + session.channelId);
    }
    await this.scheduleExpiry();
  }

  async alarm(): Promise<void> {
    await this.scheduleExpiry();
    const sessions = await this.state.storage.list<GatewayApplicationSession>({ prefix: "session:" });
    if (!sessions.size) return;
    try { await this.connectGateway(); }
    catch {
      const delay = this.reconnectDelay;
      this.reconnectDelay = Math.min(30000, this.reconnectDelay * 2);
      await this.state.storage.setAlarm(Date.now() + delay);
    }
  }
}

function typedApplicationAnswer(session: ApplicationSession, answer: string): { answer?: string; error?: string } {
  const question = session.questions[session.index];
  if (!question) return { error: "This application is already complete." };
  if (question.type === "role_select") {
    const roles = (question.options ?? []).slice(0, 25).map(value => {
      const [id, ...name] = value.split("|");
      return { id, name: name.join("|") || id };
    });
    const text = answer.trim();
    const roleMention = text.match(/^<@&(\d{17,20})>$/)?.[1];
    const index = /^\d+$/.test(text) ? Number(text) - 1 : -1;
    const selected = roles.find(role => role.id === roleMention) || (index >= 0 ? roles[index] : undefined) ||
      roles.find(role => role.name.toLowerCase() === text.toLowerCase());
    if (!selected) return { error: "Reply with one of the listed role names or its number." };
    return { answer: "<@&" + selected.id + ">" };
  }
  if (question.type === "choice" || question.type === "yes_no") {
    const choices = question.type === "yes_no" ? ["Yes", "No"] : question.options ?? [];
    const index = /^\d+$/.test(answer.trim()) ? Number(answer.trim()) - 1 : -1;
    const selected = index >= 0 ? choices[index] : choices.find(choice => choice.toLowerCase() === answer.trim().toLowerCase());
    if (!selected) return { error: "Reply with one of the listed option numbers or its full text." };
    return { answer: selected };
  }
  return { answer };
}
