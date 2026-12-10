import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnError, OpFailed, SocketClient, uploadFile } from "./socket-client.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fakeDaemon(onConn: (s: Socket, lines: (cb: (o: any) => void) => void) => void) {
  const dir = mkdtempSync(join(tmpdir(), "vd-"));
  const path = join(dir, "d.sock");
  const socks = new Set<Socket>();
  const server: Server = createServer((s) => {
    socks.add(s);
    s.on("close", () => socks.delete(s));
    s.on("error", () => {});
    let buf = "";
    onConn(s, (cb) =>
      s.on("data", (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const l = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          cb(JSON.parse(l));
        }
      }),
    );
  });
  await new Promise<void>((r) => server.listen(path, r));
  return {
    path,
    socks,
    close: async () => {
      for (const s of socks) s.destroy();
      await new Promise((r) => server.close(r));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("framing: lines split across chunks and several per chunk; ids match out of order", async () => {
  const d = await fakeDaemon((s, lines) => {
    const got: any[] = [];
    lines((o) => {
      got.push(o);
      if (got.length === 2) {
        // answer in reverse order, one reply split mid-line, two in one write
        const [a, b] = got;
        const rb = JSON.stringify({ id: b.id, ok: true, n: 2 }) + "\n";
        s.write(rb.slice(0, 5));
        setTimeout(() => s.write(rb.slice(5) + JSON.stringify({ id: a.id, ok: true, n: 1 }) + "\n"), 10);
      }
    });
  });
  const c = new SocketClient({ path: d.path, name: "t" });
  c.start();
  const [a, b] = await Promise.all([c.request("x", { v: 1 }), c.request("x", { v: 2 })]);
  assert.equal(a.n, 1);
  assert.equal(b.n, 2);
  c.stop();
  await d.close();
});

test("ok:false becomes OpFailed with the code", async () => {
  const d = await fakeDaemon((s, lines) => lines((o) => s.write(JSON.stringify({ id: o.id, ok: false, error: "forbidden" }) + "\n")));
  const c = new SocketClient({ path: d.path, name: "t" });
  c.start();
  await assert.rejects(c.request("ticket.state", {}), (e) => e instanceof OpFailed && e.code === "forbidden");
  c.stop();
  await d.close();
});

test("request times out when the daemon never answers", async () => {
  const d = await fakeDaemon(() => {});
  const c = new SocketClient({ path: d.path, name: "t", requestTimeoutMs: 50 });
  c.start();
  await assert.rejects(c.request("x"), (e) => e instanceof ConnError && e.reason === "timeout");
  c.stop();
  await d.close();
});

test("reconnects after the daemon drops the connection; in-flight request fails", async () => {
  let conns = 0;
  const d = await fakeDaemon((s, lines) => {
    conns++;
    lines((o) => {
      if (o.op === "die") s.destroy();
      else s.write(JSON.stringify({ id: o.id, ok: true }) + "\n");
    });
  });
  let connects = 0;
  const c = new SocketClient({ path: d.path, name: "t", backoffMinMs: 10, backoffMaxMs: 20, onConnect: () => void connects++ });
  c.start();
  await c.request("ok");
  await assert.rejects(c.request("die"), (e) => e instanceof ConnError && e.reason === "closed");
  await wait(100);
  await c.request("ok"); // waits for / uses the new connection
  assert.equal(conns, 2);
  assert.equal(connects, 2);
  c.stop();
  await d.close();
});

test("keeps retrying while the socket is absent, then connects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vd-"));
  const path = join(dir, "late.sock");
  const c = new SocketClient({ path, name: "t", backoffMinMs: 10, backoffMaxMs: 20, requestTimeoutMs: 2000 });
  c.start();
  const p = c.request("ok");
  await wait(60);
  const server = createServer((s) => s.on("data", (d) => s.write(JSON.stringify({ id: JSON.parse(String(d)).id, ok: true }) + "\n")));
  await new Promise<void>((r) => server.listen(path, r));
  await p;
  c.stop();
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

test("stream lines without an id go to onLine", async () => {
  const d = await fakeDaemon((s) => s.write(JSON.stringify({ event: "ping" }) + "\n"));
  const seen: any[] = [];
  const c = new SocketClient({ path: d.path, name: "t", onLine: (o) => seen.push(o) });
  c.start();
  await wait(50);
  assert.deepEqual(seen, [{ event: "ping" }]);
  c.stop();
  await d.close();
});

test("ping watchdog: silence beyond watchdogMs reconnects; pings keep it up", async () => {
  let conns = 0;
  const d = await fakeDaemon((s) => {
    conns++;
    if (conns >= 2) {
      const t = setInterval(() => s.write(JSON.stringify({ event: "ping" }) + "\n"), 20);
      s.on("close", () => clearInterval(t));
    }
  });
  const c = new SocketClient({ path: d.path, name: "t", watchdogMs: 80, backoffMinMs: 10, backoffMaxMs: 20 });
  c.start();
  await wait(400);
  assert.equal(conns, 2, "silent first connection was dropped once; the pinging one stayed");
  c.stop();
  await d.close();
});

test("uploadFile: request line, ready, raw bytes, file ref, one connection each", async () => {
  const bodies: Buffer[] = [];
  const d = await fakeDaemon((s) => {
    let stage = 0;
    let acc = Buffer.alloc(0);
    s.on("data", (chunk: Buffer) => {
      if (stage === 0) {
        const req = JSON.parse(String(chunk).split("\n")[0]);
        assert.equal(req.op, "attachment.put");
        assert.equal(req.size, 5);
        assert.equal(req.bytes, 5);
        stage = 1;
        s.write(JSON.stringify({ id: req.id, ok: true, ready: true }) + "\n");
      } else {
        acc = Buffer.concat([acc, chunk]);
        if (acc.length === 5) {
          bodies.push(acc);
          s.end(JSON.stringify({ id: "u", ok: true, file: "ref-1" }) + "\n");
        }
      }
    });
  });
  const meta = { guild: "100000000000000001", author: "200000000000000001", number: 1, name: "a.png", mime: "image/png" };
  const ref = await uploadFile(d.path, meta, Buffer.from("hello"));
  assert.equal(ref, "ref-1");
  assert.equal(await uploadFile(d.path, meta, Buffer.from("world")), "ref-1");
  assert.deepEqual(bodies.map(String), ["hello", "world"]);
  await d.close();
});

test("uploadFile: too_large before bytes surfaces as OpFailed", async () => {
  const d = await fakeDaemon((s, lines) => lines((o) => s.end(JSON.stringify({ id: o.id, ok: false, error: "too_large" }) + "\n")));
  await assert.rejects(
    uploadFile(d.path, { guild: "1", author: "2", number: 1, name: "a", mime: "x" }, Buffer.from("x")),
    (e) => e instanceof OpFailed && e.code === "too_large",
  );
  await d.close();
});
