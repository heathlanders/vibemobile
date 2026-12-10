// The subscribe stream (protocol "subscribe"): app-side changes reach Discord here. Events are
// hints; on every (re)connect the bot catches up from the database (outbox.list + open tickets).

import { OpFailed, type Resp, type Rpc } from "./socket-client.js";
import { ChannelMap, OwnerNames, refreshChannels, type GuildGate } from "./state.js";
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
};

const CHUNK = 1800;

export class StreamHandler {
  private log: Logger;
  private draining = new Map<string, "running" | "again">();
  private swept = false;
  constructor(private d: StreamDeps) {
    this.log = d.log ?? silentLogger;
  }

  /** Runs on every connect of the stream connection. */
  async onConnect(): Promise<void> {
    await this.d.streamRpc.request("subscribe", {});
    await this.catchUp();
  }

  async catchUp(): Promise<void> {
    for (const guild of this.d.gate.allowedGuilds()) {
      try {
        const hits = await refreshChannels(this.d.control, this.d.channels, guild, this.log);
        for (const h of hits) {
          // An open ticket with no channel: filed in the app while the bot was away.
          if (!h.channel && ["bug", "feature", "update"].includes(h.type)) {
            await this.needsChannel(guild, { number: h.number, slug: h.slug, type: h.type as TicketType, title: h.title, state: h.state });
          }
        }
        await this.drainOutbox(guild);
        if (!this.swept) await this.d.tickets.sweepClosed(guild);
      } catch (e) {
        this.log.error("catch-up failed", { guild, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
      }
    }
    this.swept = true;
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
        if (this.d.gate.isAllowed(guild)) await this.d.tickets.applyRemoteState(guild, o.number, String(o.state));
      } else if (o.event === "outbox.pending") {
        if (this.d.gate.isAllowed(guild)) await this.drainOutbox(guild);
      }
      // "ping" and anything unknown: nothing to do (the client's watchdog counts the line).
    } catch (e) {
      this.log.error("stream event failed", { event: o.event, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
    }
  }

  private async needsChannel(guild: string, t: { number: number; slug: string; type: TicketType; title: string; state: string }): Promise<void> {
    await this.d.tickets.ensureChannel({ guild, summary: "", ...t });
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

  private async drainOnce(guild: string): Promise<void> {
    const r = await this.d.control.request("outbox.list", { guild, limit: 50 });
    for (const row of (r.rows ?? []) as { id: number; number: number; text: string; files?: string[] }[]) {
      const channel = await this.d.tickets.channelFor(guild, row.number);
      if (!channel) {
        this.log.warn("outbox row has no channel yet; left pending", { guild, row: row.id, number: row.number });
        continue;
      }
      const note = row.files?.length ? `\n(${row.files.length} attachment(s) can be seen in VibeMobile)` : "";
      const full = `**${this.d.owners.get(guild)}:** ${row.text}${note}`;
      let first: string | undefined;
      try {
        for (let i = 0; i < full.length; i += CHUNK) {
          const sent = await this.d.gw.send(channel, { content: full.slice(i, i + CHUNK) });
          first ??= sent.id;
        }
      } catch (e) {
        const why = String((e as Error)?.message ?? e).slice(0, 200) || "send_failed";
        this.log.error("outbox post failed", { row: row.id, error: why });
        await this.d.control.request("outbox.ack", { guild, row: row.id, error: why }).catch(() => {});
        continue;
      }
      try {
        await this.d.control.request("outbox.ack", { guild, row: row.id, msg: first });
      } catch (e) {
        this.log.error("outbox ack failed", { row: row.id, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
      }
    }
  }
}
