import { createClient } from "@libsql/client/web";

type GovernmentEnv = {
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
  PLATFORM_ADMIN_DISCORD_IDS?: string;
  DISCORD_BOT_TOKEN?: string;
};
type Db = ReturnType<typeof createClient>;

const response = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    }
  });

const now = () => new Date().toISOString();
const id = () => crypto.randomUUID();
const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try { return asObject(await request.json()); } catch { return null; }
}

function isPlatformAdmin(env: GovernmentEnv, discordId: string): boolean {
  return (env.PLATFORM_ADMIN_DISCORD_IDS ?? "")
    .split(",").map(value => value.trim()).filter(Boolean).includes(discordId);
}

async function verified(db: Db, discordId: string): Promise<boolean> {
  const result = await db.execute({
    sql: "SELECT discord_id FROM verified_accounts WHERE discord_id = ? LIMIT 1",
    args: [discordId]
  });
  return result.rows.length > 0;
}

async function ensureUser(db: Db, discordId: string): Promise<string> {
  const userId = `discord:${discordId}`;
  const timestamp = now();
  await db.execute({
    sql: "INSERT OR IGNORE INTO users (id, username, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    args: [userId, `discord_${discordId}`, `Discord ${discordId}`, timestamp, timestamp]
  });
  await db.execute({
    sql: "INSERT OR IGNORE INTO auth_identities (id, user_id, provider, provider_subject, created_at) VALUES (?, ?, 'discord', ?, ?)",
    args: [id(), userId, discordId, timestamp]
  });
  return userId;
}

async function ensurePlatformAdmin(db: Db, discordId: string): Promise<void> {
  const userId = await ensureUser(db, discordId);
  await db.execute({
    sql: "INSERT OR IGNORE INTO platform_roles (id, role_key, name, description) VALUES ('platform-admin', 'platform_admin', 'Platform administrator', 'Full GSRP government platform access')"
  });
  await db.execute({
    sql: "INSERT OR IGNORE INTO user_platform_roles (user_id, role_id, granted_by) VALUES (?, 'platform-admin', ?)",
    args: [userId, userId]
  });
}

async function hasPlatformRole(db: Db, discordId: string): Promise<boolean> {
  const result = await db.execute({
    sql: "SELECT upr.user_id FROM user_platform_roles upr JOIN platform_roles pr ON pr.id = upr.role_id JOIN users u ON u.id = upr.user_id WHERE pr.role_key = 'platform_admin' AND u.id = ? LIMIT 1",
    args: [`discord:${discordId}`]
  });
  return result.rows.length > 0;
}

const agencyDiscordEvents = ["application","promotion","demotion","infraction","strike","suspension","commendation","termination","note","resignation","leave_of_absence","appeal","transfer"];
const agencyDiscordPermissions = ["agency.members.read","agency.members.manage","agency.roles.manage","applications.manage","applications.review","documents.read","documents.create","documents.edit","documents.submit","documents.approve","documents.publish","documents.delete","personnel.read","personnel.read_self","personnel.write","personnel.promote","personnel.demote","personnel.infraction","personnel.strike","personnel.suspension","personnel.commendation","personnel.terminate","personnel.resignation","personnel.leave_of_absence","personnel.transfer","personnel.appeals.review"];
const platformPermissionOptions = [
  { key: "agencies.read", label: "View all departments" },
  { key: "agencies.manage", label: "Edit department settings" },
  { key: "documents.read", label: "View government documents" },
  { key: "documents.create", label: "Create government documents" },
  { key: "documents.edit", label: "Edit government document drafts" },
  { key: "documents.submit", label: "Submit government documents for review" },
  { key: "documents.approve", label: "Approve government documents" },
  { key: "documents.publish", label: "Publish government documents" },
  { key: "documents.delete", label: "Delete government document drafts" }
];
const platformPermissionKeys = platformPermissionOptions.map(item => item.key);
const platformPermissionsCache = new Map<string, { permissions: string[]; expiresAt: number }>();
const discordMemberRoleCache = new Map<string,{roles:string[];expiresAt:number}>();
const discordGuildMemberNamesCache = new Map<string,{names:Map<string,string>;expiresAt:number}>();
async function agencyDiscordMemberNames(db:Db,env:GovernmentEnv,agencyId:string):Promise<Map<string,string>>{
 const names=new Map<string,string>();
 if(!env.DISCORD_BOT_TOKEN)return names;
 const linked=await db.execute({sql:"SELECT DISTINCT c.guild_id FROM agency_discord_channels c JOIN discord_guild_setups gs ON gs.guild_id=c.guild_id AND gs.setup_status='active' WHERE c.agency_id=? UNION SELECT DISTINCT rp.guild_id FROM agency_discord_role_permissions rp JOIN discord_guild_setups gs ON gs.guild_id=rp.guild_id AND gs.setup_status='active' WHERE rp.agency_id=?",args:[agencyId,agencyId]});
 for(const row of linked.rows){
  const guildId=String(row.guild_id);
  try{
   let cached=discordGuildMemberNamesCache.get(guildId);
   if(!cached||cached.expiresAt<=Date.now()){
    const payload=await discordJson(env,"/guilds/"+encodeURIComponent(guildId)+"/members?limit=1000");
    const guildNames=new Map<string,string>();
    for(const member of Array.isArray(payload)?payload:[]){
     const user=member?.user;
     const userId=String(user?.id??"");
     const name=String(member?.nick||user?.global_name||user?.username||"").trim();
     if(userId&&name)guildNames.set(userId,name);
    }
    cached={names:guildNames,expiresAt:Date.now()+60000};
    if(discordGuildMemberNamesCache.size>100)discordGuildMemberNamesCache.clear();
    discordGuildMemberNamesCache.set(guildId,cached);
   }
   for(const [userId,name] of cached.names)if(!names.has(userId))names.set(userId,name);
  }catch{}
 }
 return names;
}

async function discordJson(env:GovernmentEnv,path:string):Promise<any>{
 if(!env.DISCORD_BOT_TOKEN)throw new Error("Discord bot is not configured.");
 const result=await fetch("https://discord.com/api/v10"+path,{headers:{authorization:"Bot "+env.DISCORD_BOT_TOKEN,accept:"application/json"}});
 if(!result.ok)throw new Error("Discord returned HTTP "+result.status+".");
 return result.json();
}
async function discordMemberRoles(env:GovernmentEnv,guildId:string,discordId:string):Promise<Set<string>>{
 if(!env.DISCORD_BOT_TOKEN)return new Set();
 const key=guildId+":"+discordId,cached=discordMemberRoleCache.get(key);
 if(cached&&cached.expiresAt>Date.now())return new Set(cached.roles);
 try{
  const member=await discordJson(env,"/guilds/"+guildId+"/members/"+discordId);
  const roles=Array.isArray(member?.roles)?member.roles.map(String):[];
  if(discordMemberRoleCache.size>500)discordMemberRoleCache.clear();
  discordMemberRoleCache.set(key,{roles,expiresAt:Date.now()+10000});
  return new Set(roles);
 }catch{return new Set();}
}
async function agencyDiscordRoleRows(db:Db,agencyId:string,permission?:string){
 return db.execute({
  sql: `SELECT rp.guild_id,rp.role_id FROM agency_discord_role_permissions rp JOIN discord_guild_setups gs ON gs.guild_id=rp.guild_id AND gs.setup_status='active' WHERE rp.agency_id=?`+(permission?" AND rp.permission=?":""),
  args:permission?[agencyId,permission]:[agencyId]
 });
}
async function hasAgencyDiscordPermission(db:Db,env:GovernmentEnv,discordId:string,agencyId:string,permission:string):Promise<boolean>{
 if(!env.DISCORD_BOT_TOKEN)return false;
 const result=await agencyDiscordRoleRows(db,agencyId,permission),grouped=new Map<string,string[]>();
 for(const row of result.rows){const key=String(row.guild_id),list=grouped.get(key)??[];list.push(String(row.role_id));grouped.set(key,list);}
 for(const [guildId,roleIds] of grouped){const roles=await discordMemberRoles(env,guildId,discordId);if(roleIds.some(roleId=>roles.has(roleId)))return true;}
 return false;
}
async function hasAnyAgencyDiscordPermission(db:Db,env:GovernmentEnv,discordId:string,agencyId:string):Promise<boolean>{
 if(!env.DISCORD_BOT_TOKEN)return false;
 const result=await agencyDiscordRoleRows(db,agencyId),grouped=new Map<string,string[]>();
 for(const row of result.rows){const key=String(row.guild_id),list=grouped.get(key)??[];list.push(String(row.role_id));grouped.set(key,list);}
 for(const [guildId,roleIds] of grouped){const roles=await discordMemberRoles(env,guildId,discordId);if(roleIds.some(roleId=>roles.has(roleId)))return true;}
 return false;
}
export async function hasAgencyPermission(db:Db,env:GovernmentEnv,discordId:string,agencyId:string,permission:string):Promise<boolean>{
 const result=await db.execute({sql: `SELECT ar.permissions_json FROM agency_memberships am JOIN agency_roles ar ON ar.id=am.agency_role_id JOIN agencies a ON a.id=am.agency_id WHERE am.agency_id=? AND am.user_id=? AND am.membership_status='active' AND a.agency_status='active' LIMIT 1`,args:[agencyId,"discord:"+discordId]});
 if(result.rows.length){try{const permissions=JSON.parse(String(result.rows[0].permissions_json??"[]")) as unknown;if(Array.isArray(permissions)&&(permissions.includes("*")||permissions.includes(permission)||permissions.includes(permission.split(".")[0]+".*")))return true;}catch{}}
 return hasAgencyDiscordPermission(db,env,discordId,agencyId,permission);
}
function parseRoleIds(value:unknown,maxItems=25):string[]|null{
 if(!Array.isArray(value)||value.length>maxItems)return null;
 const ids=[...new Set(value.map(item=>String(item).trim()))];
 return ids.every(roleId=>/^\d{17,20}$/.test(roleId))?ids:null;
}
function storedRoleIds(value:unknown):string[]{try{const parsed=JSON.parse(String(value??"[]"));return Array.isArray(parsed)?parsed.map(String):[];}catch{return [];}}
function roleListMatches(roleIds:string[],memberRoles:Set<string>,mode:unknown):boolean{
 if(!roleIds.length)return true;
 return String(mode)==="any"?roleIds.some(roleId=>memberRoles.has(roleId)):roleIds.every(roleId=>memberRoles.has(roleId));
}
async function applicationMemberRoles(env:GovernmentEnv,guildId:string,discordId:string):Promise<Set<string>|null>{
 if(!env.DISCORD_BOT_TOKEN||!guildId)return null;
 try{
  const memberResponse=await fetch("https://discord.com/api/v10/guilds/"+guildId+"/members/"+discordId,{headers:{authorization:"Bot "+env.DISCORD_BOT_TOKEN,accept:"application/json"},signal:AbortSignal.timeout(5000)});
  if(!memberResponse.ok)return null;
  const member=await memberResponse.json() as {roles?:unknown};
  return new Set(Array.isArray(member.roles)?member.roles.map(String):[]);
 }catch{return null;}
}
async function checkApplicationRoleEligibility(env:GovernmentEnv,form:Record<string,unknown>,discordId:string):Promise<string|null>{
 const required=storedRoleIds(form.required_roles_json),restricted=storedRoleIds(form.restricted_roles_json);
 if(!required.length&&!restricted.length)return null;
 const memberRoles=await applicationMemberRoles(env,String(form.review_guild_id??""),discordId);
 if(!memberRoles)return "Join the department's Discord server before applying, and try again when Discord is available.";
 if(required.length&&!roleListMatches(required,memberRoles,form.required_roles_match))return "You do not have the Discord role required for this application.";
 const isRestricted=restricted.length&&(String(form.restricted_roles_match)==="any"?restricted.some(roleId=>memberRoles.has(roleId)):restricted.every(roleId=>memberRoles.has(roleId)));
 if(isRestricted)return "Your Discord roles do not meet this application's eligibility rules.";
 return null;
}
async function updateDiscordMemberRoles(env:GovernmentEnv,guildId:string,discordId:string,addRoleIds:string[],removeRoleIds:string[]):Promise<boolean>{
 if(!env.DISCORD_BOT_TOKEN||!guildId||!discordId)return false;
 const additions=[...new Set(addRoleIds)].filter(roleId=>/^\d{17,20}$/.test(roleId));
 const removals=[...new Set(removeRoleIds)].filter(roleId=>/^\d{17,20}$/.test(roleId)&&!additions.includes(roleId));
 try{
  const memberResponse=await fetch("https://discord.com/api/v10/guilds/"+guildId+"/members/"+discordId,{headers:{authorization:"Bot "+env.DISCORD_BOT_TOKEN,accept:"application/json"},signal:AbortSignal.timeout(5000)});
  if(!memberResponse.ok)return false;
  const member=await memberResponse.json() as {roles?:unknown};
  const roles=new Set(Array.isArray(member.roles)?member.roles.map(String):[]);
  for(const roleId of removals)roles.delete(roleId);
  for(const roleId of additions)roles.add(roleId);
  const result=await fetch("https://discord.com/api/v10/guilds/"+guildId+"/members/"+discordId,{method:"PATCH",headers:{authorization:"Bot "+env.DISCORD_BOT_TOKEN,"content-type":"application/json"},body:JSON.stringify({roles:[...roles]}),signal:AbortSignal.timeout(5000)});
  if(!result.ok)return false;
 }catch{return false;}
 discordMemberRoleCache.delete(guildId+":"+discordId);
 return true;
}
async function hasApplicationFormReviewAccess(db:Db,env:GovernmentEnv,discordId:string,agencyId:string,formId:string):Promise<boolean>{
 if(await ensureAgencyAccess(db,env,discordId,agencyId,"applications.review"))return true;
 const result=await db.execute({sql:"SELECT manager_roles_json,review_guild_id FROM agency_application_templates WHERE id=? AND agency_id=?",args:[formId,agencyId]});
 const row=result.rows[0];if(!row)return false;
 const roleIds=storedRoleIds(row.manager_roles_json),guildId=String(row.review_guild_id??"");
 if(!roleIds.length||!guildId)return false;
 const memberRoles=await discordMemberRoles(env,guildId,discordId);
 return roleIds.some(roleId=>memberRoles.has(roleId));
}
async function joinAgencyAfterApplication(db:Db,agencyId:string,discordId:string):Promise<boolean>{
 const rank=await db.execute({sql:"SELECT id FROM agency_roles WHERE agency_id=? ORDER BY permission_level ASC,name ASC LIMIT 1",args:[agencyId]});
 if(!rank.rows.length)return false;
 const userId=await ensureUser(db,discordId),timestamp=now();
 await db.execute({sql:`INSERT INTO agency_memberships (id,agency_id,user_id,agency_role_id,membership_status,joined_at,created_at,updated_at)
  VALUES (?,?,?,?,'active',?,?,?) ON CONFLICT(agency_id,user_id) DO UPDATE SET agency_role_id=CASE WHEN agency_memberships.membership_status='active' THEN agency_memberships.agency_role_id ELSE excluded.agency_role_id END,membership_status='active',joined_at=COALESCE(agency_memberships.joined_at,excluded.joined_at),updated_at=excluded.updated_at`,args:[id(),agencyId,userId,String(rank.rows[0].id),timestamp,timestamp,timestamp]});
 return true;
}
function normalizeDiscordInvite(value:unknown):string|null|undefined{
 const input=String(value??"").trim();if(!input)return null;
 const rawCode=input.match(/^[A-Za-z0-9_-]{2,64}$/);if(rawCode)return "https://discord.gg/"+rawCode[0];
 try{const url=new URL(input.includes("://")?input:"https://"+input),host=url.hostname.toLowerCase(),accepted=host==="discord.gg"||host==="www.discord.gg"||host==="discord.com"||host==="www.discord.com";const pathPattern=host.endsWith("discord.gg")?/^\/([A-Za-z0-9_-]{2,64})\/?$/:/^\/invite\/([A-Za-z0-9_-]{2,64})\/?$/;const match=url.pathname.match(pathPattern);if(!accepted||!match)return undefined;return "https://discord.gg/"+match[1];}catch{return undefined;}
}
function makeInternalKey(value:string,maxLength=40):string{
 const slug=value.normalize("NFKD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"_").replace(/^_+|_+$/g,"").slice(0,maxLength).replace(/_+$/g,"");
 return slug.length>=2?slug:(slug?slug+"_rank":"agency_rank").slice(0,maxLength);
}
async function uniqueAgencyCode(db:Db,name:string):Promise<string>{
 const base=makeInternalKey(name,24);
 for(let index=1;index<=99;index++){
  const suffix=index===1?"":"_"+index,candidate=base.slice(0,24-suffix.length).replace(/_+$/g,"")+suffix;
  const exists=await db.execute({sql:"SELECT id FROM agencies WHERE code=? LIMIT 1",args:[candidate]});
  if(!exists.rows.length)return candidate;
 }
 throw new Error("Could not generate a unique department code.");
}
async function uniqueAgencyRoleKey(db:Db,agencyId:string,name:string):Promise<string>{
 const base=makeInternalKey(name,40);
 for(let index=1;index<=99;index++){
  const suffix=index===1?"":"_"+index,candidate=base.slice(0,40-suffix.length).replace(/_+$/g,"")+suffix;
  const exists=await db.execute({sql:"SELECT id FROM agency_roles WHERE agency_id=? AND role_key=? LIMIT 1",args:[agencyId,candidate]});
  if(!exists.rows.length)return candidate;
 }
 throw new Error("Could not generate a unique rank key.");
}
async function logAgencyDiscordEvent(db:Db,env:GovernmentEnv,agencyId:string,eventType:string,title:string,fields:Array<{name:string;value:string;inline?:boolean}>,color:number):Promise<boolean>{
 if(!env.DISCORD_BOT_TOKEN)return false;
 try{
  const result=await db.execute({sql: `SELECT c.channel_id FROM agency_discord_channels c JOIN discord_guild_setups gs ON gs.guild_id=c.guild_id AND gs.setup_status='active' WHERE c.agency_id=? AND c.event_type=?`,args:[agencyId,eventType]});
  if(!result.rows.length)return false;
  const safeTitle=String(title).slice(0,220),fieldGroups:Array<Array<{name:string;value:string;inline:boolean}>>=[];
  let group:Array<{name:string;value:string;inline:boolean}>=[],groupLength=safeTitle.length;
  for(const field of fields){
   const safeField={name:String(field.name??"Details").slice(0,256),value:String(field.value??"-").slice(0,1024)||"-",inline:field.inline===true};
   if(group.length&&(group.length>=25||groupLength+safeField.name.length+safeField.value.length>5600)){fieldGroups.push(group);group=[];groupLength=0;}
   group.push(safeField);groupLength+=safeField.name.length+safeField.value.length;
  }
  if(group.length||!fieldGroups.length)fieldGroups.push(group);
  const embeds=fieldGroups.map((group,index)=>({title:index===0?safeTitle:safeTitle+" · Continued "+(index+1),color,fields:group,timestamp:now()}));
  const outcomes=await Promise.all(result.rows.map(async row=>{
   try{for(const embed of embeds){const posted=await fetch("https://discord.com/api/v10/channels/"+String(row.channel_id)+"/messages",{method:"POST",headers:{authorization:"Bot "+env.DISCORD_BOT_TOKEN,"content-type":"application/json"},body:JSON.stringify({embeds:[embed],allowed_mentions:{parse:[]}})});if(!posted.ok)return false;}return true;}catch{return false;}
  }));
  return outcomes.some(Boolean);
 }catch{return false;}
}
async function postDiscordFields(env:GovernmentEnv,channelId:string,title:string,fields:Array<{name:string;value:string;inline?:boolean}>,color:number,pingRoleIds:string[]=[]):Promise<boolean>{
 if(!env.DISCORD_BOT_TOKEN||!channelId)return false;
 const groups:Array<Array<{name:string;value:string;inline:boolean}>>=[];let group:Array<{name:string;value:string;inline:boolean}>=[],total=String(title).length;
 for(const field of fields){const item={name:String(field.name||"Details").slice(0,256),value:String(field.value||"-").slice(0,1024)||"-",inline:field.inline===true};const size=item.name.length+item.value.length;if(group.length&&(group.length>=25||total+size>5600)){groups.push(group);group=[];total=0;}group.push(item);total+=size;}
 if(group.length||!groups.length)groups.push(group);
 try{for(let index=0;index<groups.length;index++){const mentions=index===0?pingRoleIds.filter(roleId=>/^\d{17,20}$/.test(roleId)):[];const posted=await fetch("https://discord.com/api/v10/channels/"+channelId+"/messages",{method:"POST",headers:{authorization:"Bot "+env.DISCORD_BOT_TOKEN,"content-type":"application/json"},body:JSON.stringify({...(mentions.length?{content:mentions.map(roleId=>"<@&"+roleId+">").join(" "),allowed_mentions:{roles:mentions}}:{allowed_mentions:{parse:[]}}),embeds:[{title:(index?String(title)+" · Continued "+(index+1):String(title)).slice(0,256),color,fields:groups[index],timestamp:now()}]})});if(!posted.ok)return false;}return true;}catch{return false;}
}

async function platformPermissionsForUser(db: Db, env: GovernmentEnv, discordId: string): Promise<string[]> {
  if (isPlatformAdmin(env, discordId)) {
    await ensurePlatformAdmin(db, discordId);
    return platformPermissionKeys;
  }
  const cached = platformPermissionsCache.get(discordId);
  if (cached && cached.expiresAt > Date.now()) return cached.permissions;
  if (!env.DISCORD_BOT_TOKEN) return [];
  const result = await db.execute({
    sql: "SELECT p.guild_id,p.role_id,p.permissions_json FROM government_platform_role_permissions p JOIN discord_guild_setups gs ON gs.guild_id=p.guild_id AND gs.setup_status='active'",
  });
  const grouped = new Map<string, Array<{ roleId: string; permissions: string[] }>>();
  for (const row of result.rows) {
    let permissions: string[] = [];
    try {
      const parsed = JSON.parse(String(row.permissions_json ?? "[]"));
      if (Array.isArray(parsed)) permissions = parsed.map(String).filter(permission => platformPermissionKeys.includes(permission));
    } catch {}
    const guildId = String(row.guild_id);
    const list = grouped.get(guildId) ?? [];
    list.push({ roleId: String(row.role_id), permissions });
    grouped.set(guildId, list);
  }
  const granted = new Set<string>();
  for (const [guildId, roleRows] of grouped) {
    const memberRoles = await discordMemberRoles(env, guildId, discordId);
    for (const row of roleRows) if (memberRoles.has(row.roleId)) for (const permission of row.permissions) granted.add(permission);
  }
  const permissions = [...granted];
  if (platformPermissionsCache.size > 500) platformPermissionsCache.clear();
  platformPermissionsCache.set(discordId, { permissions, expiresAt: Date.now() + 10000 });
  return permissions;
}

async function hasPlatformPermission(db: Db, env: GovernmentEnv, discordId: string, permission: string): Promise<boolean> {
  if (isPlatformAdmin(env, discordId)) {
    await ensurePlatformAdmin(db, discordId);
    return true;
  }
  if(permission==="agencies.create")return false;
  return (await platformPermissionsForUser(db, env, discordId)).includes(permission);
}

async function hasAnyPlatformPermission(db: Db, env: GovernmentEnv, discordId: string, permissions: string[]): Promise<boolean> {
  if (isPlatformAdmin(env, discordId)) {
    await ensurePlatformAdmin(db, discordId);
    return true;
  }
  const granted = new Set(await platformPermissionsForUser(db, env, discordId));
  return permissions.some(permission => permission!=="agencies.create"&&granted.has(permission));
}

async function hasPlatformAdminAccess(db: Db, env: GovernmentEnv, discordId: string): Promise<boolean> {
  if (!isPlatformAdmin(env, discordId)) return false;
  await ensurePlatformAdmin(db, discordId);
  return true;
}

async function platformRoleSettings(request: Request, db: Db, env: GovernmentEnv, discordId: string): Promise<Response> {
  if (!isPlatformAdmin(env, discordId)) return response({ ok: false, error: "Only the platform owner can configure Government Discord role access." }, 403);
  const servers = await db.execute({ sql: "SELECT guild_id,guild_name FROM discord_guild_setups WHERE setup_status='active' ORDER BY guild_name" });
  if (request.method === "GET") {
    const url = new URL(request.url);
    const requestedGuildId = String(url.searchParams.get("guildId") ?? "");
    const guildIds = new Set(servers.rows.map(row => String(row.guild_id)));
    const guildId = guildIds.has(requestedGuildId) ? requestedGuildId : String(servers.rows[0]?.guild_id ?? "");
    if (!guildId) return response({ ok: true, guilds: [], guildId: "", roles: [], rolePermissions: [], optionsError: "Confirm the Government Discord server in an agency's Discord settings first." });
    let options: { roles: Array<{id:string;name:string;position:number}>; channels: Array<{id:string;name:string}> };
    try { options = await discordOptions(env, guildId); } catch (error) {
      return response({ ok: true, guilds: servers.rows.map(row => ({ id: String(row.guild_id), name: String(row.guild_name || row.guild_id) })), guildId, roles: [], rolePermissions: [], optionsError: error instanceof Error ? error.message : "Could not load Discord roles." });
    }
    const saved = await db.execute({ sql: "SELECT role_id,permissions_json FROM government_platform_role_permissions WHERE guild_id=? ORDER BY role_id", args: [guildId] });
    return response({
      ok: true,
      guilds: servers.rows.map(row => ({ id: String(row.guild_id), name: String(row.guild_name || row.guild_id) })),
      guildId,
      roles: options.roles,
      rolePermissions: saved.rows.map(row => {
        let permissions: string[] = [];
        try {
          const parsed = JSON.parse(String(row.permissions_json ?? "[]"));
          if (Array.isArray(parsed)) permissions = parsed.map(String).filter(permission => platformPermissionKeys.includes(permission));
        } catch {}
        return { roleId: String(row.role_id), permissions };
      }),
      permissions: platformPermissionOptions
    });
  }
  if (request.method !== "PUT") return response({ ok: false, error: "Method not allowed." }, 405);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid Government role settings." }, 400);
  const guildId = String(body.guildId ?? "");
  if (!servers.rows.some(row => String(row.guild_id) === guildId)) return response({ ok: false, error: "Choose an active, confirmed Government Discord server." }, 400);
  const entries = Array.isArray(body.rolePermissions) ? body.rolePermissions : null;
  if (!entries || entries.length > 100) return response({ ok: false, error: "Choose at most 100 Discord roles." }, 400);
  let options: { roles: Array<{id:string;name:string;position:number}>; channels: Array<{id:string;name:string}> };
  try { options = await discordOptions(env, guildId); } catch (error) {
    return response({ ok: false, error: error instanceof Error ? error.message : "Could not load Discord roles." }, 502);
  }
  const availableRoles = new Set(options.roles.map(role => role.id));
  const assignments: Array<{ roleId: string; permissions: string[] }> = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const item = asObject(entry);
    const roleId = String(item.roleId ?? "");
    const requested = Array.isArray(item.permissions) ? item.permissions.map(String) : null;
    if (!/^\d{17,20}$/.test(roleId) || !availableRoles.has(roleId) || !requested || requested.some(permission => !platformPermissionKeys.includes(permission))) {
      return response({ ok: false, error: "Choose current roles and supported Government permissions from the selected Discord server." }, 400);
    }
    if (seen.has(roleId)) return response({ ok: false, error: "Each Discord role can only be listed once." }, 400);
    seen.add(roleId);
    const permissions = [...new Set(requested)];
    if (permissions.length) assignments.push({ roleId, permissions });
  }
  const timestamp = now();
  const statements: Array<{ sql: string; args: Array<string> }> = [
    { sql: "DELETE FROM government_platform_role_permissions WHERE guild_id=?", args: [guildId] }
  ];
  for (const assignment of assignments) statements.push({
    sql: "INSERT INTO government_platform_role_permissions (guild_id,role_id,permissions_json,updated_by_discord_id,updated_at) VALUES (?,?,?,?,?)",
    args: [guildId, assignment.roleId, JSON.stringify(assignment.permissions), discordId, timestamp]
  });
  await db.batch(statements, "write");
  platformPermissionsCache.clear();
  await audit(db, discordId, "platform.discord_role_permissions.updated", "discord_guild", guildId, { roles: assignments.length });
  return response({ ok: true, guildId, rolesConfigured: assignments.length });
}

async function ensureAgencyAccess(
  db: Db, env: GovernmentEnv, discordId: string, agencyId: string, permission: string
): Promise<boolean> {
  if (await hasPlatformAdminAccess(db, env, discordId)) return true;
  return hasAgencyPermission(db, env, discordId, agencyId, permission);
}

async function audit(
  db: Db, discordId: string, action: string, entityType: string, entityId: string, details: Record<string, unknown> = {}
): Promise<void> {
  const actorId = await ensureUser(db, discordId);
  await db.execute({
    sql: "INSERT INTO audit_logs (id, actor_user_id, action, entity_type, entity_id, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    args: [id(), actorId, action, entityType, entityId, JSON.stringify(details), now()]
  });
}

function parseJsonArray(value: unknown, maxItems: number): unknown[] | null {
  if (!Array.isArray(value) || value.length > maxItems) return null;
  return value;
}

async function listAgencies(db:Db,env:GovernmentEnv,discordId:string|null):Promise<Response>{
 if(discordId&&await hasAnyPlatformPermission(db,env,discordId,["agencies.read","agencies.create","agencies.manage"])){
  const result=await db.execute({sql:"SELECT a.id,a.code,a.name,a.agency_type,a.visibility,a.agency_status,a.created_at,s.discord_invite_url FROM agencies a LEFT JOIN agency_department_settings s ON s.agency_id=a.id ORDER BY a.name"});
  return response({ok:true,agencies:result.rows});
 }
 if(!discordId){
  const result=await db.execute({sql:"SELECT a.id,a.code,a.name,a.agency_type,CASE WHEN a.visibility='public' OR (a.visibility='invite_only' AND s.discord_invite_url IS NOT NULL) THEN s.discord_invite_url ELSE NULL END AS discord_invite_url FROM agencies a LEFT JOIN agency_department_settings s ON s.agency_id=a.id WHERE a.agency_status='active' AND (a.visibility='public' OR (a.visibility='invite_only' AND s.discord_invite_url IS NOT NULL) OR EXISTS(SELECT 1 FROM agency_application_templates f WHERE f.agency_id=a.id AND f.is_open=1)) ORDER BY a.name"});
  return response({ok:true,agencies:result.rows});
 }
 const result=await db.execute({
  sql:"SELECT DISTINCT a.id,a.code,a.name,a.agency_type,a.visibility,a.agency_status,ar.name AS role_name,am.id AS membership_id,s.discord_invite_url,EXISTS(SELECT 1 FROM agency_application_templates f WHERE f.agency_id=a.id AND f.is_open=1) AS applications_open FROM agencies a LEFT JOIN agency_memberships am ON am.agency_id=a.id AND am.user_id=? AND am.membership_status='active' LEFT JOIN agency_roles ar ON ar.id=am.agency_role_id LEFT JOIN agency_department_settings s ON s.agency_id=a.id WHERE a.agency_status='active' ORDER BY a.name",
  args:["discord:"+discordId]
 });
 const agencies:Record<string,unknown>[]=[];
 for(const row of result.rows){
  const member=Boolean(row.membership_id),mappedRole=await hasAnyAgencyDiscordPermission(db,env,discordId,String(row.id));
  const inviteVisible=row.visibility==="invite_only"&&Boolean(row.discord_invite_url);
  const visible=row.visibility==="public"||inviteVisible||Number(row.applications_open)===1||member||mappedRole;
  if(!visible)continue;
  const {membership_id:_membershipId,applications_open:_applicationsOpen,...agency}=row;
  agencies.push({...agency,discord_invite_url:row.visibility==="public"||inviteVisible||member||mappedRole?row.discord_invite_url:null});
 }
 return response({ok:true,agencies});
}

async function createAgency(db:Db,env:GovernmentEnv,discordId:string,body:Record<string,unknown>):Promise<Response>{
 if(!(await hasPlatformPermission(db,env,discordId,"agencies.create")))return response({ok:false,error:"You do not have a Government role with permission to create departments."},403);
 const name=String(body.name??"").trim(),requestedCode=String(body.code??"").trim().toLowerCase();
 let code=requestedCode;
 if(!code&&name.length>=2&&name.length<=80){try{code=await uniqueAgencyCode(db,name);}catch{return response({ok:false,error:"Could not generate a department code."},500);}}
 const agencyType=String(body.agencyType??"government").trim(),visibility=String(body.visibility??"private");
 const discordInviteUrl=normalizeDiscordInvite(body.discordInviteUrl);
 if(name.length<2||name.length>80||!/^[a-z0-9][a-z0-9_-]{1,23}$/.test(code))return response({ok:false,error:"Agency name or code is invalid. Codes must be 2–24 lowercase letters, numbers, hyphens or underscores."},400);
 if(discordInviteUrl===undefined)return response({ok:false,error:"Enter a Discord invite code or a Discord invite link."},400);
 if(!["public","private","invite_only"].includes(visibility))return response({ok:false,error:"Invalid agency visibility."},400);
 const agencyId=id(),userId=await ensureUser(db,discordId);
 try{
  await db.execute({sql:"INSERT INTO agencies (id,code,name,agency_type,visibility,agency_status,created_at,updated_at) VALUES (?,?,?,?,?,'active',?,?)",args:[agencyId,code,name,agencyType.slice(0,40),visibility,now(),now()]});
  await db.execute({sql:"INSERT INTO agency_department_settings (agency_id,discord_invite_url,updated_by_discord_id,updated_at) VALUES (?,?,?,?)",args:[agencyId,discordInviteUrl,discordId,now()]});
  const roles=[
   {key:"agency_admin",name:"Agency Administrator",level:100,permissions:["*"]},
   {key:"supervisor",name:"Supervisor",level:60,permissions:["agency.members.read","documents.read","documents.create","documents.edit","documents.submit","documents.approve","applications.review","applications.manage","personnel.read","personnel.promote","personnel.demote","personnel.infraction","personnel.strike","personnel.suspension","personnel.commendation","personnel.terminate","personnel.resignation","personnel.leave_of_absence","personnel.transfer","personnel.appeals.review"]},
   {key:"member",name:"Member",level:10,permissions:["documents.read","personnel.read_self"]}
  ];
  let adminRoleId="";
  for(const role of roles){
   const roleId=id();
   await db.execute({sql:"INSERT INTO agency_roles (id,agency_id,role_key,name,permission_level,permissions_json) VALUES (?,?,?,?,?,?)",args:[roleId,agencyId,role.key,role.name,role.level,JSON.stringify(role.permissions)]});
   if(role.key==="agency_admin")adminRoleId=roleId;
  }
  await db.execute({sql:"INSERT INTO agency_memberships (id,agency_id,user_id,agency_role_id,membership_status,joined_at,created_at,updated_at) VALUES (?,?,?,?,'active',?,?,?)",args:[id(),agencyId,userId,adminRoleId,now(),now(),now()]});
  await audit(db,discordId,"agency.created","agency",agencyId,{code,name});
  return response({ok:true,agency:{id:agencyId,code,name,agencyType,visibility,discordInviteUrl}},201);
 }catch(error){return response({ok:false,error:error instanceof Error&&error.message.includes("UNIQUE")?"That agency code is already in use.":"Could not create agency."},500);}
}

async function manageAgency(request:Request,db:Db,env:GovernmentEnv,discordId:string,agencyId:string):Promise<Response>{
 if(!(await hasPlatformPermission(db,env,discordId,"agencies.manage")))return response({ok:false,error:"You do not have a Government role with permission to manage departments."},403);
 if(request.method==="DELETE"&&!isPlatformAdmin(env,discordId))return response({ok:false,error:"Only the platform owner can archive or delete departments."},403);
 const current=await db.execute({sql:"SELECT id,name,agency_status FROM agencies WHERE id=?",args:[agencyId]});
 if(!current.rows.length)return response({ok:false,error:"Department not found."},404);
 if(request.method==="DELETE"){
  if(new URL(request.url).searchParams.get("permanent")==="true"){
   if(String(current.rows[0].agency_status)!=="archived")return response({ok:false,error:"Archive the department before permanently deleting it."},409);
   const deleted=await db.execute({
    sql:"DELETE FROM agencies WHERE id=? AND NOT EXISTS(SELECT 1 FROM agency_memberships WHERE agency_id=?) AND NOT EXISTS(SELECT 1 FROM units WHERE agency_id=?) AND NOT EXISTS(SELECT 1 FROM incident_agencies WHERE agency_id=?) AND NOT EXISTS(SELECT 1 FROM government_documents WHERE agency_id=?) AND NOT EXISTS(SELECT 1 FROM agency_applications WHERE agency_id=?) AND NOT EXISTS(SELECT 1 FROM agency_personnel_actions WHERE agency_id=?) AND NOT EXISTS(SELECT 1 FROM cad_ops_records WHERE agency_id=?) AND NOT EXISTS(SELECT 1 FROM cad_ops_templates WHERE agency_id=?) AND NOT EXISTS(SELECT 1 FROM cad_ops_shouts WHERE agency_id=?) AND NOT EXISTS(SELECT 1 FROM cad_ops_role_grants WHERE agency_id=?)",
    args:[agencyId,agencyId,agencyId,agencyId,agencyId,agencyId,agencyId,agencyId,agencyId,agencyId,agencyId]
   });
   if(!Number(deleted.rowsAffected||0))return response({ok:false,error:"This department has linked records or history. Archive it instead of permanently deleting it."},409);
   await audit(db,discordId,"agency.deleted","agency",agencyId,{name:current.rows[0].name,permanent:true});
   return response({ok:true,id:agencyId,deleted:true});
  }
  await db.execute({sql:"UPDATE agencies SET agency_status='archived',updated_at=? WHERE id=?",args:[now(),agencyId]});
  await audit(db,discordId,"agency.archived","agency",agencyId,{name:current.rows[0].name});
  return response({ok:true,archived:true});
 }
 if(request.method!=="PATCH")return response({ok:false,error:"Method not allowed."},405);
 const body=await readJson(request);
 if(!body)return response({ok:false,error:"Invalid department settings."},400);
 const name=body.name===undefined?String(current.rows[0].name):String(body.name).trim();
 const agencyStatus=body.agencyStatus===undefined?String(current.rows[0].agency_status):String(body.agencyStatus);
 if(agencyStatus!==String(current.rows[0].agency_status)&&!isPlatformAdmin(env,discordId))return response({ok:false,error:"Only the platform owner can change department status."},403);
 if(name.length<2||name.length>80)return response({ok:false,error:"Department name must be between 2 and 80 characters."},400);
 if(!["active","archived"].includes(agencyStatus))return response({ok:false,error:"Choose a valid department status."},400);
 const invite=body.discordInviteUrl===undefined?null:normalizeDiscordInvite(body.discordInviteUrl);
 if(invite===undefined)return response({ok:false,error:"Enter a Discord invite code or a Discord invite link."},400);
 const oldSettings=await db.execute({sql:"SELECT discord_invite_url FROM agency_department_settings WHERE agency_id=?",args:[agencyId]});
 const inviteUrl=body.discordInviteUrl===undefined?(oldSettings.rows[0]?.discord_invite_url??null):invite;
 const timestamp=now();
 await db.execute({sql:"UPDATE agencies SET name=?,agency_status=?,updated_at=? WHERE id=?",args:[name,agencyStatus,timestamp,agencyId]});
 await db.execute({sql:"INSERT INTO agency_department_settings (agency_id,discord_invite_url,updated_by_discord_id,updated_at) VALUES (?,?,?,?) ON CONFLICT(agency_id) DO UPDATE SET discord_invite_url=excluded.discord_invite_url,updated_by_discord_id=excluded.updated_by_discord_id,updated_at=excluded.updated_at",args:[agencyId,inviteUrl,discordId,timestamp]});
 await audit(db,discordId,agencyStatus==="active"&&String(current.rows[0].agency_status)==="archived"?"agency.restored":"agency.updated","agency",agencyId,{name,agencyStatus,hasInvite:Boolean(inviteUrl)});
 return response({ok:true,id:agencyId,name,agencyStatus,discordInviteUrl:inviteUrl});
}

async function agencyDiscordConfig(request:Request,db:Db,env:GovernmentEnv,discordId:string,agencyId:string):Promise<Response>{
 if(request.method==="GET"){
  const canManageRoles=await ensureAgencyAccess(db,env,discordId,agencyId,"agency.roles.manage");
  const canManageApplications=await ensureAgencyAccess(db,env,discordId,agencyId,"applications.manage");
  if(!canManageRoles&&!canManageApplications)return response({ok:false,error:"You do not have permission to view Discord channels."},403);
  const servers=await db.execute("SELECT guild_id,guild_name FROM discord_guild_setups WHERE setup_status='active' ORDER BY guild_name");
  const savedChannels=await db.execute({sql:"SELECT guild_id,event_type,channel_id FROM agency_discord_channels WHERE agency_id=?",args:[agencyId]});
  const savedPanel=await db.execute({sql:"SELECT guild_id,channel_id FROM agency_application_panels WHERE agency_id=?",args:[agencyId]});
  const savedRoles=await db.execute({sql:"SELECT guild_id,role_id,permission FROM agency_discord_role_permissions WHERE agency_id=?",args:[agencyId]});
  const configured=String(savedChannels.rows[0]?.guild_id??savedPanel.rows[0]?.guild_id??savedRoles.rows[0]?.guild_id??"");
  const requested=new URL(request.url).searchParams.get("guildId")??"", known=new Set(servers.rows.map(row=>String(row.guild_id)));
  const guildId=known.has(requested)?requested:known.has(configured)?configured:String(servers.rows[0]?.guild_id??"");
  const channelMap:Record<string,string>={};
  for(const row of savedChannels.rows)if(String(row.guild_id)===guildId)channelMap[String(row.event_type)]=String(row.channel_id);
  const roleMap=new Map<string,string[]>();
  for(const row of savedRoles.rows)if(String(row.guild_id)===guildId){const permissions=roleMap.get(String(row.role_id))??[];permissions.push(String(row.permission));roleMap.set(String(row.role_id),permissions);}
  let options:{roles:Array<{id:string;name:string;position:number}>;channels:Array<{id:string;name:string}>}={roles:[],channels:[]},optionsError="";
  if(guildId&&env.DISCORD_BOT_TOKEN){try{options=await discordOptions(env,guildId);}catch(error){optionsError=error instanceof Error?error.message:"Could not load Discord roles and channels.";}}
  else if(guildId)optionsError="Discord bot is not configured.";
  const savedRanks=await db.execute({sql:"SELECT guild_id,role_id,agency_role_id FROM agency_discord_rank_roles WHERE agency_id=?",args:[agencyId]});
  const rankMappings=savedRanks.rows.filter(row=>String(row.guild_id)===guildId).map(row=>({roleId:String(row.role_id),agencyRoleId:String(row.agency_role_id)}));
  const applicationPanelChannelId=String(savedPanel.rows.find(row=>String(row.guild_id)===guildId)?.channel_id??"");
  return response({ok:true,guilds:servers.rows.map(row=>({id:String(row.guild_id),name:String(row.guild_name||row.guild_id)})),guildId,channels:options.channels,roles:canManageRoles||canManageApplications?options.roles:[],optionsError,channelMap,applicationPanelChannelId,rolePermissions:canManageRoles?[...roleMap.entries()].map(([roleId,permissions])=>({roleId,permissions})):[],rankMappings:canManageRoles?rankMappings:[]});
 }
 if(!(await ensureAgencyAccess(db,env,discordId,agencyId,"agency.roles.manage")))return response({ok:false,error:"You do not have permission to configure Discord access and logging."},403);
 if(request.method!=="PUT")return response({ok:false,error:"Method not allowed."},405);
 const body=await readJson(request);if(!body)return response({ok:false,error:"Invalid Discord settings."},400);
 const guildId=String(body.guildId??"");
 if(!/^\d{17,20}$/.test(guildId))return response({ok:false,error:"Choose a confirmed Discord server."},400);
 const setup=await db.execute({sql:"SELECT setup_status FROM discord_guild_setups WHERE guild_id=?",args:[guildId]});
 if(!setup.rows.length||String(setup.rows[0].setup_status)!=="active")return response({ok:false,error:"Confirm the Discord server in the owner dashboard before using it here."},409);
 if(!env.DISCORD_BOT_TOKEN)return response({ok:false,error:"Discord bot is not configured."},503);
 let options:{roles:Array<{id:string;name:string;position:number}>;channels:Array<{id:string;name:string}>};
 try{options=await discordOptions(env,guildId);}catch(error){return response({ok:false,error:error instanceof Error?error.message:"Could not load Discord roles and channels."},502);}
 const allowedChannels=new Set(options.channels.map(channel=>channel.id)),channelMap=asObject(body.channels),channels:Array<{eventType:string;channelId:string}>=[];
 for(const eventType of agencyDiscordEvents){const channelId=String(channelMap[eventType]??"").trim();if(channelId&&!allowedChannels.has(channelId))return response({ok:false,error:"Choose a valid text channel from the confirmed Discord server."},400);if(channelId)channels.push({eventType,channelId});}
 const panelChannelId=String(body.applicationPanelChannelId??"").trim();
 if(panelChannelId&&!allowedChannels.has(panelChannelId))return response({ok:false,error:"Choose a valid application panel channel from the confirmed Discord server."},400);
 const allowedRoles=new Set(options.roles.map(role=>role.id)),roleAssignments=parseJsonArray(body.rolePermissions,500),rankMappings=parseJsonArray(body.rankMappings,200);
 if(!rankMappings)return response({ok:false,error:"Invalid Discord rank mapping."},400);
 if(!roleAssignments)return response({ok:false,error:"Invalid Discord role permissions."},400);
 const assignments:Array<{roleId:string;permission:string}>=[],rankAssignments:Array<{roleId:string;agencyRoleId:string}>=[];
 for(const raw of roleAssignments){const item=asObject(raw),roleId=String(item.roleId??"");if(!allowedRoles.has(roleId)||!Array.isArray(item.permissions))return response({ok:false,error:"Choose Discord roles from the confirmed server."},400);for(const rawPermission of item.permissions){const permission=String(rawPermission);if(!agencyDiscordPermissions.includes(permission))return response({ok:false,error:"One or more Discord role permissions are not supported."},400);assignments.push({roleId,permission});}}
 const agencyRoleRows=await db.execute({sql:"SELECT id FROM agency_roles WHERE agency_id=?",args:[agencyId]}),agencyRoleIds=new Set(agencyRoleRows.rows.map(row=>String(row.id)));
 for(const raw of rankMappings){const item=asObject(raw),roleId=String(item.roleId??""),agencyRoleId=String(item.agencyRoleId??"");if(!allowedRoles.has(roleId)||!agencyRoleIds.has(agencyRoleId))return response({ok:false,error:"Choose a Discord role and agency rank from this department."},400);rankAssignments.push({roleId,agencyRoleId});}
 const timestamp=now(),statements:any[]=[
  {sql:"DELETE FROM agency_discord_channels WHERE agency_id=? AND guild_id=?",args:[agencyId,guildId]},
  {sql:"DELETE FROM agency_discord_role_permissions WHERE agency_id=? AND guild_id=?",args:[agencyId,guildId]},
  {sql:"DELETE FROM agency_discord_rank_roles WHERE agency_id=? AND guild_id=?",args:[agencyId,guildId]}
 ];
 for(const item of channels)statements.push({sql:"INSERT INTO agency_discord_channels (agency_id,guild_id,event_type,channel_id,updated_by_discord_id,updated_at) VALUES (?,?,?,?,?,?)",args:[agencyId,guildId,item.eventType,item.channelId,discordId,timestamp]});
 if(panelChannelId)statements.push({sql:"INSERT INTO agency_application_panels (agency_id,guild_id,channel_id,message_id,updated_by_discord_id,updated_at) VALUES (?,?,?,NULL,?,?) ON CONFLICT(agency_id) DO UPDATE SET guild_id=excluded.guild_id,channel_id=excluded.channel_id,message_id=CASE WHEN agency_application_panels.guild_id=excluded.guild_id AND agency_application_panels.channel_id=excluded.channel_id THEN agency_application_panels.message_id ELSE NULL END,updated_by_discord_id=excluded.updated_by_discord_id,updated_at=excluded.updated_at",args:[agencyId,guildId,panelChannelId,discordId,timestamp]});
 else statements.push({sql:"DELETE FROM agency_application_panels WHERE agency_id=?",args:[agencyId]});
 for(const item of assignments)statements.push({sql:"INSERT OR IGNORE INTO agency_discord_role_permissions (agency_id,guild_id,role_id,permission) VALUES (?,?,?,?)",args:[agencyId,guildId,item.roleId,item.permission]});
 for(const item of rankAssignments)statements.push({sql:"INSERT INTO agency_discord_rank_roles (agency_id,guild_id,role_id,agency_role_id) VALUES (?,?,?,?)",args:[agencyId,guildId,item.roleId,item.agencyRoleId]});
 await db.batch(statements);
 await audit(db,discordId,"agency.discord_settings.updated","agency",agencyId,{guildId,channels:channels.length,applicationPanel:Boolean(panelChannelId),rolePermissions:assignments.length});
 return response({ok:true,guildId,channelCount:channels.length,rolePermissionCount:assignments.length,rankMappingCount:rankAssignments.length});
}

async function publishApplicationPanel(request:Request,db:Db,env:GovernmentEnv,discordId:string,agencyId:string):Promise<Response>{
 if(!(await ensureAgencyAccess(db,env,discordId,agencyId,"applications.manage")))return response({ok:false,error:"You do not have permission to publish this department's application panel."},403);
 if(!env.DISCORD_BOT_TOKEN)return response({ok:false,error:"Discord bot is not configured."},503);
 const body=await readJson(request)??{},requestedFormId=String(body.formId??"");
 const form=await db.execute({sql:`SELECT a.name,a.agency_status,f.id AS form_id,f.title,f.description,f.questions_json,f.is_open,f.review_guild_id,f.review_channel_id,f.panel_guild_id,f.panel_channel_id
  FROM agencies a JOIN agency_application_templates f ON f.agency_id=a.id WHERE a.id=? ${requestedFormId?"AND f.id=?":""} ORDER BY f.updated_at DESC LIMIT 1`,args:requestedFormId?[agencyId,requestedFormId]:[agencyId]});
 if(!form.rows.length||String(form.rows[0].agency_status)!=="active"||Number(form.rows[0].is_open)!==1)return response({ok:false,error:"Save and open the department application before publishing its panel."},409);
 let questions:unknown[]=[];try{questions=JSON.parse(String(form.rows[0].questions_json)) as unknown[];}catch{return response({ok:false,error:"The department application form is invalid."},409);}
 if(!questions.length||questions.length>20)return response({ok:false,error:"Add between 1 and 20 application questions before publishing the panel."},409);
 const legacyPanel=await db.execute({sql:"SELECT guild_id,channel_id FROM agency_application_panels WHERE agency_id=?",args:[agencyId]});
 const panelGuildId=String(form.rows[0].panel_guild_id??legacyPanel.rows[0]?.guild_id??""),channelId=String(form.rows[0].panel_channel_id??legacyPanel.rows[0]?.channel_id??""),formId=String(form.rows[0].form_id);
 if(!panelGuildId||!channelId)return response({ok:false,error:"Choose the Discord server and panel channel in this application's settings first."},409);
 const guildId=panelGuildId;
 if(form.rows[0].review_channel_id&&String(form.rows[0].review_guild_id)!==guildId)return response({ok:false,error:"The panel and review channel must be in the same Discord server."},409);
 let reviewReady=false;
 if(form.rows[0].review_channel_id&&String(form.rows[0].review_guild_id)===guildId){
  const setup=await db.execute({sql:"SELECT setup_status FROM discord_guild_setups WHERE guild_id=?",args:[guildId]});
  reviewReady=String(setup.rows[0]?.setup_status??"")==="active";
 }else if(!form.rows[0].review_channel_id){
  const route=await db.execute({sql:"SELECT channel_id FROM agency_discord_channels WHERE agency_id=? AND guild_id=? AND event_type='application' LIMIT 1",args:[agencyId,guildId]});
  reviewReady=Boolean(route.rows.length);
 }
 if(!reviewReady)return response({ok:false,error:"Choose a review channel for this application in the same Discord server as the panel."},409);
 const previous=await db.execute({sql:"SELECT message_id FROM agency_application_template_panels WHERE form_id=?",args:[formId]});
 const messageId=String(previous.rows[0]?.message_id??"");
 const name=String(form.rows[0].name),title=String(form.rows[0].title),description=String(form.rows[0].description??"");
 const payload={embeds:[{title:`${name} · ${title}`.slice(0,256),description:(description||"Apply to join this department.").slice(0,4000),color:0x4d9de0,footer:{text:"Department Applications"}}],components:[{type:1,components:[{type:2,style:1,label:"Start application",custom_id:`apply:form:${formId}`}]}],allowed_mentions:{parse:[]}};
 const url=messageId?`https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`:`https://discord.com/api/v10/channels/${channelId}/messages`;
 let posted=await fetch(url,{method:messageId?"PATCH":"POST",headers:{authorization:"Bot "+env.DISCORD_BOT_TOKEN,"content-type":"application/json"},body:JSON.stringify(payload)});
 if(!posted.ok&&messageId&&posted.status===404)posted=await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`,{method:"POST",headers:{authorization:"Bot "+env.DISCORD_BOT_TOKEN,"content-type":"application/json"},body:JSON.stringify(payload)});
 if(!posted.ok)return response({ok:false,error:`Discord could not publish the panel (HTTP ${posted.status}). Check the bot can view and send messages in the selected channel.`},502);
 const message=await posted.json() as {id?:string},publishedMessageId=String(message.id??messageId),timestamp=now();
 await db.execute({sql:"INSERT INTO agency_application_template_panels (form_id,message_id,updated_by_discord_id,updated_at) VALUES (?,?,?,?) ON CONFLICT(form_id) DO UPDATE SET message_id=excluded.message_id,updated_by_discord_id=excluded.updated_by_discord_id,updated_at=excluded.updated_at",args:[formId,publishedMessageId,discordId,timestamp]});
 await audit(db,discordId,"agency.application_panel.published","agency_application_form",formId,{agencyId,guildId,channelId,messageId:publishedMessageId});
 return response({ok:true,formId,channelId,messageId:publishedMessageId,messageUrl:`https://discord.com/channels/${guildId}/${channelId}/${publishedMessageId}`,message:"Application panel posted or updated."});
}

async function discordOptions(env:GovernmentEnv,guildId:string):Promise<{roles:Array<{id:string;name:string;position:number}>;channels:Array<{id:string;name:string}>}>{
 const results=await Promise.all([discordJson(env,"/guilds/"+guildId+"/roles"),discordJson(env,"/guilds/"+guildId+"/channels")]);
 const roles=Array.isArray(results[0])?results[0].filter((role:any)=>role.id!==guildId&&!role.managed).map((role:any)=>({id:String(role.id),name:String(role.name),position:Number(role.position)||0})):[];
 const channels=Array.isArray(results[1])?results[1].filter((channel:any)=>channel.guild_id===guildId&&[0,5].includes(Number(channel.type))).map((channel:any)=>({id:String(channel.id),name:String(channel.name)})):[];
 return {roles,channels};
}

async function agencyRoles(request: Request, db: Db, env: GovernmentEnv, discordId: string, agencyId: string): Promise<Response> {
  if (request.method === "GET") {
    const platformAdmin = await hasPlatformAdminAccess(db, env, discordId);
    const viewer = await db.execute({
      sql: `SELECT ar.permissions_json FROM agency_memberships am
        JOIN agency_roles ar ON ar.id = am.agency_role_id
        JOIN agencies a ON a.id = am.agency_id
        WHERE am.agency_id = ? AND am.user_id = ? AND am.membership_status = 'active' AND a.agency_status = 'active'
        LIMIT 1`,
      args: [agencyId, `discord:${discordId}`]
    });
    let viewerPermissions: string[] = [];
    try {
      const parsed = JSON.parse(String(viewer.rows[0]?.permissions_json ?? "[]")) as unknown;
      if (Array.isArray(parsed)) viewerPermissions = parsed.map(String);
    } catch {}
    const can = async (permission: string) => platformAdmin || viewerPermissions.includes("*") ||
      viewerPermissions.includes(permission) || viewerPermissions.includes(permission.split(".")[0] + ".*") ||
      await hasAgencyDiscordPermission(db, env, discordId, agencyId, permission);
    const isAgencyMember = viewer.rows.length > 0;
    if (!isAgencyMember && !(await can("agency.members.read")) && !(await can("agency.roles.manage"))) return response({ ok: false, error: "You do not have permission to view agency roles." }, 403);
    const result = await db.execute({
      sql: "SELECT id, role_key, name, permission_level, permissions_json FROM agency_roles WHERE agency_id = ? ORDER BY permission_level DESC, name",
      args: [agencyId]
    });
    return response({
      ok: true,
      canManageRoles: await can("agency.roles.manage"),
      canManageMembers: await can("agency.members.manage"),
      canWritePersonnel: await can("personnel.write"),
      roles: result.rows.map(row => {
        let permissions: unknown[] = [];
        try { permissions = JSON.parse(String(row.permissions_json ?? "[]")) as unknown[]; } catch {}
        return { id: row.id, key: row.role_key, name: row.name, level: row.permission_level, permissions };
      })
    });
  }
  if (request.method !== "POST") return response({ ok: false, error: "Method not allowed." }, 405);
  if (!(await ensureAgencyAccess(db, env, discordId, agencyId, "agency.roles.manage"))) {
    return response({ ok: false, error: "You do not have permission to manage agency roles." }, 403);
  }
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid role data." }, 400);
  const name = String(body.name ?? "").trim();
  const requestedKey = String(body.key ?? "").trim().toLowerCase();
  let key = requestedKey;
  if (!key && name.length >= 2 && name.length <= 60) {
    try { key = await uniqueAgencyRoleKey(db, agencyId, name); }
    catch { return response({ ok: false, error: "Could not generate a unique rank key." }, 500); }
  }
  const permissions = parseJsonArray(body.permissions, 40);
  if (name.length < 2 || name.length > 60 || !/^[a-z0-9][a-z0-9_-]{1,39}$/.test(key) || !permissions) {
    return response({ ok: false, error: "Role name, key or permissions are invalid." }, 400);
  }
  const allowedPermissions = new Set([
    "agency.members.read", "agency.members.manage", "agency.roles.manage",
    "documents.read", "documents.create", "documents.edit", "documents.submit", "documents.approve", "documents.publish", "documents.delete",
    "applications.manage", "applications.review", "personnel.read", "personnel.read_self", "personnel.write", "personnel.promote", "personnel.demote", "personnel.infraction", "personnel.strike", "personnel.suspension", "personnel.commendation", "personnel.terminate", "personnel.resignation", "personnel.leave_of_absence", "personnel.transfer", "personnel.appeals.review"
  ]);
  if (permissions.some(value => value !== "*" && !allowedPermissions.has(String(value)))) {
    return response({ ok: false, error: "One or more role permissions are not supported." }, 400);
  }
  if (permissions.includes("*") && !(await hasPlatformAdminAccess(db, env, discordId))) {
    return response({ ok: false, error: "Only a platform administrator can grant unrestricted agency permissions." }, 403);
  }
  const roleId = id();
  try {
    await db.execute({
      sql: "INSERT INTO agency_roles (id, agency_id, role_key, name, permission_level, permissions_json) VALUES (?, ?, ?, ?, ?, ?)",
      args: [roleId, agencyId, key, name, Math.max(0, Math.min(99, Number(body.level) || 0)), JSON.stringify(permissions.map(String))]
    });
    await audit(db, discordId, "agency.role.created", "agency", agencyId, { roleId, key, permissions });
    return response({ ok: true, role: { id: roleId, key, name, permissions } }, 201);
  } catch {
    return response({ ok: false, error: "Could not create role. The role key may already be in use." }, 409);
  }
}

async function manageAgencyRole(request: Request, db: Db, env: GovernmentEnv, discordId: string, agencyId: string, roleId: string): Promise<Response> {
  if (request.method !== "PATCH") return response({ ok: false, error: "Method not allowed." }, 405);
  if (!(await ensureAgencyAccess(db, env, discordId, agencyId, "agency.roles.manage"))) return response({ ok: false, error: "You do not have permission to edit agency ranks." }, 403);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid rank settings." }, 400);
  const existing = await db.execute({ sql: "SELECT role_key,name,permission_level FROM agency_roles WHERE id=? AND agency_id=?", args: [roleId, agencyId] });
  if (!existing.rows.length) return response({ ok: false, error: "Agency rank not found." }, 404);
  const name = String(body.name ?? existing.rows[0].name).trim();
  const key = String(body.key ?? existing.rows[0].role_key).trim().toLowerCase();
  const level = Math.max(0, Math.min(99, Number(body.level ?? existing.rows[0].permission_level) || 0));
  const permissions = parseJsonArray(body.permissions, 50);
  if (name.length < 2 || name.length > 60 || !/^[a-z0-9][a-z0-9_-]{1,39}$/.test(key) || !permissions) return response({ ok: false, error: "Rank name, key, level or permissions are invalid." }, 400);
  const allowed = new Set(["agency.members.read","agency.members.manage","agency.roles.manage","documents.read","documents.create","documents.edit","documents.submit","documents.approve","documents.publish","documents.delete","applications.manage","applications.review","personnel.read","personnel.read_self","personnel.write","personnel.promote","personnel.demote","personnel.infraction","personnel.strike","personnel.suspension","personnel.commendation","personnel.terminate","personnel.resignation","personnel.leave_of_absence","personnel.transfer","personnel.appeals.review"]);
  if (permissions.some(value => value !== "*" && !allowed.has(String(value)))) return response({ ok: false, error: "One or more rank permissions are not supported." }, 400);
  if (permissions.includes("*") && !(await hasPlatformAdminAccess(db, env, discordId))) return response({ ok: false, error: "Only a platform administrator can grant unrestricted permissions." }, 403);
  try {
    await db.execute({ sql: "UPDATE agency_roles SET role_key=?,name=?,permission_level=?,permissions_json=? WHERE id=? AND agency_id=?", args: [key,name,level,JSON.stringify(permissions.map(String)),roleId,agencyId] });
  } catch { return response({ ok: false, error: "Could not save this rank. Its key may already be in use." }, 409); }
  await audit(db, discordId, "agency.role.updated", "agency", agencyId, { roleId, key, name, level });
  return response({ ok: true, role: { id: roleId, key, name, level, permissions } });
}

async function agencyMembers(request: Request, db: Db, env: GovernmentEnv, discordId: string, agencyId: string): Promise<Response> {
  if (request.method === "GET") {
    let allowed = await ensureAgencyAccess(db, env, discordId, agencyId, "agency.members.read");
    if (!allowed) allowed = await ensureAgencyAccess(db, env, discordId, agencyId, "agency.members.manage");
    if (!allowed) allowed = await ensureAgencyAccess(db, env, discordId, agencyId, "agency.roles.manage");
    if (!allowed) {
      const membership = await db.execute({ sql: "SELECT am.id FROM agency_memberships am JOIN agencies a ON a.id=am.agency_id WHERE am.agency_id=? AND am.user_id=? AND am.membership_status=? AND a.agency_status=? LIMIT 1", args: [agencyId, "discord:" + discordId, "active", "active"] });
      allowed = membership.rows.length > 0;
    }
    if (!allowed) return response({ ok: false, error: "You do not have permission to view this agency's members." }, 403);
    const result = await db.execute({
      sql: `SELECT am.id, am.user_id, substr(am.user_id, 9) AS discord_id, va.roblox_username, am.callsign, am.badge_number, am.membership_status, am.joined_at, am.created_at,
        ar.id AS role_id, ar.role_key, ar.name AS role_name, ar.permission_level AS role_level
        FROM agency_memberships am
        LEFT JOIN verified_accounts va ON va.discord_id = substr(am.user_id, 9)
        LEFT JOIN agency_roles ar ON ar.id = am.agency_role_id
        WHERE am.agency_id = ? ORDER BY am.created_at`,
      args: [agencyId]
    });
    const names = await agencyDiscordMemberNames(db, env, agencyId);
    const members = result.rows.map(row => ({ ...row, discord_name: names.get(String(row.discord_id)) || "" }));
    return response({ ok: true, members });
  }
  if (request.method !== "POST") return response({ ok: false, error: "Method not allowed." }, 405);
  const allowed = await ensureAgencyAccess(db, env, discordId, agencyId, "agency.members.manage");
  if (!allowed) return response({ ok: false, error: "You do not have permission to manage agency memberships." }, 403);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid member data." }, 400);
  const target = String(body.discordId ?? "").trim();
  const roleId = String(body.roleId ?? "").trim();
  if (!/^\d{17,20}$/.test(target) || !roleId) return response({ ok: false, error: "A valid Discord ID and agency role are required." }, 400);
  if (!(await verified(db, target))) return response({ ok: false, error: "The selected member must link and verify their Roblox account first." }, 400);
  const role = await db.execute({ sql: "SELECT id FROM agency_roles WHERE id = ? AND agency_id = ?", args: [roleId, agencyId] });
  if (!role.rows.length) return response({ ok: false, error: "That role does not belong to this agency." }, 400);
  const userId = await ensureUser(db, target);
  const callsign = String(body.callsign ?? "").trim().slice(0, 40);
  const badgeNumber = String(body.badgeNumber ?? "").trim().slice(0, 40);
  await db.execute({
    sql: `INSERT INTO agency_memberships (id, agency_id, user_id, agency_role_id, membership_status, joined_at, created_at, updated_at, callsign, badge_number)
      VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
      ON CONFLICT(agency_id, user_id) DO UPDATE SET agency_role_id = excluded.agency_role_id,
      callsign = CASE WHEN excluded.callsign <> '' THEN excluded.callsign ELSE agency_memberships.callsign END,
      badge_number = CASE WHEN excluded.badge_number <> '' THEN excluded.badge_number ELSE agency_memberships.badge_number END,
      membership_status = 'active', updated_at = excluded.updated_at`,
    args: [id(), agencyId, userId, roleId, now(), now(), now(), callsign, badgeNumber]
  });
  await audit(db, discordId, "agency.member.added_or_updated", "agency", agencyId, { targetDiscordId: target, roleId });
  return response({ ok: true, discordId: target, roleId }, 201);
}

async function updateAgencyMember(
  request: Request, db: Db, env: GovernmentEnv, discordId: string, agencyId: string, target: string
): Promise<Response> {
  if (!(await ensureAgencyAccess(db, env, discordId, agencyId, "agency.members.manage"))) {
    return response({ ok: false, error: "You do not have permission to manage agency memberships." }, 403);
  }
  if (!/^\d{17,20}$/.test(target)) return response({ ok: false, error: "Invalid Discord user ID." }, 400);
  const existing = await db.execute({
    sql: "SELECT id, user_id FROM agency_memberships WHERE agency_id = ? AND user_id = ?",
    args: [agencyId, "discord:" + target]
  });
  if (!existing.rows.length) return response({ ok: false, error: "Agency membership not found." }, 404);

  if (request.method === "DELETE") {
    await db.execute({
      sql: "UPDATE agency_memberships SET membership_status = 'removed', updated_at = ? WHERE id = ?",
      args: [now(), existing.rows[0].id]
    });
    await audit(db, discordId, "agency.member.removed", "agency", agencyId, { targetDiscordId: target });
    return response({ ok: true, discordId: target, membershipStatus: "removed" });
  }
  if (request.method !== "PATCH") return response({ ok: false, error: "Method not allowed." }, 405);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid membership update." }, 400);
  const roleId = body.roleId === undefined ? null : String(body.roleId);
  if (roleId) {
    const role = await db.execute({
      sql: "SELECT id FROM agency_roles WHERE id = ? AND agency_id = ?",
      args: [roleId, agencyId]
    });
    if (!role.rows.length) return response({ ok: false, error: "That role does not belong to this agency." }, 400);
  }
  const status = body.membershipStatus === undefined ? "active" : String(body.membershipStatus);
  if (!["active", "suspended", "removed", "pending"].includes(status)) return response({ ok: false, error: "Invalid membership status." }, 400);
  await db.execute({
    sql: `UPDATE agency_memberships SET
      agency_role_id = COALESCE(?, agency_role_id),
      callsign = CASE WHEN ? IS NULL THEN callsign ELSE ? END,
      badge_number = CASE WHEN ? IS NULL THEN badge_number ELSE ? END,
      membership_status = ?, updated_at = ?
      WHERE id = ?`,
    args: [
      roleId,
      body.callsign === undefined ? null : String(body.callsign).slice(0, 40),
      String(body.callsign ?? "").slice(0, 40),
      body.badgeNumber === undefined ? null : String(body.badgeNumber).slice(0, 40),
      String(body.badgeNumber ?? "").slice(0, 40),
      status, now(), existing.rows[0].id
    ]
  });
  await audit(db, discordId, "agency.member.updated", "agency", agencyId, { targetDiscordId: target, roleId, status });
  return response({ ok: true, discordId: target, roleId, membershipStatus: status });
}

type AgencyApplicationQuestion = { id: string; label: string; type: string; required: boolean; options: string[] };
function parseAgencyApplicationQuestions(value: unknown): AgencyApplicationQuestion[] | null {
  const raw = parseJsonArray(value, 20);
  if (!raw || raw.length > 20) return null;
  return raw.map((entry, index) => {
    const item = asObject(entry);
    return {
      id: String(item.id ?? `question_${index + 1}`).slice(0, 50).replace(/[^a-zA-Z0-9_-]/g, "_"),
      label: String(item.label ?? "").trim().slice(0, 200),
      type: ["short_text", "long_text", "yes_no", "choice", "role_select"].includes(String(item.type)) ? String(item.type) : "short_text",
      required: item.required === true,
      options: Array.isArray(item.options) ? item.options.slice(0, 20).map(value => String(value).slice(0, 100)) : []
    };
  });
}
function applicationFormResponse(row: Record<string, unknown>, includeQuestions = true, includeSettings = false): Record<string, unknown> {
  let questions: unknown[] = [];
  try { questions = JSON.parse(String(row.questions_json ?? "[]")) as unknown[]; } catch {}
  const form:Record<string,unknown>={id:row.id,agency_id:row.agency_id,title:row.title,description:row.description,is_open:row.is_open,
    review_guild_id:row.review_guild_id,review_channel_id:row.review_channel_id,accepted_channel_id:row.accepted_channel_id,denied_channel_id:row.denied_channel_id,panel_guild_id:row.panel_guild_id,panel_channel_id:row.panel_channel_id,
    updated_at:row.updated_at,submission_count:row.submission_count};
  if(includeSettings)Object.assign(form,{
    manager_roles:storedRoleIds(row.manager_roles_json),pending_roles:storedRoleIds(row.pending_roles_json),accepted_roles:storedRoleIds(row.accepted_roles_json),
    denied_roles:storedRoleIds(row.denied_roles_json),accepted_removal_roles:storedRoleIds(row.accepted_removal_roles_json),
    denied_removal_roles:storedRoleIds(row.denied_removal_roles_json),remove_roles_on_submit:storedRoleIds(row.remove_roles_on_submit_json),
    restricted_roles:storedRoleIds(row.restricted_roles_json),required_roles:storedRoleIds(row.required_roles_json),ping_roles:storedRoleIds(row.ping_roles_json),
    restricted_roles_match:String(row.restricted_roles_match??"all"),required_roles_match:String(row.required_roles_match??"all"),
    join_department_on_accept:Number(row.join_department_on_accept)===1,cooldown_days:Number(row.cooldown_days)||0
  });
  return includeQuestions ? { ...form, questions } : form;
}
async function applicationForms(request: Request, db: Db, env: GovernmentEnv, discordId: string, agencyId: string): Promise<Response> {
  const canManage = await ensureAgencyAccess(db, env, discordId, agencyId, "applications.manage");
  const baseCanReview = canManage || await ensureAgencyAccess(db, env, discordId, agencyId, "applications.review");
  if (request.method === "GET") {
    const result = await db.execute({
      sql: `SELECT id, agency_id, title, description, questions_json, is_open, review_guild_id, review_channel_id, panel_guild_id, panel_channel_id,
        manager_roles_json,pending_roles_json,accepted_roles_json,denied_roles_json,accepted_removal_roles_json,denied_removal_roles_json,remove_roles_on_submit_json,restricted_roles_json,required_roles_json,ping_roles_json,restricted_roles_match,required_roles_match,join_department_on_accept,cooldown_days,updated_at,
        accepted_channel_id,denied_channel_id,(SELECT COUNT(*) FROM agency_applications app WHERE app.form_id = agency_application_templates.id) AS submission_count
        FROM agency_application_templates WHERE agency_id = ? ORDER BY updated_at DESC LIMIT 5`,
      args: [agencyId]
    });
    const forms=[] as Array<Record<string,unknown>>;let roleReviewerFound=false;
    for(const raw of result.rows){
      const row=raw as Record<string,unknown>;
      const hasFormReviewAccess=!canManage&&!baseCanReview&&await hasApplicationFormReviewAccess(db,env,discordId,agencyId,String(row.id));
      roleReviewerFound ||= hasFormReviewAccess;
      if(canManage||baseCanReview||Number(row.is_open)===1||hasFormReviewAccess)forms.push(applicationFormResponse(row,true,canManage));
    }
    return response({ ok: true, forms, canManage, canReview:baseCanReview||roleReviewerFound });
  }
  if (request.method !== "POST") return response({ ok: false, error: "Method not allowed." }, 405);
  if (!canManage) return response({ ok: false, error: "You do not have permission to configure applications." }, 403);
  const body = await readJson(request);
  const title = String(body?.title ?? "").trim().slice(0, 100);
  if (title.length < 2) return response({ ok: false, error: "Give this application a name with at least two characters." }, 400);
  const count = await db.execute({ sql: "SELECT COUNT(*) AS count FROM agency_application_templates WHERE agency_id = ?", args: [agencyId] });
  if (Number(count.rows[0]?.count ?? 0) >= 5) return response({ ok: false, error: "This department already has the maximum of five application forms." }, 409);
  const formId = id(), timestamp = now();
  await db.execute({
    sql: "INSERT INTO agency_application_templates (id, agency_id, title, description, questions_json, is_open, updated_by_discord_id, updated_at) VALUES (?, ?, ?, '', '[]', 0, ?, ?)",
    args: [formId, agencyId, title, discordId, timestamp]
  });
  await audit(db, discordId, "application_form.created", "agency_application_form", formId, { agencyId, title });
    return response({ ok: true, form: { id: formId, agency_id: agencyId, title, description: "", questions: [], is_open: 0, review_guild_id: null, review_channel_id: null, panel_guild_id: null, panel_channel_id: null, updated_at: timestamp } }, 201);
}
async function applicationTemplate(request: Request, db: Db, env: GovernmentEnv, discordId: string, agencyId: string, formId: string): Promise<Response> {
  const formResult = await db.execute({ sql: "SELECT * FROM agency_application_templates WHERE id = ? AND agency_id = ?", args: [formId, agencyId] });
  if (!formResult.rows.length) return response({ ok: false, error: "Application form not found." }, 404);
  const current = formResult.rows[0] as Record<string, unknown>;
  if (request.method === "GET") {
    const canManage = await ensureAgencyAccess(db, env, discordId, agencyId, "applications.manage");
    if (Number(current.is_open) !== 1 && !canManage) return response({ ok: false, error: "This application is closed." }, 404);
    return response({ ok: true, form: applicationFormResponse(current,true,canManage), canManage });
  }
  if (!(await ensureAgencyAccess(db, env, discordId, agencyId, "applications.manage"))) return response({ ok: false, error: "You do not have permission to configure applications." }, 403);
  if (request.method === "DELETE") {
    const submissions = await db.execute({ sql: "SELECT id FROM agency_applications WHERE form_id = ? LIMIT 1", args: [formId] });
    if (submissions.rows.length) return response({ ok: false, error: "This application has submissions. Close it to preserve the review history." }, 409);
    await db.execute({ sql: "DELETE FROM agency_application_templates WHERE id = ? AND agency_id = ?", args: [formId, agencyId] });
    await audit(db, discordId, "application_form.deleted", "agency_application_form", formId, { agencyId, title: current.title });
    return response({ ok: true, id: formId, deleted: true });
  }
  if (request.method !== "PUT") return response({ ok: false, error: "Method not allowed." }, 405);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid application form." }, 400);
  const title = String(body.title ?? current.title).trim().slice(0, 100);
  const description = String(body.description ?? current.description ?? "").trim().slice(0, 1000);
  let currentQuestions: unknown = [];
  try { currentQuestions = JSON.parse(String(current.questions_json ?? "[]")); } catch {}
  const questions = parseAgencyApplicationQuestions(body.questions ?? currentQuestions);
  if (!questions || questions.length > 20 || (body.isOpen === true && !questions.length)) return response({ ok: false, error: "An open application needs between 1 and 20 questions." }, 400);
  if (questions.some(question => !question.label || (["choice","role_select"].includes(question.type) && question.options.length === 0))) return response({ ok: false, error: "Every question needs text, and choice questions need at least one option." }, 400);
  if (title.length < 2) return response({ ok: false, error: "Application name must be at least two characters." }, 400);
  const discordGuildId = String(body.discordGuildId ?? body.reviewGuildId ?? current.review_guild_id ?? current.panel_guild_id ?? "").trim();
  const reviewChannelId = String(body.reviewChannelId ?? current.review_channel_id ?? "").trim();
  const acceptedChannelId=String(body.acceptedChannelId??current.accepted_channel_id??"").trim();
  const deniedChannelId=String(body.deniedChannelId??current.denied_channel_id??"").trim();
  const panelChannelId = String(body.panelChannelId ?? current.panel_channel_id ?? "").trim();
  const roleSettings=[
    ["managerRoles","manager_roles_json"], ["pendingRoles","pending_roles_json"], ["acceptedRoles","accepted_roles_json"],
    ["deniedRoles","denied_roles_json"], ["acceptedRemovalRoles","accepted_removal_roles_json"],
    ["deniedRemovalRoles","denied_removal_roles_json"], ["removeRolesOnSubmit","remove_roles_on_submit_json"],
    ["restrictedRoles","restricted_roles_json"], ["requiredRoles","required_roles_json"], ["pingRoles","ping_roles_json"]
  ] as const;
  const parsedRoleSettings:Record<string,string[]>={};
  for(const [input,column] of roleSettings){
    const selected=body[input]===undefined?storedRoleIds(current[column]):parseRoleIds(body[input]);
    if(!selected)return response({ok:false,error:"Choose up to 25 valid Discord roles for each application setting."},400);
    parsedRoleSettings[column]=selected;
  }
  const questionRoleIds=[...new Set(questions.filter(question=>question.type==="role_select").flatMap(question=>question.options))];
  if(questionRoleIds.some(roleId=>!/^[0-9]{17,20}$/.test(roleId)))return response({ok:false,error:"Role selection questions must use roles from the selected Discord server."},400);
  const hasSelectedRoles=Object.values(parsedRoleSettings).some(value=>value.length>0)||questionRoleIds.length>0;
  const restrictedRolesMatch=String(body.restrictedRolesMatch??current.restricted_roles_match??"all");
  const requiredRolesMatch=String(body.requiredRolesMatch??current.required_roles_match??"all");
  if(!["all","any"].includes(restrictedRolesMatch)||!["all","any"].includes(requiredRolesMatch))return response({ok:false,error:"Choose whether each role rule matches all roles or any role."},400);
  if ((reviewChannelId || acceptedChannelId || deniedChannelId || panelChannelId || hasSelectedRoles) && !discordGuildId) return response({ ok: false, error: "Choose a Discord server before selecting application channels or roles." }, 400);
  if (discordGuildId && (reviewChannelId || acceptedChannelId || deniedChannelId || panelChannelId || hasSelectedRoles)) {
    const setup = await db.execute({ sql: "SELECT setup_status FROM discord_guild_setups WHERE guild_id = ?", args: [discordGuildId] });
    if (!setup.rows.length || String(setup.rows[0].setup_status) !== "active") return response({ ok: false, error: "Choose a confirmed Discord server for this application's channels." }, 409);
    if (!env.DISCORD_BOT_TOKEN) return response({ ok: false, error: "Discord bot is not configured." }, 503);
    let options: { roles: Array<{id:string;name:string;position:number}>; channels: Array<{id:string;name:string}> };
    try { options = await discordOptions(env, discordGuildId); } catch (error) { return response({ ok: false, error: error instanceof Error ? error.message : "Could not load Discord channels." }, 502); }
    if (reviewChannelId && !options.channels.some(channel => channel.id === reviewChannelId)) return response({ ok: false, error: "Choose a review text channel from the selected Discord server." }, 400);
    if (acceptedChannelId && !options.channels.some(channel => channel.id === acceptedChannelId)) return response({ ok: false, error: "Choose an accepted submissions channel from the selected Discord server." }, 400);
    if (deniedChannelId && !options.channels.some(channel => channel.id === deniedChannelId)) return response({ ok: false, error: "Choose a denied submissions channel from the selected Discord server." }, 400);
    if (panelChannelId && !options.channels.some(channel => channel.id === panelChannelId)) return response({ ok: false, error: "Choose a panel text channel from the selected Discord server." }, 400);
    const availableRoles=new Set(options.roles.map(role=>role.id));
    if(Object.values(parsedRoleSettings).some(roleIds=>roleIds.some(roleId=>!availableRoles.has(roleId))))return response({ok:false,error:"One or more selected roles are no longer available in the selected Discord server."},400);
    if(questionRoleIds.some(roleId=>!availableRoles.has(roleId)))return response({ok:false,error:"One or more question roles are no longer available in the selected Discord server."},400);
  }
  if (body.isOpen === true && !reviewChannelId) {
    const fallback = await db.execute({ sql: "SELECT c.guild_id,c.channel_id FROM agency_discord_channels c JOIN discord_guild_setups gs ON gs.guild_id = c.guild_id AND gs.setup_status = 'active' WHERE c.agency_id = ? AND c.event_type = 'application' LIMIT 1", args: [agencyId] });
    if (!fallback.rows.length) return response({ ok: false, error: "Choose a review channel for this application before opening it." }, 409);
    if(discordGuildId&&String(fallback.rows[0].guild_id)!==discordGuildId)return response({ok:false,error:"This application's review channel must be in the same Discord server as its panel."},409);
  }
  const cooldownDays=body.cooldownDays===undefined?Number(current.cooldown_days)||0:Number(body.cooldownDays);
  if(!Number.isInteger(cooldownDays)||cooldownDays<0||cooldownDays>365)return response({ok:false,error:"Cooldown must be a whole number between 0 and 365 days."},400);
  const joinDepartmentOnAccept=body.joinDepartmentOnAccept===undefined?Number(current.join_department_on_accept)===1:body.joinDepartmentOnAccept===true;
  const reviewGuildId=reviewChannelId||acceptedChannelId||deniedChannelId||panelChannelId||hasSelectedRoles?discordGuildId:null;
  const timestamp = now();
  await db.execute({
    sql: `UPDATE agency_application_templates SET title=?,description=?,questions_json=?,is_open=?,review_guild_id=?,review_channel_id=?,accepted_channel_id=?,denied_channel_id=?,panel_guild_id=?,panel_channel_id=?,
      manager_roles_json=?,pending_roles_json=?,accepted_roles_json=?,denied_roles_json=?,accepted_removal_roles_json=?,denied_removal_roles_json=?,remove_roles_on_submit_json=?,restricted_roles_json=?,required_roles_json=?,ping_roles_json=?,restricted_roles_match=?,required_roles_match=?,join_department_on_accept=?,cooldown_days=?,updated_by_discord_id=?,updated_at=? WHERE id=? AND agency_id=?`,
    args: [title, description, JSON.stringify(questions), body.isOpen === true ? 1 : 0, reviewGuildId, reviewChannelId || null,acceptedChannelId||null,deniedChannelId||null,
      panelChannelId ? discordGuildId : null, panelChannelId || null, JSON.stringify(parsedRoleSettings.manager_roles_json), JSON.stringify(parsedRoleSettings.pending_roles_json),
      JSON.stringify(parsedRoleSettings.accepted_roles_json), JSON.stringify(parsedRoleSettings.denied_roles_json), JSON.stringify(parsedRoleSettings.accepted_removal_roles_json),
      JSON.stringify(parsedRoleSettings.denied_removal_roles_json), JSON.stringify(parsedRoleSettings.remove_roles_on_submit_json),JSON.stringify(parsedRoleSettings.restricted_roles_json),JSON.stringify(parsedRoleSettings.required_roles_json),JSON.stringify(parsedRoleSettings.ping_roles_json),restrictedRolesMatch,requiredRolesMatch,joinDepartmentOnAccept?1:0,cooldownDays,discordId,timestamp,formId,agencyId]
  });
  await audit(db, discordId, "application_form.updated", "agency_application_form", formId, { agencyId, isOpen: body.isOpen === true, questionCount: questions.length, reviewChannelId: reviewChannelId || null, panelChannelId: panelChannelId || null });
  return response({ ok: true, form: { id: formId, agency_id: agencyId, title, description, questions, is_open: body.isOpen === true ? 1 : 0, review_guild_id: reviewGuildId, review_channel_id: reviewChannelId || null,accepted_channel_id:acceptedChannelId||null,denied_channel_id:deniedChannelId||null, panel_guild_id: panelChannelId ? discordGuildId : null, panel_channel_id: panelChannelId || null,manager_roles:parsedRoleSettings.manager_roles_json,pending_roles:parsedRoleSettings.pending_roles_json,accepted_roles:parsedRoleSettings.accepted_roles_json,denied_roles:parsedRoleSettings.denied_roles_json,accepted_removal_roles:parsedRoleSettings.accepted_removal_roles_json,denied_removal_roles:parsedRoleSettings.denied_removal_roles_json,remove_roles_on_submit:parsedRoleSettings.remove_roles_on_submit_json,restricted_roles:parsedRoleSettings.restricted_roles_json,required_roles:parsedRoleSettings.required_roles_json,ping_roles:parsedRoleSettings.ping_roles_json,restricted_roles_match:restrictedRolesMatch,required_roles_match:requiredRolesMatch,join_department_on_accept:joinDepartmentOnAccept?1:0,cooldown_days:cooldownDays,updated_at:timestamp } });
}
async function applicationForm(request: Request, db: Db, env: GovernmentEnv, discordId: string | null, agencyId: string): Promise<Response> {
  if (!discordId) return response({ ok: false, error: "Sign in to view this department's application." }, 401);
  if (request.method === "GET") {
    const canManage = await ensureAgencyAccess(db, env, discordId, agencyId, "applications.manage");
    const result = await db.execute({ sql: "SELECT * FROM agency_application_templates WHERE agency_id = ? AND (is_open = 1 OR ?) ORDER BY updated_at DESC LIMIT 1", args: [agencyId, canManage ? 1 : 0] });
    return response({ ok: true, form: result.rows[0] ? applicationFormResponse(result.rows[0] as Record<string, unknown>) : null, canManage });
  }
  if (request.method === "PUT") {
    const body = await readJson(request);
    if (!body) return response({ ok: false, error: "Invalid application form." }, 400);
    const existing = await db.execute({ sql: "SELECT id FROM agency_application_templates WHERE agency_id = ? ORDER BY updated_at DESC LIMIT 1", args: [agencyId] });
    if (existing.rows.length) return applicationTemplate(new Request(request.url, { method: "PUT", headers: request.headers, body: JSON.stringify(body) }), db, env, discordId, agencyId, String(existing.rows[0].id));
    const created = await applicationForms(new Request(request.url, { method: "POST", headers: request.headers, body: JSON.stringify({ title: body.title }) }), db, env, discordId, agencyId);
    if (!created.ok) return created;
    const data = await created.json() as { form?: { id?: string } };
    if (!data.form?.id) return response({ ok: false, error: "Could not create the application form." }, 500);
    return applicationTemplate(new Request(request.url, { method: "PUT", headers: request.headers, body: JSON.stringify(body) }), db, env, discordId, agencyId, String(data.form.id));
  }
  return response({ ok: false, error: "Method not allowed." }, 405);
}

async function submitApplication(request: Request, db: Db, env: GovernmentEnv, discordId: string, agencyId: string): Promise<Response> {
  if (!(await verified(db, discordId))) return response({ ok: false, error: "Verify your Roblox account before applying." }, 403);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid application." }, 400);
  const agency = await db.execute({ sql: "SELECT name, agency_status FROM agencies WHERE id = ?", args: [agencyId] });
  if (!agency.rows.length || String(agency.rows[0].agency_status) !== "active") return response({ ok: false, error: "This department is not accepting applications." }, 404);
  const requestedFormId = String(body.formId ?? "").trim();
  const formResult = await db.execute({
    sql: `SELECT id, title, questions_json, is_open, review_guild_id, review_channel_id, pending_roles_json, remove_roles_on_submit_json, restricted_roles_json, required_roles_json, ping_roles_json, restricted_roles_match, required_roles_match, cooldown_days FROM agency_application_templates
      WHERE agency_id = ? AND is_open = 1 ${requestedFormId ? "AND id = ?" : ""} ORDER BY updated_at DESC LIMIT 1`,
    args: requestedFormId ? [agencyId, requestedFormId] : [agencyId]
  });
  if (!formResult.rows.length) return response({ ok: false, error: requestedFormId ? "This application is closed or no longer available." : "Applications are currently closed for this agency." }, 409);
  const form = formResult.rows[0];
  const formId = String(form.id);
  const eligibilityError=await checkApplicationRoleEligibility(env,form as Record<string,unknown>,discordId);
  if(eligibilityError)return response({ok:false,error:eligibilityError},403);
  const questions = JSON.parse(String(formResult.rows[0].questions_json)) as Array<{
    id: string; label: string; required: boolean; type?: string; options?: string[];
  }>;
  const submittedAnswers = asObject(body.answers);
  const answers: Record<string, string> = {};
  for (const question of questions) {
    const raw = submittedAnswers[question.id];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (question.required && !value) {
      return response({ ok: false, error: `Please answer: ${question.label}` }, 400);
    }
    if (value.length > 2000) return response({ ok: false, error: `Your answer to "${question.label}" is too long.` }, 400);
    if (question.type === "choice" && value && !(question.options ?? []).includes(value)) {
      return response({ ok: false, error: `Choose a valid option for "${question.label}".` }, 400);
    }
    if (question.type === "role_select" && value) {
      const selectedRole=value.match(/^<@&(\d{17,20})>$/)?.[1];
      if(!selectedRole||!(question.options??[]).includes(selectedRole))return response({ok:false,error:`Choose a valid role for "${question.label}".`},400);
    }
    if (question.type === "yes_no" && value && !["Yes", "No"].includes(value)) {
      return response({ ok: false, error: `Choose Yes or No for "${question.label}".` }, 400);
    }
    answers[question.id] = value;
  }
  if (JSON.stringify(answers).length > 16000) return response({ ok: false, error: "Application answers are too large." }, 413);
  const existingApplication = await db.execute({
    sql: "SELECT id FROM agency_applications WHERE agency_id = ? AND form_id = ? AND applicant_discord_id = ? AND application_status IN ('submitted', 'under_review') LIMIT 1",
    args: [agencyId, formId, discordId]
  });
  if (existingApplication.rows.length) return response({ ok: false, error: "You already have an application awaiting review for this form." }, 409);
  const cooldownDays=Number(form.cooldown_days)||0;
  if(cooldownDays>0){
    const latest=await db.execute({sql:"SELECT updated_at FROM agency_applications WHERE agency_id=? AND form_id=? AND applicant_discord_id=? AND application_status IN ('accepted','rejected') ORDER BY updated_at DESC LIMIT 1",args:[agencyId,formId,discordId]});
    const lastReview=latest.rows[0]?.updated_at?Date.parse(String(latest.rows[0].updated_at)):NaN;
    if(Number.isFinite(lastReview)&&lastReview>Date.now()-cooldownDays*86400000)return response({ok:false,error:"You can apply to this form again after the "+cooldownDays+" day cooldown."},409);
  }
  const account = await db.execute({ sql: "SELECT roblox_username FROM verified_accounts WHERE discord_id = ?", args: [discordId] });
  const applicationId = id();
  await db.execute({
    sql: "INSERT INTO agency_applications (id, agency_id, form_id, applicant_discord_id, applicant_roblox_username, answers_json, application_status, submitted_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'submitted', ?, ?)",
    args: [applicationId, agencyId, formId, discordId, String(account.rows[0]?.roblox_username ?? ""), JSON.stringify(answers), now(), now()]
  });
  const roleSyncRequested=storedRoleIds(form.pending_roles_json).length+storedRoleIds(form.remove_roles_on_submit_json).length>0;
  const discordRolesSynced=roleSyncRequested?await updateDiscordMemberRoles(env,String(form.review_guild_id??""),discordId,storedRoleIds(form.pending_roles_json),storedRoleIds(form.remove_roles_on_submit_json)):undefined;
  const fields: Array<{name:string;value:string;inline?:boolean}> = [{ name: "Applicant", value: String(account.rows[0]?.roblox_username ?? "Verified player") + " (<@" + discordId + ">)" }, { name: "Application", value: applicationId }];
  for (const question of questions.slice(0, 20)) fields.push({ name: question.label, value: (answers[question.id] || "No response").slice(0, 1024) });
  let discordLogged = false;
  if (form.review_channel_id) {
    const setup = await db.execute({ sql: "SELECT setup_status FROM discord_guild_setups WHERE guild_id = ?", args: [String(form.review_guild_id ?? "")] });
    if (String(setup.rows[0]?.setup_status ?? "") === "active") discordLogged = await postDiscordFields(env, String(form.review_channel_id), "New application · " + String(agency.rows[0].name) + " · " + String(form.title), fields, 0x4d9de0,storedRoleIds(form.ping_roles_json));
  } else {
    discordLogged = await logAgencyDiscordEvent(db, env, agencyId, "application", "New application · " + String(agency.rows[0].name) + " · " + String(form.title), fields, 0x4d9de0);
  }
  if(!discordLogged)await audit(db, discordId, "application.submitted", "application", applicationId, { agencyId });
  return response({ ok: true, applicationId, formId, formTitle: form.title, discordLogged, ...(discordRolesSynced===undefined?{}:{discordRolesSynced}), message: "Application submitted." }, 201);
}

async function withdrawApplication(db: Db, env: GovernmentEnv, discordId: string, applicationId: string): Promise<Response> {
  const result = await db.execute({
    sql: "SELECT agency_id, applicant_discord_id, application_status FROM agency_applications WHERE id = ?",
    args: [applicationId]
  });
  if (!result.rows.length) return response({ ok: false, error: "Application not found." }, 404);
  if (String(result.rows[0].applicant_discord_id) !== discordId) return response({ ok: false, error: "You can only withdraw your own application." }, 403);
  if (!["submitted", "under_review"].includes(String(result.rows[0].application_status))) {
    return response({ ok: false, error: "Only applications awaiting review can be withdrawn." }, 409);
  }
  await db.execute({
    sql: "UPDATE agency_applications SET application_status = 'withdrawn', updated_at = ? WHERE id = ?",
    args: [now(), applicationId]
  });
  const discordLogged = await logAgencyDiscordEvent(db, env, String(result.rows[0].agency_id??""), "application", "Application withdrawn", [
    { name: "Applicant", value: "<@" + discordId + ">" }, { name: "Application", value: applicationId }
  ], 0xe5b46d);
  if(!discordLogged)await audit(db, discordId, "application.withdrawn", "application", applicationId);
  return response({ ok: true, id: applicationId, status: "withdrawn", discordLogged });
}

async function listMyApplications(db: Db, discordId: string): Promise<Response> {
  const result = await db.execute({
    sql: `SELECT app.id, app.agency_id, a.name AS agency_name, f.title AS form_title, app.application_status,
      app.review_note, app.submitted_at, app.updated_at
      FROM agency_applications app JOIN agencies a ON a.id = app.agency_id
      LEFT JOIN agency_application_templates f ON f.id = app.form_id
      WHERE app.applicant_discord_id = ? ORDER BY app.submitted_at DESC LIMIT 100`,
    args: [discordId]
  });
  return response({ ok: true, applications: result.rows });
}

async function listApplications(request: Request, db: Db, env: GovernmentEnv, discordId: string): Promise<Response> {
  const agencyId = new URL(request.url).searchParams.get("agencyId") ?? "";
  if (!agencyId) return response({ ok: false, error: "agencyId is required." }, 400);
  const allowed = await ensureAgencyAccess(db, env, discordId, agencyId, "applications.review");
  const result = await db.execute({
    sql: `SELECT app.id, app.agency_id, app.form_id, f.title AS form_title, f.questions_json, f.review_guild_id, f.manager_roles_json,
      app.applicant_discord_id, app.applicant_roblox_username, app.application_status,
      app.reviewer_discord_id, app.review_note, app.answers_json, app.submitted_at, app.updated_at
      FROM agency_applications app LEFT JOIN agency_application_templates f ON f.id = app.form_id
      WHERE app.agency_id = ? ORDER BY app.submitted_at DESC LIMIT 200`,
    args: [agencyId]
  });
  const applications=[] as Array<Record<string,unknown>>;
  let canReviewAtLeastOneForm=allowed;
  const reviewableFormIds=new Set<string>();
  if(!allowed){
    const formIds=await db.execute({sql:"SELECT id FROM agency_application_templates WHERE agency_id=?",args:[agencyId]});
    for(const form of formIds.rows)if(await hasApplicationFormReviewAccess(db,env,discordId,agencyId,String(form.id)))reviewableFormIds.add(String(form.id));
    canReviewAtLeastOneForm=reviewableFormIds.size>0;
  }
  for(const raw of result.rows){
    const row=raw as Record<string,unknown>;
    if(allowed||reviewableFormIds.has(String(row.form_id??""))){const {review_guild_id:_guild,manager_roles_json:_roles,...application}=row;applications.push(application);}
  }
  if(!canReviewAtLeastOneForm)return response({ ok: false, error: "You do not have permission to review applications." }, 403);
  return response({ ok: true, applications });
}

async function reviewApplication(request: Request, db: Db, env: GovernmentEnv, discordId: string, applicationId: string): Promise<Response> {
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid application review." }, 400);
  const lookup = await db.execute({
    sql: "SELECT agency_id, form_id, applicant_discord_id, applicant_roblox_username, application_status FROM agency_applications WHERE id = ?",
    args: [applicationId]
  });
  if (!lookup.rows.length) return response({ ok: false, error: "Application not found." }, 404);
  const agencyId = String(lookup.rows[0].agency_id);
  if (String(lookup.rows[0].applicant_discord_id) === discordId) return response({ ok: false, error: "Applicants cannot review their own applications." }, 403);
  if (!(await hasApplicationFormReviewAccess(db, env, discordId, agencyId, String(lookup.rows[0].form_id??"")))) return response({ ok: false, error: "You do not have permission to review this application." }, 403);
  if (!["submitted", "under_review"].includes(String(lookup.rows[0].application_status))) return response({ ok: false, error: "This application has already received a final decision." }, 409);
  const status = String(body.status ?? "");
  if (!["under_review", "accepted", "rejected"].includes(status)) return response({ ok: false, error: "Invalid application status." }, 400);
  const note = String(body.note ?? "").trim().slice(0, 2000);
  await db.execute({
    sql: "UPDATE agency_applications SET application_status = ?, reviewer_discord_id = ?, review_note = ?, updated_at = ? WHERE id = ?",
    args: [status, discordId, note, now(), applicationId]
  });
  const formRoute = await db.execute({ sql: "SELECT * FROM agency_application_templates WHERE id = ?", args: [String(lookup.rows[0].form_id ?? "")] });
  let joinedDepartment=false,joinDepartmentRequested=false,discordRolesSynced: boolean|undefined;
  if(status==="accepted"||status==="rejected"){
    const form=formRoute.rows[0];
    if(form){
      joinDepartmentRequested=status==="accepted"&&Number(form.join_department_on_accept)===1;
      const add=status==="accepted"?storedRoleIds(form.accepted_roles_json):storedRoleIds(form.denied_roles_json);
      const remove=[...storedRoleIds(form.pending_roles_json),...storedRoleIds(status==="accepted"?form.accepted_removal_roles_json:form.denied_removal_roles_json),...storedRoleIds(form.remove_roles_on_submit_json)];
      if(add.length||remove.length)discordRolesSynced=await updateDiscordMemberRoles(env,String(form.review_guild_id??""),String(lookup.rows[0].applicant_discord_id),add,remove);
      if(joinDepartmentRequested)joinedDepartment=await joinAgencyAfterApplication(db,agencyId,String(lookup.rows[0].applicant_discord_id));
    }
  }
  const reviewFields = [
    { name: "Applicant", value: String(lookup.rows[0].applicant_roblox_username || lookup.rows[0].applicant_discord_id) },
    { name: "Decision", value: status.replaceAll("_", " "), inline: true },
    { name: "Reviewed by", value: "<@" + discordId + ">", inline: true },
    { name: "Note", value: note || "No note provided" }
  ];
  let discordLogged = false;
  const outcomeChannelId=status==="accepted"?String(formRoute.rows[0]?.accepted_channel_id??""):status==="rejected"?String(formRoute.rows[0]?.denied_channel_id??""):"";
  const notificationChannelId=outcomeChannelId||String(formRoute.rows[0]?.review_channel_id??"");
  if (notificationChannelId) {
    const setup = await db.execute({ sql: "SELECT setup_status FROM discord_guild_setups WHERE guild_id = ?", args: [String(formRoute.rows[0].review_guild_id ?? "")] });
    if (String(setup.rows[0]?.setup_status ?? "") === "active") discordLogged = await postDiscordFields(env, notificationChannelId, "Application " + status.replaceAll("_", " "), reviewFields, status === "accepted" ? 0x43b581 : status === "rejected" ? 0xe0565b : 0xe5b46d);
  } else {
    discordLogged = await logAgencyDiscordEvent(db, env, agencyId, "application", "Application " + status.replaceAll("_", " "), reviewFields, status === "accepted" ? 0x43b581 : status === "rejected" ? 0xe0565b : 0xe5b46d);
  }
  if(!discordLogged)await audit(db, discordId, "application.reviewed", "application", applicationId, { agencyId, status });
  return response({ ok: true, id: applicationId, status, discordLogged,joinedDepartment,joinDepartmentRequested,...(discordRolesSynced===undefined?{}:{discordRolesSynced}) });
}

async function listPersonnel(request: Request, db: Db, env: GovernmentEnv, discordId: string, agencyId: string): Promise<Response> {
  const target = new URL(request.url).searchParams.get("targetDiscordId");
  const own = target === discordId;
  const allowed = await ensureAgencyAccess(db, env, discordId, agencyId, own ? "personnel.read_self" : "personnel.read");
  if (!allowed) return response({ ok: false, error: "You do not have permission to view these personnel records." }, 403);
  const result = await db.execute({
    sql: `SELECT p.id,p.agency_id,p.target_discord_id,p.action_type,COALESCE(l.label,p.action_type) AS action_label,p.previous_rank,p.new_rank,p.reason,
      p.evidence_json,p.created_by_discord_id,p.created_at,p.appeal_status,p.appeal_note,p.appealed_at,
      p.appeal_reviewed_by,p.appeal_review_note,p.appeal_reviewed_at
      FROM agency_personnel_actions p LEFT JOIN agency_personnel_action_labels l ON l.action_id=p.id WHERE p.agency_id = ? ${target ? "AND target_discord_id = ?" : ""}
      ORDER BY created_at DESC LIMIT 200`,
    args: target ? [agencyId, target] : [agencyId]
  });
  return response({ ok: true, records: result.rows });
}

async function appealPersonnelAction(request: Request, db: Db, env: GovernmentEnv, discordId: string, recordId: string): Promise<Response> {
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Appeal details are required." }, 400);
  const note = String(body.note ?? "").trim();
  if (!note || note.length > 2000) return response({ ok: false, error: "Appeal must be between 1 and 2000 characters." }, 400);
  const lookup = await db.execute({
    sql: "SELECT agency_id, target_discord_id, appeal_status FROM agency_personnel_actions WHERE id = ?",
    args: [recordId]
  });
  if (!lookup.rows.length) return response({ ok: false, error: "Personnel record not found." }, 404);
  if (String(lookup.rows[0].target_discord_id) !== discordId) return response({ ok: false, error: "Only the official named in this record may appeal it." }, 403);
  if (String(lookup.rows[0].appeal_status) !== "not_appealed") return response({ ok: false, error: "This record already has an appeal decision or pending appeal." }, 409);
  await db.execute({
    sql: "UPDATE agency_personnel_actions SET appeal_status = 'pending', appeal_note = ?, appealed_at = ? WHERE id = ?",
    args: [note, now(), recordId]
  });
  const agencyId = String(lookup.rows[0].agency_id);
  const discordLogged = await logAgencyDiscordEvent(db, env, agencyId, "appeal", "Personnel appeal submitted", [{ name: "Official", value: "<@" + discordId + ">" }, { name: "Record", value: recordId }, { name: "Appeal", value: note }], 0xe5b46d);
  if(!discordLogged)await audit(db, discordId, "personnel.appeal.submitted", "personnel_action", recordId);
  return response({ ok: true, id: recordId, appealStatus: "pending", discordLogged }, 201);
}

async function reviewPersonnelAppeal(request: Request, db: Db, env: GovernmentEnv, discordId: string, recordId: string): Promise<Response> {
  const lookup = await db.execute({
    sql: "SELECT agency_id, appeal_status, target_discord_id, created_by_discord_id, action_type FROM agency_personnel_actions WHERE id = ?",
    args: [recordId]
  });
  if (!lookup.rows.length) return response({ ok: false, error: "Personnel record not found." }, 404);
  const agencyId = String(lookup.rows[0].agency_id);
  if (String(lookup.rows[0].target_discord_id) === discordId || String(lookup.rows[0].created_by_discord_id) === discordId) {
    return response({ ok: false, error: "The subject and original record creator cannot review this appeal." }, 403);
  }
  if (!(await ensureAgencyAccess(db, env, discordId, agencyId, "personnel.appeals.review"))) {
    return response({ ok: false, error: "You do not have permission to review personnel appeals." }, 403);
  }
  if (String(lookup.rows[0].appeal_status) !== "pending") return response({ ok: false, error: "There is no pending appeal for this record." }, 409);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid appeal decision." }, 400);
  const decision = String(body.decision ?? "");
  if (!["upheld", "overturned"].includes(decision)) return response({ ok: false, error: "Appeal decision must be upheld or overturned." }, 400);
  const timestamp = now();
  const note = String(body.note ?? "").trim().slice(0, 2000);
  await db.execute({
    sql: "UPDATE agency_personnel_actions SET appeal_status = ?, appeal_reviewed_by = ?, appeal_review_note = ?, appeal_reviewed_at = ? WHERE id = ?",
    args: [decision, discordId, note, timestamp, recordId]
  });
  if (decision === "overturned" && String(lookup.rows[0].action_type) === "termination") {
    await db.execute({
      sql: "UPDATE agency_memberships SET membership_status = 'active', updated_at = ? WHERE agency_id = ? AND user_id = ?",
      args: [timestamp, agencyId, "discord:" + String(lookup.rows[0].target_discord_id)]
    });
  }
  const discordLogged = await logAgencyDiscordEvent(db, env, agencyId, "appeal", "Personnel appeal " + decision, [{ name: "Official", value: "<@" + String(lookup.rows[0].target_discord_id) + ">" }, { name: "Reviewed by", value: "<@" + discordId + ">" }, { name: "Record", value: recordId }, { name: "Decision", value: decision }, { name: "Note", value: note || "No review note provided" }], decision === "overturned" ? 0x43b581 : 0xe0565b);
  if(!discordLogged)await audit(db, discordId, "personnel.appeal.reviewed", "personnel_action", recordId, { decision });
  return response({ ok: true, id: recordId, appealStatus: decision, discordLogged });
}

async function createPersonnelAction(request: Request, db: Db, env: GovernmentEnv, discordId: string, agencyId: string): Promise<Response> {
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid personnel record." }, 400);
  const target = String(body.targetDiscordId ?? "");
  const actionType = String(body.actionType ?? "");
  const reason = String(body.reason ?? "").trim();
  if (!/^\d{17,20}$/.test(target) || !["promotion","demotion","infraction","strike","suspension","commendation","termination","resignation","leave_of_absence","transfer","note"].includes(actionType) || !reason || reason.length > 2000) {
    return response({ ok: false, error: "A valid target, action type and reason are required." }, 400);
  }
  let transferTargetAgencyId = "";
  let transferSourceName = "";
  let transferTargetName = "";
  if (actionType === "transfer") {
    transferTargetAgencyId = String(body.transferTargetAgencyId ?? "").trim();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(transferTargetAgencyId) || transferTargetAgencyId === agencyId) {
      return response({ ok: false, error: "Choose a different destination department for this transfer." }, 400);
    }
    const [sourceAgency, targetAgency] = await Promise.all([
      db.execute({ sql: "SELECT name FROM agencies WHERE id = ?", args: [agencyId] }),
      db.execute({ sql: "SELECT name, agency_status FROM agencies WHERE id = ?", args: [transferTargetAgencyId] })
    ]);
    if (!sourceAgency.rows.length || !targetAgency.rows.length || String(targetAgency.rows[0].agency_status) === "archived") {
      return response({ ok: false, error: "The transfer destination must be an active department." }, 400);
    }
    transferSourceName = String(sourceAgency.rows[0].name);
    transferTargetName = String(targetAgency.rows[0].name);
  }
  const actionPermission = "personnel." + (actionType === "termination" ? "terminate" : actionType);
  if (!(await ensureAgencyAccess(db, env, discordId, agencyId, actionPermission)) && !(await ensureAgencyAccess(db, env, discordId, agencyId, "personnel.write"))) return response({ ok: false, error: "You do not have permission to create this personnel action." }, 403);
  if (!(await verified(db, target))) return response({ ok: false, error: "The target must have a verified Roblox account." }, 400);
  const member = await db.execute({
    sql: `SELECT am.id, am.agency_role_id, ar.name AS role_name
      FROM agency_memberships am LEFT JOIN agency_roles ar ON ar.id = am.agency_role_id
      WHERE am.agency_id = ? AND am.user_id = ? AND am.membership_status = 'active'`,
    args: [agencyId, "discord:" + target]
  });
  if (!member.rows.length && !["termination","resignation"].includes(actionType)) return response({ ok: false, error: "The target must be an active member of this agency." }, 400);

  const newRankRoleId = String(body.newRankRoleId ?? "").trim();
  if (newRankRoleId && !["promotion", "demotion"].includes(actionType)) {
    return response({ ok: false, error: "A roster role can only be assigned as part of a promotion or demotion." }, 400);
  }
  let previousRank = String(body.previousRank ?? "").slice(0, 80);
  let newRank = String(body.newRank ?? "").slice(0, 80);
  if (newRankRoleId) {
    if (!member.rows.length) return response({ ok: false, error: "The target must be an active agency member before changing their rank." }, 400);
    const role = await db.execute({
      sql: "SELECT id, name FROM agency_roles WHERE id = ? AND agency_id = ?",
      args: [newRankRoleId, agencyId]
    });
    if (!role.rows.length) return response({ ok: false, error: "The selected rank does not belong to this agency." }, 400);
    previousRank = String(member.rows[0].role_name ?? previousRank).slice(0, 80);
    newRank = String(role.rows[0].name).slice(0, 80);
  }

  const storageType = actionType === "strike" || actionType === "suspension" ? "infraction" : actionType === "resignation" ? "termination" : actionType === "leave_of_absence" || actionType === "transfer" ? "note" : actionType;
  const displayNames: Record<string,string> = { leave_of_absence:"Leave of Absence", resignation:"Resignation", strike:"Strike", suspension:"Suspension", infraction:"Infraction", transfer:"Transfer", promotion:"Promotion", demotion:"Demotion", commendation:"Commendation", termination:"Termination", note:"Note" };
  const evidence = parseJsonArray(body.evidence, 10) ?? [];
  const recordId = id();
  await db.execute({
    sql: `INSERT INTO agency_personnel_actions
      (id, agency_id, target_discord_id, action_type, previous_rank, new_rank, reason, evidence_json, created_by_discord_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [recordId, agencyId, target, storageType, previousRank, newRank, reason, "[]", discordId, now()]
  });
  await db.execute({ sql: "INSERT INTO agency_personnel_action_labels (action_id,label) VALUES (?,?)", args: [recordId, displayNames[actionType]] });
  if (newRankRoleId) {
    await db.execute({
      sql: "UPDATE agency_memberships SET agency_role_id = ?, updated_at = ? WHERE id = ?",
      args: [newRankRoleId, now(), member.rows[0].id]
    });
  }
  if (actionType === "termination" || actionType === "resignation") {
    await db.execute({
      sql: "UPDATE agency_memberships SET membership_status = 'removed', updated_at = ? WHERE agency_id = ? AND user_id = ?",
      args: [now(), agencyId, "discord:" + target]
    });
  }
  const eventFields:Array<{name:string;value:string;inline?:boolean}>=[{ name: "Member", value: "<@" + target + ">" }, { name: "Recorded by", value: "<@" + discordId + ">" }, { name: "Reason", value: reason }, { name: "Rank", value: (previousRank || "—") + " → " + (newRank || "—") }];
  if(actionType==="transfer")eventFields.push({name:"From department",value:transferSourceName},{name:"To department",value:transferTargetName});
  for(let index=0;index<evidence.length;index++)eventFields.push({name:"Evidence "+(index+1),value:String(evidence[index]??"")||"-"});
  const sourceLogged = await logAgencyDiscordEvent(db, env, agencyId, actionType, actionType==="transfer"?"Transfer sent to "+transferTargetName:displayNames[actionType] + " recorded", eventFields, ["promotion","commendation"].includes(actionType) ? 0x43b581 : ["infraction","strike","suspension","termination","resignation"].includes(actionType) ? 0xe0565b : 0x4d9de0);
  const destinationLogged = actionType==="transfer"
    ? await logAgencyDiscordEvent(db,env,transferTargetAgencyId,"transfer","Incoming transfer from "+transferSourceName,eventFields,0x4d9de0)
    : false;
  const discordLogged = sourceLogged || destinationLogged;
  if(!discordLogged){if(evidence.length)await db.execute({sql:"UPDATE agency_personnel_actions SET evidence_json=? WHERE id=?",args:[JSON.stringify(evidence),recordId]});await audit(db, discordId, "personnel.action.created", "personnel_action", recordId, { agencyId, target, actionType, previousRank, newRank, transferTargetAgencyId:transferTargetAgencyId||null });}
  return response({ ok: true, id: recordId, previousRank, newRank, actionLabel: displayNames[actionType], discordLogged, ...(actionType==="transfer"?{transferNotifications:{source:sourceLogged,destination:destinationLogged}}:{}) }, 201);
}

async function createDocument(request: Request, db: Db, env: GovernmentEnv, discordId: string, body: Record<string, unknown>): Promise<Response> {
  const agencyId = body.agencyId ? String(body.agencyId) : "";
  if (agencyId) {
    if (!(await ensureAgencyAccess(db, env, discordId, agencyId, "documents.create"))) return response({ ok: false, error: "You do not have permission to create documents for this agency." }, 403);
  } else if (!(await hasPlatformPermission(db, env, discordId, "documents.create"))) {
    return response({ ok: false, error: "You do not have a Government role with permission to create government-wide documents." }, 403);
  }
  const title = String(body.title ?? "").trim();
  const type = String(body.documentType ?? "official_document");
  const allowedTypes = ["bill", "law", "executive_order", "policy", "official_document"];
  if (title.length < 3 || title.length > 180 || !allowedTypes.includes(type)) return response({ ok: false, error: "Document title or type is invalid." }, 400);
  const content = body.content ?? {};
  const contentJson = typeof content === "string" ? JSON.stringify({ text: content }) : JSON.stringify(content);
  if (contentJson.length > 200000) return response({ ok: false, error: "Document content is too large." }, 413);
  const documentId = id(), timestamp = now();
  await db.execute({
    sql: `INSERT INTO government_documents
      (id, agency_id, document_type, document_number, title, summary, content_json, document_status, is_public, created_by_discord_id, updated_by_discord_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', 0, ?, ?, ?, ?)`,
    args: [documentId, agencyId || null, type, String(body.documentNumber ?? "").trim() || null, title, String(body.summary ?? "").trim().slice(0, 2000), contentJson, discordId, discordId, timestamp, timestamp]
  });
  await db.execute({
    sql: "INSERT INTO government_document_versions (id, document_id, version_number, title, summary, content_json, changed_by_discord_id, change_note, created_at) VALUES (?, ?, 1, ?, ?, ?, ?, 'Initial version', ?)",
    args: [id(), documentId, title, String(body.summary ?? "").trim().slice(0, 2000), contentJson, discordId, timestamp]
  });
  await audit(db, discordId, "document.created", "government_document", documentId, { agencyId: agencyId || null, type });
  return response({ ok: true, document: { id: documentId, agencyId: agencyId || null, documentType: type, title, status: "draft", updatedAt: timestamp } }, 201);
}

async function documentPermission(db: Db, env: GovernmentEnv, discordId: string, documentId: string, permission: string) {
  const result = await db.execute({ sql: "SELECT id, agency_id, document_status, is_public FROM government_documents WHERE id = ?", args: [documentId] });
  if (!result.rows.length) return { document: null, allowed: false };
  const doc = result.rows[0];
  const agencyId = doc.agency_id ? String(doc.agency_id) : "";
  const allowed = agencyId
    ? await ensureAgencyAccess(db, env, discordId, agencyId, permission)
    : await hasPlatformPermission(db, env, discordId, permission);
  return { document: doc, allowed };
}

async function readDocument(request: Request, db: Db, env: GovernmentEnv, discordId: string | null, documentId: string): Promise<Response> {
  const result = await db.execute({
    sql: "SELECT id, agency_id, document_type, document_number, title, summary, content_json, document_status, is_public, created_by_discord_id, updated_by_discord_id, created_at, updated_at, published_at FROM government_documents WHERE id = ?",
    args: [documentId]
  });
  if (!result.rows.length) return response({ ok: false, error: "Document not found." }, 404);
  const doc = result.rows[0];
  const publicPublished = String(doc.document_status) === "published" && Number(doc.is_public) === 1;
  if (!publicPublished) {
    if (!discordId) return response({ ok: false, error: "Sign in to view this document." }, 401);
    const permission = await documentPermission(db, env, discordId, documentId, "documents.read");
    if (!permission.allowed) return response({ ok: false, error: "You do not have permission to view this document." }, 403);
  }
  let content: unknown = {};
  try { content = JSON.parse(String(doc.content_json)); } catch {}
  return response({ ok: true, document: { ...doc, content } });
}

async function documentAccess(db: Db, env: GovernmentEnv, discordId: string | null, documentId: string): Promise<Response> {
  const result = await db.execute({
    sql: "SELECT id, agency_id, document_status, is_public FROM government_documents WHERE id = ?",
    args: [documentId]
  });
  if (!result.rows.length) return response({ ok: false, error: "Document not found." }, 404);
  const doc = result.rows[0];
  const status = String(doc.document_status);
  const publicPublished = status === "published" && Number(doc.is_public) === 1;
  let admin = false;
  let canRead = publicPublished;
  let canEdit = false;
  let canSubmit = false;
  let canApprove = false;
  let canPublish = false;
  let canDelete = false;
  if (discordId) {
    admin = await hasPlatformAdminAccess(db, env, discordId);
    const agencyId = doc.agency_id ? String(doc.agency_id) : "";
    if (admin) {
      canRead = true;
      canEdit = ["draft", "rejected"].includes(status);
      canSubmit = ["draft", "rejected"].includes(status);
      canApprove = status === "under_review";
      canPublish = status === "approved";
      canDelete = ["draft", "rejected"].includes(status);
    } else if (agencyId) {
      canRead = canRead || await hasAgencyPermission(db, env, discordId, agencyId, "documents.read");
      canEdit = ["draft", "rejected"].includes(status) &&
        await hasAgencyPermission(db, env, discordId, agencyId, "documents.edit");
      canSubmit = ["draft", "rejected"].includes(status) &&
        await hasAgencyPermission(db, env, discordId, agencyId, "documents.submit");
      canApprove = status === "under_review" &&
        await hasAgencyPermission(db, env, discordId, agencyId, "documents.approve");
      canPublish = status === "approved" &&
        await hasAgencyPermission(db, env, discordId, agencyId, "documents.publish");
      canDelete = ["draft", "rejected"].includes(status) &&
        await hasAgencyPermission(db, env, discordId, agencyId, "documents.delete");
    } else {
      canRead = publicPublished || await hasPlatformPermission(db, env, discordId, "documents.read");
      canEdit = ["draft", "rejected"].includes(status) && await hasPlatformPermission(db, env, discordId, "documents.edit");
      canSubmit = ["draft", "rejected"].includes(status) && await hasPlatformPermission(db, env, discordId, "documents.submit");
      canApprove = status === "under_review" && await hasPlatformPermission(db, env, discordId, "documents.approve");
      canPublish = status === "approved" && await hasPlatformPermission(db, env, discordId, "documents.publish");
      canDelete = ["draft", "rejected"].includes(status) && await hasPlatformPermission(db, env, discordId, "documents.delete");
    }
  }
  return response({ ok: true, canRead, canEdit, canSubmit, canApprove, canPublish, canDelete, public: publicPublished });
}

async function deleteDocument(db: Db, env: GovernmentEnv, discordId: string, documentId: string): Promise<Response> {
  const permission = await documentPermission(db, env, discordId, documentId, "documents.delete");
  if (!permission.document) return response({ ok: false, error: "Document not found." }, 404);
  if (!permission.allowed) return response({ ok: false, error: "You do not have permission to delete this document." }, 403);
  const status = String(permission.document.document_status);
  if (!["draft", "rejected"].includes(status)) return response({ ok: false, error: "Only draft or rejected drafts can be deleted." }, 409);
  const details = await db.execute({ sql: "SELECT title FROM government_documents WHERE id=?", args: [documentId] });
  await audit(db, discordId, "document.deleted", "government_document", documentId, { title: String(details.rows[0]?.title ?? "") });
  await db.execute({ sql: "DELETE FROM government_documents WHERE id=?", args: [documentId] });
  return response({ ok: true, id: documentId, deleted: true });
}

async function updateDocument(request: Request, db: Db, env: GovernmentEnv, discordId: string, documentId: string): Promise<Response> {
  const permission = await documentPermission(db, env, discordId, documentId, "documents.edit");
  if (!permission.document) return response({ ok: false, error: "Document not found." }, 404);
  if (!permission.allowed) return response({ ok: false, error: "You do not have permission to edit this document." }, 403);
  if (!["draft", "rejected"].includes(String(permission.document.document_status))) return response({ ok: false, error: "Documents are locked while under review, approved, published or archived." }, 409);
  const body = await readJson(request);
  if (!body) return response({ ok: false, error: "Invalid document update." }, 400);
  const current = await db.execute({ sql: "SELECT title, summary, content_json FROM government_documents WHERE id = ?", args: [documentId] });
  const previous = current.rows[0];
  const title = body.title === undefined ? String(previous.title) : String(body.title).trim();
  const summary = body.summary === undefined ? String(previous.summary) : String(body.summary).trim().slice(0, 2000);
  const contentJson = body.content === undefined ? String(previous.content_json) :
    (typeof body.content === "string" ? JSON.stringify({ text: body.content }) : JSON.stringify(body.content));
  if (title.length < 3 || title.length > 180 || contentJson.length > 200000) return response({ ok: false, error: "Document title or content is invalid or too large." }, 400);
  if (title === String(previous.title) && summary === String(previous.summary) && contentJson === String(previous.content_json)) {
    return response({ ok: true, id: documentId, unchanged: true });
  }
  const versionResult = await db.execute({ sql: "SELECT COALESCE(MAX(version_number), 0) AS latest FROM government_document_versions WHERE document_id = ?", args: [documentId] });
  const versionNumber = Number(versionResult.rows[0]?.latest ?? 0) + 1;
  const timestamp = now();
  await db.execute({
    sql: "INSERT INTO government_document_versions (id, document_id, version_number, title, summary, content_json, changed_by_discord_id, change_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    args: [id(), documentId, versionNumber, title, summary, contentJson, discordId, String(body.changeNote ?? "Saved changes").slice(0, 300), timestamp]
  });
  await db.execute({
    sql: "UPDATE government_documents SET title = ?, summary = ?, content_json = ?, document_status = CASE WHEN document_status = 'rejected' THEN 'draft' ELSE document_status END, updated_by_discord_id = ?, updated_at = ? WHERE id = ?",
    args: [title, summary, contentJson, discordId, timestamp, documentId]
  });
  await audit(db, discordId, "document.updated", "government_document", documentId, { version: versionNumber });
  return response({ ok: true, id: documentId, version: versionNumber, updatedAt: timestamp });
}

async function documentWorkflow(request: Request, db: Db, env: GovernmentEnv, discordId: string, documentId: string, action: string): Promise<Response> {
  const permissionName = action === "submit" ? "documents.submit" : action === "approve" ? "documents.approve" : "documents.publish";
  const permission = await documentPermission(db, env, discordId, documentId, permissionName);
  if (!permission.document) return response({ ok: false, error: "Document not found." }, 404);
  if (!permission.allowed) return response({ ok: false, error: "You do not have permission to perform this document action." }, 403);
  const body = await readJson(request) ?? {};
  const timestamp = now();
  if (action === "submit") {
    if (!["draft", "rejected"].includes(String(permission.document.document_status))) return response({ ok: false, error: "Only draft or rejected documents can be submitted for review." }, 409);
    await db.execute({ sql: "UPDATE government_documents SET document_status = 'under_review', updated_by_discord_id = ?, updated_at = ? WHERE id = ?", args: [discordId, timestamp, documentId] });
  } else if (action === "approve") {
    if (String(permission.document.document_status) !== "under_review") return response({ ok: false, error: "Only documents under review can be approved." }, 409);
    const author = await db.execute({ sql: "SELECT created_by_discord_id FROM government_documents WHERE id = ?", args: [documentId] });
    if (String(author.rows[0]?.created_by_discord_id) === discordId) return response({ ok: false, error: "The document creator cannot approve their own document." }, 409);
    const decision = String(body.decision ?? "approved");
    if (!["approved", "rejected"].includes(decision)) return response({ ok: false, error: "Decision must be approved or rejected." }, 400);
    await db.execute({
      sql: `INSERT INTO government_document_approvals (id, document_id, approver_discord_id, decision, note, decided_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(document_id, approver_discord_id) DO UPDATE SET decision = excluded.decision, note = excluded.note, decided_at = excluded.decided_at`,
      args: [id(), documentId, discordId, decision, String(body.note ?? "").slice(0, 2000), timestamp]
    });
    await db.execute({ sql: "UPDATE government_documents SET document_status = ?, updated_by_discord_id = ?, updated_at = ? WHERE id = ?", args: [decision === "approved" ? "approved" : "rejected", discordId, timestamp, documentId] });
  } else if (action === "publish") {
    const current = String(permission.document.document_status);
    const approvals = await db.execute({ sql: "SELECT COUNT(*) AS count FROM government_document_approvals a JOIN government_documents d ON d.id = a.document_id WHERE a.document_id = ? AND a.decision = 'approved' AND a.approver_discord_id <> d.created_by_discord_id", args: [documentId] });
    if (current !== "approved" || Number(approvals.rows[0]?.count ?? 0) < 1) return response({ ok: false, error: "A document must be approved before it can be published." }, 409);
    await db.execute({ sql: "UPDATE government_documents SET document_status = 'published', is_public = ?, published_at = ?, updated_by_discord_id = ?, updated_at = ? WHERE id = ?", args: [body.isPublic === false ? 0 : 1, timestamp, discordId, timestamp, documentId] });
  }
  await audit(db, discordId, `document.${action}`, "government_document", documentId, { isPublic: body.isPublic !== false });
  return response({ ok: true, id: documentId, action });
}

async function readDocumentVersion(
  db: Db, env: GovernmentEnv, discordId: string | null, documentId: string, versionNumber: number
): Promise<Response> {
  const permission = discordId
    ? await documentPermission(db, env, discordId, documentId, "documents.read")
    : { document: null, allowed: false };
  if (!permission.document) {
    const doc = await db.execute({
      sql: "SELECT document_status, is_public FROM government_documents WHERE id = ?",
      args: [documentId]
    });
    if (!doc.rows.length) return response({ ok: false, error: "Document not found." }, 404);
    if (String(doc.rows[0].document_status) !== "published" || Number(doc.rows[0].is_public) !== 1) {
      return response({ ok: false, error: "Sign in to view this document version." }, 401);
    }
  } else if (!permission.allowed && !(String(permission.document.document_status) === "published" && Number(permission.document.is_public) === 1)) {
    return response({ ok: false, error: "You do not have permission to view this document version." }, 403);
  }
  const version = await db.execute({
    sql: "SELECT version_number, title, summary, content_json, changed_by_discord_id, change_note, created_at FROM government_document_versions WHERE document_id = ? AND version_number = ?",
    args: [documentId, versionNumber]
  });
  if (!version.rows.length) return response({ ok: false, error: "Document version not found." }, 404);
  let content: unknown = {};
  try { content = JSON.parse(String(version.rows[0].content_json)); } catch {}
  return response({ ok: true, version: { ...version.rows[0], content } });
}

async function restoreDocumentVersion(
  db: Db, env: GovernmentEnv, discordId: string, documentId: string, versionNumber: number
): Promise<Response> {
  const permission = await documentPermission(db, env, discordId, documentId, "documents.edit");
  if (!permission.document) return response({ ok: false, error: "Document not found." }, 404);
  if (!permission.allowed) return response({ ok: false, error: "You do not have permission to restore this document." }, 403);
  if (!["draft", "rejected"].includes(String(permission.document.document_status))) {
    return response({ ok: false, error: "Only draft or rejected documents can be restored." }, 409);
  }
  const source = await db.execute({
    sql: "SELECT title, summary, content_json FROM government_document_versions WHERE document_id = ? AND version_number = ?",
    args: [documentId, versionNumber]
  });
  if (!source.rows.length) return response({ ok: false, error: "Document version not found." }, 404);
  const latest = await db.execute({
    sql: "SELECT COALESCE(MAX(version_number), 0) AS latest FROM government_document_versions WHERE document_id = ?",
    args: [documentId]
  });
  const nextVersion = Number(latest.rows[0]?.latest ?? 0) + 1;
  const snapshot = source.rows[0];
  const timestamp = now();
  await db.execute({
    sql: "INSERT INTO government_document_versions (id, document_id, version_number, title, summary, content_json, changed_by_discord_id, change_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    args: [id(), documentId, nextVersion, snapshot.title, snapshot.summary, snapshot.content_json, discordId, `Restored version ${versionNumber}`, timestamp]
  });
  await db.execute({
    sql: "UPDATE government_documents SET title = ?, summary = ?, content_json = ?, updated_by_discord_id = ?, updated_at = ? WHERE id = ?",
    args: [snapshot.title, snapshot.summary, snapshot.content_json, discordId, timestamp, documentId]
  });
  await audit(db, discordId, "document.version.restored", "government_document", documentId, { sourceVersion: versionNumber, newVersion: nextVersion });
  return response({ ok: true, documentId, restoredFrom: versionNumber, version: nextVersion });
}

async function documentSubresource(request: Request, db: Db, env: GovernmentEnv, discordId: string | null, documentId: string, resource: string): Promise<Response> {
  const permission = discordId ? await documentPermission(db, env, discordId, documentId, "documents.read") : { document: null, allowed: false };
  if (!permission.document) {
    const doc = await db.execute({ sql: "SELECT document_status, is_public FROM government_documents WHERE id = ?", args: [documentId] });
    if (!doc.rows.length) return response({ ok: false, error: "Document not found." }, 404);
    if (String(doc.rows[0].document_status) !== "published" || Number(doc.rows[0].is_public) !== 1) return response({ ok: false, error: "Sign in to view this document." }, 401);
  } else if (!permission.allowed && !(String(permission.document.document_status) === "published" && Number(permission.document.is_public) === 1)) {
    return response({ ok: false, error: "You do not have permission to view this document." }, 403);
  }
  if (resource === "versions" && request.method === "GET") {
    const result = await db.execute({ sql: "SELECT version_number, title, summary, changed_by_discord_id, change_note, created_at FROM government_document_versions WHERE document_id = ? ORDER BY version_number DESC LIMIT 100", args: [documentId] });
    return response({ ok: true, versions: result.rows });
  }
  if (resource === "comments" && request.method === "GET") {
    const result = await db.execute({ sql: "SELECT id, author_discord_id, comment_text, created_at FROM government_document_comments WHERE document_id = ? ORDER BY created_at ASC LIMIT 200", args: [documentId] });
    return response({ ok: true, comments: result.rows });
  }
  if (resource === "comments" && request.method === "POST") {
    if (!discordId) return response({ ok: false, error: "Sign in to comment." }, 401);
    const body = await readJson(request);
    const comment = String(body?.comment ?? "").trim();
    if (!comment || comment.length > 3000) return response({ ok: false, error: "Comment must be between 1 and 3000 characters." }, 400);
    const commentId = id();
    await db.execute({ sql: "INSERT INTO government_document_comments (id, document_id, author_discord_id, comment_text, created_at) VALUES (?, ?, ?, ?, ?)", args: [commentId, documentId, discordId, comment, now()] });
    return response({ ok: true, id: commentId }, 201);
  }
  return response({ ok: false, error: "Method not allowed." }, 405);
}

async function handleAuthenticated(
  request: Request, db: Db, env: GovernmentEnv, discordId: string, pathname: string
): Promise<Response | null> {
  if (pathname === "/api/v1/government/access" && request.method === "GET") {
    const mappedAgencyRanks = await syncVerifiedAgencyRanks(env, discordId).catch(() => 0);
    const platformPermissions = await platformPermissionsForUser(db, env, discordId);
    return response({ ok: true, discordId, verified: true, platformAdmin: isPlatformAdmin(env, discordId), platformOwner: isPlatformAdmin(env, discordId), platformPermissions, mappedAgencyRanks });
  }
  if (pathname === "/api/v1/government/platform/roles") return platformRoleSettings(request, db, env, discordId);
  if (pathname === "/api/v1/government/platform/test-data" && request.method === "POST") {
    if (!isPlatformAdmin(env, discordId)) return response({ ok: false, error: "Only the platform administrator can clear test data." }, 403);
    const body = await readJson(request);
    if (String(body?.confirmation ?? "") !== "CLEAR TRAFFIC INCIDENTS AND DOCUMENTS") {
      return response({ ok: false, error: "Type the confirmation phrase exactly to clear test data." }, 400);
    }
    const cadTable = await db.execute({ sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='cad_incidents'" });
    let trafficIncidents = 0;
    if (cadTable.rows.length) {
      const incidentCount = await db.execute({ sql: "SELECT COUNT(*) AS count FROM cad_incidents WHERE incident_type = 'Traffic Stop' COLLATE NOCASE" });
      trafficIncidents = Number(incidentCount.rows[0]?.count ?? 0);
    }
    const documentCount = await db.execute({ sql: "SELECT COUNT(*) AS count FROM government_documents" });
    const documents = Number(documentCount.rows[0]?.count ?? 0);
    const statements = [];
    if (cadTable.rows.length) statements.push({ sql: "DELETE FROM cad_incidents WHERE incident_type = 'Traffic Stop' COLLATE NOCASE" });
    statements.push({ sql: "DELETE FROM government_documents" });
    await db.batch(statements, "write");
    await audit(db, discordId, "platform.test_data.cleared", "test_data", "test_data", { trafficIncidents, documents });
    return response({ ok: true, deleted: { trafficIncidents, documents } });
  }
  if (pathname === "/api/v1/government/agencies" && request.method === "GET") return listAgencies(db, env, discordId);
  if (pathname === "/api/v1/government/agencies" && request.method === "POST") {
    const body = await readJson(request);
    return body ? createAgency(db, env, discordId, body) : response({ ok: false, error: "Invalid agency data." }, 400);
  }

  let match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/discord-config$/);
  if (match) return agencyDiscordConfig(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})$/);
  if (match && ["PATCH", "DELETE"].includes(request.method)) return manageAgency(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/roles\/([A-Za-z0-9_-]{1,80})$/);
  if (match) return manageAgencyRole(request, db, env, discordId, match[1], match[2]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/roles$/);
  if (match) return agencyRoles(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/members\/([0-9]{17,20})$/);
  if (match) return updateAgencyMember(request, db, env, discordId, match[1], match[2]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/members$/);
  if (match) return agencyMembers(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/application-forms\/([A-Za-z0-9_-]{1,80})$/);
  if (match) return applicationTemplate(request, db, env, discordId, match[1], match[2]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/application-forms$/);
  if (match) return applicationForms(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/application-form$/);
  if (match) return applicationForm(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/application-panel$/);
  if (match && request.method === "POST") return publishApplicationPanel(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/applications$/);
  if (match && request.method === "POST") return submitApplication(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/personnel\/records\/([A-Za-z0-9_-]{1,80})\/appeal$/);
  if (match && request.method === "POST") return appealPersonnelAction(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/personnel\/records\/([A-Za-z0-9_-]{1,80})\/appeal\/review$/);
  if (match && request.method === "PATCH") return reviewPersonnelAppeal(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/personnel$/);
  if (match) {
    if (request.method === "GET") return listPersonnel(request, db, env, discordId, match[1]);
    if (request.method === "POST") return createPersonnelAction(request, db, env, discordId, match[1]);
    return response({ ok: false, error: "Method not allowed." }, 405);
  }
  if (pathname === "/api/v1/government/applications" && request.method === "GET") return listApplications(request, db, env, discordId);
  if (pathname === "/api/v1/government/my-applications" && request.method === "GET") return listMyApplications(db, discordId);
  match = pathname.match(/^\/api\/v1\/government\/applications\/([A-Za-z0-9_-]{1,80})\/withdraw$/);
  if (match && request.method === "POST") return withdrawApplication(db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/applications\/([A-Za-z0-9_-]{1,80})$/);
  if (match && request.method === "PATCH") return reviewApplication(request, db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/access$/);
  if (match && request.method === "GET") return documentAccess(db, env, discordId, match[1]);
  match = pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})$/);
  if (match) {
    if (request.method === "GET") return readDocument(request, db, env, discordId, match[1]);
    if (request.method === "PATCH") return updateDocument(request, db, env, discordId, match[1]);
    if (request.method === "DELETE") return deleteDocument(db, env, discordId, match[1]);
    return response({ ok: false, error: "Method not allowed." }, 405);
  }
  match = pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/(submit|approve|publish)$/);
  if (match && request.method === "POST") return documentWorkflow(request, db, env, discordId, match[1], match[2]);
  match = pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/versions\/([0-9]+)$/);
  if (match && request.method === "GET") return readDocumentVersion(db, env, discordId, match[1], Number(match[2]));
  match = pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/versions\/([0-9]+)\/restore$/);
  if (match && request.method === "POST") return restoreDocumentVersion(db, env, discordId, match[1], Number(match[2]));
  match = pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/(versions|comments)$/);
  if (match) return documentSubresource(request, db, env, discordId, match[1], match[2]);
  if (pathname === "/api/v1/government/documents" && request.method === "POST") {
    const body = await readJson(request);
    return body ? createDocument(request, db, env, discordId, body) : response({ ok: false, error: "Invalid document." }, 400);
  }
  return null;
}

export async function handleGovernmentApi(
  request: Request, env: GovernmentEnv, discordId: string | null
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/v1/government/")) return null;
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) return response({ ok: false, error: "Government storage is not configured." }, 503);
  const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  try {
    if (url.pathname === "/api/v1/government/documents" && request.method === "GET") {
      const result = await db.execute({
        sql: "SELECT id, agency_id, document_type, document_number, title, summary, document_status, is_public, updated_at, published_at FROM government_documents WHERE document_status = 'published' AND is_public = 1 ORDER BY published_at DESC LIMIT 100"
      });
      if (!discordId) return response({ ok: true, documents: result.rows });
      if (!(await verified(db, discordId))) return response({ ok: true, documents: result.rows });
      if (await hasPlatformPermission(db, env, discordId, "documents.read")) {
        const all = await db.execute({
          sql: "SELECT id, agency_id, document_type, document_number, title, summary, document_status, is_public, updated_at, published_at FROM government_documents ORDER BY updated_at DESC LIMIT 200"
        });
        return response({ ok: true, documents: all.rows });
      }
      const agencyRows = await db.execute({ sql: "SELECT id FROM agencies WHERE agency_status=?", args: ["active"] });
      const agencyIds: string[] = [];
      for (const row of agencyRows.rows) {
        const agencyId = String(row.id);
        if (await hasAgencyPermission(db, env, discordId, agencyId, "documents.read")) agencyIds.push(agencyId);
      }
      let documents = [...result.rows];
      if (agencyIds.length) {
        const placeholders = agencyIds.map(() => "?").join(",");
        const privateDocs = await db.execute({
          sql: `SELECT id, agency_id, document_type, document_number, title, summary, document_status, is_public, updated_at, published_at FROM government_documents WHERE agency_id IN (${placeholders}) ORDER BY updated_at DESC LIMIT 100`,
          args: agencyIds
        });
        documents = [...documents, ...privateDocs.rows];
      }
      return response({ ok: true, documents });
    }
    if (!discordId) {
      if (url.pathname === "/api/v1/government/agencies" && request.method === "GET") return listAgencies(db, env, null);
      const applicationFormMatch = url.pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/application-form$/);
      if (applicationFormMatch && request.method === "GET") return applicationForm(request, db, env, null, applicationFormMatch[1]);
      let publicMatch = url.pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/access$/);
      if (publicMatch && request.method === "GET") return documentAccess(db, env, null, publicMatch[1]);
      publicMatch = url.pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})$/);
      if (publicMatch && request.method === "GET") return readDocument(request, db, env, null, publicMatch[1]);
      publicMatch = url.pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/versions\/([0-9]+)$/);
      if (publicMatch && request.method === "GET") return readDocumentVersion(db, env, null, publicMatch[1], Number(publicMatch[2]));
      publicMatch = url.pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/(versions|comments)$/);
      if (publicMatch && request.method === "GET") return documentSubresource(request, db, env, null, publicMatch[1], publicMatch[2]);
      return response({ ok: false, error: "Sign in with Discord to access this government feature." }, 401);
    }
    if (!(await verified(db, discordId))) {
      if (request.method === "GET" && url.pathname === "/api/v1/government/agencies") return listAgencies(db, env, null);
      let publicMatch = url.pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/access$/);
      if (publicMatch && request.method === "GET") return documentAccess(db, env, null, publicMatch[1]);
      publicMatch = url.pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})$/);
      if (publicMatch && request.method === "GET") return readDocument(request, db, env, null, publicMatch[1]);
      publicMatch = url.pathname.match(/^\/api\/v1\/government\/agencies\/([A-Za-z0-9_-]{1,80})\/application-form$/);
      if (publicMatch && request.method === "GET") return applicationForm(request, db, env, null, publicMatch[1]);
      publicMatch = url.pathname.match(/^\/api\/v1\/government\/documents\/([A-Za-z0-9_-]{1,80})\/(versions|comments)$/);
      if (publicMatch && request.method === "GET") return documentSubresource(request, db, env, null, publicMatch[1], publicMatch[2]);
      return response({ ok: false, error: "Verify your Roblox account to continue." }, 403);
    }
    return await handleAuthenticated(request, db, env, discordId, url.pathname) ??
      response({ ok: false, error: "Government API route not found." }, 404);
  } catch (error) {
    return response({ ok: false, error: error instanceof Error ? error.message : "Government request failed." }, 500);
  } finally { db.close(); }
}

export async function syncVerifiedAgencyRanks(env: GovernmentEnv, discordId: string, updateExisting = false): Promise<number> {
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN || !env.DISCORD_BOT_TOKEN) return 0;
  const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  try {
    if (!(await verified(db, discordId))) return 0;
    const mappings = await db.execute({
      sql: "SELECT m.guild_id,m.role_id,m.agency_id,m.agency_role_id,ar.permission_level FROM agency_discord_rank_roles m JOIN discord_guild_setups gs ON gs.guild_id=m.guild_id AND gs.setup_status='active' JOIN agencies a ON a.id=m.agency_id AND a.agency_status='active' JOIN agency_roles ar ON ar.id=m.agency_role_id ORDER BY ar.permission_level DESC"
    });
    const guildIds = [...new Set(mappings.rows.map(row => String(row.guild_id)))];
    const matches: Array<{ agencyId:string; roleId:string }> = [];
    for (const guildId of guildIds) {
      const memberRoles = await discordMemberRoles(env, guildId, discordId);
      const best = new Map<string,string>();
      for (const row of mappings.rows) {
        if (String(row.guild_id) !== guildId || !memberRoles.has(String(row.role_id))) continue;
        const agencyId = String(row.agency_id);
        if (!best.has(agencyId)) best.set(agencyId, String(row.agency_role_id));
      }
      for (const [agencyId, roleId] of best) matches.push({ agencyId, roleId });
    }
    if (!matches.length) return 0;
    const userId = await ensureUser(db, discordId), timestamp = now();
    let added = 0;
    for (const match of matches) {
      const result = await db.execute({
        sql: "INSERT INTO agency_memberships (id,agency_id,user_id,agency_role_id,membership_status,joined_at,created_at,updated_at) VALUES (?,?,?,?,'active',?,?,?) ON CONFLICT(agency_id,user_id) DO UPDATE SET agency_role_id=excluded.agency_role_id,updated_at=excluded.updated_at WHERE ?=1 AND agency_memberships.membership_status='active'",
        args: [id(),match.agencyId,userId,match.roleId,timestamp,timestamp,timestamp,updateExisting?1:0]
      });
      added += Number(result.rowsAffected || 0);
    }
    return added;
  } finally { db.close(); }
}

export async function authorizeDocumentCollaboration(
  env: GovernmentEnv, discordId: string, documentId: string
): Promise<{ allowed: true } | { allowed: false; status: number; error: string }> {
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) {
    return { allowed: false, status: 503, error: "Document storage is unavailable." };
  }
  const db = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  try {
    if (!(await verified(db, discordId))) return { allowed: false, status: 403, error: "Verify your Roblox account before editing government documents." };
    const result = await db.execute({ sql: "SELECT agency_id, document_status FROM government_documents WHERE id = ?", args: [documentId] });
    if (!result.rows.length) return { allowed: false, status: 404, error: "Document not found." };
    if (!["draft", "rejected"].includes(String(result.rows[0].document_status))) {
      return { allowed: false, status: 409, error: "Documents can only be edited while in draft or rejected status." };
    }
    if (await hasPlatformAdminAccess(db, env, discordId)) return { allowed: true };
    const agencyId = result.rows[0].agency_id ? String(result.rows[0].agency_id) : "";
    if (agencyId) {
      if (!(await hasAgencyPermission(db, env, discordId, agencyId, "documents.edit"))) return { allowed: false, status: 403, error: "You do not have permission to edit this document." };
    } else if (!(await hasPlatformPermission(db, env, discordId, "documents.edit"))) {
      return { allowed: false, status: 403, error: "You do not have permission to edit this document." };
    }
    return { allowed: true };
  } catch {
    return { allowed: false, status: 503, error: "Could not verify document permissions. Please retry." };
  } finally { db.close(); }
}
