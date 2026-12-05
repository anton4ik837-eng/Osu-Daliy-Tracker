// One Durable Object per chat room. Uses the SQLite + WebSocket Hibernation API so
// idle rooms cost nothing on the Workers Free plan.
export class ChatRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    state.blockConcurrencyWhile(async () => {
      state.storage.sql.exec(`CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        sender TEXT NOT NULL,
        name TEXT NOT NULL,
        avatar TEXT,
        body TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'text',
        created_at INTEGER NOT NULL
      )`);
      state.storage.sql.exec(`CREATE TABLE IF NOT EXISTS members (
        sub TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        avatar TEXT,
        joined_at INTEGER NOT NULL
      )`);
    });
  }

  get sql() { return this.state.storage.sql; }

  static backupKey(roomId, seq) {
    return "chat:msg:" + roomId + ":" + String(seq).padStart(12, "0");
  }

  // One-time migration from the old single-blob transcript. SQLite in the
  // Durable Object is authoritative; KV keeps one key per message as backup.
  async migrateLegacy(roomId) {
    if (this.migrationChecked) return;
    this.migrationChecked = true;
    try {
      if (await this.state.storage.get("legacy_migrated")) return;
      const raw = await this.env.OAUTH_KV.get("chat:messages:" + roomId);
      if (raw) {
        let messages = [];
        try { messages = JSON.parse(raw); } catch {}
        if (Array.isArray(messages)) {
          for (const item of messages) {
            if (!item?.id) continue;
            try {
              this.sql.exec(
                `INSERT OR IGNORE INTO messages (id, sender, name, avatar, body, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                item.id, String(item.sender || ""), String(item.name || ""), item.avatar || null,
                String(item.body || ""), String(item.kind || "text"), Number(item.createdAt || Date.now())
              );
              const seq = Number(this.sql.exec(`SELECT seq FROM messages WHERE id = ?`, item.id).toArray()[0]?.seq || 0);
              if (seq) await this.env.OAUTH_KV.put(ChatRoom.backupKey(roomId, seq), JSON.stringify({ ...item, seq }), { expirationTtl: 90 * 24 * 3600 });
            } catch { /* skip a malformed legacy message */ }
          }
        }
        await this.env.OAUTH_KV.delete("chat:messages:" + roomId);
      }
      await this.state.storage.put("legacy_migrated", true);
    } catch {
      this.migrationChecked = false;
    }
  }

  async fetch(request, _env, ctx) {
    this.ctx = ctx;
    const url = new URL(request.url);
    const sub = String(request.headers.get("x-chat-sub") || url.searchParams.get("sub") || "").trim();
    const roomId = String(request.headers.get("x-chat-room") || url.searchParams.get("room") || "").trim();
    this.roomId = roomId;
    if (roomId) await this.migrateLegacy(roomId);

    if (request.headers.get("Upgrade") === "websocket") {
      if (!sub) return new Response("unauthorized", { status: 401 });
      const authorized = await this.isMember(sub, roomId);
      if (!authorized) return new Response("forbidden", { status: 403 });
      const pair = new WebSocketPair();
      pair[1].serializeAttachment({ sub });
      this.state.acceptWebSocket(pair[1], [sub]);
      this.broadcast({ type: "presence", sub, online: true }, pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (url.pathname === "/members" && request.method === "POST") {
      let payload;
      try { payload = await request.json(); } catch { return Response.json({ error: "invalid_json" }, { status: 400 }); }
      const members = Array.isArray(payload?.members) ? payload.members.slice(0, 100) : [];
      for (const member of members) {
        const memberSub = String(member?.sub || "").trim();
        if (!memberSub) continue;
        this.sql.exec(
          `INSERT INTO members (sub, name, avatar, joined_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(sub) DO UPDATE SET name=excluded.name, avatar=excluded.avatar`,
          memberSub, String(member?.name || "").slice(0, 80), member?.avatar || null, Date.now()
        );
      }
      return Response.json({ ok: true, members: this.listMembers() });
    }

    if (url.pathname === "/history" && request.method === "GET") {
      if (!sub || !(await this.isMember(sub, roomId))) return Response.json({ error: "forbidden" }, { status: 403 });
      const before = Number(url.searchParams.get("before") || 0) || 0;
      const limit = Math.max(1, Math.min(300, Number(url.searchParams.get("limit") || 40) || 40));
      const rows = before
        ? [...this.sql.exec(`SELECT * FROM messages WHERE seq < ? ORDER BY seq DESC LIMIT ?`, before, limit)]
        : [...this.sql.exec(`SELECT * FROM messages ORDER BY seq DESC LIMIT ?`, limit)];
      return Response.json({ messages: rows.reverse(), members: this.listMembers() });
    }

    if (url.pathname === "/info" && request.method === "GET") {
      let count = 0;
      try { count = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM messages`).toArray()[0]?.n || 0); } catch {}
      return Response.json({ roomId, count, lastError: this.lastError || null, members: this.listMembers() });
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  }

  async isMember(sub, roomId) {
    const row = this.sql.exec(`SELECT sub FROM members WHERE sub = ?`, sub).toArray()[0];
    if (row) return true;
    // Legacy/self-healing path for DM rooms: the room id itself encodes both subs.
    if (String(roomId).startsWith("dm:") && String(roomId).includes(sub)) return true;
    return false;
  }

  listMembers() {
    return [...this.sql.exec(`SELECT sub, name, avatar FROM members`)];
  }

  broadcast(message, except) {
    const payload = JSON.stringify(message);
    for (const ws of this.state.getWebSockets()) {
      if (ws === except) continue;
      try { ws.send(payload); } catch { /* dead socket, hibernation will clean it up */ }
    }
  }

  async webSocketMessage(ws, raw) {
    let data;
    try { data = JSON.parse(String(raw)); } catch { return; }
    const sub = ws.deserializeAttachment()?.sub || "";
    if (!sub) return;

    if (data?.type === "typing") {
      this.broadcast({ type: "typing", sub, name: this.memberName(sub) }, ws);
      return;
    }
    if (data?.type !== "message") return;
    const body = String(data.body || "").replace(/\u0000/g, "").slice(0, 4000);
    if (!body.trim()) return;
    const now = Date.now();
    const id = crypto.randomUUID();
    const name = this.memberName(sub);
    const avatar = this.memberAvatar(sub);
    let seq = 0;
    try {
      this.sql.exec(
        `INSERT INTO messages (id, sender, name, avatar, body, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id, sub, name, avatar, body, "text", now
      );
      seq = Number(this.sql.exec(`SELECT seq FROM messages WHERE id = ?`, id).toArray()[0]?.seq || 0);
    } catch (error) {
      this.lastError = String(error?.message || error);
      this.broadcast({ type: "error", message: "Сообщение не сохранено: " + this.lastError });
      return;
    }
    const message = { type: "message", id, seq, sender: sub, name, avatar, body, kind: "text", createdAt: now };
    this.broadcast(message);
    // One small KV object per message backs up the SQLite transcript. No
    // get-modify-put of a growing array on every message, with a 90-day TTL.
    if (seq) {
      const backup = Promise.resolve(this.env.OAUTH_KV.put(
        ChatRoom.backupKey(this.roomId, seq),
        JSON.stringify(message),
        { expirationTtl: 90 * 24 * 3600 }
      )).catch(error => { this.lastError = "kv_backup: " + String(error?.message || error); });
      if (this.ctx?.waitUntil) this.ctx.waitUntil(backup);
    }
    this.touchRoomIndex(sub, message);
  }

  webSocketClose(ws) {
    const sub = ws.deserializeAttachment()?.sub || "";
    if (sub) this.broadcast({ type: "presence", sub, online: false }, ws);
  }

  webSocketError(_ws) { /* nothing to do; hibernation handles cleanup */ }

  memberName(sub) {
    return String(this.sql.exec(`SELECT name FROM members WHERE sub = ?`, sub).toArray()[0]?.name || "Игрок");
  }

  memberAvatar(sub) {
    return this.sql.exec(`SELECT avatar FROM members WHERE sub = ?`, sub).toArray()[0]?.avatar || null;
  }

  // Keep the per-user room list fresh so the chat list can show last messages
  // without querying every Durable Object on every page load.
  touchRoomIndex(senderSub, message) {
    try {
      const members = this.listMembers().map(row => row.sub);
      if (!members.includes(senderSub)) members.push(senderSub);
      const roomId = String(this.roomId || "");
      // Keep writes attached to the request lifetime: detached promises are
      // dropped when the Durable Object is evicted right after a message.
      const jobs = members.map(async sub => {
        const raw = await this.env.OAUTH_KV.get("chat:rooms:" + sub);
        let rooms = [];
        try { rooms = raw ? JSON.parse(raw) : []; } catch { rooms = []; }
        if (!Array.isArray(rooms)) return;
        const room = rooms.find(item => item && item.id === roomId);
        if (!room) return;
        room.last = { body: message.body.slice(0, 120), name: message.name, createdAt: message.createdAt };
        room.updatedAt = message.createdAt;
        await this.env.OAUTH_KV.put("chat:rooms:" + sub, JSON.stringify(rooms));
      });
      const done = Promise.allSettled(jobs);
      if (this.ctx?.waitUntil) this.ctx.waitUntil(done);
    } catch { /* KV indexes are an optimisation, never critical */ }
  }
}
