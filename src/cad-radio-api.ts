import { body, fail, reply, requirePermission, validId, type OpsContext } from "./cad-api-utils";
import { PERMISSIONS, textValue } from "./cad-operations-core";
import { audit } from "./cad-operations-store";

const permissionSet=new Set<string>(PERMISSIONS);
function radioStub(c:OpsContext,id:string) {
  if(!c.env.CAD_RADIO)fail(503,"Radio is not configured.");
  return c.env.CAD_RADIO.get(c.env.CAD_RADIO.idFromName("radio:"+id));
}
async function channel(c:OpsContext,id:string) {
  requirePermission(c.perms,"radio.use");
  if(!validId(id))fail(404,"Radio channel not found.");
  const r=await c.db.execute({sql:"SELECT * FROM cad_ops_radio WHERE id=?",args:[id]});
  if(!r.rows.length)fail(404,"Radio channel not found.");
  requirePermission(c.perms,String(r.rows[0].permission));return r.rows[0];
}
export async function radioRoutes(c:OpsContext):Promise<Response|null> {
  const [section,id,action]=c.path,method=c.request.method;
  if(section==="codes"){
    if(!id&&method==="GET"){
      const r=await c.db.execute("SELECT * FROM cad_ops_codes ORDER BY label");return reply({ok:true,codes:r.rows});
    }
    requirePermission(c.perms,"radio.manage");
    if((!id&&method==="POST")||(id&&method==="PUT")){
      const b=await body(c.request),key=textValue(id||b.id,30),label=textValue(b.label,100),tone=textValue(b.tone,10)||"none";
      if(!/^[a-zA-Z0-9_-]{1,30}$/.test(key)||!label||!["none","single","double"].includes(tone))fail(400,"Invalid code.");
      await c.db.execute({sql:"INSERT INTO cad_ops_codes(id,label,description,tone) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET label=excluded.label,description=excluded.description,tone=excluded.tone",args:[key,label,textValue(b.description,300),tone]});
      await audit(c.db,c.id,"code.saved",key);return reply({ok:true});
    }
    if(id&&method==="DELETE"){
      await c.db.execute({sql:"DELETE FROM cad_ops_codes WHERE id=?",args:[id]});await audit(c.db,c.id,"code.deleted",id);return reply({ok:true});
    }
    return fail(405,"Unsupported code action.");
  }
  if(section==="panic"&&method==="POST"){
    requirePermission(c.perms,"radio.use");
    const b=await body(c.request),channelId=textValue(b.channelId,50);
    if(channelId){
      await channel(c,channelId);
      await radioStub(c,channelId).fetch(new Request("https://radio.internal/tone",{method:"POST",
        body:JSON.stringify({code:"PANIC",label:"Panic alert",tone:"double"})}));
    }
    await audit(c.db,c.id,"panic",c.id,{channelId});
    return reply({ok:true});
  }
  if(section!=="radio")return null;
  if(!id&&method==="GET"){
    const r=await c.db.execute("SELECT * FROM cad_ops_radio ORDER BY group_name,name");
    return reply({ok:true,channels:r.rows.filter(r=>c.perms.has("*")||c.perms.has("radio.manage")||(c.perms.has("radio.use")&&c.perms.has(String(r.permission))))});
  }
  if(id==="assist"&&method==="POST"){
    requirePermission(c.perms,"radio.use");
    if(!c.settings.aiEnabled||!c.env.AI)fail(503,"Dispatch AI is disabled.");
    const b=await body(c.request),text=textValue(b.text,1500);
    if(!text)fail(400,"Enter a dispatch summary.");
    const ai=c.env.AI as unknown as {run:(model:string,input:unknown)=>Promise<{response?:string}>};
    const output=await ai.run("@cf/meta/llama-3.1-8b-instruct",{messages:[
      {role:"system",content:"You assist a fictional roleplay dispatcher. Summarize the supplied call and suggest a concise, neutral radio message. Do not invent facts. A human must review it."},
      {role:"user",content:text}
    ],max_tokens:250});
    const result=textValue(output.response,3000);
    if(!result)fail(502,"The assistant returned no message.");
    await audit(c.db,c.id,"radio.assisted","radio");return reply({ok:true,suggestion:result});
  }
  if(id&&action==="join"&&method==="GET"){
    await channel(c,id);
    if(c.request.headers.get("upgrade")?.toLowerCase()!=="websocket")fail(426,"WebSocket upgrade required.");
    const headers=new Headers(c.request.headers);
    headers.set("x-cad-radio-label",String(c.account?.roblox_username??c.id));
    return radioStub(c,id).fetch(new Request(c.request,{headers}));
  }
  if(id&&action==="tone"&&method==="POST"){
    await channel(c,id);
    const b=await body(c.request),code=textValue(b.code,30);
    const r=await c.db.execute({sql:"SELECT id,label,tone FROM cad_ops_codes WHERE id=?",args:[code]});
    const row=r.rows[0];if(!row||row.tone==="none")fail(404,"No tone configured for that code.");
    const response=await radioStub(c,id).fetch(new Request("https://radio.internal/tone",{method:"POST",body:JSON.stringify(row)}));
    if(!response.ok)fail(503,"Could not send tone.");
    await audit(c.db,c.id,"tone",id,{code});return reply({ok:true});
  }
  if(id&&action==="message"&&method==="POST"){
    await channel(c,id);
    const b=await body(c.request),text=textValue(b.text,500);
    if(!text)fail(400,"Enter a radio message.");
    const response=await radioStub(c,id).fetch(new Request("https://radio.internal/message",{method:"POST",
      body:JSON.stringify({label:String(c.account?.roblox_username??c.id),text})}));
    if(!response.ok)fail(503,"Could not send radio message.");
    await audit(c.db,c.id,"radio.message",id);return reply({ok:true});
  }
  requirePermission(c.perms,"radio.manage");
  if((!id&&method==="POST")||(id&&!action&&method==="PUT")){
    const b=await body(c.request),key=textValue(id||b.id,50),name=textValue(b.name,80),permission=textValue(b.permission,40)||"radio.use";
    if(!/^[a-zA-Z0-9_-]{1,50}$/.test(key)||!name||!permissionSet.has(permission))fail(400,"Invalid channel.");
    await c.db.execute({sql:"INSERT INTO cad_ops_radio(id,name,frequency,group_name,permission) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,frequency=excluded.frequency,group_name=excluded.group_name,permission=excluded.permission",
      args:[key,name,textValue(b.frequency,30),textValue(b.group,60),permission]});
    await audit(c.db,c.id,"radio.channel.saved",key);return reply({ok:true});
  }
  if(id&&!action&&method==="DELETE"){
    await c.db.execute({sql:"DELETE FROM cad_ops_radio WHERE id=?",args:[id]});await audit(c.db,c.id,"radio.channel.deleted",id);return reply({ok:true});
  }
  return fail(405,"Unsupported radio action.");
}
