// Thin Discord-facing types. All bot logic talks to Discord only through `Gateway`, so it can be
// unit-tested with fakes; `discord.ts` is the one file that touches discord.js.

export type Logger = {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
};

export type TicketType = "bug" | "feature" | "update";
export const TICKET_TYPES: readonly TicketType[] = ["bug", "feature", "update"];

export type AttachmentInfo = { id: string; name: string; size: number; mime: string; url: string };

export type IncomingMessage = {
  id: string;
  guildId: string;
  channelId: string;
  channelName: string;
  /** Set when the message is in a thread: the thread's parent channel. */
  threadParentId?: string | null;
  authorId: string;
  authorBot: boolean;
  webhookId: string | null;
  system: boolean;
  content: string;
  attachments: AttachmentInfo[];
};

/** A message a person wrote: not a bot, a webhook or a system message. */
export const isHuman = (m: Pick<IncomingMessage, "authorBot" | "webhookId" | "system">): boolean =>
  !m.authorBot && !m.webhookId && !m.system;

export type Button = { kind: "button"; id: string; label: string; style: "primary" | "secondary" | "success" | "danger" };
export type Select = {
  kind: "select";
  id: string;
  placeholder: string;
  options: { label: string; value: string; default?: boolean }[];
};
export type Component = Button | Select;
export type Embed = { title: string; description?: string; fields?: { name: string; value: string }[]; footer?: string };
/** One outgoing message. `rows` are action rows (max 5 buttons, or one select, per row). */
export type Out = {
  content?: string; embed?: Embed; rows?: Component[][];
  /** User ids that may be pinged by this message; everything else stays suppressed (never roles/everyone). */
  mentions?: string[];
  /** Files uploaded with the message. */
  files?: { name: string; data: Buffer }[];
};

/** A message the bot posted earlier; `embed` is what restart-safe state is read back from. */
export type StoredMessage = {
  id: string; channelId: string; embed: Embed | null; mine: boolean;
  /** Custom ids of the message's buttons/selects (so a resync can tell whether it needs re-rendering). */
  componentIds?: string[];
};

/** A button or select press. `defer` acknowledges at once (3 s limit); edits go through the gateway. */
export type Press = {
  customId: string;
  values: string[];
  userId: string;
  displayName: string;
  guildId: string;
  message: StoredMessage;
  defer(): Promise<void>;
  /** Visible only to the person who pressed. */
  followUp(text: string): Promise<void>;
};

/** A slash command call (`/merge`). `defer` acknowledges at once; `reply` is visible only to the caller. */
export type CommandCall = {
  name: string;
  userId: string;
  guildId: string;
  from: number;
  into: number;
  defer(): Promise<void>;
  reply(text: string): Promise<void>;
};

/** More than one category has the name: which one is private is not knowable, so nothing is created. */
export class AmbiguousCategory extends Error {
  constructor(public category: string) {
    super(`category_ambiguous:${category}`);
  }
}

export class ChannelGone extends Error {
  constructor() {
    super("channel_gone");
  }
}

export interface Gateway {
  guildIds(): string[];
  leaveGuild(guild: string): Promise<void>;
  /** Reply to a message (a Discord reply, so it points at the original). */
  reply(to: { channelId: string; id: string }, out: Out): Promise<{ id: string }>;
  send(channelId: string, out: Out): Promise<{ id: string }>;
  edit(channelId: string, messageId: string, out: Out): Promise<void>;
  pin(channelId: string, messageId: string): Promise<void>;
  pinned(channelId: string): Promise<StoredMessage[]>;
  fetchMessage(channelId: string, messageId: string): Promise<IncomingMessage | null>;
  /** Newest first, up to `limit` (max 100). Throws ChannelGone when the channel no longer exists. */
  history(channelId: string, before: string | undefined, limit: number): Promise<IncomingMessage[]>;
  findChannelByName(guild: string, name: string): Promise<string | null>;
  findCategory(guild: string, name: string): Promise<string | null>;
  /**
   * Text channel under `parentId`. Deliberately takes no permission overwrites: it inherits the
   * private category. `locked` is Discord's `permissionsLocked`: true only if it really inherited.
   */
  createTicketChannel(guild: string, name: string, parentId: string): Promise<{ id: string; locked: boolean }>;
  /** Guild and parent category of a channel, or null if it is gone. */
  channelInfo(channelId: string): Promise<{ guildId: string; parentId: string | null } | null>;
  /** Ids of the active and archived threads under a channel. Throws if they cannot be listed. */
  listThreads(channelId: string): Promise<string[]>;
  /** Register the bot's slash commands (`/merge`) in one guild. */
  registerCommands(guild: string): Promise<void>;
  deleteChannel(channelId: string): Promise<void>;
  channelExists(channelId: string): Promise<boolean>;
  download(url: string, maxBytes: number): Promise<Buffer>;
  /** Display name of one guild member (nickname, else global name or username), or null if it cannot be fetched. */
  memberName(guild: string, userId: string): Promise<string | null>;
}

export const consoleLogger: Logger = {
  info: (m, f) => console.log(JSON.stringify({ level: "info", msg: m, ...f })),
  warn: (m, f) => console.warn(JSON.stringify({ level: "warn", msg: m, ...f })),
  error: (m, f) => console.error(JSON.stringify({ level: "error", msg: m, ...f })),
};

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
