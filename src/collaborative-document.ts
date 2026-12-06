import { DurableObject } from "cloudflare:workers";
import * as Y from "yjs";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates
} from "y-protocols/awareness";

export interface CollaborationEnv {}

type ConnectionAttachment = { userId: string; documentId: string; awarenessClientIds: number[] };

const MAX_UPDATE_BYTES = 256 * 1024;
const SNAPSHOT_INTERVAL = 100;

export class CollaborativeDocument extends DurableObject<CollaborationEnv> {
  private document: Y.Doc;
  private awareness: Awareness;
  private updateCount = 0;
  private restoring = true;

  constructor(ctx: DurableObjectState, env: CollaborationEnv) {
    super(ctx, env);
    this.document = new Y.Doc();
    this.awareness = new Awareness(this.document);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS document_updates (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          update_blob BLOB NOT NULL,
          created_at TEXT NOT NULL
        )
      `);
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS document_snapshot (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          state BLOB NOT NULL,
          updated_at TEXT NOT NULL
        )
      `);
      const snapshot = this.ctx.storage.sql.exec<{ state: ArrayBuffer }>(
        "SELECT state FROM document_snapshot WHERE id = 1"
      ).toArray()[0];
      if (snapshot?.state) Y.applyUpdate(this.document, new Uint8Array(snapshot.state));
      const updates = this.ctx.storage.sql.exec<{ update_blob: ArrayBuffer }>(
        "SELECT update_blob FROM document_updates ORDER BY sequence ASC"
      ).toArray();
      for (const row of updates) Y.applyUpdate(this.document, new Uint8Array(row.update_blob));
      this.updateCount = updates.length;
      this.restoring = false;
    });
    this.awareness.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      const changed = [...added, ...updated, ...removed];
      if (!changed.length) return;
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 1);
      encoding.writeVarUint8Array(encoder, encodeAwarenessUpdate(this.awareness, changed));
      const message = encoding.toUint8Array(encoder);
      for (const socket of this.ctx.getWebSockets()) {
        if (origin === socket) continue;
        try { socket.send(message); } catch { /* Peers recover presence after reconnecting. */ }
      }
    });
    this.document.on("update", (update: Uint8Array, origin: unknown) => {
      if (this.restoring) return;
      this.ctx.storage.sql.exec(
        "INSERT INTO document_updates (update_blob, created_at) VALUES (?, ?)",
        update,
        new Date().toISOString()
      );
      this.updateCount += 1;
      if (this.updateCount >= SNAPSHOT_INTERVAL) this.writeSnapshot();
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 0);
      syncProtocol.writeUpdate(encoder, update);
      const message = encoding.toUint8Array(encoder);
      for (const socket of this.ctx.getWebSockets()) {
        if (origin === socket) continue;
        try { socket.send(message); } catch { /* A disconnected peer will reconnect and resync. */ }
      }
    });
  }

  private writeSnapshot(): void {
    const state = Y.encodeStateAsUpdate(this.document);
    this.ctx.storage.sql.exec(
      "INSERT INTO document_snapshot (id, state, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
      state,
      new Date().toISOString()
    );
    this.ctx.storage.sql.exec("DELETE FROM document_updates");
    this.updateCount = 0;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json({ ok: false, error: "WebSocket upgrade required." }, { status: 426 });
    }
    const userId = request.headers.get("x-gsrp-user");
    const documentId = request.headers.get("x-gsrp-document");
    if (!userId || !documentId) return Response.json({ ok: false, error: "Authenticated document context required." }, { status: 401 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ userId, documentId, awarenessClientIds: [] } satisfies ConnectionAttachment);

    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    syncProtocol.writeSyncStep2(encoder, this.document);
    server.send(encoding.toUint8Array(encoder));
    const handshake = encoding.createEncoder();
    encoding.writeVarUint(handshake, 0);
    syncProtocol.writeSyncStep1(handshake, this.document);
    server.send(encoding.toUint8Array(handshake));
    const knownAwarenessClients = [...this.awareness.getStates().keys()]
      .filter((clientId) => clientId !== this.document.clientID);
    if (knownAwarenessClients.length) {
      const awarenessEncoder = encoding.createEncoder();
      encoding.writeVarUint(awarenessEncoder, 1);
      encoding.writeVarUint8Array(awarenessEncoder, encodeAwarenessUpdate(this.awareness, knownAwarenessClients));
      server.send(encoding.toUint8Array(awarenessEncoder));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const bytes = typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message);
    if (bytes.byteLength > MAX_UPDATE_BYTES) {
      socket.close(1009, "Document update too large");
      return;
    }
    try {
      const decoder = decoding.createDecoder(bytes);
      const messageType = decoding.readVarUint(decoder);
      if (messageType === 2) {
        const initialText = decoding.readVarString(decoder);
        const text = this.document.getText("content");
        if (text.length === 0 && initialText.length > 0) {
          this.document.transact(() => text.insert(0, initialText.slice(0, 100000)), socket);
        }
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, 0);
        syncProtocol.writeSyncStep2(encoder, this.document);
        socket.send(encoding.toUint8Array(encoder));
        return;
      }
      if (messageType === 0) {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, 0);
        syncProtocol.readSyncMessage(decoder, encoder, this.document, socket);
        if (encoding.length(encoder) > 1) socket.send(encoding.toUint8Array(encoder));
        return;
      }
      if (messageType === 1) {
        const update = decoding.readVarUint8Array(decoder);
        const updateDecoder = decoding.createDecoder(update);
        const count = decoding.readVarUint(updateDecoder);
        const attachment = socket.deserializeAttachment() as ConnectionAttachment | null;
        const clientIds = new Set<number>(attachment?.awarenessClientIds ?? []);
        for (let index = 0; index < count; index += 1) {
          clientIds.add(decoding.readVarUint(updateDecoder));
          decoding.readVarUint(updateDecoder);
          decoding.readVarString(updateDecoder);
        }
        if (attachment) socket.serializeAttachment({ ...attachment, awarenessClientIds: [...clientIds] } satisfies ConnectionAttachment);
        applyAwarenessUpdate(this.awareness, update, socket);
        return;
      }
      throw new Error("Unsupported collaboration message.");
    } catch {
      socket.close(1003, "Invalid collaboration message");
    }
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
    const attachment = socket.deserializeAttachment() as ConnectionAttachment | null;
    const clientIds = attachment?.awarenessClientIds ?? [];
    if (clientIds.length) removeAwarenessStates(this.awareness, clientIds, socket);
    try {
      if (code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 && code !== 1015) socket.close(code, reason);
      else socket.close();
    } catch { /* The peer may already be gone. */ }
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    try { socket.close(1011, "Collaboration connection error"); } catch {}
  }
}
