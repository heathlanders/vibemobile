// In-process event feed for the Discord socket's `subscribe` stream (protocol: discord-socket.md).
// Producers (the auto-close timer here, the app's routes in step C2) call emitDiscordEvent();
// each subscribed connection pushes it on. Nothing is buffered: the database is the queue.

import { EventEmitter } from "node:events";

export type DiscordEvent =
  | { event: "ticket.needs_channel"; guild: string; number: number; slug: string; type: string; title: string; state: string }
  | { event: "ticket.state"; guild: string; number: number; state: string; actor: string }
  | { event: "outbox.pending"; guild: string; id: number; number: number };

export const discordEvents = new EventEmitter();
discordEvents.setMaxListeners(0);

export const emitDiscordEvent = (e: DiscordEvent): void => void discordEvents.emit("event", e);
