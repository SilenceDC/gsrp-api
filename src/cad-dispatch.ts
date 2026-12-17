import { body, fail, reply, requirePermission, validId, type OpsContext } from "./cad-api-utils";
import { finitePoint, parseObject, textValue } from "./cad-operations-core";
import { audit, liveUnits, nextNumber, now, synchronize, type LiveSnapshot } from "./cad-operations-store";

async function snapshot(c:OpsContext):Promise<LiveSnapshot> {
  const r=await c.getLive();
  if(!r.ok)fail(503,"Live ER:LC data is unavailable. Try again after the cooldown.");
  const data=await r.json() as LiveSnapshot;
  if(!data.ok||data.stale)fail(503,"Live ER:LC data is delayed. Try again shortly.");
  return data;
}
export async function dispatchRoutes(c:OpsContext):Promise<Response|null> {
  const [section,id,action]=c.path, method=c.request.method;
  if(section==="map-calls"&&method==="GET"){
    if(!canRead(c))fail(403,"Dispatch access required.");
    const r=await c.db.execute("SELECT id,number,title,priority,x,z FROM cad_ops_calls WHERE source!='erlc' AND status='open' AND x IS NOT NULL AND z IS NOT NULL LIMIT 200");
    return reply({ok:true,calls:r.rows});
  }
  if(section==="emergency"&&method==="POST"){
    if(!c.account)fail(403,"Verify your Roblox account first.");
    const b=await body(c.request), title=textValue(b.title,160), point=finitePoint(b.x,b.z), location=textValue(b.location,160);
    if(!title||(!point&&!location))fail(400,"Enter a title and location.");
    const callId=crypto.randomUUID(), stamp=now(), number=await nextNumber(c.db,c.settings.sequenceFormat);
    await c.db.execute({sql:"INSERT INTO cad_ops_calls(id,source,number,title,description,priority,team,x,z,location,status,created_by,created_at,updated_at) VALUES (?,'civilian',?,?,?,2,?,?,?,?,'open',?,?,?)",
      args:[callId,number,title,textValue(b.description,3000),textValue(b.team,50),point?.x??null,point?.z??null,location,c.id,stamp,stamp]});
    await audit(c.db,c.id,"call.created",callId);
    return reply({ok:true,id:callId,number},201);
  }
  if(section!=="calls")return null;
  if(id==="units"&&method==="GET"){
    requirePermission(c.perms,"dispatch.manage");
    const live=await snapshot(c), statuses=parseObject(await c.env.VERIFY_SESSIONS.get("cad-unit-statuses-v1"));
    const units=liveUnits(live,statuses);
    const busy=await c.db.execute("SELECT unit_id,call_id FROM cad_ops_assignments WHERE released_at IS NULL");
    return reply({ok:true,units:units.map(u=>({...u,callId:busy.rows.find(r=>r.unit_id===u.id)?.call_id??null}))});
  }
  if(!id&&method==="GET"){
    if(!canRead(c))fail(403,"Dispatch access required.");
    try{const live=await snapshot(c);await synchronize(c.db,c.env,live,c.settings);}catch{/* Keep the saved call list visible while ER:LC is unavailable. */}
    const calls=await c.db.execute("SELECT * FROM cad_ops_calls ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END,priority,created_at DESC LIMIT 200");
    const assignments=await c.db.execute("SELECT * FROM cad_ops_assignments WHERE released_at IS NULL");
    return reply({ok:true,calls:calls.rows.map(row=>({...row,assignments:assignments.rows.filter(a=>a.call_id===row.id)}))});
  }
  if(!id&&method==="POST"){
    requirePermission(c.perms,"dispatch.manage");
    const b=await body(c.request), title=textValue(b.title,160), priority=Number(b.priority??2);
    if(!title||![1,2,3].includes(priority))fail(400,"Enter a title and priority from 1 to 3.");
    const point=finitePoint(b.x,b.z);
    const callId=crypto.randomUUID(), stamp=now(), number=await nextNumber(c.db,c.settings.sequenceFormat);
    const code=c.settings.showCallCode?textValue(b.code,30):"";
    await c.db.execute({sql:"INSERT INTO cad_ops_calls(id,source,number,title,description,code,priority,team,x,z,location,status,created_by,created_at,updated_at) VALUES (?,'manual',?,?,?,?,?,?,?,?,?,'open',?,?,?)",
      args:[callId,number,title,textValue(b.description,3000),code,priority,textValue(b.team,50),point?.x??null,point?.z??null,textValue(b.location,160),c.id,stamp,stamp]});
    await audit(c.db,c.id,"call.created",callId);
    return reply({ok:true,id:callId,number},201);
  }
  if(!id||!validId(id))return fail(404,"Call not found.");
  const found=await c.db.execute({sql:"SELECT * FROM cad_ops_calls WHERE id=?",args:[id]});
  const call=found.rows[0];if(!call)fail(404,"Call not found.");
  if(action==="notes"){
    if(!canRead(c))fail(403,"Dispatch access required.");
    if(method==="GET"){
      const notes=await c.db.execute({sql:"SELECT author,note,created_at FROM cad_ops_call_notes WHERE call_id=? ORDER BY created_at DESC LIMIT 100",args:[id]});
      return reply({ok:true,notes:notes.rows});
    }
    if(method==="POST"){
      const unit=String(c.account?.roblox_user_id??"");
      const assigned=await c.db.execute({sql:"SELECT 1 FROM cad_ops_assignments WHERE call_id=? AND unit_id=? AND released_at IS NULL",args:[id,unit]});
      if(!allowedManager(c)&&!(c.settings.selfDispatch&&c.perms.has("dispatch.self")&&assigned.rows.length))fail(403,"Only assigned units or dispatchers can add notes.");
      const b=await body(c.request),note=textValue(b.note,2000);
      if(!note||call.status!=="open")fail(400,"Enter a note for an open call.");
      await c.db.execute({sql:"INSERT INTO cad_ops_call_notes(id,call_id,author,note,created_at) VALUES (?,?,?,?,?)",args:[crypto.randomUUID(),id,c.id,note,now()]});
      await audit(c.db,c.id,"call.updated",id,{noteAdded:true});return reply({ok:true},201);
    }
  }
  if(action==="assign"&&method==="POST"){
    const b=await body(c.request), self=b.self===true;
    if(self&&!c.settings.selfDispatch)fail(403,"Self-dispatch is disabled.");
    if(!self)requirePermission(c.perms,"dispatch.manage");
    else {
      requirePermission(c.perms,"dispatch.self");
      if(!c.account)fail(403,"Verify your Roblox account first.");
    }
    const unitId=self?String(c.account?.roblox_user_id??""):textValue(b.unitId,30);
    const live=await snapshot(c), statuses=parseObject(await c.env.VERIFY_SESSIONS.get("cad-unit-statuses-v1"));
    const unit=liveUnits(live,statuses).find(u=>u.id===unitId);
    if(!unit)fail(409,"The selected unit is not currently on the server.");
    const r=await c.db.execute({sql:"INSERT INTO cad_ops_assignments(call_id,unit_id,callsign,assigned_by,assigned_at) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM cad_ops_calls WHERE id=? AND status='open') AND NOT EXISTS(SELECT 1 FROM cad_ops_assignments WHERE unit_id=? AND released_at IS NULL) ON CONFLICT(call_id,unit_id) DO UPDATE SET released_at=NULL,callsign=excluded.callsign,assigned_by=excluded.assigned_by,assigned_at=excluded.assigned_at WHERE cad_ops_assignments.released_at IS NOT NULL",
      args:[id,unit.id,unit.callsign,c.id,now(),id,unit.id]});
    if(!r.rowsAffected)fail(409,"The call is closed or the unit is already assigned.");
    await audit(c.db,c.id,"call.assigned",id,{unitId:unit.id});return reply({ok:true});
  }
  if(action==="release"&&method==="POST"){
    const b=await body(c.request), unitId=textValue(b.unitId,30);
    if(!allowedManager(c)&&!(c.settings.selfDispatch&&String(c.account?.roblox_user_id??"")===unitId))fail(403,"Cannot release this unit.");
    const r=await c.db.execute({sql:"UPDATE cad_ops_assignments SET released_at=? WHERE call_id=? AND unit_id=? AND released_at IS NULL",args:[now(),id,unitId]});
    if(!r.rowsAffected)fail(404,"Assignment not found.");
    await audit(c.db,c.id,"call.updated",id,{releasedUnitId:unitId});return reply({ok:true});
  }
  if(!action&&method==="PATCH"){
    requirePermission(c.perms,"dispatch.manage");
    const b=await body(c.request);
    if(b.status==="closed"){
      if(call.source==="erlc")fail(409,"ER:LC calls close when the game removes them.");
      await c.db.batch([
        {sql:"UPDATE cad_ops_calls SET status='closed',updated_at=? WHERE id=?",args:[now(),id]},
        {sql:"UPDATE cad_ops_assignments SET released_at=? WHERE call_id=? AND released_at IS NULL",args:[now(),id]}
      ],"write");
      await audit(c.db,c.id,"call.closed",id);return reply({ok:true});
    }
    const priority=Number(b.priority??call.priority);
    if(![1,2,3].includes(priority))fail(400,"Invalid priority.");
    const code=c.settings.showCallCode?textValue(b.code??call.code,30):"";
    await c.db.execute({sql:"UPDATE cad_ops_calls SET priority=?,code=?,updated_at=? WHERE id=?",args:[priority,code,now(),id]});
    await audit(c.db,c.id,"call.updated",id);return reply({ok:true});
  }
  return fail(405,"Unsupported call action.");
}
function allowedManager(c:OpsContext){return c.perms.has("*")||c.perms.has("dispatch.manage");}
function canRead(c:OpsContext){return allowedManager(c)||c.perms.has("dispatch.view")||c.perms.has("dispatch.self");}
