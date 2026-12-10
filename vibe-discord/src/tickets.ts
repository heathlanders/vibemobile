// Ticket channels: create (74 Flow 3), the pinned status message and its buttons (Q4/Q5),
// state changes from buttons or from the app, and the close flow (never delete an
// incompletely mirrored channel).

import type { Mirror } from "./mirror.js";
import { OpFailed, type Rpc } from "./socket-client.js";
import { ChannelMap, OwnerNames, searchTickets, whenRateLimited, type GuildGate, type SearchHit } from "./state.js";
import {
  isHuman, silentLogger, ChannelGone,
  type AttachmentInfo, type Component, type Gateway, type Logger, type Out, type Press, type StoredMessage, type TicketType,
} from "./types.js";

export const CATEGORY: Record<TicketType, string> = { bug: "BUGS", feature: "FEATURES", update: "UPDATES" };
export const TERMINAL = ["done_confirmed", "done_unconfirmed", "rejected", "merged"];
export const isTerminal = (s: string): boolean => TERMINAL.includes(s);
export const stateLabel = (s: string): string => s.replace(/_/g, " ");

const OWNER_ONLY = new Set(["in_review", "needs_info", "approved", "rejected", "in_progress", "ready_for_review", "force_close"]);

// Buttons per current state: the transitions the daemon accepts from there (protocol "Ticket states").
const BUTTONS: Record<string, [op: string, label: string, style: "primary" | "secondary" | "success" | "danger"][]> = {
  proposed: [["approved", "Approve", "success"], ["rejected", "Reject", "danger"], ["needs_info", "Needs info", "secondary"], ["in_review", "In review", "secondary"], ["force_close", "Force close", "danger"]],
  in_review: [["approved", "Approve", "success"], ["rejected", "Reject", "danger"], ["needs_info", "Needs info", "secondary"], ["force_close", "Force close", "danger"]],
  needs_info: [["approved", "Approve", "success"], ["rejected", "Reject", "danger"], ["in_review", "In review", "secondary"], ["force_close", "Force close", "danger"]],
  approved: [["in_progress", "Start work", "primary"], ["force_close", "Force close", "danger"]],
  in_progress: [["ready_for_review", "Ready for review", "primary"], ["force_close", "Force close", "danger"]],
  ready_for_review: [["confirmed", "Confirm", "success"], ["still_broken", "Still broken", "danger"], ["force_close", "Force close", "danger"]],
};

export type StatusData = { number: number; type: string; title: string; summary: string; state: string };

export function statusOut(d: StatusData): Out {
  const rows: Component[][] = [];
  const b = BUTTONS[d.state];
  if (b) rows.push(b.map(([op, label, style]) => ({ kind: "button" as const, id: `st:${d.number}:${op}`, label, style })));
  return {
    embed: {
      title: `#${d.number} ${d.title}`.slice(0, 256),
      description: d.summary || undefined,
      fields: [{ name: "State", value: stateLabel(d.state) }, { name: "Type", value: d.type }],
      footer: `vibe-ticket n=${d.number} type=${d.type} state=${d.state}`,
    },
    rows,
  };
}

/** Read a status message back (restart-safe: nothing is kept in memory). */
export function parseStatus(m: StoredMessage | null | undefined): StatusData | null {
  const e = m?.embed;
  const f = e?.footer?.match(/^vibe-ticket n=(\d+) type=(\w+) state=(\w+)$/);
  if (!e || !f) return null;
  return { number: Number(f[1]), type: f[2], state: f[3], title: e.title.replace(/^#\d+ /, ""), summary: e.description ?? "" };
}

export type TicketsDeps = {
  rpc: Rpc;
  gw: Gateway;
  mirror: Mirror;
  channels: ChannelMap;
  owners: OwnerNames;
  gate?: GuildGate;
  log?: Logger;
  sleep?: (ms: number) => Promise<void>;
};

export type NewTicket = {
  guild: string;
  number: number;
  slug: string;
  type: TicketType;
  title: string;
  summary: string;
  state: string;
};

export class NoCategory extends Error {
  constructor(public category: string) {
    super(`category_missing:${category}`);
  }
}

export class Tickets {
  private log: Logger;
  private closing = new Set<string>();
  constructor(private d: TicketsDeps) {
    this.log = d.log ?? silentLogger;
  }

  /** Throws NoCategory before anything is created, so no orphan ticket exists for a missing category. */
  async requireCategory(guild: string, type: TicketType): Promise<string> {
    const id = await this.d.gw.findCategory(guild, CATEGORY[type]);
    if (!id) throw new NoCategory(CATEGORY[type]);
    return id;
  }

  /**
   * Create the ticket's channel unless it already has one. The channel inherits the private
   * category (no overwrites, no MANAGE_ROLES). `ticket.channel` decides a race: the loser deletes
   * its channel. Returns the channel and whether this call won (and so posted the status).
   */
  async ensureChannel(t: NewTicket): Promise<{ channel: string; created: boolean }> {
    const { gw, rpc, channels } = this.d;
    const parent = await this.requireCategory(t.guild, t.type);
    const made = await gw.createTicketChannel(t.guild, `${t.number}-${t.slug}`.slice(0, 100), parent);
    let stored: string;
    try {
      stored = String((await rpc.request("ticket.channel", { guild: t.guild, number: t.number, channel: made })).channel);
    } catch (e) {
      await gw.deleteChannel(made).catch(() => {});
      throw e;
    }
    if (stored !== made) {
      await gw.deleteChannel(made).catch((e) => this.log.warn("could not delete duplicate channel", { error: String(e?.message ?? e) }));
      channels.set(t.guild, t.number, stored);
      return { channel: stored, created: false };
    }
    channels.set(t.guild, t.number, made);
    const posted = await gw.send(made, statusOut(t));
    await gw.pin(made, posted.id).catch((e) => this.log.warn("could not pin status", { error: String(e?.message ?? e) }));
    return { channel: made, created: true };
  }

  /** ticket.create (idempotent on origin_msg) then the channel, then the original post's files. */
  async fileTicket(a: {
    guild: string; author: string; type: TicketType; title: string; summary: string; text: string; originMsg: string;
    links?: { related?: number; regression_of?: number }; attachments: AttachmentInfo[];
  }): Promise<{ number: number; channel: string }> {
    await this.requireCategory(a.guild, a.type);
    const r = await this.d.rpc.request("ticket.create", {
      guild: a.guild, author: a.author, type: a.type, title: a.title, summary: a.summary,
      text: (a.text || a.title).slice(0, 8000), origin_msg: a.originMsg, ...(a.links ? { links: a.links } : {}),
    });
    const number = Number(r.number);
    const { channel, created } = await this.ensureChannel({
      guild: a.guild, number, slug: String(r.slug), type: a.type, title: a.title, summary: a.summary, state: "proposed",
    });
    if (created && a.attachments.length) {
      void this.d.mirror.submit({
        guild: a.guild, number, author: a.author, text: "(attachments from the original post)", msg: null, attachments: a.attachments,
      });
    }
    return { number, channel };
  }

  /** A button on the pinned status message. */
  async handleStatusPress(p: Press): Promise<void> {
    await p.defer();
    const [, n, op] = p.customId.split(":");
    const number = Number(n);
    const cur = parseStatus(p.message);
    if (!Number.isInteger(number) || !op || !cur || cur.number !== number) return void (await p.followUp("This button is out of date."));
    let r;
    try {
      r = await this.d.rpc.request("ticket.state", { guild: p.guildId, number, state: op, actor: p.userId });
    } catch (e) {
      if (e instanceof OpFailed && e.code === "forbidden") return void (await p.followUp("You are not allowed to do that."));
      if (e instanceof OpFailed && e.code === "bad_transition") return void (await p.followUp("That change is no longer possible; the ticket state has moved on."));
      this.log.error("ticket.state failed", { number, op, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
      return void (await p.followUp("Could not reach the ticket backend. Try again."));
    }
    if (OWNER_ONLY.has(op)) this.d.owners.set(p.guildId, p.displayName);
    const state = String(r.state);
    await this.d.gw.edit(p.message.channelId, p.message.id, statusOut({ ...cur, state }));
    await this.d.gw.send(p.message.channelId, { content: `**#${number}** is now **${stateLabel(state)}** (by <@${p.userId}>)` });
    if (isTerminal(state)) void this.close({ guild: p.guildId, number, channel: p.message.channelId, title: cur.title, state });
  }

  /** A state change that happened in the app (or the 3-day auto-close). */
  async applyRemoteState(guild: string, number: number, state: string): Promise<void> {
    const channel = this.d.channels.channelFor(guild, number);
    if (!channel) return;
    const status = (await this.d.gw.pinned(channel)).find((m) => m.mine && parseStatus(m));
    const cur = parseStatus(status);
    if (!status || !cur) return void this.log.warn("no status message to update", { number });
    if (cur.state !== state) {
      await this.d.gw.edit(channel, status.id, statusOut({ ...cur, state }));
      await this.d.gw.send(channel, { content: `**#${number}** is now **${stateLabel(state)}**` });
    }
    if (isTerminal(state)) {
      let mergedInto: number | undefined;
      if (state === "merged") mergedInto = await this.mergedInto(guild, number);
      void this.close({ guild, number, channel, title: cur.title, state, mergedInto });
    }
  }

  private async mergedInto(guild: string, number: number): Promise<number | undefined> {
    const hits = await searchTickets(this.d.rpc, guild, "merged").catch(() => [] as SearchHit[]);
    return hits.find((h) => h.number === number)?.merged_into ?? undefined;
  }

  /**
   * Close flow: confirm every human message is saved, then log one line and delete the channel.
   * For a merged ticket the events moved to the `into` ticket, so the check runs against that number.
   * If the target is unknown, or anything is missing, the channel stays and a warning is posted.
   */
  async close(t: { guild: string; number: number; channel: string; title: string; state: string; mergedInto?: number }): Promise<"deleted" | "kept" | "gone"> {
    const { gw, rpc, mirror, channels } = this.d;
    if (this.closing.has(t.channel)) return "kept";
    this.closing.add(t.channel);
    try {
      if (!(await gw.channelExists(t.channel))) {
        channels.delete(t.channel);
        return "gone";
      }
      const target = t.state === "merged" ? t.mergedInto : t.number;
      if (target == null) {
        await this.warn(t.channel, "Channel kept: this ticket was merged but the backend did not say into which ticket, so the saved copy cannot be verified.");
        return "kept";
      }
      const ids: string[] = [];
      let before: string | undefined;
      for (;;) {
        const page = await gw.history(t.channel, before, 100);
        if (!page.length) break;
        before = page[page.length - 1].id;
        const humans = page.filter(isHuman);
        if (!humans.length) continue;
        ids.push(...humans.map((m) => m.id));
        const r = await whenRateLimited(() => rpc.request("event.missing", { guild: t.guild, number: target, msgs: humans.map((m) => m.id) }), this.d.sleep);
        const miss = new Set<string>(r.missing ?? []);
        for (const m of humans.filter((x) => miss.has(x.id))) {
          await mirror.submit({ guild: t.guild, number: target, author: m.authorId, text: m.content, msg: m.id, attachments: m.attachments });
        }
      }
      let still = 0;
      for (let i = 0; i < ids.length; i += 100) {
        const r = await whenRateLimited(() => rpc.request("event.missing", { guild: t.guild, number: target, msgs: ids.slice(i, i + 100) }), this.d.sleep);
        still += (r.missing ?? []).length;
      }
      if (still > 0) {
        await this.warn(t.channel, `Channel kept: ${still} message(s) are not saved in the backend yet. It will be retried when the bot restarts.`);
        return "kept";
      }
      const log = await gw.findChannelByName(t.guild, "ticket-log");
      if (log) await gw.send(log, { content: `#${t.number} ${t.title} — ${stateLabel(t.state)}` });
      else this.log.warn("no #ticket-log channel", { guild: t.guild });
      await gw.deleteChannel(t.channel);
      channels.delete(t.channel);
      return "deleted";
    } catch (e) {
      if (e instanceof ChannelGone) {
        channels.delete(t.channel);
        return "gone";
      }
      this.log.error("close flow failed, channel kept", { number: t.number, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
      await this.warn(t.channel, "Channel kept: closing hit an error. It will be retried when the bot restarts.");
      return "kept";
    } finally {
      this.closing.delete(t.channel);
    }
  }

  private async warn(channel: string, text: string): Promise<void> {
    await this.d.gw.send(channel, { content: text }).catch(() => {});
  }

  /** On start: retry the close flow for tickets already closed whose channel still exists. */
  async sweepClosed(guild: string): Promise<void> {
    for (const state of TERMINAL) {
      const hits = await searchTickets(this.d.rpc, guild, state).catch(() => [] as SearchHit[]);
      for (const h of hits) {
        if (h.channel) await this.close({ guild, number: h.number, channel: h.channel, title: h.title, state: h.state, mergedInto: h.merged_into ?? undefined });
      }
    }
  }

  /** Channel for a ticket, asking the daemon once if the map does not know it. */
  async channelFor(guild: string, number: number): Promise<string | undefined> {
    const known = this.d.channels.channelFor(guild, number);
    if (known) return known;
    const hits = await searchTickets(this.d.rpc, guild, "open").catch(() => [] as SearchHit[]);
    for (const h of hits) if (h.channel) this.d.channels.set(guild, h.number, h.channel);
    return this.d.channels.channelFor(guild, number);
  }
}
