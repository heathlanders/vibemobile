// Calls that could pair a device behind the owner's back (security.md #48): a chat with Bash runs as
// the daemon's user, so it can mint a code, POST /pair on loopback or write the DB. These always go
// to the phone, even in Auto mode. A tripwire, not a sandbox: base64, a variable, a script file or a
// symlink gets past it, and the new-device alert (device-alert.ts) is the backstop.

import { basename } from "node:path";

const MAX_COMMAND = 64 * 1024; // longer → ask (bounded work on the event loop)
const NAMES = /pair:new|gen-pairing-code|createPairingCode|pairing-code|pairing_codes|vibe\.db/i;
const HOSTS = String.raw`(?:127\.0\.0\.1|localhost|::1|0\.0\.0\.0)`;
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
// curl/wget options that send a body, change the method or path, or read more options from a file.
const NOT_A_GET = /(?:^|\s)(?:-[A-Za-z]*[XdFTK]|--(?:request|data|form|upload-file|json|config|post-|method|body-))/;

export const daemonPort = () => Number(process.env.PORT ?? 8787);
const dbName = () => basename(process.env.VIBE_DB ?? "vibe.db");

// Loopback + the daemon's port anywhere in the command, unless every mention is a plain GET of /health.
function reachesDaemon(text: string, port: number): boolean {
  const host = new RegExp(HOSTS, "i");
  const portNo = new RegExp(String.raw`(?<![\d.])${port}(?!\d)`);
  const health = new RegExp(
    String.raw`(?<=^|[\s=(\x60])(?:https?://)?(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):${port}/health(?=$|[\s;|&)<>\x60])`,
    "gi",
  );
  const rest = text
    .replace(/\d?>&\d?|&>/g, " ") // 2>&1 is a redirect, not a command separator
    .split(/[;|&\n]/)
    .map((part) => (/\b(curl|wget)\b/.test(part) && !NOT_A_GET.test(part) ? part.replace(health, " ") : part))
    .join("\n");
  return host.test(rest) && portNo.test(rest);
}

export function touchesPairing(toolName: string, input: unknown, port: number): boolean {
  const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (WRITE_TOOLS.has(toolName)) {
    const path = args.file_path ?? args.notebook_path;
    if (typeof path !== "string") return false;
    const file = basename(path).replace(/-(wal|shm)$/, "");
    return file === "vibe.db" || file === dbName();
  }
  // Monitor runs a shell command too (its websocket form has none).
  if (toolName !== "Bash" && !(toolName === "Monitor" && args.command !== undefined)) return false;
  const command = args.command;
  if (typeof command !== "string" || command.length > MAX_COMMAND) return true; // fail closed
  const text = command.replace(/\\\n/g, "").replace(/['"\\]/g, "");
  return NAMES.test(text) || text.includes(dbName()) || reachesDaemon(text, port);
}
