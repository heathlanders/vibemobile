// Attachment download from the Discord CDN. Attachment URLs come from Discord, but the guard is
// cheap: https only, two CDN hosts, no redirects, a hard time limit, and the body is read as a
// stream and aborted as soon as it passes the cap (a missing or false content-length proves nothing).

const HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

export async function downloadCdn(
  url: string,
  maxBytes: number,
  o: { fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<Buffer> {
  const u = new URL(url);
  if (u.protocol !== "https:" || !HOSTS.has(u.hostname)) throw new Error("not a Discord CDN url");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), o.timeoutMs ?? 60_000);
  try {
    return await read(url, maxBytes, ctl, o.fetchFn ?? fetch);
  } finally {
    clearTimeout(timer);
  }
}

async function read(url: string, maxBytes: number, ctl: AbortController, fetchFn: typeof fetch): Promise<Buffer> {
  const res = await fetchFn(url, { redirect: "error", signal: ctl.signal });
  if (!res.ok) throw new Error(`download ${res.status}`);
  if (Number(res.headers.get("content-length") ?? 0) > maxBytes) {
    ctl.abort();
    throw new Error("too large");
  }
  if (!res.body) throw new Error("empty body");
  const chunks: Uint8Array[] = [];
  let got = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    got += value.length;
    if (got > maxBytes) {
      ctl.abort();
      await reader.cancel().catch(() => {});
      throw new Error("too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
