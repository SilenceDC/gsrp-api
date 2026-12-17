type Peer = { id: string; label: string; joinedAt:number; windowAt: number; count: number };
const SESSION_MS=15*60*1000;
export class CadRadio {
  constructor(private ctx: DurableObjectState) {}
  private peer(ws: WebSocket): Peer | null {
    return ws.deserializeAttachment() as Peer | null;
  }
  private send(ws: WebSocket, value: unknown) {
    try { ws.send(JSON.stringify(value)); } catch {}
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/tone" && request.method === "POST") {
      const body = await request.json() as { code?: string; label?: string; tone?: string };
      for (const ws of this.ctx.getWebSockets()) this.send(ws, { type:"tone", code:body.code, label:body.label, tone:body.tone });
      return new Response("ok");
    }
    if (url.pathname === "/message" && request.method === "POST") {
      const body=await request.json() as {label?:string;text?:string};
      for(const ws of this.ctx.getWebSockets())this.send(ws,{type:"message",label:body.label,text:body.text});
      return new Response("ok");
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Upgrade required", { status: 426 });
    const label = request.headers.get("x-cad-radio-label");
    if (!label || this.ctx.getWebSockets().length >= 8) return new Response("Channel full", { status: 409 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const peer: Peer = { id:crypto.randomUUID(), label:label.slice(0,80), joinedAt:Date.now(), windowAt:Date.now(), count:0 };
    const existing = this.ctx.getWebSockets().map(ws => this.peer(ws)).filter((p): p is Peer => !!p);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(peer);
    if(await this.ctx.storage.getAlarm()===null)await this.ctx.storage.setAlarm(peer.joinedAt+SESSION_MS);
    this.send(server, { type:"welcome", id:peer.id, peers:existing.map(p => ({id:p.id,label:p.label})) });
    for (const ws of this.ctx.getWebSockets()) if (ws !== server) this.send(ws, {type:"joined", id:peer.id, label:peer.label});
    return new Response(null, { status:101, webSocket:client });
  }
  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const peer = this.peer(ws);
    if (!peer || typeof message !== "string" || message.length > 24000) return;
    if (Date.now() - peer.windowAt > 10000) { peer.windowAt = Date.now(); peer.count = 0; }
    peer.count++;
    ws.serializeAttachment(peer);
    if (peer.count > 120) { ws.close(1008, "Signaling rate exceeded"); return; }
    let data: {type?:string; to?:string; signal?:unknown};
    try { data = JSON.parse(message) as typeof data; } catch { return; }
    if (data.type !== "signal" || typeof data.to !== "string" || !data.signal || typeof data.signal !== "object") return;
    for (const target of this.ctx.getWebSockets()) if (this.peer(target)?.id === data.to)
      this.send(target, { type:"signal", from:peer.id, label:peer.label, signal:data.signal });
  }
  async alarm() {
    let next=Infinity;
    for(const ws of this.ctx.getWebSockets()){
      const peer=this.peer(ws);
      if(!peer||peer.joinedAt+SESSION_MS<=Date.now()){try{ws.close(1000,"Rejoin to refresh access");}catch{}}
      else next=Math.min(next,peer.joinedAt+SESSION_MS);
    }
    if(Number.isFinite(next))await this.ctx.storage.setAlarm(next);
  }
  webSocketClose(ws: WebSocket, code: number, reason: string) {
    const peer = this.peer(ws);
    if (peer) for (const target of this.ctx.getWebSockets()) if (target !== ws) this.send(target, {type:"left", id:peer.id});
    try { ws.close(code === 1000 ? 1000 : 1000, reason.slice(0,100)); } catch {}
  }
  webSocketError(ws: WebSocket) { try { ws.close(1011, "Connection error"); } catch {} }
}
