// Small in-memory state the bot rebuilds from the daemon on every start: which guilds are
// allowed, which channel is which ticket, and the owner's display name (looked up, cached).

import { ConnError, OpFailed, type Rpc } from "./socket-client.js";
import { silentLogger, type Gateway, type Logger } from "./types.js";

export const SNOWFLAKE = /^\d{17,20}$/;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Guild gate (74 Q1): a server the daemon does not map is left. */
export class GuildGate {
  private allowed = new Set<string>();
  private retrying = new Set<string>();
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

  /**
   * Check every guild not yet allowed (call at start and on each control/stream (re)connect).
   * A daemon that is down (ConnError) is retried with backoff until it answers; `onAllowed` runs
   * once a guild is allowed. Does not block: one background loop per guild.
   */
  ensure(guilds: string[], onAllowed: (guild: string) => Promise<void> | void = () => {}, nap: (ms: number) => Promise<void> = sleep): void {
    for (const g of guilds) {
      if (this.allowed.has(g) || this.retrying.has(g)) continue;
      this.retrying.add(g);
      void (async () => {
        try {
          for (let n = 0; ; n++) {
            try {
              if (await this.check(g)) await onAllowed(g);
              return;
            } catch (e) {
              if (!(e instanceof ConnError)) {
                this.log.error("guild check failed", { guild: g, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
                return;
              }
              await nap(Math.min(60_000, 1000 * 2 ** n));
            }
          }
        } finally {
          this.retrying.delete(g);
        }
      })();
    }
  }

  async leave(guild: string): Promise<void> {
    this.allowed.delete(guild);
    this.log.warn("leaving unmapped server", { guild });
    await this.gw.leaveGuild(guild).catch((e) => this.log.error("leave failed", { guild, error: String(e?.message ?? e) }));
  }

  /** Wrap an Rpc so any `unknown_guild` answer makes the bot leave that server. */
  wrap(rpc: Rpc): Rpc {
    return {
      request: async (op, args, opts) => {
        try {
          return await rpc.request(op, args, opts);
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

export type SearchHit = { number: number; title: string; state: string; type: string; slug: string; channel: string | null; merged_into?: number | null; author?: string | null };

export async function searchTickets(rpc: Rpc, guild: string, state: string, limit = 50, before?: number): Promise<SearchHit[]> {
  const r = await rpc.request("ticket.search", { guild, state, limit, ...(before ? { before } : {}) });
  return (r.tickets ?? []) as SearchHit[];
}

/** Every ticket in a state, paging the newest-first list with the `before` cursor. */
export async function searchAll(rpc: Rpc, guild: string, state: string, maxPages = 40): Promise<SearchHit[]> {
  const all: SearchHit[] = [];
  let before: number | undefined;
  for (let i = 0; i < maxPages; i++) {
    const page = await searchTickets(rpc, guild, state, 50, before);
    all.push(...page);
    if (page.length < 50) break;
    before = page[page.length - 1].number;
  }
  return all;
}

/** Rebuild one guild's channel map from the open tickets. */
export async function refreshChannels(rpc: Rpc, map: ChannelMap, guild: string, _log: Logger = silentLogger): Promise<SearchHit[]> {
  const hits = await searchAll(rpc, guild, "open");
  map.clearGuild(guild);
  for (const h of hits) if (h.channel) map.set(guild, h.number, h.channel);
  return hits;
}

/** member.role answers cached per (guild, user) for a minute, "none" included. The daemon still enforces roles. */
export class RoleCache {
  private m = new Map<string, { role: string; at: number }>();
  constructor(private rpc: Rpc, private ttlMs = 60_000, private now: () => number = Date.now) {}
  async get(guild: string, user: string): Promise<string> {
    const k = `${guild}:${user}`;
    const hit = this.m.get(k);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.role;
    const role = String((await this.rpc.request("member.role", { guild, user })).role);
    this.m.set(k, { role, at: this.now() });
    if (this.m.size > 5000) this.m.clear();
    return role;
  }
}

/** The owner's display name for outbox posts, looked up by user id (REST, no privileged intent) and
 * cached for an hour. Any failure, or no id, gives "Owner". Names are never logged. */
export class OwnerNames {
  private names = new Map<string, { name: string; at: number }>();
  constructor(private gw: Pick<Gateway, "memberName">, private ttlMs = 3_600_000, private now: () => number = Date.now) {}
  async get(guild: string, id: string | null | undefined): Promise<string> {
    if (!id || !SNOWFLAKE.test(id)) return "Owner";
    const k = `${guild}:${id}`;
    const hit = this.names.get(k);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.name;
    const raw = await this.gw.memberName(guild, id).catch(() => null);
    const name = (raw ?? "").replace(/[*_~`|>\\<@#]/g, "").trim().slice(0, 40);
    if (!name) return "Owner"; // not cached: the next reply tries again
    this.names.set(k, { name, at: this.now() });
    if (this.names.size > 200) this.names.clear();
    return name;
  }
}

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
