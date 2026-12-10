import { test } from "node:test";
import assert from "node:assert/strict";
import { downloadCdn } from "./download.js";

const ok = (chunks: string[], headers: Record<string, string> = {}): typeof fetch =>
  (async () =>
    new Response(
      new ReadableStream({
        start(c) {
          for (const x of chunks) c.enqueue(new TextEncoder().encode(x));
          c.close();
        },
      }),
      { headers },
    )) as unknown as typeof fetch;

const URL_OK = "https://cdn.discordapp.com/attachments/1/2/a.png";

test("downloads from the CDN with redirect: error and a signal", async () => {
  let init: RequestInit | undefined;
  const f = (async (_u: string, i: RequestInit) => ((init = i), await ok(["ab", "cd"])(_u, i))) as unknown as typeof fetch;
  assert.equal((await downloadCdn(URL_OK, 100, { fetchFn: f })).toString(), "abcd");
  assert.equal(init!.redirect, "error");
  assert.ok(init!.signal);
  assert.equal((await downloadCdn("https://media.discordapp.net/x.png", 100, { fetchFn: ok(["z"]) })).toString(), "z");
});

test("non-CDN host, http: and lookalike hosts are refused before any request", async () => {
  let called = false;
  const f = (async () => ((called = true), new Response("x"))) as unknown as typeof fetch;
  for (const u of ["https://example.com/a.png", "http://cdn.discordapp.com/a.png", "https://cdn.discordapp.com.evil.test/a", "https://evil.discordapp.com/a", "file:///etc/passwd"]) {
    await assert.rejects(downloadCdn(u, 100, { fetchFn: f }), /CDN|Invalid/);
  }
  assert.equal(called, false);
});

test("a redirect (fetch rejects under redirect: error) fails the download", async () => {
  const f = (async () => {
    throw new TypeError("fetch failed: unexpected redirect");
  }) as unknown as typeof fetch;
  await assert.rejects(downloadCdn(URL_OK, 100, { fetchFn: f }), /redirect/);
});

test("oversize without content-length is cut off while streaming", async () => {
  let cancelled = false;
  const f = (async () =>
    new Response(
      new ReadableStream({
        pull(c) {
          c.enqueue(new Uint8Array(40));
        },
        cancel() {
          cancelled = true;
        },
      }),
    )) as unknown as typeof fetch;
  await assert.rejects(downloadCdn(URL_OK, 100, { fetchFn: f }), /too large/);
  assert.equal(cancelled, true);
});

test("oversize content-length is refused up front", async () => {
  await assert.rejects(downloadCdn(URL_OK, 100, { fetchFn: ok(["x"], { "content-length": "101" }) }), /too large/);
});

test("a stalled download times out", async () => {
  const f = ((_u: string, i: RequestInit) =>
    new Promise((_r, rej) => i.signal!.addEventListener("abort", () => rej(new Error("aborted"))))) as unknown as typeof fetch;
  await assert.rejects(downloadCdn(URL_OK, 100, { fetchFn: f, timeoutMs: 30 }), /abort/);
});

test("non-200 fails", async () => {
  const f = (async () => new Response("no", { status: 404 })) as unknown as typeof fetch;
  await assert.rejects(downloadCdn(URL_OK, 100, { fetchFn: f }), /404/);
});
