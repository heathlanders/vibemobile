// Global events socket (protocols/inbox.md, ADR 0033): server → client `inbox.upsert` /
// `inbox.remove` frames (ids, kinds, counts, timestamps; never text), client → server
// `focus`. Auth is the app-wide bearer hook on the upgrade request, exactly as for
// /session/:id (a missing or bad token is refused with 401 before the upgrade).
//
// GET /events is also the audit-log REST read (app.ts), so this is the `wsHandler` of
// that same route rather than a second route on the path.

import type { WebSocket } from "ws";
import type { DB } from "./db.js";
import { addEventsClient, setFocus } from "./inbox.js";

const PING_MS = 15_000;
const MAX_FRAME_BYTES = 256; // the only client frame is {"t":"focus","focused":bool}

export function eventsWsHandler(db: DB): (socket: WebSocket) => void {
  return (socket) => {
    const detach = addEventsClient(db, socket);
    socket.on("message", (raw: Buffer) => {
      // Not a memory bound (ws has already buffered the frame; maxPayload is global only):
      // it just drops a client that sends anything but a tiny focus frame.
      if (raw.length > MAX_FRAME_BYTES) return socket.close(1009, "frame too large");
      let f: any;
      try {
        f = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      // A client lying about focus can only suppress its own pushes.
      if (f && f.t === "focus" && typeof f.focused === "boolean") setFocus(db, socket, f.focused);
    });

    // Heartbeat: a half-open socket must not keep suppressing pushes (same as session-ws.ts).
    let isAlive = true;
    socket.on("pong", () => (isAlive = true));
    const heartbeat = setInterval(() => {
      if (!isAlive) return socket.terminate();
      isAlive = false;
      socket.ping();
    }, PING_MS);

    socket.on("close", () => {
      clearInterval(heartbeat);
      detach();
    });
  };
}
