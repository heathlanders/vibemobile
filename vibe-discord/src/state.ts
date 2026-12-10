// Small in-memory state the bot rebuilds from the daemon on every start: which guilds are
// allowed, which channel is which ticket, and the owner's display name.

import { OpFailed, type Rpc } from "./socket-client.js";
import { silentLogger, type Gateway, type Logger } from "./types.js";

/** Guild gate (74 Q1): a server the daemon does not map is left. */
export class GuildGate {
  private allowed = new Set<string>();
  constructor(private rpc: Rpc, private gw: Gateway, private log: Logger = silentLogger) {}

  isAllowed(guild: string): boolean {
    return this.allowed.has(guild);
  }
  allowedGuilds(): string[] {
    return [...this.allowed];
  }

  /** server.lookup; leaves the guild when the daemon does not know it. Returns whether it is allowed. */
  async check(guild: string): Promise<boolean> {
    const r = await this.rpc.request("server.lookup", { guild });
    if (r.unknown) {
      await this.leave(guild);
      return false;
    }
    this.allowed.add(guild);
    return true;
  }

  async leave(guild: string): Promise<void> {
    this.allowed.delete(guild);
    this.log.warn("leaving unmapped server", { guild });
    await this.gw.leaveGuild(guild).catch((e) => this.log.error("leave failed", { guild, error: String(e?.message ?? e) }));
  }

  /** Wrap an Rpc so any `unknown_guild` answer makes the bot leave that server. */
  wrap(rpc: Rpc): Rpc {
    return {
      request: async (op, args) => {
        try {
          return await rpc.request(op, args);
        } catch (e) {
          if (e instanceof OpFailed && e.code === "unknown_guild" && typeof args?.guild === "string") await this.leave(args.guild);
          throw e;
        }
      },
    };
  }
}

export type TicketRef = { guild: string; number: number };

export class ChannelMap {
  private byChannel = new Map<string, TicketRef>();
  private byTicket = new Map<string, string>();
  private key = (g: string, n: number) => `${g}:${n}`;

  set(guild: string, number: number, channel: string): void {
    this.byChannel.set(channel, { guild, number });
    this.byTicket.set(this.key(guild, number), channel);
  }
  get(channel: string): TicketRef | undefined {
    return this.byChannel.get(channel);
  }
  channelFor(guild: string, number: number): string | undefined {
    return this.byTicket.get(this.key(guild, number));
  }
  delete(channel: string): void {
    const r = this.byChannel.get(channel);
    this.byChannel.delete(channel);
    if (r) this.byTicket.delete(this.key(r.guild, r.number));
  }
  clearGuild(guild: string): void {
    for (const [c, r] of [...this.byChannel]) if (r.guild === guild) this.delete(c);
  }
}

export type SearchHit = { number: number; title: string; state: string; type: string; slug: string; channel: string | null; merged_into?: number | null };

export async function searchTickets(rpc: Rpc, guild: string, state: string, limit = 50): Promise<SearchHit[]> {
  const r = await rpc.request("ticket.search", { guild, state, limit });
  return (r.tickets ?? []) as SearchHit[];
}

/** Rebuild one guild's channel map from the open tickets. The daemon caps a search at 50 rows. */
export async function refreshChannels(rpc: Rpc, map: ChannelMap, guild: string, log: Logger = silentLogger): Promise<SearchHit[]> {
  const hits = await searchTickets(rpc, guild, "open");
  map.clearGuild(guild);
  for (const h of hits) if (h.channel) map.set(guild, h.number, h.channel);
  if (hits.length >= 50) log.warn("ticket.search returned its 50-row cap; older open tickets may not be mirrored", { guild });
  return hits;
}

/** The owner's name for outbox posts. The protocol gives no owner id, so the name is learned from
 * the first owner-only button an owner presses successfully; until then (or after a restart) "Owner". */
export class OwnerNames {
  private names = new Map<string, string>();
  set(guild: string, name: string): void {
    const clean = name.replace(/[*_~`|>\\<@#]/g, "").trim().slice(0, 40);
    if (clean) this.names.set(guild, clean);
  }
  get(guild: string): string {
    return this.names.get(guild) ?? "Owner";
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Retry a control call while the daemon answers rate_limited. */
export async function whenRateLimited<T>(fn: () => Promise<T>, sleepFn = sleep, tries = 6, baseMs = 2000): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof OpFailed && e.code === "rate_limited") || i >= tries) throw e;
      await sleepFn(Math.min(30_000, baseMs * 2 ** i));
    }
  }
}
