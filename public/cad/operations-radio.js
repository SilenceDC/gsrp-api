export function mountRadio(c){
  let socket=null,channel="",stream=null,ptt=false,peers=new Map(),history=[],codes=[],audioCtx=null,rootRef=null;
  const has=p=>c.boot?.permissions.includes("*")||c.boot?.permissions.includes(p);
  function tone(kind){
    if(!audioCtx)return;
    const start=audioCtx.currentTime;
    for(let i=0;i<(kind==="double"?2:1);i++){
      const osc=audioCtx.createOscillator(),gain=audioCtx.createGain(),t=start+i*.22;
      osc.type="sine";osc.frequency.value=750;gain.gain.setValueAtTime(.0001,t);
      gain.gain.exponentialRampToValueAtTime(.12,t+.02);gain.gain.exponentialRampToValueAtTime(.0001,t+.16);
      osc.connect(gain);gain.connect(audioCtx.destination);osc.start(t);osc.stop(t+.17);
    }
  }
  function note(text){history.push(text);if(history.length>60)history.shift();drawHistory();}
  function drawHistory(){
    const area=rootRef?.querySelector("[data-radio-history]");if(!area)return;
    area.textContent=history.join("\n");area.scrollTop=area.scrollHeight;
  }
  function setTalk(on){
    ptt=!!on&&!!socket&&socket.readyState===WebSocket.OPEN;
    stream?.getAudioTracks().forEach(t=>t.enabled=ptt);
    const b=rootRef?.querySelector("[data-radio=talk]");if(b){b.classList.toggle("talking",ptt);b.textContent=ptt?"Transmitting":"Hold to talk";}
  }
  function closePeer(id){
    const p=peers.get(id);if(!p)return;
    p.pc.close();p.audio?.remove();peers.delete(id);
  }
  function leave(){
    setTalk(false);const old=socket;socket=null;channel="";
    if(old&&old.readyState<2)old.close();
    for(const id of [...peers.keys()])closePeer(id);
    stream?.getTracks().forEach(t=>t.stop());stream=null;
    if(audioCtx){audioCtx.close().catch(()=>{});audioCtx=null;}
    if(rootRef?.isConnected)render(rootRef).catch(()=>{});
  }
  function peer(id,label){
    if(peers.has(id))return peers.get(id);
    const pc=new RTCPeerConnection({iceServers:c.boot.iceServers}),audio=document.createElement("audio");
    audio.autoplay=true;audio.className="ops-radio-audio";document.body.append(audio);
    stream.getAudioTracks().forEach(t=>pc.addTrack(t,stream));
    const p={pc,audio,pending:[],label};peers.set(id,p);
    pc.onicecandidate=e=>{if(e.candidate&&socket?.readyState===WebSocket.OPEN)socket.send(JSON.stringify({type:"signal",to:id,signal:{candidate:e.candidate.toJSON()}}));};
    pc.ontrack=e=>{audio.srcObject=e.streams[0]||new MediaStream([e.track]);audio.play().catch(()=>c.toast("Enable browser audio to hear the radio."));};
    pc.onconnectionstatechange=()=>{if(pc.connectionState==="failed"){note(label+" connection failed.");closePeer(id);}};
    return p;
  }
  function signal(id,value){if(socket?.readyState===WebSocket.OPEN)socket.send(JSON.stringify({type:"signal",to:id,signal:value}));}
  async function handle(msg){
    if(msg.type==="welcome"){
      note("Joined "+channel+".");
      for(const other of msg.peers){
        const p=peer(other.id,other.label);
        const offer=await p.pc.createOffer();await p.pc.setLocalDescription(offer);signal(other.id,{description:p.pc.localDescription});
      }
    } else if(msg.type==="signal"){
      const p=peer(msg.from,msg.label),s=msg.signal;
      if(s.description){
        await p.pc.setRemoteDescription(s.description);
        for(const candidate of p.pending)await p.pc.addIceCandidate(candidate).catch(()=>{});p.pending=[];
        if(s.description.type==="offer"){const answer=await p.pc.createAnswer();await p.pc.setLocalDescription(answer);signal(msg.from,{description:p.pc.localDescription});}
      } else if(s.candidate){
        if(p.pc.remoteDescription)await p.pc.addIceCandidate(s.candidate);else p.pending.push(s.candidate);
      }
    } else if(msg.type==="left"){closePeer(msg.id);note("A unit left the channel.");}
    else if(msg.type==="tone"){tone(msg.tone);note("Tone · "+msg.code+" "+msg.label);}
    else if(msg.type==="message")note(msg.label+": "+msg.text);
  }
  async function join(id){
    if(socket)return;
    if(!navigator.mediaDevices?.getUserMedia||!window.RTCPeerConnection)throw new Error("Voice radio is unavailable in this browser.");
    stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true}});
    stream.getAudioTracks().forEach(t=>t.enabled=false);
    try{
      audioCtx=new AudioContext();await audioCtx.resume();
      channel=id;history=[];
      const url=new URL("/api/v1/cad/operations/radio/"+encodeURIComponent(id)+"/join",location.href);url.protocol=location.protocol==="https:"?"wss:":"ws:";
      socket=new WebSocket(url);
      socket.onopen=()=>{render(rootRef).catch(()=>{});};
      socket.onmessage=e=>{try{handle(JSON.parse(e.data)).catch(err=>note("Radio connection error: "+err.message));}catch{}};
      socket.onerror=()=>c.toast("Radio connection failed.");
      socket.onclose=()=>{if(socket){c.toast("Radio disconnected.");leave();}};
    }catch(e){leave();throw e;}
  }
  async function render(root){
    rootRef=root;
    const [r,co]=await Promise.all([c.api("radio"),c.api("codes")]);codes=co.codes;
    if(!root.isConnected)return;
    const opts=r.channels.map(x=>[x.id,[x.group_name,x.name,x.frequency].filter(Boolean).join(" · ")]);
    root.innerHTML=c.card("Voice radio",c.empty("Join a channel to enable microphone access. Hold the button or Space to transmit. Audio travels between connected browsers."),
      "")+c.card("Channel",'<div class="ops-stack">'+c.select("Radio channel","channel",opts,channel)+
      '<div class="ops-row"><button type="button" class="ops-btn primary" data-radio="'+(socket?"leave":"join")+'">'+(socket?"Leave channel":"Join channel")+'</button></div>'+
      (socket?'<button type="button" class="ops-btn ops-ptt" data-radio="talk">Hold to talk</button>'+
      c.select("10-code","code",[["","Choose a code"],...codes.filter(x=>x.tone!=="none").map(x=>[x.id,x.id+" · "+x.label])])+
      '<div class="ops-row"><button type="button" class="ops-btn" data-radio="tone">Send tone</button><button type="button" class="ops-btn danger" data-radio="panic">Panic alert</button></div>'+
      c.field("Radio message","radioMessage","","text",'maxlength="500"')+
      '<div class="ops-row"><button type="button" class="ops-btn" data-radio="message">Send message</button>'+
      (c.boot.settings.aiEnabled?'<button type="button" class="ops-btn" data-radio="assist">Draft with AI</button>':"")+'</div>'+
      '<pre class="ops-muted" data-radio-history style="white-space:pre-wrap;max-height:180px;overflow:auto"></pre>':"")+
      (has("radio.manage")?'<button type="button" class="ops-btn" data-radio="settings">Radio settings</button>':"")+'</div>');
    if(!has("radio.use"))root.insertAdjacentHTML("beforeend",c.empty("Radio access requires a configured Discord role."));
    drawHistory();
    root.onclick=async e=>{
      const b=e.target.closest("[data-radio]");if(!b)return;
      try{
        const id=root.querySelector("[name=channel]")?.value;
        switch(b.dataset.radio){
          case "join":if(!id)throw new Error("Choose a channel.");await join(id);break;
          case "leave":leave();break;
          case "settings":await c.openRadio();break;
          case "tone":await c.api("radio/"+channel+"/tone","POST",{code:root.querySelector("[name=code]").value});break;
          case "panic":if(confirm("Send a panic alert to this channel?"))await c.api("panic","POST",{channelId:channel});break;
          case "message":{
            const input=root.querySelector("[name=radioMessage]");await c.api("radio/"+channel+"/message","POST",{text:input.value});input.value="";break;
          }
          case "assist":
            c.modal("Draft radio message",c.area("Call summary","summary","","required maxlength=1500"),async f=>{
              const a=await c.api("radio/assist","POST",{text:f.get("summary")});
              c.preview("Review AI draft",'<p style="white-space:pre-wrap">'+c.esc(a.suggestion)+'</p><button class="ops-btn primary" type="button" data-send-draft>Send to channel</button>');
              const d=document.querySelector("dialog[open]:last-of-type");
              const send=d?.querySelector("[data-send-draft]");
              if(send)send.onclick=async()=>{try{await c.api("radio/"+channel+"/message","POST",{text:a.suggestion.slice(0,500)});d.close();}catch(err){c.toast(err.message);}};
            });break;
        }
      }catch(err){c.toast(err.message);}
    };
    root.onpointerdown=e=>{if(e.target.closest("[data-radio=talk]")){e.preventDefault();e.target.setPointerCapture?.(e.pointerId);setTalk(true);}};
    root.onpointerup=root.onpointercancel=()=>setTalk(false);
  }
  document.addEventListener("keydown",e=>{
    if(e.code==="Space"&&socket&&!e.repeat&&(!e.target.closest("input,textarea,select,button,[contenteditable=true],dialog")||e.target.closest("[data-radio=talk]"))){
      e.preventDefault();setTalk(true);
    }
  });
  document.addEventListener("keyup",e=>{if(e.code==="Space")setTalk(false);});
  window.addEventListener("blur",()=>setTalk(false));
  document.addEventListener("visibilitychange",()=>{if(document.hidden)setTalk(false);});
  window.addEventListener("pagehide",leave);
  return {render,leave};
}
