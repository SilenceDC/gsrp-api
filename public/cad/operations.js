import { mountRadio } from "./operations-radio.js";
import { mountAdmin } from "./operations-admin.js";

const base="/api/v1/cad/operations/";
const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const markdown=v=>esc(v).replace(/`([^`\n]+)`/g,"<code>$1</code>").replace(/\*\*([^*\n]+)\*\*/g,"<strong>$1</strong>").replace(/\*([^*\n]+)\*/g,"<em>$1</em>");
const el=id=>document.getElementById(id);
async function api(path,method="GET",data){
  const res=await fetch(base+path,{method,headers:data===undefined?{}:{"content-type":"application/json"},body:data===undefined?undefined:JSON.stringify(data),signal:AbortSignal.timeout(20000),cache:"no-store"});
  let out;try{out=await res.json();}catch{throw new Error("The CAD service is unavailable.");}
  if(!res.ok||!out.ok)throw new Error(out.error||"Request failed.");
  return out;
}
const button=(label,action,extra="",cls="")=>'<button type="button" class="ops-btn '+cls+'" data-op="'+esc(action)+'" '+extra+'>'+esc(label)+'</button>';
const field=(label,name,value="",type="text",extra="")=>'<label class="ops-field">'+esc(label)+'<input type="'+type+'" name="'+esc(name)+'" value="'+esc(value)+'" '+extra+'></label>';
const area=(label,name,value="",extra="")=>'<label class="ops-field">'+esc(label)+'<textarea name="'+esc(name)+'" '+extra+'>'+esc(value)+'</textarea></label>';
const select=(label,name,options,value="",extra="")=>'<label class="ops-field">'+esc(label)+'<select name="'+esc(name)+'" '+extra+'>'+options.map(([k,v])=>'<option value="'+esc(k)+'" '+(String(k)===String(value)?"selected":"")+'>'+esc(v)+'</option>').join("")+'</select></label>';
const card=(title,body,actions="")=>'<section class="ops-card"><div class="ops-row" style="justify-content:space-between"><h2>'+esc(title)+'</h2><div class="ops-row">'+actions+'</div></div>'+body+'</section>';
const empty=message=>'<p class="ops-muted">'+esc(message)+'</p>';
let toastTimer;
function toast(message){
  let box=el("ops-toast");if(!box){box=document.createElement("div");box.id="ops-toast";box.className="ops-banner";box.style.cssText="position:fixed;right:18px;bottom:15px;z-index:10000;max-width:380px;color:#e4edf9";document.body.append(box);}
  box.textContent=message;box.hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>box.hidden=true,4500);
}
function modal(title,html,onSubmit,setup){
  const d=document.createElement("dialog");d.className="ops-dialog";
  d.innerHTML='<form><h2>'+esc(title)+'</h2>'+html+'<div class="ops-error" role="alert"></div><div class="ops-row"><button class="ops-btn primary" type="submit">Save</button><button class="ops-btn" type="button" data-cancel>Close</button></div></form>';
  document.body.append(d);
  const form=d.querySelector("form"),error=d.querySelector(".ops-error");
  d.querySelector("[data-cancel]").onclick=()=>d.close();
  d.addEventListener("close",()=>d.remove(),{once:true});
  form.onsubmit=async e=>{
    e.preventDefault();error.textContent="";const submit=form.querySelector("[type=submit]");submit.disabled=true;
    try{await onSubmit(new FormData(form),form,d);d.close();await refreshCurrent();}
    catch(err){error.textContent=err.message||"Unable to save.";}
    finally{submit.disabled=false;}
  };
  if(setup)setup(form,d);d.showModal();return d;
}
function preview(title,html){
  const d=document.createElement("dialog");d.className="ops-dialog";d.innerHTML='<h2>'+esc(title)+'</h2>'+html+'<div class="ops-row"><button class="ops-btn" type="button" data-preview-close>Close</button></div>';
  document.body.append(d);d.querySelector("[data-preview-close]").onclick=()=>d.close();d.addEventListener("close",()=>d.remove(),{once:true});d.showModal();return d;
}
let boot=null,current="overview",generation=0,recording=null,recordFilter="",recordQuery="",recordAgency="",departmentId="",searchTimer;
const ctx={api,esc,el,button,field,area,select,card,empty,modal,preview,toast,refresh:()=>refreshCurrent(),get boot(){return boot;}};
const radio=mountRadio(ctx),admin=mountAdmin(ctx);
ctx.openRadio=admin.openRadio;
const views={
  dispatch:["Dispatch","Dispatch panel","Coordinate calls and assign active units.","M4 5h16v14H4z M8 9h8 M8 13h5"],
  radio:["Radio","Radio channels","Join a channel and use push-to-talk.","M8 3v18 M5 7h6 M14 8a6 6 0 0 1 0 8 M17 5a10 10 0 0 1 0 14"],
  records:["Records","Records","Search reports, licenses and warrants.","M6 3h10l4 4v14H6z M9 11h8 M9 15h8"],
  civilian:["Civilian","Civilian workspace","Manage your characters and submit calls.","M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M4 21c0-5 3-8 8-8s8 3 8 8"],
  bodycams:["Bodycams","Bodycam recordings","Record privately and choose what to share.","M3 7h13v10H3z M16 10l5-3v10l-5-3z"],
  departments:["Departments","Department workspace","View rosters and department shouts.","M3 21h18 M5 21V8l7-5 7 5v13 M9 12h6 M9 16h6"],
  "ops-admin":["CAD settings","CAD settings","Configure access, automation and integrations.","M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M12 2v3 M12 19v3 M2 12h3 M19 12h3"]
};
for(const [key,[crumb,title,desc,icon]] of Object.entries(views)){
  window.cadRegisterView(key,[crumb,title,desc]);
  const b=document.createElement("button");b.type="button";b.dataset.view=key;
  b.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="'+icon+'"/></svg><span>'+esc(crumb)+'</span>';
  if(key==="ops-admin"){b.hidden=true;b.classList.add("ops-hidden");}
  el("nav").insertBefore(b,el("nav").querySelector("a[href*='dashboard']")||null);
  const section=document.createElement("section");section.className="section-view";section.id="view-"+key;
  section.innerHTML='<div class="ops-wrap" id="ops-'+key+'"></div>';document.querySelector(".content").append(section);
}
const banner=document.createElement("div");banner.className="ops-banner";banner.id="ops-banner";banner.hidden=true;
document.querySelector(".content").insertBefore(banner,document.querySelector(".content").firstChild);
function has(p){return !!boot&&(boot.permissions.includes("*")||boot.permissions.some(v=>v===p||v.startsWith(p+"@")));}
function hasFor(p,agency){return !!boot&&(boot.permissions.includes("*")||boot.permissions.includes(p)||!!agency&&boot.permissions.includes(p+"@"+agency));}
function departmentKind(g){
  const type=String((g?.agency_type||"")+" "+(g?.name||"")).toLowerCase();
  if(/ems|medical|ambulance/.test(type))return "medical";
  if(/fire/.test(type))return "fire";
  if(/dot|transport/.test(type))return "license";
  if(/police|sheriff|law|gsp|fbi|homeland|security/.test(type))return "police";
  return "";
}
function readiness(){
  const needed=boot&&((boot.settings.requireClock&&!boot.clockedIn)||(boot.settings.requireBodycam&&!recording));
  if(!needed&&!recording){banner.hidden=true;return;}
  banner.hidden=false;banner.innerHTML='<div class="ops-row"><strong>'+(recording?"● Bodycam recording":"CAD access requirements")+'</strong>'+
    (boot?.settings.requireClock?button(boot.clockedIn?"Clock out":"Clock in","clock"):"")+
    (recording?button("Stop recording","stop","","danger"):boot?.settings.requireBodycam?(boot.bodycamStorage?button("Start bodycam","record","","primary"):empty("Recording is unavailable. Ask a CAD administrator to disable the bodycam requirement.")):"")+'</div>';
}
async function loadBoot(){
  try{boot=await api("bootstrap");}
  catch{boot=null;}
  const a=document.querySelector('[data-view="ops-admin"]');a.hidden=!has("*");a.classList.toggle("ops-hidden",!has("*"));
  readiness();
}
async function refreshCurrent(){
  if(!views[current])return;
  const token=++generation,root=el("ops-"+current);
  if(!boot){root.innerHTML=card("Sign in required",'<a class="ops-btn" href="/auth/discord?next=%2Fcad%2F">Sign in with Discord</a><p>Verify your Roblox account to use these tools.</p>');return;}
  root.innerHTML=empty("Loading…");
  try{
    if(current==="radio")await radio.render(root);
    else if(current==="ops-admin")await admin.render(root);
    else {
      const html=await renderView(current);
      if(token===generation)root.innerHTML=html;
    }
  }catch(err){if(token===generation)root.innerHTML=card("Unable to load",empty(err.message)+button("Try again","refresh"));}
}
async function renderView(view){
  if(view==="dispatch"){
    const {calls}=await api("calls");
    ctx.callRows=calls;
    const rows=calls.map(c=>{
      const assigned=c.assignments.map(a=>esc(a.callsign)+' '+button("Release","release",'data-id="'+esc(c.id)+'" data-unit="'+esc(a.unit_id)+'"')).join(" ");
      const actions=c.status==="open"?(has("dispatch.manage")?button("Assign unit","assign",'data-id="'+esc(c.id)+'"')+button("Edit","edit-call",'data-id="'+esc(c.id)+'"')+ (c.source!=="erlc"?button("Close call","close-call",'data-id="'+esc(c.id)+'"',"danger"):""):"")+
        (boot.settings.selfDispatch&&has("dispatch.self")?button("Self-dispatch","self-assign",'data-id="'+esc(c.id)+'"'):""):"";
      const locate=c.x!==null&&c.z!==null?button("Show on map","locate-call",'data-id="'+esc(c.id)+'"'):"";
      return '<div class="ops-line"><div class="ops-row"><strong>'+esc(c.number+" · "+c.title)+'</strong><span class="ops-tag">'+esc(c.status+" · P"+c.priority)+'</span></div><div class="ops-muted">'+esc([c.team,c.location,c.code].filter(Boolean).join(" · "))+'</div><p>'+esc(c.description)+'</p><div class="ops-row">'+assigned+actions+locate+button("Call notes","call-notes",'data-id="'+esc(c.id)+'"')+'</div></div>';
    }).join("");
    return card("Calls",rows||empty("No calls yet."),has("dispatch.manage")?button("New dispatch","new-call","","primary"):"");
  }
  if(view==="records"||view==="civilian"){
    const kind=view==="civilian"?"civilian":recordFilter;
    const params=new URLSearchParams();if(kind)params.set("kind",kind);if(view==="civilian")params.set("mine","1");else {if(recordQuery)params.set("q",recordQuery);if(recordAgency)params.set("agency",recordAgency);}
    const {records}=await api("records?"+params);
    if(view==="records"&&(has("records.read")||has("records.write")||has("warrants.manage")))
      ctx.agencies=(await api("departments")).agencies||[];
    const kinds=view==="civilian"?[["civilian","Character"],["vehicle","Vehicle"],["license","License"]]:
      [["police","Police report"],["fire","Fire report"],["medical","Medical report"],["warrant","Warrant"],["civilian","Character"],["vehicle","Vehicle"],["license","License"]];
    const filters=view==="records"?select("Record type","filter",[["","All records"],...kinds],kind,'id="ops-record-kind"')+
      select("Department","agency",[["","All departments"],...(ctx.agencies||[]).map(a=>[a.id,a.name])],recordAgency,'id="ops-record-agency"')+field("Search","q",recordQuery,"search",'id="ops-record-search"'):"";
    const rows=records.map(r=>{
      const canEdit=r.kind==="warrant"?hasFor("warrants.manage",r.agency_id):hasFor("records.write",r.agency_id)||r.owner_id===boot.discordId&&!r.agency_id&&["civilian","vehicle","license"].includes(r.kind);
      return '<div class="ops-line"><div class="ops-row"><strong>'+esc(r.title)+'</strong><span class="ops-tag">'+esc(r.kind+" · "+r.status)+'</span></div><div class="ops-row">'+button("View","record-view",'data-id="'+esc(r.id)+'"')+
        (canEdit?button("Edit","record-edit",'data-id="'+esc(r.id)+'"')+button("Archive","record-archive",'data-id="'+esc(r.id)+'"',"danger"):"")+'</div></div>';
    }).join("");
    ctx.recordRows=records;
    let extra="";
    if(view==="civilian"){
      const [v,l]=await Promise.all([api("records?kind=vehicle&mine=1"),api("records?kind=license&mine=1")]);ctx.recordRows.push(...v.records,...l.records);
      extra=card("Vehicles and licenses",[...v.records,...l.records].map(r=>'<div class="ops-line"><strong>'+esc(r.title)+'</strong><div>'+button("View","record-view",'data-id="'+esc(r.id)+'"')+button("Edit","record-edit",'data-id="'+esc(r.id)+'"')+button("Archive","record-archive",'data-id="'+esc(r.id)+'"',"danger")+'</div></div>').join("")||empty("No vehicles or licenses."),button("Add vehicle","new-record",'data-kind="vehicle"')+button("Add license","new-record",'data-kind="license"'));
      extra+=card("Emergency call",empty("Submit a roleplay call to the CAD."),button("Submit call","emergency","","primary"));
    }
    const create=view==="civilian"||has("records.write")||has("warrants.manage");
    return card(view==="civilian"?"Characters":"Record lookup",'<div class="ops-stack">'+filters+(rows||empty("No matching records."))+'</div>',(create?button(view==="civilian"?"New character":"New record","new-record",'data-kind="'+(view==="civilian"?"civilian":has("records.write")?"police":"warrant")+'"',"primary"):"")+(view==="records"&&has("records.write")?button("Manage templates","templates"):""))+extra;
  }
  if(view==="bodycams"){
    if(!boot.bodycamStorage)return card("Bodycams are disabled",empty("This server has not enabled recording storage."));
    const {bodycams}=await api("bodycams");
    return card("Record a bodycam",empty("Choose a screen or window in your browser. Stopping uploads the recording privately, up to 25 MB."),button(recording?"Stop recording":"Start recording",recording?"stop":"record","",recording?"danger":"primary"))+
      card("Recordings",bodycams.map(r=>'<div class="ops-line"><strong>'+esc(r.title)+'</strong><span class="ops-muted">'+esc(new Date(r.created_at).toLocaleString())+' · '+Math.ceil(r.size/1024)+' KB · '+(r.shared?"Shared":"Private")+'</span><div class="ops-row">'+button("Play","video",'data-id="'+esc(r.id)+'"')+
        (r.owner_id===boot.discordId?button(r.shared?"Make private":"Share with authorized viewers","share",'data-id="'+esc(r.id)+'" data-shared="'+(r.shared?0:1)+'"')+button("Delete","delete-video",'data-id="'+esc(r.id)+'"',"danger"):"")+'</div></div>').join("")||empty("No recordings."));
  }
  if(view==="departments"){
    const [a,s,d]=await Promise.all([fetch("/api/v1/government/agencies").then(r=>r.json()),api("shouts"),api("departments")]);
    if(!a.ok)throw new Error(a.error||"Could not load departments.");
    ctx.agencies=[...new Map([...(a.agencies||[]),...(d.agencies||[])].filter(g=>!g.agency_status||g.agency_status==="active").map(g=>[g.id,g])).values()];
    const active=ctx.agencies.find(g=>g.id===departmentId);
    if(active){
      const kind=departmentKind(active),label={police:"Police report",fire:"Fire report",medical:"Medical report",license:"License"}[kind]||"Report";
      const canWrite=hasFor("records.write",active.id),canRead=canWrite||hasFor("records.read",active.id)||hasFor("warrants.manage",active.id);
      const actions=button("Open roster","roster",'data-id="'+esc(active.id)+'"')+
        (canRead?button("View records","department-records",'data-id="'+esc(active.id)+'"'):"")+
        (canWrite?button("New "+label,"department-new-record",'data-id="'+esc(active.id)+'" data-kind="'+esc(kind||"police")+'"',"primary"):"")+
        (hasFor("warrants.manage",active.id)?button("New warrant","department-new-record",'data-id="'+esc(active.id)+'" data-kind="warrant"'):"");
      return card(active.name,empty(active.agency_type)+ '<div class="ops-row">'+actions+'</div><div id="roster-'+esc(active.id)+'"></div>',button("All departments","all-departments"))+
        card("Department shouts",s.shouts.filter(x=>x.agency_id===active.id).map(x=>'<div class="ops-line"><p style="white-space:pre-wrap">'+markdown(x.markdown)+'</p><span class="ops-muted">'+esc(x.discord_status)+'</span></div>').join("")||empty("No shouts yet."),button("New shout","shout",'data-id="'+esc(active.id)+'"'));
    }
    return card("Departments",ctx.agencies.map(g=>'<div class="ops-line"><strong>'+esc(g.name)+'</strong><span class="ops-muted">'+esc(g.agency_type)+'</span><div class="ops-row">'+button("Open roster","roster",'data-id="'+esc(g.id)+'"')+
      button("Open workspace","open-department",'data-id="'+esc(g.id)+'"',"primary")+
      (has("records.read")||has("records.write")||has("warrants.manage")?button("Department records","department-records",'data-id="'+esc(g.id)+'"'):"")+'</div><div id="roster-'+esc(g.id)+'"></div></div>').join("")||empty("No departments available."))+
      card("Department shouts",s.shouts.map(x=>'<div class="ops-line"><strong>'+esc(x.agency_name)+'</strong><p style="white-space:pre-wrap">'+markdown(x.markdown)+'</p><span class="ops-muted">'+esc(x.discord_status)+'</span></div>').join("")||empty("No shouts yet."),button("New shout","shout","","primary"));
  }
  return "";
}
async function newCall(emergency=false){
  const codes=!emergency&&boot.settings.showCallCode?(await api("codes")).codes:[];
  const html=field("Title","title","","text","required maxlength=160")+area("Description","description")+field("ER:LC team (optional)","team","","text","maxlength=50 placeholder='Police, Sheriff, Fire, EMS or DOT'")+
    (emergency?"":select("Priority","priority",[["1","High"],["2","Medium"],["3","Low"]],"2")+(boot.settings.showCallCode?select("Call code","code",[["","None"],...codes.map(c=>[c.id,c.id+" · "+c.label])]):""))+
    field("Location / postal","location")+ '<label class="ops-field">Select location on map</label><div class="ops-map-picker"><img src="/api/v1/map-image" alt="Select a location"><i hidden></i></div>'+
    field("Map X","x","","number","step=any")+field("Map Z","z","","number","step=any");
  modal(emergency?"Submit emergency call":"New dispatch",html,async f=>{
    const v=Object.fromEntries(f);v.priority=Number(v.priority||2);
    if(v.x==="")delete v.x;if(v.z==="")delete v.z;
    await api(emergency?"emergency":"calls","POST",v);toast("Call created.");
  },form=>{
    const map=form.querySelector(".ops-map-picker");map.onclick=e=>{
      const r=map.getBoundingClientRect(),x=Math.max(0,Math.min(100,(e.clientX-r.left)/r.width*100)),y=Math.max(0,Math.min(100,(e.clientY-r.top)/r.height*100));
      const p=window.cadMapPoint(x,y);form.elements.x.value=p.x;form.elements.z.value=p.z;
      const marker=map.querySelector("i");marker.hidden=false;marker.style.left=x+"%";marker.style.top=y+"%";
    };
  });
}
async function editRecord(row=null,kind="police"){
  const {templates}=await api("templates");
  const selfView=current==="civilian",agencies=!selfView&&(has("records.write")||has("warrants.manage"))?((await api("departments")).agencies||[]):[];
  const kinds=[["civilian","Character"],["vehicle","Vehicle"],["license","License"],["police","Police report"],["fire","Fire report"],["medical","Medical report"],["warrant","Warrant"]]
    .filter(([k])=>!selfView||["civilian","vehicle","license"].includes(k));
  const needed=kind==="warrant"?"warrants.manage":"records.write";
  const defaultAgency=recordAgency&&hasFor(needed,recordAgency)?recordAgency:hasFor(needed,"")?"":agencies.find(a=>hasFor(needed,a.id))?.id||"";
  const data=row?.data||{};
  const html=select("Record type","kind",kinds,row?.kind||kind,row?"disabled":"")+field("Title","title",row?.title||"","text","required maxlength=160")+
    (!row&&agencies.length?select("Department","agencyId",[["","No department"],...agencies.map(a=>[a.id,a.name])],defaultAgency):"")+
    select("Template","templateId",[["","Default fields"],...templates.map(t=>[t.id,t.name+" · "+t.kind])],data.templateId||"")+
    '<div class="ops-stack" data-fields></div>'+ (row?select("Status","status",[["active","Active"],["draft","Draft"],["final","Final"],["revoked","Revoked"],["served","Served"],["archived","Archived"]],row.status):"");
  modal(row?"Edit record":"New record",html,async(f,form)=>{
    const selectedKind=row?.kind||f.get("kind"),values=row?{...data}:{};
    delete values.templateId;
    form.querySelectorAll("[data-value]").forEach(input=>{if(input.value!=="")values[input.dataset.value]=input.type==="number"?Number(input.value):input.value;});
    if(f.get("templateId"))values.templateId=f.get("templateId");
    const payload={kind:selectedKind,title:f.get("title"),data:values,agencyId:f.get("agencyId")||""};if(row)payload.status=f.get("status");
    await api("records"+(row?"/"+row.id:""),row?"PATCH":"POST",payload);toast("Record saved.");
  },form=>{
    const target=form.querySelector("[data-fields]"),type=form.elements.kind,tmpl=form.elements.templateId;
    function draw(initial=false){
      const k=row?.kind||type.value,agency=row?.agency_id||form.elements.agencyId?.value||"",filtered=templates.filter(t=>t.kind===k&&(!t.agency_id||t.agency_id===agency));
      const old=tmpl.value;tmpl.innerHTML=[["","Default fields"],...filtered.map(t=>[t.id,t.name])].map(([id,n])=>'<option value="'+esc(id)+'">'+esc(n)+'</option>').join("");
      if(filtered.some(t=>t.id===old))tmpl.value=old;
      const t=filtered.find(t=>t.id===tmpl.value);
      const defaults={
        civilian:[["notes","Notes"]],
        vehicle:[["plate","Plate"],["model","Model"],["color","Color"]],
        license:[["licenseNumber","License number"],["notes","Notes"]],
        warrant:[["reason","Reason"],["reference","Reference"]],
        police:[["description","Report narrative"],["reference","Reference"]],
        fire:[["description","Incident narrative"],["reference","Reference"]],
        medical:[["description","Medical report"],["reference","Reference"]]
      };
      const fields=t?t.fields:(defaults[k]||defaults.police).map(([id,label])=>({id,label,type:"text",required:false}));
      target.innerHTML=fields.map(f=>{
        const value=initial?data[f.id]??"":"",required=f.required?"required":"";
        let html=f.type==="select"?select(f.label,f.id,[["","Select…"],...f.options.map(o=>[o,o])],value,required):
          f.type==="number"?field(f.label,f.id,value,"number",required):area(f.label,f.id,value,required);
        return html.replace(/<(input|select|textarea) /,'<$1 data-value="'+esc(f.id)+'" ');
      }).join("");
    }
    type.onchange=()=>draw();tmpl.onchange=()=>draw();if(form.elements.agencyId)form.elements.agencyId.onchange=()=>draw();draw(true);
  });
}
async function startRecording(){
  if(recording)return;
  if(!boot?.bodycamStorage)throw new Error("Bodycam recording is disabled on this server.");
  if(!navigator.mediaDevices?.getDisplayMedia||!window.MediaRecorder)throw new Error("Screen recording is unavailable in this browser.");
  const stream=await navigator.mediaDevices.getDisplayMedia({video:{frameRate:15},audio:true});
  let recorder;
  try{
    const type=["video/webm;codecs=vp8,opus","video/webm","video/mp4"].find(t=>MediaRecorder.isTypeSupported(t));
    if(!type)throw new Error("No supported recording format.");
    recorder=new MediaRecorder(stream,{mimeType:type,videoBitsPerSecond:650000});
    const chunks=[];let size=0;
    recorder.ondataavailable=e=>{if(e.data.size){chunks.push(e.data);size+=e.data.size;if(size>24*1024*1024&&recorder.state==="recording")recorder.stop();}};
    recorder.onstop=async()=>{
      const active=recording;recording=null;
      if(active){clearInterval(active.heartbeat);clearTimeout(active.limit);active.stream.getTracks().forEach(t=>t.stop());}
      readiness();try{await api("bodycam-live","POST",{active:false});}catch{}
      const contentType=recorder.mimeType.split(";")[0],blob=new Blob(chunks,{type:contentType});
      try{
        const r=await fetch(base+"bodycams?title="+encodeURIComponent("Bodycam "+new Date().toLocaleString()),{method:"POST",headers:{"content-type":contentType},body:blob});
        const data=await r.json();if(!r.ok||!data.ok)throw new Error(data.error||"Upload failed.");
        toast("Recording saved privately.");await refreshCurrent();
      }catch(e){
        const url=URL.createObjectURL(blob),d=preview("Upload failed",'<p>'+esc(e.message)+'</p><a class="ops-btn" href="'+url+'" download="bodycam.'+(contentType==="video/mp4"?"mp4":"webm")+'">Download recording</a>');
        d.addEventListener("close",()=>URL.revokeObjectURL(url),{once:true});
      }
    };
    recorder.start(1000);
    recording={stream,recorder,heartbeat:null,limit:null};
    await api("bodycam-live","POST",{active:true});
    recording.heartbeat=setInterval(()=>api("bodycam-live","POST",{active:true}).catch(()=>toast("Bodycam heartbeat failed.")),30000);
    recording.limit=setTimeout(()=>{if(recorder.state==="recording")recorder.stop();},300000);
    stream.getVideoTracks()[0].onended=()=>{if(recorder.state==="recording")recorder.stop();};
    readiness();await loadBoot();await refreshCurrent();
  }catch(e){
    stream.getTracks().forEach(t=>t.stop());if(recording&&recorder?.state==="recording")recorder.stop();recording=null;throw e;
  }
}
function stopRecording(){if(recording?.recorder.state==="recording")recording.recorder.stop();}
document.addEventListener("click",async e=>{
  const b=e.target.closest("[data-op]");if(!b)return;
  const op=b.dataset.op,id=b.dataset.id;
  try{
    if(op==="refresh")return await refreshCurrent();
    if(op==="clock"){await api("clock","POST",{active:!boot.clockedIn});await loadBoot();return;}
    if(op==="record")return await startRecording();
    if(op==="stop")return stopRecording();
    if(op==="new-call")return await newCall();
    if(op==="locate-call"){
      const row=ctx.callRows.find(x=>x.id===id);if(row)window.cadFocusCall(row.x,row.z,row.assignments[0]?.unit_id);return;
    }
    if(op==="call-notes"){
      const {notes}=await api("calls/"+id+"/notes");
      const d=preview("Call notes",notes.map(n=>'<div class="ops-line"><strong>'+esc(n.author)+'</strong><p style="white-space:pre-wrap">'+esc(n.note)+'</p><span class="ops-muted">'+esc(new Date(n.created_at).toLocaleString())+'</span></div>').join("")||empty("No notes yet."));
      if(has("dispatch.manage")||boot.settings.selfDispatch&&has("dispatch.self")){
        const add=document.createElement("button");add.className="ops-btn primary";add.textContent="Add note";d.append(add);
        add.onclick=()=>{d.close();modal("Add call note",area("Note","note","","required maxlength=2000"),async f=>{await api("calls/"+id+"/notes","POST",{note:f.get("note")});});};
      }return;
    }
    if(op==="emergency")return await newCall(true);
    if(op==="assign"){
      const {units}=await api("calls/units");
      return modal("Assign unit",select("Unit","unitId",units.filter(u=>!u.callId).map(u=>[u.id,u.callsign+" · "+u.team])),async f=>{
        if(!f.get("unitId"))throw new Error("No available unit.");await api("calls/"+id+"/assign","POST",{unitId:f.get("unitId")});
      });
    }
    if(op==="edit-call"){
      const row=ctx.callRows.find(x=>x.id===id);if(!row)return;
      const codes=boot.settings.showCallCode?(await api("codes")).codes:[];
      return modal("Edit call",select("Priority","priority",[["1","High"],["2","Medium"],["3","Low"]],row.priority)+
        (boot.settings.showCallCode?select("Call code","code",[["","None"],...codes.map(c=>[c.id,c.id+" · "+c.label])],row.code):""),async f=>{
          await api("calls/"+id,"PATCH",{priority:Number(f.get("priority")),code:f.get("code")||""});
        });
    }
    if(op==="self-assign")await api("calls/"+id+"/assign","POST",{self:true});
    else if(op==="release")await api("calls/"+id+"/release","POST",{unitId:b.dataset.unit});
    else if(op==="close-call"){if(!confirm("Close this call?"))return;await api("calls/"+id,"PATCH",{status:"closed"});}
    else if(op==="new-record")return await editRecord(null,b.dataset.kind);
    else if(op==="templates")return await admin.openTemplates();
    else if(op==="record-view"){const r=ctx.recordRows.find(x=>x.id===id);if(r)preview(r.title,'<p>'+esc(r.kind+" · "+r.status)+'</p>'+Object.entries(r.data).filter(([k])=>k!=="templateId").map(([k,v])=>'<div class="ops-line"><strong>'+esc(k)+'</strong><p style="white-space:pre-wrap">'+esc(v)+'</p></div>').join(""));return;}
    else if(op==="record-edit"){const r=ctx.recordRows.find(x=>x.id===id);if(r)return await editRecord(r);}
    else if(op==="record-archive"){if(!confirm("Archive this record?"))return;await api("records/"+id,"DELETE");}
    else if(op==="video")return preview("Bodycam playback",'<video class="ops-video" controls src="'+base+"bodycams/"+encodeURIComponent(id)+'/video"></video>');
    else if(op==="share")await api("bodycams/"+id,"PATCH",{shared:b.dataset.shared==="1"});
    else if(op==="delete-video"){if(!confirm("Delete this recording permanently?"))return;await api("bodycams/"+id,"DELETE");}
    else if(op==="department-records"){
      recordAgency=id;recordQuery="";recordFilter=departmentKind(ctx.agencies.find(a=>a.id===id));
      window.cadSelectView("records");return;
    }
    else if(op==="open-department"||op==="all-departments")departmentId=op==="open-department"?id:"";
    else if(op==="department-new-record"){recordAgency=id;return await editRecord(null,b.dataset.kind);}
    else if(op==="roster"){
      const r=await fetch("/api/v1/government/agencies/"+encodeURIComponent(id)+"/members").then(x=>x.json());
      if(!r.ok)throw new Error(r.error||"Roster access denied.");
      el("roster-"+id).innerHTML='<div class="ops-table"><table><thead><tr><th>Member</th><th>Rank</th><th>Callsign</th></tr></thead><tbody>'+r.members.map(m=>'<tr><td>'+esc(m.discord_name||m.roblox_username||m.discord_id)+'</td><td>'+esc(m.role_name)+'</td><td>'+esc(m.callsign)+'</td></tr>').join("")+'</tbody></table></div>';return;
    }
    else if(op==="shout")return modal("Department shout",select("Department","agencyId",(ctx.agencies||[]).map(a=>[a.id,a.name]),id||"")+area("Message (Discord markdown)","markdown","","required maxlength=1900"),async f=>{const r=await api("shouts","POST",Object.fromEntries(f));toast("Discord delivery: "+r.discordStatus);});
    else return;
    await refreshCurrent();
  }catch(err){toast(err.message||"Operation failed.");}
});
document.addEventListener("change",e=>{if(e.target.id==="ops-record-kind"){recordFilter=e.target.value;refreshCurrent();}
  if(e.target.id==="ops-record-agency"){recordAgency=e.target.value;refreshCurrent();}});
document.addEventListener("input",e=>{if(e.target.id==="ops-record-search"){
  recordQuery=e.target.value;clearTimeout(searchTimer);
  searchTimer=setTimeout(async()=>{await refreshCurrent();const input=el("ops-record-search");if(input){input.focus();input.setSelectionRange?.(input.value.length,input.value.length);}},350);
}});
window.addEventListener("cad:view",e=>{
  current=e.detail;document.querySelector(".shell").classList.toggle("ops-custom",!!views[current]);
  if(views[current])refreshCurrent();
});
window.addEventListener("beforeunload",e=>{if(recording){e.preventDefault();e.returnValue="";}});
async function updateMapCalls(){
  if(!boot)return;
  try{const r=await api("map-calls");window.dispatchEvent(new CustomEvent("cad:map-calls",{detail:r.calls}));}catch{}
}
window.addEventListener("cad:view",e=>{if(["map","overview","incidents"].includes(e.detail))updateMapCalls();});
setInterval(()=>{
  if(document.hidden)return;
  if(["map","overview","incidents"].includes(current))updateMapCalls();
  if(current==="dispatch"&&!document.querySelector("dialog[open]"))refreshCurrent();
},15000);
await loadBoot();
if(boot)updateMapCalls();
if(views[current])refreshCurrent();
