import { account, audit, getSettings, openOpsDb, owner, permissions, now, synchronize, type CadOpsEnv, type LiveSnapshot, type OpsDb } from "./cad-operations-store";
import { DEFAULT_SETTINGS, type Settings } from "./cad-operations-core";
import { ApiError, body, fail, reply, type OpsContext } from "./cad-api-utils";
import { dispatchRoutes } from "./cad-dispatch";
import { recordRoutes } from "./cad-records";
import { bodycamRoutes } from "./cad-bodycam";
import { radioRoutes } from "./cad-radio-api";
import { adminRoutes } from "./cad-admin";
import { syncAutomaticRecords } from "./cad-automatic-records";

const prefix="/api/v1/cad/operations";
function radioIceServers(value?:string):RTCIceServer[] {
  if(value)try {
    const data=JSON.parse(value);
    if(Array.isArray(data)&&data.length>0&&data.length<=8&&data.every(s=>s&&
      (typeof s.urls==="string"||Array.isArray(s.urls))))return data as RTCIceServer[];
  }catch{}
  return [{urls:"stun:stun.cloudflare.com:3478"}];
}
let cachedGate:{at:number;clock:boolean;bodycam:boolean}|null=null;
async function gateSettings(env:CadOpsEnv) {
  if(cachedGate&&cachedGate.at>Date.now())return cachedGate;
  if(await env.VERIFY_SESSIONS.get("cad-ops-gate-v1")!=="on"){
    cachedGate={at:Date.now()+10000,clock:false,bodycam:false};return cachedGate;
  }
  const db=openOpsDb(env);
  try{
    const s=await getSettings(db);
    cachedGate={at:Date.now()+10000,clock:s.requireClock,bodycam:s.requireBodycam};
    return cachedGate;
  }finally{db.close();}
}
export async function checkCadReadiness(env:CadOpsEnv,id:string|null):Promise<Response|null> {
  if(!env.TURSO_DATABASE_URL||!env.TURSO_AUTH_TOKEN)return null;
  try{
    const gate=await gateSettings(env);
    if(!gate.clock&&!gate.bodycam)return null;
    if(!id)return reply({ok:false,error:"Sign in to access the CAD.",requirements:[]},401);
    const db=openOpsDb(env);
    try{
      const clock=await db.execute({sql:"SELECT started_at FROM cad_ops_clock WHERE discord_id=?",args:[id]});
      const cam=await db.execute({sql:"SELECT expires_at FROM cad_ops_bodycam_live WHERE discord_id=?",args:[id]});
      const started=Date.parse(String(clock.rows[0]?.started_at??""));
      const missing:string[]=[];
      if(gate.clock&&(!Number.isFinite(started)||Date.now()-started>12*3600000))missing.push("clock");
      if(gate.bodycam&&Number(cam.rows[0]?.expires_at??0)<Date.now())missing.push("bodycam");
      return missing.length?reply({ok:false,error:"Complete the CAD access requirements first.",requirements:missing},403):null;
    }finally{db.close();}
  }catch{return reply({ok:false,error:"Could not check CAD access requirements."},503);}
}
export async function handleCadOperations(request:Request,env:CadOpsEnv,id:string|null,getLive:()=>Promise<Response>):Promise<Response|null> {
  const url=new URL(request.url);
  if(url.pathname!==prefix&&!url.pathname.startsWith(prefix+"/"))return null;
  if(!id)return reply({ok:false,error:"Sign in with Discord."},401);
  const origin=request.headers.get("origin");
  if(origin&&origin!==url.origin&&(request.method!=="GET"||request.headers.get("upgrade")?.toLowerCase()==="websocket"))
    return reply({ok:false,error:"Invalid request origin."},403);
  let db:OpsDb|undefined;
  try{
    db=openOpsDb(env);
    const a=await account(db,id);
    if(!a&&!owner(env,id))return reply({ok:false,error:"Verify your Roblox account first."},403);
    const settings=await getSettings(db),perms=await permissions(db,env,id);
    const path=url.pathname.slice(prefix.length).split("/").filter(Boolean).map(decodeURIComponent);
    const c:OpsContext={request,url,path,env,db,id,account:a,perms,settings,getLive};
    const [section]=path;
    if(section==="bootstrap"&&request.method==="GET"){
      const clock=await db.execute({sql:"SELECT started_at FROM cad_ops_clock WHERE discord_id=?",args:[id]});
      const cam=await db.execute({sql:"SELECT expires_at FROM cad_ops_bodycam_live WHERE discord_id=?",args:[id]});
      return reply({ok:true,permissions:[...perms],settings:{selfDispatch:settings.selfDispatch,showCallCode:settings.showCallCode,requireClock:settings.requireClock,requireBodycam:settings.requireBodycam,characterLimit:settings.characterLimit,aiEnabled:settings.aiEnabled},
        clockedIn:Date.now()-Date.parse(String(clock.rows[0]?.started_at??""))<12*3600000,bodycamActive:Number(cam.rows[0]?.expires_at??0)>Date.now(),
        bodycamStorage:!!env.BODYCAM_BUCKET,radio:!!env.CAD_RADIO,discordId:id,iceServers:radioIceServers(env.RADIO_ICE_SERVERS)});
    }
    if(section==="clock"&&request.method==="POST"){
      if(!a)fail(403,"Verify your Roblox account first.");
      const b=await body(request);
      if(b.active===true)await db.execute({sql:"INSERT INTO cad_ops_clock(discord_id,started_at) VALUES (?,?) ON CONFLICT(discord_id) DO UPDATE SET started_at=excluded.started_at",args:[id,now()]});
      else if(b.active===false)await db.execute({sql:"DELETE FROM cad_ops_clock WHERE discord_id=?",args:[id]});
      else fail(400,"Set active to true or false.");
      await audit(db,id,b.active?"clock.in":"clock.out",id);return reply({ok:true});
    }
    // Civilian self-service and setup remain reachable while officer access is gated.
    const kind=url.searchParams.get("kind")??"";
    const selfKinds=["civilian","vehicle","license"];
    let selfRecords=section==="records"&&request.method==="GET"&&url.searchParams.get("mine")==="1"&&selfKinds.includes(kind);
    if(section==="records"&&request.method==="POST"){
      try { selfRecords=selfKinds.includes(String((await request.clone().json() as {kind?:string}).kind)); } catch {}
    }
    if(section==="records"&&path[1]&&["PATCH","DELETE"].includes(request.method)){
      const r=await db.execute({sql:"SELECT kind,owner_id FROM cad_ops_records WHERE id=?",args:[path[1]]});
      selfRecords=!!r.rows[0]&&selfKinds.includes(String(r.rows[0].kind))&&r.rows[0].owner_id===id;
    }
    const exempt=["admin","clock","bodycam-live","bodycams","emergency","shouts"].includes(section)||selfRecords||
      (section==="templates"&&request.method==="GET");
    if(!exempt){
      const gate=await checkCadReadiness(env,id);
      if(gate)return gate;
    }
    const result=await dispatchRoutes(c)??await recordRoutes(c)??await bodycamRoutes(c)??await radioRoutes(c)??await adminRoutes(c);
    if(section==="admin"&&path[1]==="settings"&&request.method==="PUT"&&result?.ok)cachedGate=null;
    return result??reply({ok:false,error:"CAD operation not found."},404);
  }catch(e){
    if(e instanceof ApiError)return reply({ok:false,error:e.message},e.status);
    console.error("CAD operation failed",e instanceof Error?e.message:"unknown");
    return reply({ok:false,error:"The CAD operation could not be completed."},503);
  }finally{db?.close();}
}
export async function scheduledCadOperations(env:CadOpsEnv,getLive:()=>Promise<Response>) {
  if(!env.TURSO_DATABASE_URL||!env.TURSO_AUTH_TOKEN)return;
  let db:OpsDb|undefined;
  try{
    if(await env.VERIFY_SESSIONS.get("cad-ops-automation-v1")!=="on")return;
    db=openOpsDb(env);
    const s:Settings=await getSettings(db);
    if(!s.autoDispatch&&!s.autoCharacters&&!s.autoRegistration)return;
    const r=await getLive();
    if(!r.ok)return;
    const snapshot=await r.json() as LiveSnapshot;
    if(!snapshot.ok||snapshot.stale)return;
    if(s.autoDispatch)await synchronize(db,env,snapshot,s);
    await syncAutomaticRecords(db,env,snapshot,s);
  }catch(e){console.error("Scheduled CAD operations failed",e instanceof Error?e.message:"unknown");}
  finally{db?.close();}
}
