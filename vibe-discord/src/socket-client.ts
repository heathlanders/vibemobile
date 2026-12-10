// NDJSON client for the daemon's discord.sock (docs/protocols/discord-socket.md).
// One SocketClient = one connection (the daemon allows 4 in total): request ids, per-request
// timeouts, automatic reconnect with jittered backoff and an optional "no line for N ms" watchdog
// (the stream's ping check). Uploads use `uploadFile`, which always opens its own connection.

import { createConnection, type Socket } from "node:net";
import { silentLogger, type Logger } from "./types.js";

const MAX_BUFFER = 512 * 1024;

/** The daemon answered `ok:false`. */
export class OpFailed extends Error {
  constructor(public code: string) {
    super(code);
    this.name = "OpFailed";
  }
}
/** Transport trouble: no connection, closed mid-request, or no answer in time. */
export class ConnError extends Error {
  constructor(public reason: "timeout" | "closed" | "connect") {
    super(`socket_${reason}`);
    this.name = "ConnError";
  }
}

export type Resp = Record<string, any>;
export interface Rpc {
  request(op: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<Resp>;
}

export type ClientOpts = {
  path: string;
  name: string;
  requestTimeoutMs?: number;
  /** Reconnect when no line (not even a ping) arrived for this long. */
  watchdogMs?: number;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  random?: () => number;
  /** Lines without a matching request id (stream events). */
  onLine?: (o: Resp) => void;
  onConnect?: () => void | Promise<void>;
  onDisconnect?: () => void;
  log?: Logger;
};

type Pending = { resolve: (r: Resp) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class SocketClient implements Rpc {
  private sock: Socket | null = null;
  private connected = false;
  private stopped = true;
  private buf = "";
  private nextId = 1;
  private attempt = 0;
  private pending = new Map<string, Pending>();
  private waiters: (() => void)[] = [];
  private watchdog: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private log: Logger;

  constructor(private o: ClientOpts) {
    this.log = o.log ?? silentLogger;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.sock?.destroy();
  }

  request(op: string, args: Record<string, unknown> = {}, opts: { timeoutMs?: number } = {}): Promise<Resp> {
    const timeoutMs = opts.timeoutMs ?? this.o.requestTimeoutMs ?? 10_000;
    return new Promise<Resp>((resolve, reject) => {
      const id = String(this.nextId++);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ConnError("timeout"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const send = () => {
        if (!this.pending.has(id)) return; // timed out while waiting for a connection
        this.sock!.write(JSON.stringify({ ...args, id, op }) + "\n");
      };
      if (this.connected) send();
      else this.waiters.push(send);
    });
  }

  private connect(): void {
    const s = createConnection(this.o.path);
    this.sock = s;
    s.setEncoding("utf8");
    s.on("connect", () => {
      this.connected = true;
      this.attempt = 0;
      this.buf = "";
      this.armWatchdog();
      const w = this.waiters;
      this.waiters = [];
      for (const f of w) f();
      Promise.resolve(this.o.onConnect?.()).catch((e) =>
        this.log.error("onConnect failed", { client: this.o.name, error: String((e as Error)?.message ?? e) }),
      );
    });
    s.on("data", (d: string) => this.onData(s, d));
    s.on("error", () => {}); // 'close' follows
    s.on("close", () => this.onClose(s));
  }

  private onData(s: Socket, d: string): void {
    this.buf += d;
    if (this.buf.length > MAX_BUFFER) {
      this.log.error("line too long, dropping connection", { client: this.o.name });
      s.destroy();
      return;
    }
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let o: Resp;
      try {
        o = JSON.parse(line);
      } catch {
        this.log.warn("bad json from daemon", { client: this.o.name });
        continue;
      }
      this.armWatchdog();
      const p = typeof o.id === "string" ? this.pending.get(o.id) : undefined;
      if (p) {
        this.pending.delete(o.id);
        clearTimeout(p.timer);
        if (o.ok) p.resolve(o);
        else p.reject(new OpFailed(String(o.error ?? "internal")));
      } else if (o.id === undefined || typeof o.id !== "string") {
        this.o.onLine?.(o);
      }
    }
  }

  private armWatchdog(): void {
    if (!this.o.watchdogMs) return;
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.log.warn("watchdog: no data, reconnecting", { client: this.o.name });
      this.sock?.destroy();
    }, this.o.watchdogMs);
  }

  private onClose(s: Socket): void {
    if (s !== this.sock) return;
    const was = this.connected;
    this.connected = false;
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = null;
    if (was) {
      // Requests already on the wire are lost; ones still waiting for a connection stay queued.
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new ConnError("closed"));
        this.pending.delete(id);
      }
    }
    if (was) this.o.onDisconnect?.();
    if (this.stopped) return;
    const min = this.o.backoffMinMs ?? 1000;
    const max = this.o.backoffMaxMs ?? 60_000;
    const rnd = this.o.random ?? Math.random;
    const delay = Math.min(max, min * 2 ** this.attempt) * (0.5 + rnd() * 0.5);
    this.attempt++;
    this.retry = setTimeout(() => {
      this.retry = null;
      if (!this.stopped) this.connect();
    }, delay);
  }
}

export type UploadMeta = { guild: string; author: string; number: number; name: string; mime: string };

/** One `attachment.put` on its own connection: request line, wait for `ready`, raw bytes, read `file`. */
export function uploadFile(path: string, meta: UploadMeta, bytes: Buffer, timeoutMs = 60_000): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const s = createConnection(path);
    s.setEncoding("utf8");
    let buf = "";
    let ready = false;
    let settled = false;
    let connected = false;
    const finish = (err: Error | null, file?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      s.destroy();
      if (err) reject(err);
      else resolve(file!);
    };
    const timer = setTimeout(() => finish(new ConnError("timeout")), timeoutMs);
    s.on("connect", () => {
      connected = true;
      s.write(JSON.stringify({ ...meta, id: "u", op: "attachment.put", size: bytes.length, bytes: bytes.length }) + "\n");
    });
    s.on("data", (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let o: Resp;
        try {
          o = JSON.parse(line);
        } catch {
          return finish(new ConnError("closed"));
        }
        if (!o.ok) return finish(new OpFailed(String(o.error ?? "internal")));
        if (!ready && o.ready) {
          ready = true;
          s.write(bytes);
        } else if (o.file) return finish(null, String(o.file));
      }
    });
    s.on("error", () => {});
    s.on("close", () => finish(new ConnError(connected ? "closed" : "connect")));
  });
}
