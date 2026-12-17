import { body, fail, reply, requirePermission, validId, type OpsContext } from "./cad-api-utils";
import { KINDS, permissionScopes, scopedPermission, parseObject, textValue, type RecordKind } from "./cad-operations-core";
import { audit, now } from "./cad-operations-store";

const selfKinds=new Set<string>(["civilian","vehicle","license"]);
const kinds=new Set<string>(KINDS);
const statuses=new Set(["active","draft","final","revoked","served","archived"]);
const has=(c:OpsContext,p:string,agency="")=>scopedPermission(c.perms,p,agency);
function canWrite(c:OpsContext,kind:string,owner:string,agency:string) {
  if(kind==="warrant")return has(c,"warrants.manage",agency);
  return has(c,"records.write",agency)||(selfKinds.has(kind)&&owner===c.id&&!agency);
}
function safeData(value:unknown):Record<string,string|number|boolean> {
  const result:Record<string,string|number|boolean>={};
  for(const [key,v] of Object.entries(parseObject(value)).slice(0,40)){
    if(!/^[a-zA-Z0-9_-]{1,60}$/.test(key)||["__proto__","constructor","prototype"].includes(key))continue;
    if(typeof v==="string")result[key]=v.slice(0,5000);
    else if(typeof v==="boolean"||(typeof v==="number"&&Number.isFinite(v)))result[key]=v;
  }
  return result;
}
type Field={id:string;label:string;type:"text"|"number"|"select";required:boolean;options:string[]};
function fields(value:unknown):Field[] {
  if(!Array.isArray(value)||value.length>40)fail(400,"A template can have up to 40 fields.");
  const seen=new Set<string>();
  return value.map(raw=>{
    const f=parseObject(raw),id=textValue(f.id,60),label=textValue(f.label,100),type=String(f.type);
    if(!/^[a-zA-Z0-9_-]{1,60}$/.test(id)||seen.has(id)||!label||!["text","number","select"].includes(type))fail(400,"Invalid or duplicate template field.");
    seen.add(id);
    const options=Array.isArray(f.options)?f.options.map(x=>textValue(x,100)).filter(Boolean).slice(0,30):[];
    if(type==="select"&&!options.length)fail(400,"Select fields need options.");
    return {id,label,type:type as Field["type"],required:f.required===true,options};
  });
}
async function agencyExists(c:OpsContext,id:string) {
  if(!id)return;
  const r=await c.db.execute({sql:"SELECT id FROM agencies WHERE id=? AND agency_status='active'",args:[id]});
  if(!r.rows.length)fail(400,"Department not found.");
}
async function validateTemplate(c:OpsContext,templateId:string,kind:string,data:Record<string,string|number|boolean>,agency:string) {
  if(!templateId)return;
  const t=await c.db.execute({sql:"SELECT kind,agency_id,fields_json FROM cad_ops_templates WHERE id=?",args:[templateId]});
  if(!t.rows.length||t.rows[0].kind!==kind||t.rows[0].agency_id&&t.rows[0].agency_id!==agency)fail(400,"Template does not match the record type or department.");
  for(const f of fields(JSON.parse(String(t.rows[0].fields_json)))){
    const value=data[f.id];
    if(f.required&&(value===undefined||value===""))fail(400,f.label+" is required.");
    if(value!==undefined&&value!==""){
      if(f.type==="number"&&!Number.isFinite(Number(value)))fail(400,f.label+" must be a number.");
      if(f.type==="select"&&!f.options.includes(String(value)))fail(400,"Invalid value for "+f.label+".");
    }
  }
}
export async function recordRoutes(c:OpsContext):Promise<Response|null> {
  const [section,id]=c.path,method=c.request.method;
  if(section==="templates"){
    if(!id&&method==="GET"){
      const r=await c.db.execute("SELECT * FROM cad_ops_templates ORDER BY name");
      const visible=r.rows.filter(t=>!t.agency_id||has(c,"records.read",String(t.agency_id))||has(c,"records.write",String(t.agency_id))||has(c,"warrants.manage",String(t.agency_id)));
      return reply({ok:true,templates:visible.map(t=>({...t,fields:JSON.parse(String(t.fields_json))}))});
    }
    if(id){
      if(!validId(id))fail(400,"Invalid template ID.");
      const existing=await c.db.execute({sql:"SELECT agency_id FROM cad_ops_templates WHERE id=?",args:[id]});
      if(!existing.rows.length)fail(404,"Template not found.");
      if(!has(c,"records.write",String(existing.rows[0].agency_id??"")))fail(403,"Template permission required.");
    }
    if((!id&&method==="POST")||(id&&method==="PUT")){
      if(id&&!validId(id))fail(400,"Invalid template ID.");
      const b=await body(c.request),name=textValue(b.name,120),kind=textValue(b.kind,30),agency=textValue(b.agencyId,80);
      if(!name||!kinds.has(kind))fail(400,"Enter a name and record type.");
      if(!has(c,"records.write",agency))fail(403,"Template permission required.");
      await agencyExists(c,agency);
      const f=fields(b.fields),templateId=id||crypto.randomUUID();
      await c.db.execute({sql:"INSERT INTO cad_ops_templates(id,agency_id,name,kind,fields_json,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET agency_id=excluded.agency_id,name=excluded.name,kind=excluded.kind,fields_json=excluded.fields_json,updated_at=excluded.updated_at",
        args:[templateId,agency||null,name,kind,JSON.stringify(f),now()]});
      await audit(c.db,c.id,"template.saved",templateId);return reply({ok:true,id:templateId});
    }
    if(id&&method==="DELETE"){
      const r=await c.db.execute({sql:"DELETE FROM cad_ops_templates WHERE id=?",args:[id]});
      if(!r.rowsAffected)fail(404,"Template not found.");
      await audit(c.db,c.id,"template.deleted",id);return reply({ok:true});
    }
    return fail(405,"Unsupported template action.");
  }
  if(section!=="records")return null;
  if(!id&&method==="GET"){
    const kind=c.url.searchParams.get("kind")??"",q=(c.url.searchParams.get("q")??"").slice(0,100),agency=(c.url.searchParams.get("agency")??"").slice(0,80);
    if(kind&&!kinds.has(kind))fail(400,"Unknown record type.");
    const mine=c.url.searchParams.get("mine")==="1";
    const globalRead=has(c,"records.read")||has(c,"records.write"),globalWarrants=has(c,"warrants.manage");
    const readScopes=permissionScopes(c.perms,"records.read","records.write"),warrantScopes=permissionScopes(c.perms,"warrants.manage");
    const r=await c.db.execute({sql:"SELECT * FROM cad_ops_records WHERE (?='' OR kind=?) AND (?='' OR agency_id=?) AND (?=1 OR (kind='warrant' AND ?=1) OR agency_id IN (SELECT value FROM json_each(?)) OR (kind='warrant' AND agency_id IN (SELECT value FROM json_each(?))) OR (owner_id=? AND kind IN ('civilian','vehicle','license'))) AND (?=0 OR owner_id=?) AND (instr(lower(title),lower(?))>0 OR instr(lower(data_json),lower(?))>0) ORDER BY updated_at DESC LIMIT 100",
      args:[kind,kind,agency,agency,globalRead?1:0,globalWarrants?1:0,JSON.stringify(readScopes),JSON.stringify(warrantScopes),c.id,mine?1:0,c.id,q,q]});
    if(!mine&&(globalRead||globalWarrants||readScopes.length||warrantScopes.length))
      await audit(c.db,c.id,"records.searched","records",{kind:kind||"all"});
    return reply({ok:true,records:r.rows.map(row=>({...row,data:parseObject(row.data_json)}))});
  }
  if(!id&&method==="POST"){
    const b=await body(c.request),kind=textValue(b.kind,30) as RecordKind,title=textValue(b.title,160);
    if(!kinds.has(kind)||!title)fail(400,"Choose a record type and title.");
    const agency=textValue(b.agencyId,80);
    if(!canWrite(c,kind,c.id,agency))fail(403,"You cannot create this record.");
    const data=safeData(b.data);
    const templateId=textValue(b.templateId??data.templateId,80);
    await agencyExists(c,agency);
    if(templateId)data.templateId=templateId;else delete data.templateId;
    await validateTemplate(c,templateId,kind,data,agency);
    const recordId=crypto.randomUUID(),stamp=now();
    if(kind==="civilian"){
      const r=await c.db.execute({sql:"INSERT INTO cad_ops_records(id,kind,agency_id,owner_id,title,status,data_json,created_at,updated_at) SELECT ?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM cad_ops_records WHERE owner_id=? AND kind='civilian' AND status!='archived')<?",
        args:[recordId,kind,agency||null,c.id,title,"active",JSON.stringify(data),stamp,stamp,c.id,c.settings.characterLimit]});
      if(!r.rowsAffected)fail(409,"Character limit reached.");
    } else await c.db.execute({sql:"INSERT INTO cad_ops_records(id,kind,agency_id,owner_id,title,status,data_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
      args:[recordId,kind,agency||null,c.id,title,kind==="warrant"?"draft":"active",JSON.stringify(data),stamp,stamp]});
    await audit(c.db,c.id,"record.changed",recordId,{kind});return reply({ok:true,id:recordId},201);
  }
  if(!id||!validId(id))return fail(404,"Record not found.");
  const found=await c.db.execute({sql:"SELECT * FROM cad_ops_records WHERE id=?",args:[id]});
  const row=found.rows[0];if(!row)fail(404,"Record not found.");
  const kind=String(row.kind),recordOwner=String(row.owner_id);
  const recordAgency=String(row.agency_id??"");
  if(!canWrite(c,kind,recordOwner,recordAgency))fail(403,"You cannot change this record.");
  if(method==="DELETE"){
    await c.db.execute({sql:"UPDATE cad_ops_records SET status='archived',updated_at=? WHERE id=?",args:[now(),id]});
    await audit(c.db,c.id,"record.changed",id,{kind,status:"archived"});return reply({ok:true});
  }
  if(method==="PATCH"){
    const b=await body(c.request),title=textValue(b.title??row.title,160),status=textValue(b.status??row.status,20);
    if(!title||!statuses.has(status))fail(400,"Invalid title or status.");
    if(kind==="warrant"&&status==="active"&&!has(c,"warrants.manage",recordAgency))fail(403,"Warrant permission required.");
    const data=b.data===undefined?safeData(row.data_json):safeData(b.data);
    await validateTemplate(c,String(data.templateId??""),kind,data,String(row.agency_id??""));
    await c.db.execute({sql:"UPDATE cad_ops_records SET title=?,status=?,data_json=?,updated_at=? WHERE id=?",args:[title,status,JSON.stringify(data),now(),id]});
    await audit(c.db,c.id,"record.changed",id,{kind,status});return reply({ok:true});
  }
  return fail(405,"Unsupported record action.");
}
