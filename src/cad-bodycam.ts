import { body, fail, reply, validId, type OpsContext } from "./cad-api-utils";
import { audit, now } from "./cad-operations-store";
import { textValue } from "./cad-operations-core";

const MAX_BYTES=25*1024*1024;
export async function bodycamRoutes(c:OpsContext):Promise<Response|null> {
  const [section,id,action]=c.path,method=c.request.method;
  if(section==="bodycam-live"&&method==="POST"){
    if(!c.account)fail(403,"Verify your Roblox account first.");
    const b=await body(c.request);
    if(b.active===true)await c.db.execute({sql:"INSERT INTO cad_ops_bodycam_live(discord_id,expires_at) VALUES (?,?) ON CONFLICT(discord_id) DO UPDATE SET expires_at=excluded.expires_at",args:[c.id,Date.now()+75000]});
    else if(b.active===false)await c.db.execute({sql:"DELETE FROM cad_ops_bodycam_live WHERE discord_id=?",args:[c.id]});
    else fail(400,"Set active to true or false.");
    return reply({ok:true});
  }
  if(section!=="bodycams")return null;
  if(!id&&method==="GET"){
    const canView=c.perms.has("*")||c.perms.has("bodycam.view");
    const r=await c.db.execute({sql:"SELECT id,owner_id,title,content_type,size,shared,created_at FROM cad_ops_bodycams WHERE owner_id=? OR (?=1 AND shared=1) ORDER BY created_at DESC LIMIT 100",args:[c.id,canView?1:0]});
    return reply({ok:true,bodycams:r.rows});
  }
  if(!id&&method==="POST"){
    if(!c.account)fail(403,"Verify your Roblox account first.");
    if(!c.env.BODYCAM_BUCKET)fail(503,"Bodycam storage is not configured.");
    const type=(c.request.headers.get("content-type")??"").split(";")[0].toLowerCase();
    const length=Number(c.request.headers.get("content-length"));
    if(!["video/webm","video/mp4"].includes(type))fail(415,"Use a WebM or MP4 recording.");
    if(!Number.isSafeInteger(length)||length<1||length>MAX_BYTES||!c.request.body)fail(413,"Recording must be at most 25 MB.");
    const title=textValue(c.url.searchParams.get("title"),100)||"Bodycam recording",recordId=crypto.randomUUID();
    const key="bodycams/"+recordId+(type==="video/mp4"?".mp4":".webm");
    await c.env.BODYCAM_BUCKET.put(key,c.request.body,{httpMetadata:{contentType:type}});
    try{
      await c.db.execute({sql:"INSERT INTO cad_ops_bodycams(id,owner_id,object_key,title,content_type,size,shared,created_at) VALUES (?,?,?,?,?,?,0,?)",args:[recordId,c.id,key,title,type,length,now()]});
    }catch(error){await c.env.BODYCAM_BUCKET.delete(key);throw error;}
    await audit(c.db,c.id,"bodycam.created",recordId);return reply({ok:true,id:recordId},201);
  }
  if(!id||!validId(id))return fail(404,"Recording not found.");
  const found=await c.db.execute({sql:"SELECT * FROM cad_ops_bodycams WHERE id=?",args:[id]});
  const row=found.rows[0];if(!row)fail(404,"Recording not found.");
  const mine=row.owner_id===c.id, mayView=mine||(Number(row.shared)===1&&(c.perms.has("*")||c.perms.has("bodycam.view")));
  if(action==="video"&&method==="GET"){
    if(!mayView)fail(403,"Recording is private.");
    if(!c.env.BODYCAM_BUCKET)fail(503,"Bodycam storage is not configured.");
    const size=Number(row.size),range=c.request.headers.get("range");
    let offset=0,length=size;
    if(range){
      const match=range.match(/^bytes=(\d*)-(\d*)$/);
      if(!match||(!match[1]&&!match[2]))return new Response(null,{status:416,headers:{"content-range":"bytes */"+size}});
      if(!match[1]){length=Math.min(size,Number(match[2]));offset=size-length;}
      else {offset=Number(match[1]);length=Math.min(size-1,match[2]?Number(match[2]):size-1)-offset+1;}
      if(offset<0||offset>=size||length<=0)return new Response(null,{status:416,headers:{"content-range":"bytes */"+size}});
    }
    const object=await c.env.BODYCAM_BUCKET.get(String(row.object_key),range?{range:{offset,length}}:undefined);
    if(!object)return fail(404,"Recording file not found.");
    const headers=new Headers({"content-type":String(row.content_type),"cache-control":"private, no-store","accept-ranges":"bytes","content-length":String(length),"x-content-type-options":"nosniff"});
    if(range)headers.set("content-range","bytes "+offset+"-"+(offset+length-1)+"/"+size);
    return new Response(object.body,{status:range?206:200,headers});
  }
  if(!mine)fail(403,"Only the recording owner can change sharing or delete it.");
  if(!action&&method==="PATCH"){
    const b=await body(c.request);if(typeof b.shared!=="boolean")fail(400,"Set shared to true or false.");
    await c.db.execute({sql:"UPDATE cad_ops_bodycams SET shared=? WHERE id=?",args:[b.shared?1:0,id]});
    await audit(c.db,c.id,"bodycam.sharing",id,{shared:b.shared});return reply({ok:true});
  }
  if(!action&&method==="DELETE"){
    if(!c.env.BODYCAM_BUCKET)fail(503,"Bodycam storage is not configured.");
    await c.env.BODYCAM_BUCKET.delete(String(row.object_key));
    await c.db.execute({sql:"DELETE FROM cad_ops_bodycams WHERE id=?",args:[id]});
    await audit(c.db,c.id,"bodycam.deleted",id);return reply({ok:true});
  }
  return fail(405,"Unsupported recording action.");
}
