import { audit, now, type CadOpsEnv, type LiveSnapshot, type OpsDb } from "./cad-operations-store";
import { parseObject, type Settings } from "./cad-operations-core";

type Pending={id:string;kind:string;statement:{sql:string;args:(string|number)[]}};
async function saveAutomatic(db:OpsDb,items:Pending[]) {
  // Batch existing-record checks and inserts to keep routine syncs inexpensive.
  for(let offset=0;offset<items.length;offset+=40){
    const batch=items.slice(offset,offset+40),results=await db.batch(batch.map(x=>x.statement),"write");
    for(let i=0;i<results.length;i++)if(results[i].rowsAffected)await audit(db,"system","record.changed",batch[i].id,{kind:batch[i].kind});
  }
}
function automatic(id:string,kind:string,owner:string,title:string,data:Record<string,unknown>):Pending {
  const stamp=now();
  return {id,kind,statement:{sql:"INSERT OR IGNORE INTO cad_ops_records(id,kind,owner_id,title,status,data_json,created_at,updated_at) VALUES (?,?,?,?,'active',?,?,?)",
    args:[id,kind,owner,title,JSON.stringify(data),stamp,stamp]}};
}
async function digest(value:string) {
  const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value)));
  return Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("").slice(0,32);
}
export async function syncAutomaticRecords(db:OpsDb,env:CadOpsEnv,snapshot:LiveSnapshot,settings:Settings) {
  if(!snapshot.ok||snapshot.stale||!Array.isArray(snapshot.players)||(!settings.autoCharacters&&!settings.autoRegistration))return;
  const accounts=await db.execute("SELECT discord_id,roblox_user_id,roblox_username FROM verified_accounts");
  const byId=new Map(accounts.rows.map(a=>[String(a.roblox_user_id),a]));
  const byName=new Map(accounts.rows.map(a=>[String(a.roblox_username).toLowerCase(),a]));
  const pending:Pending[]=[];
  if(settings.autoCharacters)for(const raw of snapshot.players.slice(0,200)){
    const p=parseObject(raw), id=String(p.Player??"").split(":").at(-1)??"", a=byId.get(id);
    if(!a)continue;
    const discord=String(a.discord_id), recordId="auto-civilian:"+id, stamp=now();
    pending.push({id:recordId,kind:"civilian",statement:{sql:"INSERT OR IGNORE INTO cad_ops_records(id,kind,owner_id,title,status,data_json,created_at,updated_at) SELECT ?,'civilian',?,?,'active',?,?,? WHERE (SELECT COUNT(*) FROM cad_ops_records WHERE owner_id=? AND kind='civilian') < ?",
      args:[recordId,discord,String(a.roblox_username),JSON.stringify({robloxUserId:id}),stamp,stamp,discord,settings.characterLimit]}});
  }
  await saveAutomatic(db,pending);pending.length=0;
  if(!settings.autoRegistration||!env.ERLC_SERVER_KEY)return;
  // Request vehicles only when enabled. The API does not expose a driver's license.
  let vehicles:unknown[];
  try{
    const cache=(caches as unknown as {default:Cache}).default;
    const key=new Request("https://gsrp-cache.internal/cad-operations/vehicles");
    let response=await cache.match(key);
    if(!response){
      const state=await db.execute("SELECT timestamp FROM cad_ops_sync_state WHERE name='vehicles-retry'");
      if(Number(state.rows[0]?.timestamp??0)>Date.now())return;
      response=await fetch("https://api.erlc.gg/v2/server?Vehicles=true",{headers:{"server-key":env.ERLC_SERVER_KEY},signal:AbortSignal.timeout(6000)});
      if(!response.ok){
        if(response.status===429||response.status>=500){
          const header=response.headers.get("retry-after")??"",seconds=Number(header);
          const delay=seconds>0?seconds:Math.max(0,(Date.parse(header)-Date.now())/1000)||60;
          await db.execute({sql:"INSERT INTO cad_ops_sync_state(name,timestamp) VALUES ('vehicles-retry',?) ON CONFLICT(name) DO UPDATE SET timestamp=MAX(timestamp,excluded.timestamp)",args:[Date.now()+Math.min(delay,3600)*1000]});
        }
        return;
      }
      const copy=response.clone();
      try{await cache.put(key,new Response(copy.body,{headers:{"cache-control":"max-age=60","content-type":"application/json"}}));}catch{}
    }
    const data=await response.json() as {Vehicles?:unknown[];error?:string;code?:number;retry_after?:number};
    if(data.error||!Array.isArray(data.Vehicles)){
      if(data.code===4001)await db.execute({sql:"INSERT INTO cad_ops_sync_state(name,timestamp) VALUES ('vehicles-retry',?) ON CONFLICT(name) DO UPDATE SET timestamp=MAX(timestamp,excluded.timestamp)",args:[Date.now()+Math.min(Math.max(Number(data.retry_after)||60,1),3600)*1000]});
      return;
    }
    vehicles=data.Vehicles;
  }catch{return;}
  for(const raw of vehicles.slice(0,200)){
    const v=parseObject(raw), a=byName.get(String(v.Owner??"").toLowerCase()), name=String(v.Name??"").slice(0,120);
    if(!a||!name)continue;
    const discord=String(a.discord_id), rid=String(a.roblox_user_id), plate=String(v.Plate??"").slice(0,30);
    pending.push(automatic("auto-license:"+rid,"license",discord,String(a.roblox_username)+" · Driver license",{registration:"Automatic roleplay registration"}));
    const vehicleId="auto-vehicle:"+await digest(rid+"|"+(plate||name));
    pending.push(automatic(vehicleId,"vehicle",discord,name,{plate,model:name,color:String(v.ColorName??""),robloxUserId:rid}));
  }
  await saveAutomatic(db,pending);
}
