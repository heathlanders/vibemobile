// The only file that touches discord.js. Everything else uses the `Gateway` interface.

import {
  ApplicationCommandOptionType, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, Client, EmbedBuilder, GatewayIntentBits, GuildMember, MessageFlags, Partials, PermissionFlagsBits,
  StringSelectMenuBuilder, type BaseMessageOptions, type Guild, type Message, type MessageActionRowComponentBuilder,
  type ButtonInteraction, type ChatInputCommandInteraction, type StringSelectMenuInteraction,
} from "discord.js";
import { downloadCdn } from "./download.js";
import { AmbiguousCategory, ChannelGone, type CommandCall, type Component, type Embed, type Gateway, type IncomingMessage, type Out, type Press, type StoredMessage } from "./types.js";

const NO_MENTIONS = { parse: [] as never[], repliedUser: false as const };

/** Intents: Guilds, GuildMessages, MessageContent. Outbound gateway only. */
export const makeClient = (): Client =>
  new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [] },
    partials: [Partials.Message], // so edits of messages from before a restart still arrive
  });

const STYLE = { primary: ButtonStyle.Primary, secondary: ButtonStyle.Secondary, success: ButtonStyle.Success, danger: ButtonStyle.Danger };

type Mentions = { parse: never[]; repliedUser: false; users?: string[] };

export function toPayload(out: Out): BaseMessageOptions & { allowedMentions: Mentions } {
  const rows = (out.rows ?? []).map((row) => {
    const r = new ActionRowBuilder<MessageActionRowComponentBuilder>();
    for (const c of row as Component[]) {
      if (c.kind === "button") r.addComponents(new ButtonBuilder().setCustomId(c.id).setLabel(c.label).setStyle(STYLE[c.style]));
      else
        r.addComponents(
          new StringSelectMenuBuilder().setCustomId(c.id).setPlaceholder(c.placeholder).addOptions(
            c.options.map((o) => ({ label: o.label, value: o.value, default: o.default })),
          ),
        );
    }
    return r;
  });
  const embeds = out.embed
    ? [
        (() => {
          const e = new EmbedBuilder().setTitle(out.embed!.title);
          if (out.embed!.description) e.setDescription(out.embed!.description);
          if (out.embed!.fields?.length) e.addFields(out.embed!.fields);
          if (out.embed!.footer) e.setFooter({ text: out.embed!.footer });
          return e;
        })(),
      ]
    : [];
  return {
    content: out.content ?? "", embeds, components: rows,
    ...(out.files?.length ? { files: out.files.map((f) => ({ attachment: f.data, name: f.name })) } : {}),
    allowedMentions: out.mentions?.length ? { parse: [], users: [...out.mentions], repliedUser: false } : NO_MENTIONS };
}

const embedOf = (m: Message): Embed | null => {
  const e = m.embeds[0];
  if (!e?.title) return null;
  return {
    title: e.title,
    description: e.description ?? undefined,
    fields: e.fields.map((f) => ({ name: f.name, value: f.value })),
    footer: e.footer?.text,
  };
};

export const storedOf = (m: Message, selfId: string | undefined): StoredMessage => ({
  id: m.id, channelId: m.channelId, embed: embedOf(m), mine: m.author.id === selfId,
  componentIds: m.components.flatMap((row) => ("components" in row ? row.components : []).map((c) => ("customId" in c ? c.customId : null)).filter((x): x is string => !!x)),
});

export const incomingOf = (m: Message): IncomingMessage => ({
  id: m.id,
  guildId: m.guildId ?? "",
  channelId: m.channelId,
  channelName: "name" in m.channel && typeof m.channel.name === "string" ? m.channel.name : "",
  threadParentId: m.channel.isThread() ? m.channel.parentId : null,
  authorId: m.author.id,
  authorBot: m.author.bot,
  webhookId: m.webhookId,
  system: m.system,
  content: m.content,
  attachments: [...m.attachments.values()].map((a) => ({
    id: a.id, name: a.name, size: a.size, mime: a.contentType ?? "application/octet-stream", url: a.url,
  })),
});

export function pressOf(i: ButtonInteraction | StringSelectMenuInteraction, selfId: string | undefined): Press {
  const name = i.member instanceof GuildMember ? i.member.displayName : (i.user.globalName ?? i.user.username);
  return {
    customId: i.customId,
    values: i.isStringSelectMenu() ? i.values : [],
    userId: i.user.id,
    displayName: name,
    guildId: i.guildId ?? "",
    message: storedOf(i.message, selfId),
    defer: async () => void (await i.deferUpdate()),
    followUp: async (text) => void (await i.followUp({ content: text, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } })),
  };
}

export function commandOf(i: ChatInputCommandInteraction): CommandCall {
  return {
    name: i.commandName,
    userId: i.user.id,
    guildId: i.guildId ?? "",
    from: i.options.getInteger("from", true),
    into: i.options.getInteger("into", true),
    defer: async () => void (await i.deferReply({ flags: MessageFlags.Ephemeral })),
    reply: async (text) => void (await i.editReply({ content: text, allowedMentions: { parse: [] } })),
  };
}

export class DiscordGateway implements Gateway {
  constructor(private client: Client) {}

  private async guild(id: string): Promise<Guild> {
    return this.client.guilds.cache.get(id) ?? (await this.client.guilds.fetch(id));
  }
  private async textChannel(id: string) {
    let c;
    try {
      c = await this.client.channels.fetch(id);
    } catch (e) {
      if ((e as { code?: number }).code === 10003) throw new ChannelGone();
      throw e;
    }
    if (!c || !c.isTextBased() || c.isDMBased()) throw new ChannelGone();
    return c;
  }

  guildIds(): string[] {
    return [...this.client.guilds.cache.keys()];
  }
  async leaveGuild(guild: string): Promise<void> {
    await (await this.guild(guild)).leave();
  }
  async reply(to: { channelId: string; id: string }, out: Out): Promise<{ id: string }> {
    const c = await this.textChannel(to.channelId);
    const m = await c.send({ ...toPayload(out), reply: { messageReference: to.id, failIfNotExists: false } });
    return { id: m.id };
  }
  async send(channelId: string, out: Out): Promise<{ id: string }> {
    const m = await (await this.textChannel(channelId)).send(toPayload(out));
    return { id: m.id };
  }
  async edit(channelId: string, messageId: string, out: Out): Promise<void> {
    const c = await this.textChannel(channelId);
    await c.messages.edit(messageId, toPayload(out));
  }
  async pin(channelId: string, messageId: string): Promise<void> {
    await (await this.textChannel(channelId)).messages.pin(messageId);
  }
  async pinned(channelId: string): Promise<StoredMessage[]> {
    const c = await this.textChannel(channelId);
    const r = await c.messages.fetchPins();
    return r.items.map((p) => storedOf(p.message, this.client.user?.id));
  }
  /** One REST fetch (GET guild member): needs no privileged intent. Falls back to the user's own name. */
  async memberName(guild: string, userId: string): Promise<string | null> {
    try {
      const m = await (await this.guild(guild)).members.fetch(userId);
      return m.displayName || m.user.globalName || m.user.username || null;
    } catch {
      try {
        const u = await this.client.users.fetch(userId);
        return u.globalName ?? u.username ?? null;
      } catch {
        return null;
      }
    }
  }
  async fetchMessage(channelId: string, messageId: string): Promise<IncomingMessage | null> {
    try {
      return incomingOf(await (await this.textChannel(channelId)).messages.fetch(messageId));
    } catch {
      return null;
    }
  }
  async history(channelId: string, before: string | undefined, limit: number): Promise<IncomingMessage[]> {
    const c = await this.textChannel(channelId);
    const msgs = await c.messages.fetch({ limit: Math.min(limit, 100), ...(before ? { before } : {}) });
    return [...msgs.values()].map(incomingOf); // newest first
  }
  async findChannelByName(guild: string, name: string): Promise<string | null> {
    const chans = await (await this.guild(guild)).channels.fetch();
    return chans.find((c) => c?.type === ChannelType.GuildText && c.name.toLowerCase() === name.toLowerCase())?.id ?? null;
  }
  async findCategory(guild: string, name: string): Promise<string | null> {
    const chans = await (await this.guild(guild)).channels.fetch();
    const hits = chans.filter((c) => c?.type === ChannelType.GuildCategory && c.name.toLowerCase() === name.toLowerCase());
    if (hits.size > 1) throw new AmbiguousCategory(name); // never guess which one is private
    return hits.first()?.id ?? null;
  }
  async createTicketChannel(guild: string, name: string, parentId: string): Promise<{ id: string; locked: boolean }> {
    // No permissionOverwrites on purpose: the channel inherits the private category (74 Security rules).
    const g = await this.guild(guild);
    const c = await g.channels.create({ name, type: ChannelType.GuildText, parent: parentId });
    // `permissionsLocked` only proves it copied the category. Also require that @everyone cannot see it
    // (unknown permissions count as visible), so a public category never yields a public ticket channel.
    const everyone = c.permissionsFor(g.roles.everyone);
    return { id: c.id, locked: c.permissionsLocked === true && everyone !== null && !everyone.has(PermissionFlagsBits.ViewChannel) };
  }
  async channelInfo(channelId: string): Promise<{ guildId: string; parentId: string | null } | null> {
    const c = await this.client.channels.fetch(channelId).catch(() => null);
    if (!c || c.isDMBased()) return null;
    return { guildId: c.guildId, parentId: "parentId" in c ? c.parentId : null };
  }
  async listThreads(channelId: string): Promise<string[]> {
    const c = await this.textChannel(channelId);
    if (c.isThread() || !("threads" in c)) return [];
    const ids = new Set<string>();
    const active = await c.guild.channels.fetchActiveThreads();
    for (const t of active.threads.values()) if (t.parentId === channelId) ids.add(t.id);
    for (const type of ["public", "private"] as const) {
      let before: string | undefined;
      for (;;) {
        const r = await c.threads.fetchArchived({ type, fetchAll: true, limit: 100, ...(before ? { before } : {}) });
        for (const t of r.threads.values()) ids.add(t.id);
        if (!r.hasMore || r.threads.size === 0) break;
        before = r.threads.last()!.id;
      }
    }
    return [...ids];
  }
  async registerCommands(guild: string): Promise<void> {
    await this.client.application?.commands.set(
      [
        {
          name: "merge",
          description: "Merge one ticket into another (owner only)",
          dmPermission: false,
          options: [
            { name: "from", description: "Ticket number to merge away", type: ApplicationCommandOptionType.Integer, required: true, minValue: 1 },
            { name: "into", description: "Ticket number to keep", type: ApplicationCommandOptionType.Integer, required: true, minValue: 1 },
          ],
        },
      ],
      guild,
    );
  }
  async deleteChannel(channelId: string): Promise<void> {
    const c = await this.client.channels.fetch(channelId).catch(() => null);
    if (c && !c.isDMBased()) await c.delete();
  }
  async channelExists(channelId: string): Promise<boolean> {
    return (await this.client.channels.fetch(channelId).catch(() => null)) !== null;
  }
  download(url: string, maxBytes: number): Promise<Buffer> {
    return downloadCdn(url, maxBytes);
  }
}
