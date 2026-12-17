// The subscribe stream (protocol "subscribe"): app-side changes reach Discord here. Events are
// hints; on every (re)connect the bot catches up from the database (outbox.list + open tickets).

import { OpFailed, type Resp, type Rpc } from "./socket-client.js";
import { ChannelMap, OwnerNames, SNOWFLAKE, refreshChannels, type GuildGate } from "./state.js";
import type { Tickets } from "./tickets.js";
import { silentLogger, type Gateway, type Logger, type TicketType } from "./types.js";

export type StreamDeps = {
  /** The stream connection itself (used only to send `subscribe`). */
  streamRpc: Rpc;
  control: Rpc;
  gw: Gateway;
  gate: GuildGate;
  tickets: Tickets;
  channels: ChannelMap;
  owners: OwnerNames;
  log?: Logger;
  /** Retry delay for outbox rows left pending after a transient Discord failure. 0 = none. */
  retryMs?: number;
  /** Resync posts the original post in open ticket channels that lack it (76 T1). Default on. */
  backfillOriginals?: boolean;
};

const CHUNK = 1800;

/**
 * A Discord send failure that will not fix itself: missing access or permissions. "Unknown channel"
 * counts only the second time (the channel may be mid-creation). Everything else (5xx, network,
 * rate limits) is transient and leaves the row pending.
 */
export function isPermanent(e: unknown, failures: number): boolean {
  const x = e as { status?: number; code?: number | string };
  if (x?.code === 50001 || x?.code === 50013 || x?.status === 403) return true;
  if (x?.code === 10003 || x?.status === 404) return failures >= 2;
  return false;
}

export class StreamHandler {
  private log: Logger;
  private draining = new Map<string, "running" | "again">();
  private swept = new Set<string>();
  private failures = new Map<number, number>();
  private retryTimers = new Map<string, NodeJS.Timeout>();
  constructor(private d: StreamDeps) {
    this.log = d.log ?? silentLogger;
  }

  /** Runs on every connect of the stream connection. */
  async onConnect(): Promise<void> {
    await this.d.streamRpc.request("subscribe", {});
    await this.catchUp();
  }

  async catchUp(): Promise<void> {
    for (const guild of this.d.gate.allowedGuilds()) await this.catchUpGuild(guild);
  }

  async catchUpGuild(guild: string): Promise<void> {
    try {
      const hits = await refreshChannels(this.d.control, this.d.channels, guild, this.log);
      for (const h of hits) {
        // An open ticket with no channel: filed in the app while the bot was away.
        if (!h.channel && ["bug", "feature", "update"].includes(h.type)) {
          await this.needsChannel(guild, { number: h.number, slug: h.slug, type: h.type as TicketType, title: h.title, state: h.state }).catch((e) =>
            this.log.error("channel for ticket failed", { number: h.number, error: String((e as Error)?.message ?? e) }),
          );
        }
      }
      for (const h of hits) {
        await this.d.tickets.refreshStatus(guild, h).catch((e) =>
          this.log.warn("status refresh failed", { number: h.number, error: String((e as Error)?.message ?? e) }),
        );
        if (h.channel && this.d.backfillOriginals !== false) await this.d.tickets.postOriginal(guild, h.number, h.channel);
      }
      await this.drainOutbox(guild);
      if (!this.swept.has(guild)) {
        this.swept.add(guild);
        await this.d.tickets.sweepClosed(guild);
      }
    } catch (e) {
      this.log.error("catch-up failed", { guild, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
    }
  }

  /** One line from the stream. */
  async onLine(o: Resp): Promise<void> {
    try {
      const guild = String(o.guild ?? "");
      if (o.event === "ticket.needs_channel") {
        if (this.d.gate.isAllowed(guild) && !this.d.channels.channelFor(guild, o.number)) {
          await this.needsChannel(guild, { number: o.number, slug: o.slug, type: o.type, title: o.title, state: o.state });
        }
      } else if (o.event === "ticket.state") {
        if (this.d.gate.isAllowed(guild)) await this.d.tickets.applyRemoteState(guild, o.number, String(o.state), typeof o.actor === "string" ? o.actor : undefined);
      } else if (o.event === "outbox.pending") {
        if (this.d.gate.isAllowed(guild)) await this.drainOutbox(guild);
      }
      // "ping" and anything unknown: nothing to do (the client's watchdog counts the line).
    } catch (e) {
      this.log.error("stream event failed", { event: o.event, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
    }
  }

  private async needsChannel(guild: string, t: { number: number; slug: string; type: TicketType; title: string; state: string }): Promise<void> {
    const { channel } = await this.d.tickets.ensureChannel({ guild, summary: "", ...t });
    await this.d.tickets.postOriginal(guild, t.number, channel);
  }

  /** Post each pending outbox row, then ack it. Serialised per guild so overlapping hints never double-post. */
  async drainOutbox(guild: string): Promise<void> {
    const st = this.draining.get(guild);
    if (st) return void this.draining.set(guild, "again");
    this.draining.set(guild, "running");
    try {
      do {
        this.draining.set(guild, "running");
        await this.drainOnce(guild);
      } while (this.draining.get(guild) === "again");
    } finally {
      this.draining.delete(guild);
    }
  }

  private scheduleRetry(guild: string): void {
    const ms = this.d.retryMs ?? 30_000;
    if (!ms || this.retryTimers.has(guild)) return;
    const t = setTimeout(() => {
      this.retryTimers.delete(guild);
      void this.drainOutbox(guild).catch(() => {});
    }, ms);
    t.unref();
    this.retryTimers.set(guild, t);
  }

  private async drainOnce(guild: string): Promise<void> {
    // Rows whose ticket has no channel yet are skipped, not blocking: newer rows still go out.
    const r = await this.d.control.request("outbox.list", { guild, limit: 100 });
    let retry = false;
    for (const row of (r.rows ?? []) as { id: number; number: number; text: string; files?: string[]; author?: string | null; owner?: string | null }[]) {
      const channel = await this.d.tickets.channelFor(guild, row.number);
      if (!channel) {
        this.log.warn("outbox row has no channel yet; left pending", { guild, row: row.id, number: row.number });
        retry = true;
        continue;
      }
      const note = row.files?.length ? `\n(${row.files.length} attachment(s) can be seen in VibeMobile)` : "";
      const full = `**${await this.d.owners.get(guild, row.owner)}:** ${row.text}${note}`;
      // The poster is told about the reply (unless they are the owner replying to themselves).
      const poster = typeof row.author === "string" && SNOWFLAKE.test(row.author) && row.author !== row.owner ? row.author : null;
      let first: string | undefined;
      try {
        for (let i = 0; i < full.length; i += CHUNK) {
          const ping = poster && i === 0;
          const sent = await this.d.gw.send(channel, {
            content: `${ping ? `<@${poster}> ` : ""}${full.slice(i, i + CHUNK)}`,
            ...(ping ? { mentions: [poster] } : {}),
          });
          first ??= sent.id;
        }
      } catch (e) {
        const n = (this.failures.get(row.id) ?? 0) + 1;
        this.failures.set(row.id, n);
        const why = String((e as Error)?.message ?? e).slice(0, 200) || "send_failed";
        if (isPermanent(e, n)) {
          this.log.error("outbox post failed for good", { row: row.id, error: why });
          this.failures.delete(row.id);
          await this.d.control.request("outbox.ack", { guild, row: row.id, error: why }).catch(() => {});
        } else {
          this.log.warn("outbox post failed, left pending", { row: row.id, error: why });
          retry = true;
        }
        continue;
      }
      this.failures.delete(row.id);
      try {
        await this.d.control.request("outbox.ack", { guild, row: row.id, msg: first });
      } catch (e) {
        this.log.error("outbox ack failed", { row: row.id, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
      }
    }
    if (retry) this.scheduleRetry(guild);
  }
}
