// Ticket channels: create (74 Flow 3), the pinned status message and its buttons (Q4/Q5),
// state changes from buttons or from the app, /merge, and the close flow (never delete an
// incompletely mirrored channel).

import { escapeMarkdown } from "discord.js";
import type { Mirror } from "./mirror.js";
import { ConnError, OpFailed, type Rpc } from "./socket-client.js";
import { ChannelMap, OwnerNames, SNOWFLAKE, searchAll, searchTickets, sleep, whenRateLimited, type GuildGate, type RoleCache, type SearchHit } from "./state.js";
import {
  isHuman, silentLogger, ChannelGone,
  type AttachmentInfo, type CommandCall, type Component, type Gateway, type Logger, type Out, type Press, type StoredMessage, type TicketType,
} from "./types.js";

export const CATEGORY: Record<TicketType, string> = { bug: "BUGS", feature: "FEATURES", update: "UPDATES" };
export const TERMINAL = ["done_confirmed", "done_unconfirmed", "rejected", "merged"];
export const isTerminal = (s: string): boolean => TERMINAL.includes(s);
export const stateLabel = (s: string): string => s.replace(/_/g, " ");

// Buttons per current state. The status message is seen by the whole channel and Discord cannot
// show per-user buttons, so it carries only what a collaborator may do (daemon role EITHER); the
// owner acts from the VibeMobile app. Handlers for old owner buttons stay: the daemon authorizes.
const BUTTONS: Record<string, [op: string, label: string, style: "primary" | "secondary" | "success" | "danger"][]> = {
  ready_for_review: [["confirmed", "Confirm", "success"], ["still_broken", "Still broken", "danger"]],
};

/** States whose change pings the poster (a force close ends in done_unconfirmed, as does the quiet auto-close). */
const PING_STATES = new Set(["approved", "rejected", "needs_info", "ready_for_review", "done_unconfirmed"]);

export type StatusData = { number: number; type: string; title: string; summary: string; state: string };

/** Every open ticket also offers "Request urgent" (79 U1b): it only asks the owner, never sets priority. */
const URGENT = "urgent";

export function statusOut(d: StatusData): Out {
  const rows: Component[][] = [];
  const b = [...(BUTTONS[d.state] ?? []), ...(isTerminal(d.state) ? [] : [[URGENT, "Request urgent", "secondary"] as const])];
  if (b.length) rows.push(b.map(([op, label, style]) => ({ kind: "button" as const, id: `st:${d.number}:${op}`, label, style })));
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

/** Proposal 76 T1: the original post, reposted in the ticket channel. Pinned, found by its footer. */
export const ORIGINAL_FILE_MAX = 25 * 1024 * 1024;
const EMBED_MAX = 4096;
const MSG_MAX = 2000;
export const originalFooter = (n: number): string => `vibe-original n=${n}`;
const isOriginal = (m: StoredMessage, n: number): boolean => m.mine && m.embed?.footer === originalFooter(n);

/** Markdown escaped, including headings, lists and masked links (off by default in discord.js). */
export const escapePost = (s: string): string => escapeMarkdown(s, { heading: true, bulletedList: true, numberedList: true, maskedLink: true });

/**
 * Cut text into a first piece of at most `first` chars and further pieces of at most `rest`,
 * preferring a line break, and never ending a piece on a backslash (it would escape across the cut).
 */
export function splitPost(s: string, first = EMBED_MAX, rest = MSG_MAX): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    const max = out.length ? rest : first;
    let end = Math.min(s.length, i + max);
    if (end < s.length) {
      const nl = s.lastIndexOf("\n", end - 1);
      if (nl >= i + max / 2) end = nl + 1;
      while (end > i + 1 && s[end - 1] === "\\") end--;
    }
    out.push(s.slice(i, end));
    i = end;
  }
  return out;
}

export type OriginalHint = {
  text: string; title: string; author: string; originMsg: string | null;
  /** The `#intake` channel the post is in, and its files (when the bot has them at hand). */
  intakeChannel?: string; attachments?: AttachmentInfo[];
};

export type TicketsDeps = {
  rpc: Rpc;
  gw: Gateway;
  mirror: Mirror;
  channels: ChannelMap;
  owners: OwnerNames;
  /** Who is a member: messages from anyone else are never in the record, so the close flow skips them. */
  roles: RoleCache;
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

/** The new channel did not inherit the category's permissions, or @everyone can see it. */
export class NotLocked extends Error {
  constructor() {
    super("permissions_not_locked");
  }
}

export class Tickets {
  private log: Logger;
  private closing = new Set<string>();
  /** Originals posted (or being posted) by this process: guards overlapping calls and a failed pin. */
  private originals = new Set<string>();
  private nap: (ms: number) => Promise<void>;
  constructor(private d: TicketsDeps) {
    this.log = d.log ?? silentLogger;
    this.nap = d.sleep ?? sleep;
  }

  /** Throws NoCategory before anything is created, so no orphan ticket exists for a missing category. */
  async requireCategory(guild: string, type: TicketType): Promise<string> {
    const id = await this.d.gw.findCategory(guild, CATEGORY[type]);
    if (!id) throw new NoCategory(CATEGORY[type]);
    return id;
  }

  private async postStatus(channel: string, t: NewTicket): Promise<void> {
    const posted = await this.d.gw.send(channel, statusOut(t));
    await this.d.gw.pin(channel, posted.id).catch((e) => this.log.warn("could not pin status", { error: String(e?.message ?? e) }));
  }

  /** ticket.channel, retried on connection trouble (it is idempotent: set only if unset). */
  private async storeChannel(guild: string, number: number, channel: string): Promise<string> {
    for (let i = 0; ; i++) {
      try {
        return String((await this.d.rpc.request("ticket.channel", { guild, number, channel })).channel);
      } catch (e) {
        if (!(e instanceof ConnError) || i >= 4) throw e;
        await this.nap(500 * 2 ** i);
      }
    }
  }

  /**
   * Make sure the ticket has a channel with a status message. A stored channel is reused (its
   * status is posted if it has none). Otherwise a channel is created under the category with no
   * overwrites (inherits the private category; never MANAGE_ROLES), and `ticket.channel` decides a
   * race: the loser deletes its channel. Returns the channel and whether this call posted the status.
   */
  async ensureChannel(t: NewTicket): Promise<{ channel: string; created: boolean }> {
    const { gw, channels } = this.d;
    const existing = await this.channelFor(t.guild, t.number);
    if (existing && (await gw.channelExists(existing))) {
      const hasStatus = (await gw.pinned(existing)).some((m) => m.mine && parseStatus(m));
      if (hasStatus) return { channel: existing, created: false };
      await this.postStatus(existing, t);
      return { channel: existing, created: true };
    }
    const parent = await this.requireCategory(t.guild, t.type);
    const made = await gw.createTicketChannel(t.guild, `${t.number}-${t.slug}`.slice(0, 100), parent);
    if (!made.locked) {
      // Not inheriting the private category: never leave it standing.
      await gw.deleteChannel(made.id).catch((e) => this.log.error("could not delete unlocked channel", { error: String(e?.message ?? e) }));
      throw new NotLocked();
    }
    let stored: string;
    try {
      stored = await this.storeChannel(t.guild, t.number, made.id);
    } catch (e) {
      // After a connection failure the daemon may or may not have stored it: keep the channel then.
      if (!(e instanceof ConnError)) await gw.deleteChannel(made.id).catch(() => {});
      throw e;
    }
    if (stored !== made.id) {
      await gw.deleteChannel(made.id).catch((e) => this.log.warn("could not delete duplicate channel", { error: String(e?.message ?? e) }));
      channels.set(t.guild, t.number, stored);
      return { channel: stored, created: false };
    }
    channels.set(t.guild, t.number, made.id);
    await this.postStatus(made.id, t);
    return { channel: made.id, created: true };
  }

  /** ticket.create (idempotent on origin_msg) then the channel, then the original post's files. */
  async fileTicket(a: {
    guild: string; author: string; type: TicketType; title: string; summary: string; text: string; originMsg: string;
    links?: { related?: number; regression_of?: number }; attachments: AttachmentInfo[]; intakeChannel?: string;
  }): Promise<{ number: number; channel: string; title: string; summary: string }> {
    await this.requireCategory(a.guild, a.type);
    const text = (a.text || a.title).slice(0, 8000);
    const r = await this.d.rpc.request("ticket.create", {
      guild: a.guild, author: a.author, type: a.type, title: a.title, summary: a.summary,
      text, origin_msg: a.originMsg, ...(a.links ? { links: a.links } : {}),
    });
    const number = Number(r.number);
    // The daemon's cleaned title and summary, not the bot's copy of what it sent.
    const title = String(r.title);
    const summary = String(r.summary ?? "");
    const { channel, created } = await this.ensureChannel({
      guild: a.guild, number, slug: String(r.slug), type: a.type, title, summary, state: "proposed",
    });
    if (created && a.attachments.length) {
      void this.d.mirror.submit({
        guild: a.guild, number, author: a.author, text: "(attachments from the original post)", msg: null, attachments: a.attachments,
      });
    }
    await this.postOriginal(a.guild, number, channel, {
      text, title, author: a.author, originMsg: a.originMsg, intakeChannel: a.intakeChannel, attachments: a.attachments,
    });
    return { number, channel, title, summary };
  }

  /**
   * Post the ticket's original post in its channel once (proposal 76 T1): "Original post by
   * <@author>" (never a ping), the escaped text in an embed (overflow in follow-ups), a jump link
   * to `#intake`, and the post's files re-uploaded. The embed is pinned and carries the footer
   * `vibe-original n=<N>`; a channel whose pins have it gets nothing. The text comes from the
   * daemon (`ticket.get`); `hint` is the bot's own copy, used when the daemon cannot answer that.
   * Never throws: a failure is logged and the next resync tries again.
   */
  async postOriginal(guild: string, number: number, channel: string, hint?: OriginalHint): Promise<boolean> {
    const { gw } = this.d;
    const key = `${guild}:${number}:${channel}`;
    if (this.originals.has(key)) return false;
    this.originals.add(key);
    let sent = false;
    try {
      if ((await gw.pinned(channel)).some((m) => isOriginal(m, number))) return false;
      let t: OriginalHint;
      try {
        const r = await this.d.rpc.request("ticket.get", { guild, number });
        t = { ...hint, text: String(r.text ?? ""), title: String(r.title ?? ""), author: String(r.author ?? ""), originMsg: typeof r.origin_msg === "string" ? r.origin_msg : null };
      } catch (e) {
        if (!hint) throw e;
        t = hint;
      }
      let intake = t.intakeChannel;
      if (t.originMsg && !intake) intake = (await gw.findChannelByName(guild, "intake")) ?? undefined;
      let files = t.attachments;
      if (!files && t.originMsg && intake) files = (await gw.fetchMessage(intake, t.originMsg))?.attachments;

      const by = SNOWFLAKE.test(t.author) ? `<@${t.author}>` : "Owner";
      const link = t.originMsg && intake ? ` · [jump to #intake](https://discord.com/channels/${guild}/${intake}/${t.originMsg})` : "";
      const [first, ...more] = splitPost(escapePost(t.text));
      const posted = await gw.send(channel, {
        content: `**Original post** by ${by}${link}`,
        embed: { title: `#${number} ${t.title}`.slice(0, 256), description: first || undefined, footer: originalFooter(number) },
      });
      sent = true;
      await gw.pin(channel, posted.id).catch((e) => this.log.warn("could not pin original post", { number, error: String(e?.message ?? e) }));
      for (const part of more) await gw.send(channel, { content: part });
      const skipped: string[] = [];
      for (const f of files ?? []) {
        try {
          if (f.size > ORIGINAL_FILE_MAX) throw new Error("too_large");
          await gw.send(channel, { files: [{ name: f.name, data: await gw.download(f.url, ORIGINAL_FILE_MAX) }] });
        } catch {
          skipped.push(f.name);
        }
      }
      if (skipped.length) {
        await gw.send(channel, { content: `Not re-uploaded (over 25 MB or could not be copied): ${skipped.map(escapePost).join(", ")}`.slice(0, MSG_MAX) });
      }
      return true;
    } catch (e) {
      this.log.error("original post failed", { number, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
      return sent;
    } finally {
      // Kept once the marker went out (even if its pin failed), so this process never posts it twice.
      if (!sent) this.originals.delete(key);
    }
  }

  /** A button on the pinned status message. */
  async handleStatusPress(p: Press): Promise<void> {
    await p.defer();
    const [, n, op] = p.customId.split(":");
    const number = Number(n);
    const cur = parseStatus(p.message);
    if (!Number.isInteger(number) || !op || !cur || cur.number !== number) return void (await p.followUp("This button is out of date."));
    if (op === URGENT) return this.requestUrgent(p, number);
    let r;
    try {
      r = await this.d.rpc.request("ticket.state", { guild: p.guildId, number, state: op, actor: p.userId });
    } catch (e) {
      if (e instanceof OpFailed && e.code === "forbidden") return void (await p.followUp("You are not allowed to do that."));
      if (e instanceof OpFailed && e.code === "bad_transition") return void (await p.followUp("That change is no longer possible; the ticket state has moved on."));
      this.log.error("ticket.state failed", { number, op, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
      return void (await p.followUp("Could not reach the ticket backend. Try again."));
    }
    const state = String(r.state);
    await this.d.gw.edit(p.message.channelId, p.message.id, statusOut({ ...cur, state }));
    const poster = await this.pingTarget(p.guildId, number, state, p.userId);
    await this.d.gw.send(p.message.channelId, {
      content: `${poster ? `<@${poster}> ` : ""}**#${number}** is now **${stateLabel(state)}** (by <@${p.userId}>)`,
      ...(poster ? { mentions: [poster] } : {}),
    });
    if (isTerminal(state)) void this.close({ guild: p.guildId, number, channel: p.message.channelId, title: cur.title, state });
  }

  /**
   * "Request urgent": the daemon raises one Inbox row for the owner (collaborators only; the owner
   * sets priority in the app). The reply is ephemeral; nothing is posted in the channel, so no pings.
   */
  private async requestUrgent(p: Press, number: number): Promise<void> {
    let r;
    try {
      r = await this.d.rpc.request("ticket.urgent", { guild: p.guildId, number, actor: p.userId });
    } catch (e) {
      const code = e instanceof OpFailed ? e.code : "";
      if (!code || !["forbidden", "bad_transition", "not_found", "rate_limited"].includes(code)) this.log.error("ticket.urgent failed", { number, error: code || String((e as Error)?.message) });
      return void (await p.followUp(
        code === "forbidden" ? "Only collaborators can request urgent; an owner sets priority in the VibeMobile app." :
        code === "bad_transition" || code === "not_found" ? "This ticket is closed." :
        code === "rate_limited" ? "Too many requests. Try again in a minute." :
        "Could not reach the ticket backend. Try again.",
      ));
    }
    await p.followUp(r.raised ? `Asked the owner to make #${number} urgent.` : `#${number} is already urgent.`);
  }

  /** `/merge from into`: the daemon enforces the owner role. Replies are visible to the caller only. */
  async handleMerge(c: CommandCall): Promise<void> {
    await c.defer();
    let r;
    try {
      r = await this.d.rpc.request("merge", { guild: c.guildId, from: c.from, into: c.into, actor: c.userId });
    } catch (e) {
      const code = e instanceof OpFailed ? e.code : "";
      return void (await c.reply(
        code === "forbidden" ? "Only an owner can merge tickets." :
        code === "not_found" ? "One of those tickets does not exist." :
        code === "bad_request" ? "A ticket cannot be merged into itself." :
        code === "bad_transition" ? `#${c.from} is already closed.` :
        "Could not merge right now. Try again.",
      ));
    }
    await c.reply(`Merged #${c.from} into #${c.into} (${Number(r.moved ?? 0)} events moved).`);
    await this.applyRemoteState(c.guildId, c.from, "merged").catch((e) => this.log.error("merge follow-up failed", { error: String(e?.message ?? e) }));
  }

  /** A state change that happened in the app (or the 3-day auto-close). */
  async applyRemoteState(guild: string, number: number, state: string, actor?: string): Promise<void> {
    const channel = this.d.channels.channelFor(guild, number);
    if (!channel) return;
    const status = (await this.d.gw.pinned(channel)).find((m) => m.mine && parseStatus(m));
    const cur = parseStatus(status);
    if (!status || !cur) return void this.log.warn("no status message to update", { number });
    if (cur.state !== state) {
      await this.d.gw.edit(channel, status.id, statusOut({ ...cur, state }));
      const poster = await this.pingTarget(guild, number, state, actor);
      await this.d.gw.send(channel, {
        content: `${poster ? `<@${poster}> ` : ""}**#${number}** is now **${stateLabel(state)}**`,
        ...(poster ? { mentions: [poster] } : {}),
      });
    }
    if (isTerminal(state)) {
      let mergedInto: number | undefined;
      if (state === "merged") mergedInto = await this.mergedInto(guild, number);
      void this.close({ guild, number, channel, title: cur.title, state, mergedInto });
    }
  }

  /**
   * The poster's id when this state change should ping them, else null. No ping for states that are
   * not news to the poster, for the timer (actor "system"), for the poster's own actions, or when
   * the poster is unknown. The poster comes from the daemon (`ticket.search` author), never from Discord.
   */
  async pingTarget(guild: string, number: number, state: string, actor?: string): Promise<string | null> {
    if (!PING_STATES.has(state) || actor === "system") return null;
    const poster = await this.poster(guild, number, state);
    return poster && poster !== actor ? poster : null;
  }

  /** The ticket's author id (a Discord snowflake), or null. `before` is exclusive, so limit 1 under number+1 is this ticket. */
  async poster(guild: string, number: number, state: string): Promise<string | null> {
    const hits = await searchTickets(this.d.rpc, guild, state, 1, number + 1).catch(() => [] as SearchHit[]);
    const h = hits[0];
    return h && h.number === number && typeof h.author === "string" && SNOWFLAKE.test(h.author) ? h.author : null;
  }

  /**
   * Resync: re-render an open ticket's status message in place when its buttons or state are not
   * what the current rules produce (this is what removes old owner buttons after a bot update).
   */
  async refreshStatus(guild: string, h: { number: number; state: string; channel: string | null }): Promise<void> {
    if (!h.channel) return;
    const status = (await this.d.gw.pinned(h.channel)).find((m) => m.mine && parseStatus(m));
    const cur = parseStatus(status);
    if (!status || !cur) return;
    const next = statusOut({ ...cur, state: h.state });
    const want = (next.rows ?? []).flat().map((c) => c.id);
    const same = status.componentIds && status.componentIds.length === want.length && status.componentIds.every((id, i) => id === want[i]);
    if (same && cur.state === h.state) return;
    await this.d.gw.edit(h.channel, status.id, next);
  }

  private async mergedInto(guild: string, number: number): Promise<number | undefined> {
    // `before` is exclusive and the list is newest first, so limit 1 just under number+1 is this ticket.
    const hits = await searchTickets(this.d.rpc, guild, "merged", 1, number + 1).catch(() => [] as SearchHit[]);
    const h = hits[0];
    return h && h.number === number ? (h.merged_into ?? undefined) : undefined;
  }

  /**
   * Close flow: confirm every human message (in the channel and in its threads) is saved, then log
   * one line and delete the channel. For a merged ticket the events moved to the `into` ticket, so
   * the check runs against that number. If anything is missing, a thread cannot be listed, a
   * message arrived during the scan, or the channel is not the ticket's, the channel stays.
   */
  async close(t: { guild: string; number: number; channel: string; title: string; state: string; mergedInto?: number }): Promise<"deleted" | "kept" | "gone"> {
    const { gw, channels } = this.d;
    if (this.closing.has(t.channel)) return "kept";
    this.closing.add(t.channel);
    try {
      if (!(await gw.channelExists(t.channel))) {
        channels.delete(t.channel);
        return "gone";
      }
      const target = t.state === "merged" ? t.mergedInto : t.number;
      if (target == null) {
        this.log.warn("merged ticket without a merge target; channel kept", { number: t.number });
        await this.warn(t.channel, "Channel kept: the backend did not say which ticket this one was merged into, so the saved copy cannot be verified.");
        return "kept";
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const { newest, still } = await this.scan(t.guild, t.channel, target);
        if (still > 0) {
          await this.warn(t.channel, `Channel kept: ${still} message(s) are not saved in the backend yet. It will be retried when the bot restarts.`);
          return "kept";
        }
        const latest = (await gw.history(t.channel, undefined, 1))[0]?.id;
        if (latest !== newest) continue; // something was posted during the scan: scan again
        if (!(await this.isTicketChannel(t))) {
          this.log.error("refusing to delete: not a ticket channel of this server", { channel: t.channel, number: t.number });
          return "kept";
        }
        const log = await gw.findChannelByName(t.guild, "ticket-log");
        if (log) await gw.send(log, { content: `#${t.number} ${escapeMarkdown(t.title)} — ${stateLabel(t.state)}` });
        else this.log.warn("no #ticket-log channel", { guild: t.guild });
        await gw.deleteChannel(t.channel);
        channels.delete(t.channel);
        return "deleted";
      }
      await this.warn(t.channel, "Channel kept: messages kept arriving while it was being checked. It will be retried when the bot restarts.");
      return "kept";
    } catch (e) {
      if (e instanceof ChannelGone) {
        channels.delete(t.channel);
        return "gone";
      }
      this.log.error("close flow failed, channel kept", { number: t.number, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
      await this.warn(t.channel, "Channel kept: closing hit an error (for example its threads could not be read). It will be retried when the bot restarts.");
      return "kept";
    } finally {
      this.closing.delete(t.channel);
    }
  }

  /** Page the channel and its threads, re-mirror what the daemon lacks, then re-check every id. */
  private async scan(guild: string, channel: string, target: number): Promise<{ newest: string | undefined; still: number }> {
    const { gw, rpc, mirror } = this.d;
    const places = [channel, ...(await gw.listThreads(channel))];
    const ids: string[] = [];
    let newest: string | undefined;
    for (const place of places) {
      let before: string | undefined;
      for (let first = true; ; first = false) {
        const page = await gw.history(place, before, 100);
        if (first && place === channel) newest = page[0]?.id;
        if (!page.length) break;
        before = page[page.length - 1].id;
        const humans: typeof page = [];
        for (const m of page.filter(isHuman)) {
          // A non-member's message is refused by the daemon (forbidden) and never recorded, so it
          // cannot be counted as missing. Id and author only; never its content.
          if ((await this.d.roles.get(guild, m.authorId)) === "none") this.log.info("close flow skipped a message from a non-member", { msg: m.id, author: m.authorId });
          else humans.push(m);
        }
        if (!humans.length) continue;
        ids.push(...humans.map((m) => m.id));
        const r = await whenRateLimited(() => rpc.request("event.missing", { guild, number: target, msgs: humans.map((m) => m.id) }), this.d.sleep);
        const miss = new Set<string>(r.missing ?? []);
        for (const m of humans.filter((x) => miss.has(x.id))) {
          // A note: the ticket is closed, and the daemon takes no new `message` events there.
          await mirror.submit({ guild, number: target, author: m.authorId, text: m.content, msg: m.id, kind: "note", attachments: m.attachments });
        }
      }
    }
    let still = 0;
    for (let i = 0; i < ids.length; i += 100) {
      const r = await whenRateLimited(() => rpc.request("event.missing", { guild, number: target, msgs: ids.slice(i, i + 100) }), this.d.sleep);
      still += (r.missing ?? []).length;
    }
    return { newest, still };
  }

  /** Right guild, and parented to one of the three ticket categories. */
  private async isTicketChannel(t: { guild: string; channel: string }): Promise<boolean> {
    const info = await this.d.gw.channelInfo(t.channel);
    if (!info || info.guildId !== t.guild || !info.parentId) return false;
    const cats = await Promise.all(Object.values(CATEGORY).map((n) => this.d.gw.findCategory(t.guild, n)));
    return cats.includes(info.parentId);
  }

  private async warn(channel: string, text: string): Promise<void> {
    await this.d.gw.send(channel, { content: text }).catch(() => {});
  }

  /** On start: retry the close flow for tickets already closed whose channel still exists. */
  async sweepClosed(guild: string): Promise<void> {
    for (const state of TERMINAL) {
      const hits = await searchAll(this.d.rpc, guild, state).catch(() => [] as SearchHit[]);
      for (const h of hits) {
        if (h.channel) await this.close({ guild, number: h.number, channel: h.channel, title: h.title, state: h.state, mergedInto: h.merged_into ?? undefined });
      }
    }
  }

  /** Channel for a ticket, paging the daemon's open tickets once if the map does not know it. */
  async channelFor(guild: string, number: number): Promise<string | undefined> {
    const known = this.d.channels.channelFor(guild, number);
    if (known) return known;
    const hits = await searchAll(this.d.rpc, guild, "open").catch(() => [] as SearchHit[]);
    for (const h of hits) if (h.channel) this.d.channels.set(guild, h.number, h.channel);
    return this.d.channels.channelFor(guild, number);
  }
}
