export function mountAdmin(c){
  let tab="settings",config=null;
  const toggles=[
    ["autoDispatch","Automatically assign nearest available units"],
    ["selfDispatch","Allow self-dispatch"],
    ["showCallCode","Show call code on dispatch forms"],
    ["requireClock","Require clock-in for CAD tools"],
    ["requireBodycam","Require an active bodycam for CAD tools"],
    ["autoCharacters","Create characters for verified players"],
    ["autoRegistration","Register spawned vehicles and roleplay licenses"],
    ["aiEnabled","Enable Workers AI radio drafts"]
  ];
  const events=["call.created","call.updated","call.assigned","call.closed","tone","panic","record.changed","bodycam.created","agency.shout"];
  const kinds=[["civilian","Character"],["vehicle","Vehicle"],["license","License"],["police","Police report"],["fire","Fire report"],["medical","Medical report"],["warrant","Warrant"]];
  const act=(label,key,id="",cls="")=>'<button type="button" class="ops-btn '+cls+'" data-admin-action="'+c.esc(key)+'" data-id="'+c.esc(id)+'">'+c.esc(label)+'</button>';
  const checkbox=(label,name,checked,disabled=false)=>'<label class="ops-check"><input type="checkbox" name="'+c.esc(name)+'" '+(checked?"checked":"")+(disabled?" disabled":"")+'>'+c.esc(label)+'</label>';
  async function settings(){
    config=await c.api("admin");const s=config.settings;
    const rows=toggles.map(([k,label])=>'<div class="ops-line">'+checkbox(label,k,s[k],k==="requireBodycam"&&!c.boot?.bodycamStorage&&!s.requireBodycam)+'</div>').join("");
    return c.card("Automation and access",'<div class="ops-stack">'+rows+
      '<div class="ops-grid">'+c.field("Character limit","characterLimit",s.characterLimit,"number","min=1 max=20")+
      c.field("Units per call","unitsPerCall",s.unitsPerCall,"number","min=1 max=5")+'</div>'+
      c.field("Number format","sequenceFormat",s.sequenceFormat,"text","maxlength=60")+
      c.empty("Number formats support YYYY, MM, DD and one # block. Bodycam and clock requirements apply to officer CAD tools.")+
      (!c.boot?.bodycamStorage?c.empty(s.requireBodycam?"Recording is disabled. Turn off the bodycam requirement to restore officer CAD access.":"Bodycam recording is disabled on this server."):"")+
      '<div>'+act("Save settings","save-settings","","primary")+'</div></div>')+
      c.card("Department shout channels",Object.keys(s.shoutChannels).map(id=>'<div class="ops-line"><strong>'+c.esc(config.agencies.find(a=>a.id===id)?.name||id)+'</strong><div>'+act("Remove","remove-shout-channel",id,"danger")+'</div></div>').join("")||c.empty("No Discord channels configured."),act("Add channel","shout-channel"));
  }
  async function roles(){
    config=await c.api("admin");
    return c.card("Discord role permissions",c.empty("Choose permissions for roles in a confirmed Discord server. These grants apply to the CAD workspace." )+
      config.guilds.map(g=>'<div class="ops-line"><strong>'+c.esc(g.guild_name)+'</strong><div>'+act("Edit grants","grants",g.guild_id)+'</div></div>').join("")+
      (!config.guilds.length?c.empty("Confirm a Discord server in Government first."):""));
  }
  async function radioSettings(){
    const [r,co]=await Promise.all([c.api("radio"),c.api("codes")]);
    return c.card("Radio channels",r.channels.map(x=>'<div class="ops-line"><strong>'+c.esc(x.name)+'</strong><span class="ops-muted">'+c.esc([x.group_name,x.frequency,x.permission].filter(Boolean).join(" · "))+'</span><div>'+act("Edit","radio-edit",x.id)+act("Delete","radio-delete",x.id,"danger")+'</div></div>').join("")||c.empty("No channels."),act("Add channel","radio-new","","primary"))+
      c.card("10-codes and tones",co.codes.map(x=>'<div class="ops-line"><strong>'+c.esc(x.id+" · "+x.label)+'</strong><span class="ops-muted">'+c.esc(x.description+" · "+x.tone)+'</span><div>'+act("Edit","code-edit",x.id)+act("Delete","code-delete",x.id,"danger")+'</div></div>').join("")||c.empty("No codes."),act("Add code","code-new","","primary"));
  }
  async function templates(){
    const r=await c.api("templates");
    return c.card("Record templates",r.templates.map(t=>'<div class="ops-line"><strong>'+c.esc(t.name+" · "+t.kind)+'</strong><span class="ops-muted">'+t.fields.length+' fields</span><div>'+act("Edit","template-edit",t.id)+act("Delete","template-delete",t.id,"danger")+'</div></div>').join("")||c.empty("No templates."),act("New template","template-new","","primary"));
  }
  async function hooks(){
    const r=await c.api("admin/webhooks");
    return c.card("Webhooks",r.webhooks.map(w=>'<div class="ops-line"><strong>'+c.esc(w.host)+'</strong><span class="ops-muted">'+c.esc(w.events.join(", "))+'</span><div>'+act(w.enabled?"Disable":"Enable","hook-toggle",w.id)+act("Delete","hook-delete",w.id,"danger")+'</div></div>').join("")||c.empty("No webhooks."),act("Add webhook","hook-new","","primary"));
  }
  async function audit(){
    const r=await c.api("admin/audit");
    return c.card("Recent audit events",'<div class="ops-table"><table><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Entity</th></tr></thead><tbody>'+
      r.events.map(e=>'<tr><td>'+c.esc(new Date(e.created_at).toLocaleString())+'</td><td>'+c.esc(e.actor)+'</td><td>'+c.esc(e.action)+'</td><td>'+c.esc(e.entity)+'</td></tr>').join("")+'</tbody></table></div>');
  }
  async function render(root){
    root.innerHTML='<div class="ops-row">'+[["settings","Settings"],["roles","Role permissions"],["radio","Radio and codes"],["templates","Templates"],["hooks","Webhooks"],["audit","Audit log"]].map(([key,label])=>'<button type="button" class="ops-btn '+(tab===key?"primary":"")+'" data-admin-tab="'+key+'">'+label+'</button>').join("")+'</div>';
    const html=await ({settings,roles,radio:radioSettings,templates,hooks,audit}[tab])();
    if(!root.isConnected)return;
    root.insertAdjacentHTML("beforeend",html);
    root.onclick=async e=>{
      const t=e.target.closest("[data-admin-tab]");if(t){tab=t.dataset.adminTab;await render(root);return;}
      const b=e.target.closest("[data-admin-action]");if(!b)return;
      try{await action(b.dataset.adminAction,b.dataset.id);}catch(err){c.toast(err.message);}
    };
  }
  async function editGrants(initial){
    config=await c.api("admin");
    const guilds=config.guilds.map(g=>[g.guild_id,g.guild_name]);
    if(!guilds.length)throw new Error("Confirm a Discord server in Government first.");
    const d=c.modal("CAD role grants",c.select("Discord server","guild",guilds,initial)+'<div class="ops-stack" data-grants></div><button type="button" class="ops-btn" data-add>Add grant</button>',
      async(f,form)=>{
        if(form.dataset.loaded!=="yes")throw new Error("Wait for the Discord roles to load.");
        const guild=f.get("guild"),grants=[...form.querySelectorAll("[data-grant]")].map(r=>({roleId:r.querySelector("[data-role]").value,permission:r.querySelector("[data-permission]").value,agencyId:r.querySelector("[data-scope]").value})).filter(x=>x.roleId);
        if(!grants.length&&!confirm("Remove all CAD grants for this server?"))throw new Error("Changes were cancelled.");
        await c.api("admin/grants","PUT",{guildId:guild,grants});
      },form=>{
        let roles=[],loadVersion=0;
        const target=form.querySelector("[data-grants]");
        function add(role="",permission="radio.use",agency=""){
          const row=document.createElement("div");row.className="ops-line";row.dataset.grant="";
          row.innerHTML='<div class="ops-grid">'+c.select("Discord role","role",roles.map(r=>[r.id,r.name]),role)+
            c.select("Permission","permission",config.permissions.map(p=>[p,p]),permission)+
            c.select("Department scope","scope",[["","All departments"],...config.agencies.map(a=>[a.id,a.name])],agency)+'</div><button type="button" class="ops-btn" data-remove>Remove</button>';
          row.querySelector("[name=role]").dataset.role="";row.querySelector("[name=permission]").dataset.permission="";
          const scope=row.querySelector("[name=scope]"),perm=row.querySelector("[data-permission]");scope.dataset.scope="";
          function updateScope(){scope.disabled=!config.scopedPermissions.includes(perm.value);if(scope.disabled)scope.value="";}
          perm.onchange=updateScope;updateScope();
          row.querySelector("[data-remove]").onclick=()=>row.remove();target.append(row);
        }
        async function load(){
          const version=++loadVersion;form.dataset.loaded="no";target.textContent="Loading roles…";
          try{
            const guild=form.elements.guild.value, data=await c.api("admin/discord?guild="+guild);if(version!==loadVersion)return;roles=data.roles;target.innerHTML="";
            for(const g of config.grants.filter(g=>g.guild_id===guild))add(g.role_id,g.permission,g.agency_id||"");
            form.dataset.loaded="yes";
          }catch(err){if(version===loadVersion)target.textContent=err.message;}
        }
        form.elements.guild.onchange=load;form.querySelector("[data-add]").onclick=()=>{if(form.dataset.loaded==="yes")add();};load();
      });
    return d;
  }
  async function shoutChannel(removeId){
    config=await c.api("admin");const channels={...config.settings.shoutChannels};
    if(removeId){delete channels[removeId];await c.api("admin/settings","PUT",{shoutChannels:channels});c.toast("Channel removed.");await c.refresh();return;}
    const guilds=config.guilds.map(g=>[g.guild_id,g.guild_name]);
    c.modal("Department shout channel",c.select("Department","agency",config.agencies.map(a=>[a.id,a.name]))+c.select("Discord server","guild",guilds)+c.select("Text channel","channel",[]),
      async f=>{
        const agency=f.get("agency"),guild=f.get("guild"),channel=f.get("channel");
        if(!agency||!guild||!channel)throw new Error("Select a department and channel.");
        channels[agency]={guildId:guild,channelId:channel};await c.api("admin/settings","PUT",{shoutChannels:channels});
      },form=>{
        async function load(){
          const g=form.elements.guild.value,select=form.elements.channel;
          select.innerHTML="";if(!g)return;
          try{const r=await c.api("admin/discord?guild="+g);select.innerHTML=r.channels.map(x=>'<option value="'+c.esc(x.id)+'">'+c.esc(x.name)+'</option>').join("");}
          catch(err){c.toast(err.message);}
        }
        form.elements.guild.onchange=load;load();
      });
  }
  async function editRadio(id=""){
    const rows=(await c.api("radio")).channels,r=rows.find(x=>x.id===id)||{};
    const perms=["radio.use","radio.manage","dispatch.view","dispatch.manage","records.read","records.write","dispatch.self","warrants.manage","bodycam.view","agency.shouts"];
    c.modal(id?"Edit radio channel":"Add radio channel",c.field("Channel ID","id",r.id||"","text",id?"readonly":"required pattern=[A-Za-z0-9_-]+")+
      c.field("Name","name",r.name||"","text","required")+c.field("Frequency","frequency",r.frequency||"")+c.field("Group","group",r.group_name||"")+
      c.select("Required permission","permission",perms.map(p=>[p,p]),r.permission||"radio.use"),async f=>{
        const v=Object.fromEntries(f);await c.api("radio"+(id?"/"+id:""),id?"PUT":"POST",v);
      });
  }
  async function editCode(id=""){
    const r=(await c.api("codes")).codes.find(x=>x.id===id)||{};
    c.modal(id?"Edit 10-code":"Add 10-code",c.field("Code","id",r.id||"","text",id?"readonly":"required")+c.field("Label","label",r.label||"","text","required")+
      c.area("Description","description",r.description||"")+c.select("Tone","tone",[["none","None"],["single","Single tone"],["double","Double tone"]],r.tone||"none"),
      async f=>{await c.api("codes"+(id?"/"+id:""),id?"PUT":"POST",Object.fromEntries(f));});
  }
  async function editTemplate(id=""){
    const rows=(await c.api("templates")).templates,t=rows.find(x=>x.id===id)||{};
    const departments=(await c.api("departments")).agencies||[];
    c.modal(id?"Edit record template":"New record template",c.field("Template name","name",t.name||"","text","required")+
      c.select("Record type","kind",kinds,t.kind||"police")+c.select("Department","agencyId",[["","All departments"],...departments.map(a=>[a.id,a.name])],t.agency_id||"")+
      '<div class="ops-stack" data-template-fields></div><button type="button" class="ops-btn" data-add-field>Add field</button>',async(f,form)=>{
        const fields=[...form.querySelectorAll("[data-tfield]")].map((row,i)=>({
          id:row.dataset.key||"field"+(i+1),label:row.querySelector("[data-label]").value,type:row.querySelector("[data-type]").value,
          required:row.querySelector("[data-required]").checked,options:row.querySelector("[data-options]").value.split(",").map(s=>s.trim()).filter(Boolean)
        }));
        await c.api("templates"+(id?"/"+id:""),id?"PUT":"POST",{...Object.fromEntries(f),fields});
      },form=>{
        const target=form.querySelector("[data-template-fields]");
        function add(f={}){
          const row=document.createElement("div");row.className="ops-line";row.dataset.tfield="";row.dataset.key=f.id||crypto.randomUUID().replaceAll("-","").slice(0,20);
          row.innerHTML=c.field("Field label","label",f.label||"","text","required").replace("<input ","<input data-label ")+
            c.select("Type","type",[["text","Text"],["number","Number"],["select","Multiple choice"]],f.type||"text").replace("<select ","<select data-type ")+
            c.field("Choices, separated by commas","options",(f.options||[]).join(", ")).replace("<input ","<input data-options ")+
            '<label class="ops-check"><input type="checkbox" data-required '+(f.required?"checked":"")+'>Required</label>'+
            '<div class="ops-row"><button type="button" class="ops-btn" data-up>Move up</button><button type="button" class="ops-btn danger" data-remove>Remove</button></div>';
          row.querySelector("[data-remove]").onclick=()=>row.remove();row.querySelector("[data-up]").onclick=()=>{if(row.previousElementSibling)target.insertBefore(row,row.previousElementSibling);};target.append(row);
        }
        for(const f of t.fields||[])add(f);
        form.querySelector("[data-add-field]").onclick=()=>{if(target.children.length<40)add();};
      });
  }
  async function openTemplates(){
    const rows=(await c.api("templates")).templates;
    const d=c.preview("Record templates",rows.map(t=>'<div class="ops-line"><strong>'+c.esc(t.name+" · "+t.kind)+'</strong><button class="ops-btn" type="button" data-edit-template="'+c.esc(t.id)+'">Edit</button></div>').join("")+
      '<button class="ops-btn primary" type="button" data-edit-template="">New template</button>');
    d.querySelectorAll("[data-edit-template]").forEach(b=>b.onclick=()=>{const id=b.dataset.editTemplate;d.close();editTemplate(id).catch(e=>c.toast(e.message));});
  }
  async function openRadio(){
    const [r,co]=await Promise.all([c.api("radio"),c.api("codes")]);
    const d=c.preview("Radio configuration",
      r.channels.map(x=>'<div class="ops-line"><strong>'+c.esc(x.name)+'</strong><button class="ops-btn" type="button" data-edit-radio="'+c.esc(x.id)+'">Edit channel</button></div>').join("")+
      '<button class="ops-btn" type="button" data-edit-radio="">Add channel</button>'+
      co.codes.map(x=>'<div class="ops-line"><strong>'+c.esc(x.id+" · "+x.label)+'</strong><button class="ops-btn" type="button" data-edit-code="'+c.esc(x.id)+'">Edit code</button></div>').join("")+
      '<button class="ops-btn" type="button" data-edit-code="">Add code</button>');
    d.querySelectorAll("[data-edit-radio],[data-edit-code]").forEach(b=>b.onclick=()=>{
      const radio=b.hasAttribute("data-edit-radio"),id=radio?b.dataset.editRadio:b.dataset.editCode;d.close();
      (radio?editRadio(id):editCode(id)).catch(e=>c.toast(e.message));
    });
  }
  async function action(key,id){
    if(key==="save-settings"){
      const root=document.querySelector("#ops-ops-admin"),s={};
      for(const [k] of toggles)s[k]=root.querySelector('[name="'+k+'"]').checked;
      s.characterLimit=Number(root.querySelector("[name=characterLimit]").value);s.unitsPerCall=Number(root.querySelector("[name=unitsPerCall]").value);
      s.sequenceFormat=root.querySelector("[name=sequenceFormat]").value;
      await c.api("admin/settings","PUT",s);c.toast("Settings saved.");await c.refresh();return;
    }
    if(key==="grants")return editGrants(id);
    if(key==="shout-channel")return shoutChannel("");
    if(key==="remove-shout-channel")return shoutChannel(id);
    if(key==="radio-new"||key==="radio-edit")return editRadio(id);
    if(key==="code-new"||key==="code-edit")return editCode(id);
    if(key==="template-new"||key==="template-edit")return editTemplate(id);
    if(key==="hook-new"){
      c.modal("Add webhook",c.field("HTTPS URL","url","","url","required")+'<div class="ops-stack">'+events.map(e=>checkbox(e,"event",false).replace('name="event"','name="event" value="'+e+'"')).join("")+'</div>',
        async f=>{await c.api("admin/webhooks","POST",{url:f.get("url"),events:f.getAll("event")});});return;
    }
    const deletes={"radio-delete":"radio/","code-delete":"codes/","template-delete":"templates/","hook-delete":"admin/webhooks/"};
    if(deletes[key]){if(!confirm("Delete this configuration?"))return;await c.api(deletes[key]+id,"DELETE");await c.refresh();return;}
    if(key==="hook-toggle"){const w=(await c.api("admin/webhooks")).webhooks.find(x=>x.id===id);await c.api("admin/webhooks/"+id,"PATCH",{enabled:!w.enabled});await c.refresh();}
  }
  return {render,openTemplates,openRadio,editRadio,editCode};
}
