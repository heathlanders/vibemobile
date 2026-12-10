// Live mirror (74: "mirror live, not on close"). Every human message in a ticket channel goes
// to the daemon as it is posted: attachments first (downloaded at once, the CDN links expire),
// each on its own upload connection, then one `event.append` carrying the file refs.
// A bounded in-memory queue, processed in order. Overflow is logged and the message is left to
// the close flow's `event.missing` check, which keeps the channel until it is saved.

import { ConnError, OpFailed, type Rpc, type UploadMeta } from "./socket-client.js";
import { sleep } from "./state.js";
import { silentLogger, type AttachmentInfo, type Logger } from "./types.js";

export const DEFAULT_FILE_MAX = 25 * 1024 * 1024; // daemon VIBE_TICKET_FILE_MAX default

export type MirrorItem = {
  guild: string;
  number: number;
  author: string;
  text: string;
  msg: string | null;
  /** "note" for edits (event.append kind). Default "message". */
  kind?: "message" | "note";
  attachments: AttachmentInfo[];
};
export type MirrorResult = "ok" | "dropped" | "failed";

export type MirrorOpts = {
  rpc: Rpc;
  upload: (meta: UploadMeta, bytes: Buffer) => Promise<string>;
  download: (url: string, maxBytes: number) => Promise<Buffer>;
  log?: Logger;
  fileMax?: number;
  queueMax?: number;
  /** Concurrent uploads. Stream + control + mirror hold 3 of the daemon's 4 connections, so 1. */
  maxUploads?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
  onUnknownGuild?: (guild: string) => void;
};

export class Mirror {
  private queue: { item: MirrorItem; done: (r: MirrorResult) => void }[] = [];
  private running = false;
  private uploading = 0;
  private slotWaiters: (() => void)[] = [];
  private log: Logger;
  private fileMax: number;
  private queueMax: number;
  private maxUploads: number;
  private nap: (ms: number) => Promise<void>;

  constructor(private o: MirrorOpts) {
    this.log = o.log ?? silentLogger;
    this.fileMax = o.fileMax ?? DEFAULT_FILE_MAX;
    this.queueMax = o.queueMax ?? 500;
    this.maxUploads = o.maxUploads ?? 1;
    this.nap = o.sleep ?? sleep;
  }

  get queued(): number {
    return this.queue.length;
  }

  /** Queue one message. Resolves when it is saved, or "dropped" at once when the queue is full. */
  submit(item: MirrorItem): Promise<MirrorResult> {
    if (this.queue.length >= this.queueMax) {
      this.log.error("mirror queue full, message not mirrored (close flow will catch it)", { guild: item.guild, number: item.number, msg: item.msg });
      return Promise.resolve("dropped");
    }
    return new Promise((done) => {
      this.queue.push({ item, done });
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const { item, done } = this.queue[0];
        let r: MirrorResult;
        try {
          r = await this.process(item);
        } catch (e) {
          this.log.error("mirror failed", { msg: item.msg, error: String((e as Error)?.message ?? e) });
          r = "failed";
        }
        this.queue.shift();
        done(r);
      }
    } finally {
      this.running = false;
    }
  }

  private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
    while (this.uploading >= this.maxUploads) await new Promise<void>((r) => this.slotWaiters.push(r));
    this.uploading++;
    try {
      return await fn();
    } finally {
      this.uploading--;
      this.slotWaiters.shift()?.();
    }
  }

  /** Retry transient failures (rate_limited, connection trouble) with backoff; others throw at once. */
  private async retrying<T>(fn: () => Promise<T>): Promise<T> {
    const base = this.o.retryBaseMs ?? 1000;
    const max = this.o.retryMaxMs ?? 30_000;
    const tries = this.o.retries ?? 8;
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (e) {
        const transient = e instanceof ConnError || (e instanceof OpFailed && (e.code === "rate_limited" || e.code === "busy"));
        if (!transient || i >= tries) throw e;
        await this.nap(Math.min(max, base * 2 ** i));
      }
    }
  }

  private async process(item: MirrorItem): Promise<MirrorResult> {
    const files: string[] = [];
    const notes: string[] = [];
    for (const att of item.attachments) {
      if (files.length >= 10) {
        notes.push(`[attachment skipped: ${att.name} (more than 10 files)]`);
        continue;
      }
      if (att.size > this.fileMax) {
        notes.push(`[attachment skipped: ${att.name} (too large)]`);
        continue;
      }
      if (att.size < 1) {
        notes.push(`[attachment skipped: ${att.name} (empty)]`);
        continue;
      }
      try {
        const bytes = await this.o.download(att.url, this.fileMax);
        const ref = await this.withSlot(() =>
          this.retrying(() =>
            this.o.upload({ guild: item.guild, author: item.author, number: item.number, name: att.name, mime: att.mime }, bytes),
          ),
        );
        files.push(ref);
      } catch (e) {
        if (e instanceof OpFailed && e.code === "unknown_guild") {
          this.o.onUnknownGuild?.(item.guild);
          return "failed";
        }
        const why = e instanceof OpFailed ? e.code : "failed";
        this.log.warn("attachment not stored", { name: att.name, why });
        notes.push(`[attachment not stored: ${att.name} (${why})]`);
      }
    }
    const text = [item.text, ...notes].filter(Boolean).join("\n").slice(0, 8000);
    try {
      await this.retrying(() =>
        this.o.rpc.request("event.append", {
          guild: item.guild, number: item.number, author: item.author, text, msg: item.msg, files, ...(item.kind ? { kind: item.kind } : {}),
        }),
      );
      return "ok";
    } catch (e) {
      if (e instanceof OpFailed && e.code === "unknown_guild") this.o.onUnknownGuild?.(item.guild);
      this.log.error("event.append failed", { number: item.number, msg: item.msg, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
      return "failed";
    }
  }
}
