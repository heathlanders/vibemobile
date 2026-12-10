// Routes gateway events: `#intake` posts to triage, ticket-channel messages to the mirror,
// button presses to intake or status handlers. Bots, webhooks and system messages never get past here.

import type { Intake } from "./intake.js";
import type { Mirror } from "./mirror.js";
import type { ChannelMap, GuildGate } from "./state.js";
import type { Tickets } from "./tickets.js";
import { isHuman, type IncomingMessage, type Press } from "./types.js";

export type Router = { onMessage(m: IncomingMessage): Promise<void>; onPress(p: Press): Promise<void> };

export function makeRouter(d: { gate: GuildGate; intake: Intake; tickets: Tickets; mirror: Mirror; channels: ChannelMap }): Router {
  return {
    async onMessage(m) {
      if (!isHuman(m) || !m.guildId || !d.gate.isAllowed(m.guildId)) return;
      if (m.channelName === "intake") return d.intake.onMessage(m);
      const t = d.channels.get(m.channelId);
      if (t && t.guild === m.guildId) {
        void d.mirror.submit({ guild: t.guild, number: t.number, author: m.authorId, text: m.content, msg: m.id, attachments: m.attachments });
      }
    },
    async onPress(p) {
      if (!d.gate.isAllowed(p.guildId)) return;
      if (p.customId.startsWith("in:")) return d.intake.onPress(p);
      if (p.customId.startsWith("st:")) return d.tickets.handleStatusPress(p);
    },
  };
}
