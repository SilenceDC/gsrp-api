import { build } from "esbuild";
import { createClient } from "@libsql/client";
import { readFile, readdir, mkdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const output=resolve("node_modules/.cache/cad-operations-test.mjs");
await mkdir(resolve("node_modules/.cache"),{recursive:true});
await build({entryPoints:["scripts/cad-operations-test-entry.ts"],outfile:output,bundle:true,platform:"node",format:"esm",packages:"external",logLevel:"silent"});
const ops=await import(pathToFileURL(output).href);
const db=createClient({url:"file::memory:"});
const stamp=new Date().toISOString();
const statuses={"123":{status:"available",updatedAt:stamp},"456":{status:"available",updatedAt:stamp}};
const snapshot={ok:true,stale:false,completeEmergencyCalls:true,fetchedAt:stamp,players:[
  {Player:"Near:123",Callsign:"P-1",Team:"Police",Location:{LocationX:10,LocationZ:10}},
  {Player:"Far:456",Callsign:"P-2",Team:"Police",Location:{LocationX:500,LocationZ:500}}
],emergencyCalls:[{CallNumber:40,StartedAt:12345,Description:"Roleplay call",Team:"Police",Position:[12,12]}]};
const env={VERIFY_SESSIONS:{get:async()=>JSON.stringify(statuses),put:async()=>{}},PLATFORM_ADMIN_DISCORD_IDS:"owner"};
const settings=ops.settingsFrom({autoDispatch:true,selfDispatch:true,unitsPerCall:1});
function ctx(path,method="GET",data,perms=["*"],id="owner"){
  return {path:path.split("?")[0].split("/"),request:new Request("https://test.invalid/"+path,{method,headers:{"content-type":"application/json"},body:data===undefined?undefined:JSON.stringify(data)}),
    url:new URL("https://test.invalid/"+path),env,db,id,account:{roblox_user_id:"123",roblox_username:"Near"},perms:new Set(perms),settings,
    getLive:async()=>new Response(JSON.stringify(snapshot))};
}
async function result(route,c){const r=await route(c);assert.ok(r);return {status:r.status,...await r.json()};}
async function rejects(route,c,status){
  await assert.rejects(()=>route(c),e=>e.status===status);
}
try{
  const dir=new URL("../migrations/",import.meta.url);
  for(const name of (await readdir(dir)).filter(n=>/^\d+_.*\.sql$/.test(n)).sort())await db.executeMultiple(await readFile(new URL(name,dir),"utf8"));
  assert.equal(ops.validSequence("YYYYMMDD-####"),true);
  assert.equal(ops.validSequence("DD-####"),false);
  assert.equal(ops.sequenceNumber("YYYYMMDD-####",new Date("2026-01-02T00:00:00Z"),7),"20260102-0007");
  const plan=ops.planDispatch([{id:"a",team:"Police",priority:1,x:0,z:0},{id:"b",team:"Police",priority:2,x:0,z:0}],
    [{id:"1",callsign:"1",team:"Police",status:"available",x:1,z:1},{id:"2",callsign:"2",team:"Police",status:"available",x:20,z:20}],new Set(),1);
  assert.deepEqual(plan.map(p=>[p.callId,p.unit.id]),[["a","1"],["b","2"]]);
  await ops.synchronize(db,env,snapshot,settings);
  const a=await db.execute("SELECT * FROM cad_ops_assignments WHERE released_at IS NULL");
  assert.equal(a.rows.length,1);assert.equal(a.rows[0].unit_id,"123");
  await ops.synchronize(db,env,snapshot,settings);
  assert.equal((await db.execute("SELECT * FROM cad_ops_assignments")).rows.length,1);
  await ops.synchronize(db,env,{...snapshot,stale:true,emergencyCalls:[],fetchedAt:new Date(Date.now()+1000).toISOString()},settings);
  await ops.synchronize(db,env,{...snapshot,completeEmergencyCalls:false,emergencyCalls:[],fetchedAt:new Date(Date.now()+1000).toISOString()},settings);
  assert.equal((await db.execute("SELECT status FROM cad_ops_calls WHERE source='erlc'")).rows[0].status,"open");
  const manual=await result(ops.dispatchRoutes,ctx("calls","POST",{title:"Test dispatch",priority:1,team:"Police",x:10,z:10}));
  assert.equal(manual.status,201);
  const assigned=await result(ops.dispatchRoutes,ctx("calls/"+manual.id+"/assign","POST",{unitId:"456"}));
  assert.equal(assigned.ok,true);
  await result(ops.dispatchRoutes,ctx("calls/"+manual.id+"/notes","POST",{note:"Dispatch note"}));
  assert.equal((await result(ops.dispatchRoutes,ctx("calls/"+manual.id+"/notes"))).notes.length,1);
  await rejects(ops.dispatchRoutes,ctx("calls/"+manual.id+"/notes","POST",{note:"Denied"},["dispatch.self"],"other"),403);
  await rejects(ops.dispatchRoutes,ctx("calls","GET",undefined,[],"other"),403);
  await rejects(ops.dispatchRoutes,ctx("calls/"+manual.id+"/assign","POST",{unitId:"123"}),409);
  await result(ops.dispatchRoutes,ctx("calls/"+manual.id+"/release","POST",{unitId:"456"}));
  await result(ops.dispatchRoutes,ctx("calls/"+manual.id,"PATCH",{status:"closed"}));
  const emergency=await result(ops.dispatchRoutes,ctx("emergency","POST",{title:"Civilian call",location:"403"}));
  assert.equal(emergency.status,201);
  await rejects(ops.dispatchRoutes,ctx("calls","POST",{title:"Denied"},[],"member"),403);
  const template=await result(ops.recordRoutes,ctx("templates","POST",{name:"Report",kind:"police",fields:[{id:"summary",label:"Summary",type:"text",required:true,options:[]}] }));
  await rejects(ops.recordRoutes,ctx("records","POST",{kind:"police",title:"Report",data:{templateId:template.id}},["records.write"]),400);
  const rec=await result(ops.recordRoutes,ctx("records","POST",{kind:"police",title:"Report",data:{templateId:template.id,summary:"Test"}},["records.write"]));
  assert.equal(rec.ok,true);
  const own=await result(ops.recordRoutes,ctx("records","POST",{kind:"civilian",title:"Character",data:{notes:"Test"}},[],"member"));
  const listed=await result(ops.recordRoutes,ctx("records?kind=civilian","GET",undefined,[],"other"));
  assert.equal(listed.records.length,0);
  await rejects(ops.recordRoutes,ctx("records/"+own.id,"PATCH",{title:"Changed"},[],"other"),403);
  await rejects(ops.recordRoutes,ctx("records","POST",{kind:"warrant",title:"Warrant"},[],"member"),403);
  for(const id of ["agency-a","agency-b"])await db.execute({sql:"INSERT INTO agencies(id,code,name,agency_type,visibility,agency_status,created_at,updated_at) VALUES (?,?,?,'police','private','active',?,?)",args:[id,id,id,stamp,stamp]});
  const scoped=await result(ops.recordRoutes,ctx("records","POST",{kind:"police",title:"Scoped report",agencyId:"agency-a"},["records.write@agency-a"],"staff"));
  assert.equal(scoped.ok,true);
  await rejects(ops.recordRoutes,ctx("records","POST",{kind:"police",title:"Denied",agencyId:"agency-b"},["records.write@agency-a"],"staff"),403);
  const other=await result(ops.recordRoutes,ctx("records?kind=police","GET",undefined,["records.read@agency-b"],"other"));
  assert.equal(other.records.length,0);
  const scopedList=await result(ops.recordRoutes,ctx("records?kind=police","GET",undefined,["records.read@agency-a"],"staff"));
  assert.deepEqual(scopedList.records.map(r=>r.id),[scoped.id]);
  await db.execute({sql:"INSERT INTO verified_accounts(discord_id,roblox_user_id,roblox_username,verified_at) VALUES (?,?,?,?)",args:["member","123","Near",stamp]});
  const automatic=ops.settingsFrom({autoCharacters:true,characterLimit:1});
  await ops.syncAutomaticRecords(db,env,snapshot,automatic);
  await ops.syncAutomaticRecords(db,env,snapshot,automatic);
  assert.equal((await db.execute("SELECT id FROM cad_ops_records WHERE id='auto-civilian:123'")).rows.length,0,"Existing character must count toward the limit");
  await ops.syncAutomaticRecords(db,env,snapshot,ops.settingsFrom({autoCharacters:true,characterLimit:2}));
  await ops.syncAutomaticRecords(db,env,snapshot,ops.settingsFrom({autoCharacters:true,characterLimit:2}));
  assert.equal((await db.execute("SELECT id FROM cad_ops_records WHERE id='auto-civilian:123'")).rows.length,1);
  // The default deployment must work without R2 and cannot claim a live bodycam.
  await rejects(ops.bodycamRoutes,ctx("bodycam-live","POST",{active:true},[],"member"),503);
  await rejects(ops.bodycamRoutes,ctx("bodycams","POST",undefined,[],"member"),503);
  await rejects(ops.bodycamRoutes,ctx("bodycams","GET",undefined,[],"member"),503);
  await rejects(ops.adminRoutes,ctx("admin/settings","PUT",{requireBodycam:true}),400);
  assert.equal((await result(ops.adminRoutes,ctx("admin/settings","PUT",{requireBodycam:false}))).status,200);
  assert.equal((await db.execute("SELECT COUNT(*) AS n FROM cad_ops_bodycam_live")).rows[0].n,0);
  const objects=new Map();
  const bucket={put:async(key,stream)=>objects.set(key,new Uint8Array(await new Response(stream).arrayBuffer())),
    get:async(key,opts)=>{const bytes=objects.get(key);if(!bytes)return null;const range=opts?.range;return {body:new Response(range?bytes.slice(range.offset,range.offset+range.length):bytes).body};},
    delete:async key=>objects.delete(key)};
  const upload=ctx("bodycams?title=Test","POST",undefined,[],"member");upload.env={...env,BODYCAM_BUCKET:bucket};
  upload.request=new Request(upload.url,{method:"POST",headers:{"content-type":"video/webm","content-length":"4"},body:new Uint8Array([1,2,3,4])});
  const video=await result(ops.bodycamRoutes,upload);
  function videoCtx(path,method,data,perms,id){const c=ctx(path,method,data,perms,id);c.env={...env,BODYCAM_BUCKET:bucket};return c;}
  await rejects(ops.bodycamRoutes,videoCtx("bodycams/"+video.id+"/video","GET",undefined,["*"],"other"),403);
  await result(ops.bodycamRoutes,videoCtx("bodycams/"+video.id,"PATCH",{shared:true},[],"member"));
  const range=videoCtx("bodycams/"+video.id+"/video","GET",undefined,["bodycam.view"],"other");
  range.request=new Request(range.url,{headers:{range:"bytes=1-2"}});
  const playback=await ops.bodycamRoutes(range);assert.equal(playback.status,206);assert.deepEqual([...new Uint8Array(await playback.arrayBuffer())],[2,3]);
  await result(ops.bodycamRoutes,videoCtx("bodycams/"+video.id,"DELETE",undefined,[],"member"));assert.equal(objects.size,0);
  const closed=await ops.synchronize(db,env,{...snapshot,emergencyCalls:[],fetchedAt:new Date(Date.now()+2000).toISOString()},settings);
  assert.equal((await db.execute("SELECT status FROM cad_ops_calls WHERE source='erlc'")).rows[0].status,"closed");
  assert.ok((await db.execute("SELECT * FROM cad_ops_audit")).rows.length>5);
  console.log("CAD operations tests passed.");
}finally{db.close();}
