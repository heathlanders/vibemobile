// Routes gateway events: `#intake` posts to triage, ticket-channel messages (and messages in
// threads under a ticket channel) to the mirror, button presses to intake or status handlers,
// `/merge` to the ticket code. Bots, webhooks and system messages never get past here.

import type { Intake } from "./intake.js";
import type { Mirror } from "./mirror.js";
import type { ChannelMap, GuildGate } from "./state.js";
import type { Tickets } from "./tickets.js";
import { isHuman, type CommandCall, type IncomingMessage, type Press } from "./types.js";

export type Router = {
  onMessage(m: IncomingMessage): Promise<void>;
  /** A human edited a message in a ticket channel. */
  onEdit(m: IncomingMessage): Promise<void>;
  onPress(p: Press): Promise<void>;
  onCommand(c: CommandCall): Promise<void>;
};

export function makeRouter(d: { gate: GuildGate; intake: Intake; tickets: Tickets; mirror: Mirror; channels: ChannelMap }): Router {
  // A thread under a ticket channel belongs to that ticket.
  const ticketOf = (m: IncomingMessage) => {
    const t = d.channels.get(m.threadParentId ?? m.channelId);
    return t && t.guild === m.guildId ? t : undefined;
  };
  return {
    async onMessage(m) {
      if (!isHuman(m) || !m.guildId || !d.gate.isAllowed(m.guildId)) return;
      if (m.channelName === "intake" && !m.threadParentId) return d.intake.onMessage(m);
      const t = ticketOf(m);
      if (t) void d.mirror.submit({ guild: t.guild, number: t.number, author: m.authorId, text: m.content, msg: m.id, attachments: m.attachments });
    },
    async onEdit(m) {
      if (!isHuman(m) || !m.guildId || !d.gate.isAllowed(m.guildId) || !m.content) return;
      const t = ticketOf(m);
      // Text only; `msg` stays null because the original message's event already owns that id.
      if (t) void d.mirror.submit({ guild: t.guild, number: t.number, author: m.authorId, text: `edited: ${m.content}`, msg: null, kind: "note", attachments: [] });
    },
    async onPress(p) {
      if (!p.message.mine || !d.gate.isAllowed(p.guildId)) return; // only buttons on the bot's own messages
      if (p.customId.startsWith("in:")) return d.intake.onPress(p);
      if (p.customId.startsWith("st:")) return d.tickets.handleStatusPress(p);
    },
    async onCommand(c) {
      if (c.name !== "merge" || !d.gate.isAllowed(c.guildId)) return;
      return d.tickets.handleMerge(c);
    },
  };
}
