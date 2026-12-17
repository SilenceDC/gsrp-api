import type { CadOpsEnv, OpsDb } from "./cad-operations-store";
import type { Settings } from "./cad-operations-core";
export class ApiError extends Error {
  constructor(public status:number,message:string){super(message);}
}
export function fail(status:number,message:string):never {throw new ApiError(status,message);}
export function requirePermission(p:Set<string>,permission:string) {
  if(!p.has("*")&&!p.has(permission))fail(403,"Permission required: "+permission);
}
export function reply(data:unknown,status=200) {
  return new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}});
}
export async function body(request:Request):Promise<Record<string,unknown>> {
  if(Number(request.headers.get("content-length")??0)>65536)fail(413,"Request is too large.");
  const text=await request.text();
  if(text.length>65536)fail(413,"Request is too large.");
  try {
    const value=JSON.parse(text);
    if(!value||typeof value!=="object"||Array.isArray(value))fail(400,"Expected a JSON object.");
    return value as Record<string,unknown>;
  }catch(e){if(e instanceof ApiError)throw e;return fail(400,"Invalid JSON.");}
}
export const validId=(s:string)=>/^[a-zA-Z0-9:_-]{1,120}$/.test(s);
export type OpsContext={
  request:Request; url:URL; path:string[]; env:CadOpsEnv; db:OpsDb; id:string;
  account:Record<string,unknown>|null; perms:Set<string>; settings:Settings;
  getLive:()=>Promise<Response>
};
