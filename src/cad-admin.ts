import { body, fail, reply, requirePermission, validId, type OpsContext } from "./cad-api-utils";
import { DEFAULT_SETTINGS, PERMISSIONS, SCOPED_PERMISSIONS, permissionScopes, scopedPermission, parseObject, settingsFrom, textValue, validSequence } from "./cad-operations-core";
import { audit, isWebhookEvent, now } from "./cad-operations-store";
import { hasAgencyPermission } from "./government";

async function discord(c:OpsContext,path:string,init:RequestInit={}) {
  if(!c.env.DISCORD_BOT_TOKEN)fail(503,"Discord bot is not configured.");
  const r=await fetch("https://discord.com/api/v10"+path,{...init,headers:{authorization:"Bot "+c.env.DISCORD_BOT_TOKEN,"content-type":"application/json"},signal:AbortSignal.timeout(6000)});
  if(!r.ok)fail(502,"Discord returned HTTP "+r.status+".");
  return r.status===204?null:r.json();
}
async function activeGuild(c:OpsContext,guild:string) {
  if(!/^\d{17,20}$/.test(guild))fail(400,"Invalid Discord server.");
  const r=await c.db.execute({sql:"SELECT guild_id FROM discord_guild_setups WHERE guild_id=? AND setup_status='active'",args:[guild]});
  if(!r.rows.length)fail(400,"Select a confirmed Discord server.");
}
function webUrl(value:unknown):string {
  try {
    const u=new URL(String(value)),host=u.hostname.toLowerCase();
    if(u.protocol!=="https:"||u.username||u.password||u.port||!host.includes(".")||/^[\d.]+$/.test(host)||host.includes(":")||/(^|\.)(localhost|local|internal|lan|test|invalid)$/.test(host))throw 0;
    return u.toString();
  }catch{return fail(400,"Enter a public HTTPS webhook URL.");}
}
export async function adminRoutes(c:OpsContext):Promise<Response|null> {
  const [section,id,action]=c.path,method=c.request.method;
  if(section==="departments"&&method==="GET"){
    const global=c.perms.has("*")||SCOPED_PERMISSIONS.some(p=>c.perms.has(p));
    const scopes=permissionScopes(c.perms,...SCOPED_PERMISSIONS);
    const r=await c.db.execute({sql:"SELECT id,name,agency_type FROM agencies WHERE agency_status='active' AND (?=1 OR id IN (SELECT value FROM json_each(?))) ORDER BY name",args:[global?1:0,JSON.stringify(scopes)]});
    return reply({ok:true,agencies:r.rows});
  }
  if(section==="shouts"){
    if(!id&&method==="GET"){
      const r=await c.db.execute("SELECT s.*,a.name AS agency_name FROM cad_ops_shouts s JOIN agencies a ON a.id=s.agency_id ORDER BY created_at DESC LIMIT 50");
      if(c.perms.has("*")||c.perms.has("agency.shouts"))return reply({ok:true,shouts:r.rows});
      const visible=new Set<string>();
      for(const agency of new Set(r.rows.map(x=>String(x.agency_id)))){
        if(scopedPermission(c.perms,"agency.shouts",agency)){visible.add(agency);continue;}
        const member=await c.db.execute({sql:"SELECT 1 FROM agency_memberships WHERE agency_id=? AND user_id=? AND membership_status='active' LIMIT 1",args:[agency,"discord:"+c.id]});
        if(member.rows.length||await hasAgencyPermission(c.db,c.env,c.id,agency,"agency.members.read")||
          await hasAgencyPermission(c.db,c.env,c.id,agency,"agency.members.manage"))visible.add(agency);
      }
      return reply({ok:true,shouts:r.rows.filter(x=>visible.has(String(x.agency_id)))});
    }
    if(!id&&method==="POST"){
      const b=await body(c.request),agency=textValue(b.agencyId,80),markdown=textValue(b.markdown,1900);
      if(!validId(agency)||!markdown)fail(400,"Choose a department and enter a shout.");
      const exists=await c.db.execute({sql:"SELECT id FROM agencies WHERE id=? AND agency_status='active'",args:[agency]});
      if(!exists.rows.length)fail(404,"Department not found.");
      const global=scopedPermission(c.perms,"agency.shouts",agency);
      if(!global&&!await hasAgencyPermission(c.db,c.env,c.id,agency,"agency.members.manage"))fail(403,"Department management permission required.");
      const shoutId=crypto.randomUUID(),cfg=c.settings.shoutChannels[agency];
      let state="not configured";
      await c.db.execute({sql:"INSERT INTO cad_ops_shouts(id,agency_id,author,markdown,created_at,discord_status) VALUES (?,?,?,?,?,'pending')",args:[shoutId,agency,c.id,markdown,now()]});
      if(cfg){
        try{
          await activeGuild(c,cfg.guildId);
          await discord(c,"/channels/"+cfg.channelId+"/messages",{method:"POST",body:JSON.stringify({content:markdown,allowed_mentions:{parse:[]}})});
          state="sent";
        }catch{state="failed";}
      }
      await c.db.execute({sql:"UPDATE cad_ops_shouts SET discord_status=? WHERE id=?",args:[state,shoutId]});
      await audit(c.db,c.id,"agency.shout",shoutId,{agencyId:agency,discordStatus:state});
      return reply({ok:true,id:shoutId,discordStatus:state},201);
    }
    return fail(405,"Unsupported shout action.");
  }
  if(section!=="admin")return null;
  if(!c.perms.has("*"))fail(403,"Platform administrator access required.");
  if(!id&&method==="GET"){
    const guilds=await c.db.execute("SELECT guild_id,guild_name FROM discord_guild_setups WHERE setup_status='active' ORDER BY guild_name");
    const agencies=await c.db.execute("SELECT id,name,agency_type FROM agencies WHERE agency_status='active' ORDER BY name");
    const grants=await c.db.execute("SELECT * FROM cad_ops_role_grants ORDER BY guild_id,role_id");
    return reply({ok:true,settings:c.settings,guilds:guilds.rows,agencies:agencies.rows,grants:grants.rows,permissions:PERMISSIONS,scopedPermissions:SCOPED_PERMISSIONS});
  }
  if(id==="settings"&&method==="PUT"){
    const b=await body(c.request);
    if(b.sequenceFormat!==undefined&&(typeof b.sequenceFormat!=="string"||!validSequence(b.sequenceFormat)))fail(400,"Use YYYY, MM, DD and one # block for numbering.");
    if(b.requireBodycam===true&&!c.env.BODYCAM_BUCKET)fail(400,"Configure bodycam storage before requiring it for CAD.");
    const settings=settingsFrom({...c.settings,...b});
    const channels=Object.entries(settings.shoutChannels);
    if(channels.length>100)fail(400,"Too many department channels.");
    for(const [agency,cfg] of channels){
      const a=await c.db.execute({sql:"SELECT id FROM agencies WHERE id=? AND agency_status='active'",args:[agency]});
      if(!a.rows.length)fail(400,"Unknown department.");
      await activeGuild(c,cfg.guildId);
      const channel=await discord(c,"/channels/"+cfg.channelId) as {guild_id?:string;type?:number};
      if(channel.guild_id!==cfg.guildId||![0,5].includes(Number(channel.type)))fail(400,"Select a text channel in the confirmed server.");
    }
    await c.db.execute({sql:"UPDATE cad_ops_settings SET value_json=?,updated_at=? WHERE id=1",args:[JSON.stringify(settings),now()]});
    await c.env.VERIFY_SESSIONS.put("cad-ops-automation-v1",settings.autoDispatch||settings.autoCharacters||settings.autoRegistration?"on":"off");
    await c.env.VERIFY_SESSIONS.put("cad-ops-gate-v1",settings.requireClock||settings.requireBodycam?"on":"off");
    await audit(c.db,c.id,"settings.updated","cad");return reply({ok:true,settings});
  }
  if(id==="discord"&&method==="GET"){
    const guild=c.url.searchParams.get("guild")??"";await activeGuild(c,guild);
    const [roles,channels]=await Promise.all([discord(c,"/guilds/"+guild+"/roles"),discord(c,"/guilds/"+guild+"/channels")]);
    return reply({ok:true,roles:(roles as {id:string;name:string}[]).filter(r=>r.id!==guild).map(r=>({id:r.id,name:r.name})),
      channels:(channels as {id:string;name:string;type:number}[]).filter(r=>[0,5].includes(r.type)).map(r=>({id:r.id,name:r.name}))});
  }
  if(id==="grants"&&method==="PUT"){
    const b=await body(c.request),guild=textValue(b.guildId,20);
    await activeGuild(c,guild);
    if(!Array.isArray(b.grants)||b.grants.length>200)fail(400,"Invalid role grants.");
    const roles=await discord(c,"/guilds/"+guild+"/roles") as {id:string}[],roleIds=new Set(roles.map(r=>r.id)),keys=new Set<string>(PERMISSIONS);
    const grants=[];
    for(const raw of b.grants){
      const g=parseObject(raw),role=textValue(g.roleId,20),permission=textValue(g.permission,40),agency=textValue(g.agencyId,80);
      if(role===guild||!roleIds.has(role)||!keys.has(permission)||agency&&!(SCOPED_PERMISSIONS as readonly string[]).includes(permission))fail(400,"Invalid role, permission or department scope.");
      if(agency){const a=await c.db.execute({sql:"SELECT id FROM agencies WHERE id=? AND agency_status='active'",args:[agency]});if(!a.rows.length)fail(400,"Unknown department.");}
      grants.push({role,permission,agency});
    }
    const statements=[{sql:"DELETE FROM cad_ops_role_grants WHERE guild_id=?",args:[guild]},
      ...grants.map(g=>({sql:"INSERT OR IGNORE INTO cad_ops_role_grants(guild_id,role_id,permission,agency_id) VALUES (?,?,?,?)",args:[guild,g.role,g.permission,g.agency]}))];
    await c.db.batch(statements,"write");await audit(c.db,c.id,"permissions.updated",guild);return reply({ok:true});
  }
  if(id==="audit"&&method==="GET"){
    const r=await c.db.execute("SELECT * FROM cad_ops_audit ORDER BY created_at DESC LIMIT 100");
    return reply({ok:true,events:r.rows.map(e=>({...e,details:parseObject(e.details_json)}))});
  }
  if(id==="webhooks"){
    if(!action&&method==="GET"){
      const r=await c.db.execute("SELECT id,url,events_json,enabled FROM cad_ops_webhooks");
      return reply({ok:true,webhooks:r.rows.map(w=>({id:w.id,host:new URL(String(w.url)).host,events:JSON.parse(String(w.events_json)),enabled:w.enabled}))});
    }
    if(!action&&method==="POST"){
      const b=await body(c.request),url=webUrl(b.url);
      if(!Array.isArray(b.events)||!b.events.length||!b.events.every(x=>typeof x==="string"&&isWebhookEvent(x)))fail(400,"Choose supported events.");
      const count=await c.db.execute("SELECT COUNT(*) AS n FROM cad_ops_webhooks");
      if(Number(count.rows[0]?.n??0)>=20)fail(409,"The webhook limit is 20.");
      const hookId=crypto.randomUUID();
      await c.db.execute({sql:"INSERT INTO cad_ops_webhooks(id,url,events_json,enabled) VALUES (?,?,?,1)",args:[hookId,url,JSON.stringify(b.events)]});
      await audit(c.db,c.id,"webhook.created",hookId);return reply({ok:true,id:hookId},201);
    }
    if(action&&method==="DELETE"){
      await c.db.execute({sql:"DELETE FROM cad_ops_webhooks WHERE id=?",args:[action]});await audit(c.db,c.id,"webhook.deleted",action);return reply({ok:true});
    }
    if(action&&method==="PATCH"){
      const b=await body(c.request);if(typeof b.enabled!=="boolean")fail(400,"Set enabled to true or false.");
      await c.db.execute({sql:"UPDATE cad_ops_webhooks SET enabled=? WHERE id=?",args:[b.enabled?1:0,action]});
      await audit(c.db,c.id,"webhook.updated",action);return reply({ok:true});
    }
  }
  return fail(404,"Admin action not found.");
}
