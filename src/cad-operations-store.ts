import { createClient } from "@libsql/client/web";
import { finitePoint, parseObject, planDispatch, sequenceNumber, settingsFrom, type DispatchCall, type DispatchUnit, type Settings } from "./cad-operations-core";

export interface CadOpsEnv {
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
  PLATFORM_ADMIN_DISCORD_IDS?: string;
  DISCORD_BOT_TOKEN?: string;
  ERLC_SERVER_KEY?: string;
  VERIFY_SESSIONS: { get(key:string):Promise<string|null>; put(key:string,value:string):Promise<void> };
  CAD_RADIO?: DurableObjectNamespace;
  BODYCAM_BUCKET?: R2Bucket;
  AI?: Ai;
  RADIO_ICE_SERVERS?: string;
}
export type OpsDb = ReturnType<typeof createClient>;
export const openOpsDb = (env:CadOpsEnv) => {
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) throw new Error("CAD storage is not configured.");
  return createClient({url:env.TURSO_DATABASE_URL,authToken:env.TURSO_AUTH_TOKEN});
};
export const now = () => new Date().toISOString();
export async function getSettings(db:OpsDb):Promise<Settings> {
  const r = await db.execute("SELECT value_json FROM cad_ops_settings WHERE id=1");
  return settingsFrom(parseObject(r.rows[0]?.value_json));
}
export function owner(env:CadOpsEnv, discordId:string) {
  return (env.PLATFORM_ADMIN_DISCORD_IDS ?? "").split(",").map(s=>s.trim()).includes(discordId);
}
const roleCache=new Map<string,{roles:string[];expires:number}>();
export async function account(db:OpsDb, id:string) {
  const r=await db.execute({sql:"SELECT discord_id,roblox_user_id,roblox_username FROM verified_accounts WHERE discord_id=?",args:[id]});
  return r.rows[0] ?? null;
}
export async function memberRoles(env:CadOpsEnv,guildId:string,id:string):Promise<Set<string>> {
  if (!env.DISCORD_BOT_TOKEN || !/^\d{17,20}$/.test(guildId)) return new Set();
  const key=guildId+":"+id,cached=roleCache.get(key);
  if(cached&&cached.expires>Date.now())return new Set(cached.roles);
  try {
    const r=await fetch("https://discord.com/api/v10/guilds/"+guildId+"/members/"+id,{
      headers:{authorization:"Bot "+env.DISCORD_BOT_TOKEN},signal:AbortSignal.timeout(5000)
    });
    if(!r.ok)return new Set();
    const m=await r.json() as {roles?:string[]};
    const roles=Array.isArray(m.roles)?m.roles:[];
    if(roleCache.size>1000)roleCache.clear();
    roleCache.set(key,{roles,expires:Date.now()+10000});
    return new Set(roles);
  } catch { return new Set(); }
}
export async function permissions(db:OpsDb,env:CadOpsEnv,id:string):Promise<Set<string>> {
  if(owner(env,id))return new Set(["*"]);
  const r=await db.execute("SELECT p.guild_id,p.role_id,p.permission,p.agency_id FROM cad_ops_role_grants p JOIN discord_guild_setups g ON g.guild_id=p.guild_id AND g.setup_status='active'");
  const groups=new Map<string,typeof r.rows>();
  for(const row of r.rows){const key=String(row.guild_id);const group=groups.get(key)??[];group.push(row);groups.set(key,group);}
  const result=new Set<string>();
  await Promise.all([...groups].map(async([guild,rows])=>{
    const roles=await memberRoles(env,guild,id);
    for(const row of rows)if(roles.has(String(row.role_id)))result.add(String(row.permission)+(row.agency_id?"@"+String(row.agency_id):""));
  }));
  return result;
}
export function allowed(p:Set<string>, key:string) { return p.has("*")||p.has(key); }
const webhookEvents = new Set(["call.created","call.updated","call.assigned","call.closed","tone","panic","record.changed","bodycam.created","agency.shout"]);
export const isWebhookEvent = (s:string) => webhookEvents.has(s);
export async function audit(db:OpsDb,actor:string,action:string,entity:string,details:Record<string,unknown>={}) {
  await db.execute({sql:"INSERT INTO cad_ops_audit(id,actor,action,entity,details_json,created_at) VALUES (?,?,?,?,?,?)",
    args:[crypto.randomUUID(),actor,action,entity,JSON.stringify(details),now()]});
  if(!webhookEvents.has(action))return;
  const hooks=await db.execute("SELECT url,events_json FROM cad_ops_webhooks WHERE enabled=1");
  let call:unknown;
  if(action.startsWith("call.")){
    const r=await db.execute({sql:"SELECT id,number,title,description,code,priority,team,x,z,location,status FROM cad_ops_calls WHERE id=?",args:[entity]});
    call=r.rows[0];
  }
  await Promise.allSettled(hooks.rows.map(async row=>{
    let events:unknown;try{events=JSON.parse(String(row.events_json));}catch{return;}
    if(!Array.isArray(events)||!events.includes(action))return;
    await fetch(String(row.url),{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({event:action,entity,at:now(),details,...(call?{call}:{})}),redirect:"error",signal:AbortSignal.timeout(3500)});
  }));
}
export async function nextNumber(db:OpsDb,format:string) {
  const date=new Date();
  const iso=date.toISOString();
  const period=format.includes("DD")?iso.slice(0,10):format.includes("MM")?iso.slice(0,7):format.includes("YYYY")?iso.slice(0,4):"all";
  const dayKey=format+"|"+period;
  const r=await db.execute({sql:"INSERT INTO cad_ops_sequences(name,value) VALUES (?,1) ON CONFLICT(name) DO UPDATE SET value=value+1 RETURNING value",args:[dayKey]});
  return sequenceNumber(format,date,Number(r.rows[0].value));
}
export type LiveSnapshot = {ok?:boolean;stale?:boolean;fetchedAt?:string;completeEmergencyCalls?:boolean;players?:unknown[];emergencyCalls?:unknown[]};
export function liveUnits(snapshot:LiveSnapshot,statuses:Record<string,unknown>):DispatchUnit[] {
  return (snapshot.players??[]).flatMap(raw=>{
    const p=parseObject(raw), location=parseObject(p.Location), point=finitePoint(location.LocationX,location.LocationZ);
    const id=String(p.Player??"").split(":").at(-1)??"", team=String(p.Team??"");
    const status=String(parseObject(statuses[id]).status??"");
    if(!point||! /^\d+$/.test(id)||!p.Callsign||!team||/civilian/i.test(team))return [];
    return [{id,callsign:String(p.Callsign).slice(0,80),team,status,...point}];
  });
}
export async function synchronize(db:OpsDb,env:CadOpsEnv,snapshot:LiveSnapshot,settings:Settings) {
  if(!snapshot.ok||snapshot.stale||snapshot.completeEmergencyCalls!==true||!Array.isArray(snapshot.emergencyCalls))return;
  const timestamp=Date.parse(snapshot.fetchedAt??"");
  if(!Number.isFinite(timestamp))return;
  const claim=await db.execute({sql:"INSERT INTO cad_ops_sync_state(name,timestamp) VALUES ('erlc',?) ON CONFLICT(name) DO UPDATE SET timestamp=excluded.timestamp WHERE excluded.timestamp>cad_ops_sync_state.timestamp RETURNING timestamp",args:[timestamp]});
  if(!claim.rows.length)return;
  const active:string[]=[];
  for(const raw of snapshot.emergencyCalls.slice(0,100)){
    const c=parseObject(raw), number=String(c.CallNumber??""), started=String(c.StartedAt??"");
    if(!/^\d{1,15}$/.test(number)||!/^\d{1,15}$/.test(started))continue;
    const id="erlc:"+number+":"+started; active.push(id);
    const pos=Array.isArray(c.Position)?finitePoint(c.Position[0],c.Position[1]):null;
    const title=String(c.Description||"Emergency call").slice(0,160);
    const team=String(c.Team??"").slice(0,50), loc=String(c.PositionDescriptor??"").slice(0,160), stamp=now();
    const inserted=await db.execute({sql:"INSERT OR IGNORE INTO cad_ops_calls(id,source,number,title,description,team,x,z,location,status,created_by,created_at,updated_at) VALUES (?,'erlc',?,?,?, ?,?,?,?,'open','erlc',?,?)",
      args:[id,number,title,title,team,pos?.x??null,pos?.z??null,loc,stamp,stamp]});
    if(inserted.rowsAffected)await audit(db,"system","call.created",id);
    else await db.execute({sql:"UPDATE cad_ops_calls SET title=?,description=?,team=?,x=?,z=?,location=?,status='open' WHERE id=?",
      args:[title,title,team,pos?.x??null,pos?.z??null,loc,id]});
  }
  // An incomplete or truncated feed must never close calls.
  if((snapshot.emergencyCalls?.length??0)<100 && active.length===(snapshot.emergencyCalls?.length??0)){
    const open=await db.execute("SELECT id FROM cad_ops_calls WHERE source='erlc' AND status='open'");
    for(const row of open.rows){
      const id=String(row.id);if(active.includes(id))continue;
      await db.batch([
        {sql:"UPDATE cad_ops_calls SET status='closed',updated_at=? WHERE id=? AND status='open'",args:[now(),id]},
        {sql:"UPDATE cad_ops_assignments SET released_at=? WHERE call_id=? AND released_at IS NULL",args:[now(),id]}
      ],"write");
      await audit(db,"system","call.closed",id);
    }
  }
  if(!settings.autoDispatch)return;
  let statuses:Record<string,unknown>={};
  try{statuses=parseObject(await env.VERIFY_SESSIONS.get("cad-unit-statuses-v1"));}catch{return;}
  const units=liveUnits(snapshot,statuses).filter(u=>{
    const updated=Date.parse(String(parseObject(statuses[u.id]).updatedAt??""));
    return Number.isFinite(updated)&&Date.now()-updated<12*3600000;
  });
  const calls=await db.execute("SELECT id,team,x,z,priority FROM cad_ops_calls WHERE status='open' AND x IS NOT NULL AND z IS NOT NULL ORDER BY priority,created_at");
  const assignments=await db.execute("SELECT call_id,unit_id FROM cad_ops_assignments WHERE released_at IS NULL");
  const busy=new Set(assignments.rows.map(r=>String(r.unit_id)));
  const counts=new Map<string,number>();
  for(const r of assignments.rows)counts.set(String(r.call_id),(counts.get(String(r.call_id))??0)+1);
  const planCalls:DispatchCall[]=calls.rows.map(r=>({id:String(r.id),team:String(r.team),x:Number(r.x),z:Number(r.z),priority:Number(r.priority)}));
  for(const call of planCalls){
    const remaining=settings.unitsPerCall-(counts.get(call.id)??0);
    for(const {unit} of planDispatch([call],units,busy,remaining)){
      const r=await db.execute({sql:"INSERT OR IGNORE INTO cad_ops_assignments(call_id,unit_id,callsign,assigned_by,assigned_at) SELECT ?,?,?,'system',? WHERE EXISTS(SELECT 1 FROM cad_ops_calls WHERE id=? AND status='open') ON CONFLICT(call_id,unit_id) DO UPDATE SET released_at=NULL,assigned_by='system',assigned_at=excluded.assigned_at,callsign=excluded.callsign WHERE cad_ops_assignments.released_at IS NOT NULL",
        args:[call.id,unit.id,unit.callsign,now(),call.id]});
      if(r.rowsAffected){busy.add(unit.id);await audit(db,"system","call.assigned",call.id,{unitId:unit.id});}
    }
  }
}
