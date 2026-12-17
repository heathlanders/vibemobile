// `#intake` (74 Flow 1-3): triage a post, reply with a proposal and buttons, act on the tap.
// Stateless: everything a button needs lives in the bot's reply (embed + customId), so a
// restart loses no pending proposal.
//   customId   in:<action>:<intake msg id>:<poster id>[:<ref>]
//   embed      title = ticket title, description = summary,
//              footer "vibe-intake verdict=<new|matches|done|untriaged> ref=<n|-> type=<bug|feature|update>"

import { ConnError, OpFailed, type Rpc } from "./socket-client.js";
import { NoCategory, NotLocked, type Tickets } from "./tickets.js";
import type { ChannelMap, GuildGate, RoleCache } from "./state.js";
import { z } from "zod";
import {
  AmbiguousCategory, TICKET_TYPES, isHuman, silentLogger,
  type Component, type Embed, type Gateway, type IncomingMessage, type Logger, type Out, type Press, type TicketType,
} from "./types.js";
import type { Mirror } from "./mirror.js";

export type Verdict = "new" | "matches" | "done" | "untriaged";
export type Proposal = { verdict: Verdict; ref: number | null; type: TicketType; title: string; summary: string; missing: string[] };

const triageSchema = z.object({
  verdict: z.enum(["new", "matches", "done"]),
  ref: z.union([z.number(), z.string(), z.null()]).optional(),
  type: z.enum(["bug", "feature", "update"]),
  title: z.string(),
  summary: z.string(),
  missing: z.array(z.string()).default([]),
});

const parseRef = (r: unknown): number | null => {
  const n = Number(String(r ?? "").replace(/^#/, ""));
  return Number.isInteger(n) && n > 0 ? n : null;
};

const btn = (id: string, label: string, style: "primary" | "secondary" | "success" | "danger"): Component => ({ kind: "button", id, label, style });

export function proposalOut(p: Proposal, msgId: string, poster: string): Out {
  const id = (a: string, ref?: number) => `in:${a}:${msgId}:${poster}${ref ? `:${ref}` : ""}`;
  const select: Component = {
    kind: "select",
    id: id("type"),
    placeholder: "Change type",
    options: TICKET_TYPES.map((t) => ({ label: t, value: t, default: t === p.type })),
  };
  const fields: { name: string; value: string }[] = [{ name: "Type", value: p.type }];
  let rows: Component[][];
  if (p.verdict === "matches" && p.ref) {
    fields.unshift({ name: "Looks like an open ticket", value: `#${p.ref}` });
    rows = [[btn(id("add", p.ref), `Add to #${p.ref}`, "primary"), btn(id("diff", p.ref), "It's different", "secondary")]];
  } else if (p.verdict === "done" && p.ref) {
    fields.unshift({ name: "Looks like a finished ticket", value: `#${p.ref}` });
    rows = [[btn(id("still", p.ref), "Still broken", "danger"), btn(id("never"), "Never mind", "secondary")]];
  } else if (p.verdict === "untriaged") {
    fields.unshift({ name: "Triage unavailable", value: "Create it as it is?" });
    rows = [[btn(id("create"), "Create untriaged", "primary"), btn(id("nope"), "Not a ticket", "secondary")], [select]];
  } else {
    rows = [[btn(id("create"), "Create", "success"), btn(id("nope"), "Not a ticket", "secondary")], [select]];
  }
  if (p.missing.length) fields.push({ name: "Please add", value: p.missing.map((m) => `- ${m}`).join("\n").slice(0, 1000) });
  return {
    embed: {
      title: p.title.slice(0, 256),
      description: p.summary || undefined,
      fields,
      footer: `vibe-intake verdict=${p.verdict} ref=${p.ref ?? "-"} type=${p.type}`,
    },
    rows,
  };
}

export function parseProposal(e: Embed | null | undefined): Proposal | null {
  const f = e?.footer?.match(/^vibe-intake verdict=(new|matches|done|untriaged) ref=(\d+|-) type=(bug|feature|update)$/);
  if (!e || !f) return null;
  const miss = e.fields?.find((x) => x.name === "Please add")?.value;
  return {
    verdict: f[1] as Verdict,
    ref: f[2] === "-" ? null : Number(f[2]),
    type: f[3] as TicketType,
    title: e.title,
    summary: e.description ?? "",
    missing: miss ? miss.split("\n").map((l) => l.replace(/^- /, "")) : [],
  };
}

const finished = (title: string, text: string): Out => ({ embed: { title: title.slice(0, 256) || "Done", description: text }, rows: [] });

export type IntakeDeps = {
  rpc: Rpc;
  roles: RoleCache;
  gw: Gateway;
  gate: GuildGate;
  tickets: Tickets;
  mirror: Mirror;
  channels: ChannelMap;
  log?: Logger;
  now?: () => number;
  /** Minimum gap between triage calls for one user. */
  throttleMs?: number;
};

// Triage runs a local model (45 s limit on the daemon side): wait longer than that for the answer.
export const TRIAGE_TIMEOUT_MS = 60_000;

export class Intake {
  private log: Logger;
  private lastTriage = new Map<string, number>();
  private warned = new Set<string>();
  constructor(private d: IntakeDeps) {
    this.log = d.log ?? silentLogger;
  }

  /** A message in `#intake`. */
  async onMessage(m: IncomingMessage): Promise<void> {
    if (!isHuman(m) || !this.d.gate.isAllowed(m.guildId)) return;
    const text = m.content.trim() || (m.attachments.length ? `Attachment: ${m.attachments.map((a) => a.name).join(", ")}` : "");
    if (!text) return;
    try {
      const role = await this.d.roles.get(m.guildId, m.authorId);
      if (role !== "owner" && role !== "collaborator") {
        this.log.info("ignored intake post from a non-member", { guild: m.guildId, user: m.authorId });
        return;
      }
      const now = (this.d.now ?? Date.now)();
      const gap = this.d.throttleMs ?? 30_000;
      const last = this.lastTriage.get(m.authorId);
      if (last !== undefined && now - last < gap) {
        this.log.info("intake post throttled", { guild: m.guildId, user: m.authorId });
        if (!this.warned.has(m.authorId)) {
          this.warned.add(m.authorId);
          await this.d.gw.reply({ channelId: m.channelId, id: m.id }, { content: "One idea at a time, please: wait a few seconds and post again." }).catch(() => {});
        }
        return;
      }
      this.lastTriage.set(m.authorId, now);
      this.warned.delete(m.authorId);
      if (this.lastTriage.size > 5000) this.lastTriage.clear();
      const p = await this.triage(m, text);
      await this.d.gw.reply({ channelId: m.channelId, id: m.id }, proposalOut(p, m.id, m.authorId));
    } catch (e) {
      if (e instanceof OpFailed && e.code === "unknown_guild") return;
      this.log.error("intake failed", { guild: m.guildId, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
      if (e instanceof ConnError) {
        await this.d.gw.reply({ channelId: m.channelId, id: m.id }, { content: "I cannot reach the ticket backend right now. Please try again later." }).catch(() => {});
      }
    }
  }

  private async triage(m: IncomingMessage, text: string): Promise<Proposal> {
    try {
      const r = await this.d.rpc.request("triage", { guild: m.guildId, text: text.slice(0, 8000), author: m.authorId }, { timeoutMs: TRIAGE_TIMEOUT_MS });
      const v = triageSchema.parse(r);
      const ref = parseRef(v.ref);
      const verdict = v.verdict !== "new" && !ref ? "new" : v.verdict;
      return { verdict, ref: verdict === "new" ? null : ref, type: v.type, title: v.title || untitled(text), summary: v.summary || firstLines(text), missing: v.missing.slice(0, 5) };
    } catch (e) {
      const soft =
        (e instanceof OpFailed && ["triage_unavailable", "busy", "rate_limited"].includes(e.code)) ||
        (e instanceof ConnError && e.reason === "timeout");
      if (!soft && !(e instanceof z.ZodError)) throw e;
      return { verdict: "untriaged", ref: null, type: "bug", title: untitled(text), summary: firstLines(text), missing: [] };
    }
  }

  /** A button or select on one of our proposals. */
  async onPress(p: Press): Promise<void> {
    await p.defer();
    const [, action, msgId, poster, refStr] = p.customId.split(":");
    const prop = parseProposal(p.message.embed);
    if (!action || !msgId || !poster || !prop) return void (await p.followUp("This proposal is out of date."));
    if (!this.d.gate.isAllowed(p.guildId)) return;
    if (p.userId !== poster) {
      let role = "none";
      try {
        role = await this.d.roles.get(p.guildId, p.userId);
      } catch {}
      if (role !== "owner") return void (await p.followUp("Only the person who posted this, or an owner, can use these buttons."));
    }
    const edit = (out: Out) => this.d.gw.edit(p.message.channelId, p.message.id, out);
    const ref = refStr ? Number(refStr) : null;

    if (action === "type") {
      const t = p.values[0] as TicketType;
      if (!TICKET_TYPES.includes(t)) return;
      return void (await edit(proposalOut({ ...prop, type: t }, msgId, poster)));
    }
    if (action === "nope" || action === "never") return void (await edit(finished(prop.title, action === "nope" ? "Not filed." : "Dismissed.")));

    // Everything below acts on the original post. Take the buttons away first so a double tap cannot repeat it.
    await edit({ embed: p.message.embed!, rows: [] });
    try {
      const orig = await this.d.gw.fetchMessage(p.message.channelId, msgId);
      const text = orig?.content.trim() || `${prop.title}\n\n${prop.summary}`.trim();
      const attachments = orig?.attachments ?? [];
      if (action === "add") {
        if (!ref) throw new Error("no ref");
        const channel = await this.d.tickets.channelFor(p.guildId, ref);
        await this.d.rpc.request("event.append", { guild: p.guildId, number: ref, author: poster, text: `added by <@${poster}>: ${text}`.slice(0, 8000), msg: msgId, kind: "message", files: [] });
        if (attachments.length) void this.d.mirror.submit({ guild: p.guildId, number: ref, author: poster, text: "(attachments from the added post)", msg: null, attachments });
        if (channel) await this.d.gw.send(channel, { content: `**Added by <@${poster}>:**\n${text}`.slice(0, 2000) });
        return void (await edit(finished(`Added to #${ref}`, channel ? `Copied into <#${channel}>.` : `Recorded on #${ref}.`)));
      }
      const links = action === "diff" && ref ? { related: ref } : action === "still" && ref ? { regression_of: ref } : undefined;
      if (!["create", "diff", "still"].includes(action)) throw new Error("unknown action");
      const r = await this.d.tickets.fileTicket({
        guild: p.guildId, author: poster, type: prop.type, title: prop.title, summary: prop.summary, text, originMsg: msgId, links, attachments, intakeChannel: p.message.channelId,
      });
      await edit(finished(`Created #${r.number}`, `See <#${r.channel}>.`));
    } catch (e) {
      this.log.error("intake action failed", { action, error: e instanceof OpFailed ? e.code : String((e as Error)?.message) });
      await edit(proposalOut(prop, msgId, poster)); // put the buttons back
      const why =
        e instanceof NoCategory ? `The category ${e.category} does not exist on this server.` :
        e instanceof AmbiguousCategory ? `More than one category is named ${e.category} on this server. Keep exactly one and try again.` :
        e instanceof NotLocked ? "I made the ticket channel but it was not private (it did not inherit the private category's permissions, or everyone can see it), so I deleted it. Check that the BUGS, FEATURES and UPDATES categories are private and the bot may manage them, then try again." :
        e instanceof OpFailed && e.code === "ticket_closed" ? "That ticket is closed, so nothing was added." :
        e instanceof OpFailed && e.code === "forbidden" ? "You are not a member of this project." :
        "That did not work. Try again in a moment.";
      await p.followUp(why);
    }
  }
}

function untitled(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.trim().slice(0, 100) || "Untitled post";
}

/** Summary when triage gives none: the post's first non-empty lines. */
function firstLines(text: string): string {
  return text.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 3).join(" ").slice(0, 300);
}
