// The critical wire test (CLAUDE.md: verify streaming against a real PTY/tmux,
// not just units). Real app + real tmux + a real `ws` client over a real socket:
// create a session, attach, type, DROP the socket, reattach the SAME id → tmux
// redraws prior scrollback and the session is still alive. Plus the 4404 path
// (attach a nonexistent session) and WS auth rejection. Skipped if no tmux.

import { REPO_DIR } from "./test-paths.js";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { openDb } from "./db.js";
import { buildApp } from "./app.js";
import { createPairingCode } from "./auth.js";
import { realTmux } from "./tmux.js";
import { ATTACH_QUEUE_FULL } from "./pty-ws.js";

const execFileP = promisify(execFile);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Poll until `ok()` holds or the deadline passes (generous: a loaded box can take
// seconds to start a shell). Fixed sleeps made these tests flaky under load.
async function waitFor(ok: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok()) && Date.now() < end) await sleep(50);
}

// Resend a good resize until `ok()` (default: the PTY drew). Frames sent before
// the attach is ready are queued server-side; resending just paces the wait.
async function resizeUntil(ws: WebSocket, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) {
    ws.send(frame(OP_RESIZE, JSON.stringify({ cols: 100, rows: 30 })));
    await sleep(100);
  }
}
const tmuxInstalled = await execFileP("tmux", ["-V"]).then(() => true, () => false);

const SOCK = "vibewstest-" + randomBytes(4).toString("hex");
const OP_INPUT = 0x30; // '0'
const OP_RESIZE = 0x31; // '1'

function frame(op: number, payload: string): Buffer {
  return Buffer.concat([Buffer.from([op]), Buffer.from(payload, "utf8")]);
}

// Connect a ws client; resolve once open (or reject with the close code on a
// pre-open close, e.g. 4404 / auth reject). Collects all text into `out`.
function attach(port: number, id: string, token: string | null) {
  const out = { text: "" };
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const ws = new WebSocket(`ws://127.0.0.1:${port}/pty/${id}`, { headers });
  ws.on("message", (d: Buffer) => (out.text += d.toString("utf8")));
  const opened = new Promise<void>((resolve, reject) => {
    ws.on("open", () => resolve());
    ws.on("close", (code) => reject(new Error(`closed ${code}`)));
    ws.on("error", () => {}); // close carries the reason
  });
  return { ws, out, opened };
}

test("PTY WS: attach → type → drop → reattach survives", { skip: !tmuxInstalled }, async (t) => {
  const db = openDb(":memory:");
  const tmux = realTmux(SOCK);
  await tmux.ensureGlobals();
  const app = await buildApp(db, tmux);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;

  t.after(async () => {
    await app.close();
    await execFileP("tmux", ["-L", SOCK, "kill-server"]).catch(() => {});
  });

  // Pair + create a terminal session via REST.
  const { token } = (
    await app.inject({ method: "POST", url: "/pair", payload: { code: createPairingCode(db), device_name: "t" } })
  ).json();
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run(
    "p_ok",
    REPO_DIR,
    "vibemobile",
    "unknown",
  );
  const create = await app.inject({
    method: "POST",
    url: "/sessions",
    headers: { authorization: `Bearer ${token}` },
    payload: { project_id: "p_ok", kind: "terminal" },
  });
  assert.equal(create.statusCode, 201);
  const id = create.json().id;

  // First attach: send resize, then a marker command.
  const a = attach(port, id, token);
  await a.opened;
  await resizeUntil(a.ws, () => a.out.text.length > 0);
  a.ws.send(frame(OP_INPUT, "echo WIRE_$((6*7))\n"));
  await waitFor(() => /WIRE_42/.test(a.out.text));
  assert.match(a.out.text, /WIRE_42/, "marker echoed back over the wire");

  // Drop the socket (simulating IP roam). Session must survive (detach ≠ kill).
  a.ws.close();
  const inputEnded = () =>
    !!db.prepare("SELECT 1 FROM events WHERE kind = 'terminal.input.end'").get();
  await waitFor(inputEnded);
  // Input is audited by size and time only — the typed text never reaches events.
  const ev = db.prepare("SELECT kind, detail, device_id FROM events WHERE kind LIKE 'terminal.input%' ORDER BY rowid").all() as any[];
  assert.deepEqual(ev.map((e) => e.kind), ["terminal.input.start", "terminal.input.end"]);
  assert.match(ev[1].detail, new RegExp(`^${id}:bytes=\\d+:secs=\\d+$`));
  assert.ok(ev.every((e) => e.device_id), "attributed to the device");
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM events").all()), /WIRE|echo/, "no keystroke content");
  assert.equal(await tmux.hasSession(id), true, "session survives the dropped socket");

  // Reattach SAME id: tmux redraws scrollback (the marker is still there).
  const b = attach(port, id, token);
  await b.opened;
  await resizeUntil(b.ws, () => /WIRE_42/.test(b.out.text));
  assert.match(b.out.text, /WIRE_42/, "reattach redraws prior scrollback — same shell");
  b.ws.close();
  await sleep(200);
});

test("PTY WS: malformed resize frames are ignored, socket keeps working", { skip: !tmuxInstalled }, async (t) => {
  const db = openDb(":memory:");
  const tmux = realTmux(SOCK + "d");
  await tmux.ensureGlobals();
  const app = await buildApp(db, tmux);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  t.after(async () => {
    await app.close();
    await execFileP("tmux", ["-L", SOCK + "d", "kill-server"]).catch(() => {});
  });

  const { token } = (
    await app.inject({ method: "POST", url: "/pair", payload: { code: createPairingCode(db), device_name: "t" } })
  ).json();
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p_ok", REPO_DIR, "vibemobile", "unknown");
  const id = (
    await app.inject({
      method: "POST",
      url: "/sessions",
      headers: { authorization: `Bearer ${token}` },
      payload: { project_id: "p_ok", kind: "terminal" },
    })
  ).json().id;

  const a = attach(port, id, token);
  await a.opened;
  await resizeUntil(a.ws, () => a.out.text.length > 0);
  assert.ok(a.out.text, "PTY drew after a valid resize");
  for (const bad of ["not json", "", "null", "{}", '{"cols":-1,"rows":5}', '{"cols":"x","rows":"y"}', '{"cols":1e9,"rows":1e9}']) {
    a.ws.send(frame(OP_RESIZE, bad));
  }
  a.ws.send(Buffer.alloc(0)); // empty frame
  a.ws.send(frame(OP_INPUT, "echo ALIVE_$((6*7))\n"));
  await waitFor(() => /ALIVE_42/.test(a.out.text));
  assert.match(a.out.text, /ALIVE_42/, "socket still serves input after bad frames");
  a.ws.close();
  await sleep(200);
});

test("PTY WS: revoking the device closes its socket 4401 and drops later frames", { skip: !tmuxInstalled }, async (t) => {
  const db = openDb(":memory:");
  const tmux = realTmux(SOCK + "e");
  await tmux.ensureGlobals();
  const app = await buildApp(db, tmux);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  t.after(async () => {
    await app.close();
    await execFileP("tmux", ["-L", SOCK + "e", "kill-server"]).catch(() => {});
  });

  const pair = async () =>
    (await app.inject({ method: "POST", url: "/pair", payload: { code: createPairingCode(db), device_name: "t" } })).json();
  const x = await pair();
  const owner = await pair();
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p_ok", REPO_DIR, "vibemobile", "unknown");
  const id = (
    await app.inject({
      method: "POST",
      url: "/sessions",
      headers: { authorization: `Bearer ${x.token}` },
      payload: { project_id: "p_ok", kind: "terminal" },
    })
  ).json().id;

  const a = attach(port, id, x.token);
  await a.opened;
  await resizeUntil(a.ws, () => a.out.text.length > 0);
  const closed = new Promise<number>((resolve) => a.ws.on("close", (c) => resolve(c)));

  const del = await app.inject({
    method: "DELETE",
    url: `/devices/${x.device_id}`,
    headers: { authorization: `Bearer ${owner.token}` },
  });
  assert.equal(del.statusCode, 204);
  if (a.ws.readyState === a.ws.OPEN) a.ws.send(frame(OP_INPUT, "echo REVOKED_$((6*7))\n"));
  assert.equal(await closed, 4401, "revoked device's socket closes 4401");
  await sleep(400);
  const { stdout } = await execFileP("tmux", ["-L", SOCK + "e", "capture-pane", "-p", "-t", `vibe-${id}`]);
  assert.doesNotMatch(stdout, /REVOKED_42/, "frame after revoke never reached the shell");
});

test("PTY WS: revoke while the attach is still awaiting tmux never attaches", { skip: !tmuxInstalled }, async (t) => {
  const db = openDb(":memory:");
  const real = realTmux(SOCK + "f");
  await real.ensureGlobals();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let attaches = 0;
  const tmux = {
    ...real,
    detachOthers: async (id: string) => {
      await gate;
      return real.detachOthers(id);
    },
    attach: (id: string, c: number, r: number) => {
      attaches++;
      return real.attach(id, c, r);
    },
  };
  const app = await buildApp(db, tmux);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  t.after(async () => {
    await app.close();
    await execFileP("tmux", ["-L", SOCK + "f", "kill-server"]).catch(() => {});
  });

  const pair = async () =>
    (await app.inject({ method: "POST", url: "/pair", payload: { code: createPairingCode(db), device_name: "t" } })).json();
  const x = await pair();
  const owner = await pair();
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p_ok", REPO_DIR, "vibemobile", "unknown");
  const id = (
    await app.inject({
      method: "POST",
      url: "/sessions",
      headers: { authorization: `Bearer ${x.token}` },
      payload: { project_id: "p_ok", kind: "terminal" },
    })
  ).json().id;

  const a = attach(port, id, x.token);
  await a.opened; // upgraded; the route is parked in detachOthers
  const closed = new Promise<number>((resolve) => a.ws.on("close", (c) => resolve(c)));
  await app.inject({ method: "DELETE", url: `/devices/${x.device_id}`, headers: { authorization: `Bearer ${owner.token}` } });
  assert.equal(await closed, 4401);
  release();
  await sleep(300);
  assert.equal(attaches, 0, "a socket revoked mid-attach is never attached to tmux");
});

test("PTY WS: frames sent the instant the socket opens are applied once attached", { skip: !tmuxInstalled }, async (t) => {
  const db = openDb(":memory:");
  const tmux = realTmux(SOCK + "g");
  await tmux.ensureGlobals();
  const app = await buildApp(db, tmux);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  t.after(async () => {
    await app.close();
    await execFileP("tmux", ["-L", SOCK + "g", "kill-server"]).catch(() => {});
  });

  const { token } = (
    await app.inject({ method: "POST", url: "/pair", payload: { code: createPairingCode(db), device_name: "t" } })
  ).json();
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p_ok", REPO_DIR, "vibemobile", "unknown");
  const id = (
    await app.inject({
      method: "POST",
      url: "/sessions",
      headers: { authorization: `Bearer ${token}` },
      payload: { project_id: "p_ok", kind: "terminal" },
    })
  ).json().id;

  // One resize and one input, sent synchronously on 'open' — before the route has
  // finished its tmux calls. Never resent.
  const a = attach(port, id, token);
  a.ws.on("open", () => {
    a.ws.send(frame(OP_RESIZE, JSON.stringify({ cols: 101, rows: 31 })));
    a.ws.send(frame(OP_INPUT, "echo EARLY_$((6*7))\n"));
  });
  await a.opened;
  await waitFor(() => /EARLY_42/.test(a.out.text));
  assert.match(a.out.text, /EARLY_42/, "input sent on open is echoed");
  // tmux applies the pane resize a beat after the client's; poll the pane size
  // (rows = 31 minus tmux's status line), never resending the resize.
  await waitFor(async () => {
    a.ws.send(frame(OP_INPUT, "echo SIZE_$(stty size | tr ' ' x)\n"));
    await sleep(300);
    return /SIZE_30x101/.test(a.out.text);
  });
  assert.match(a.out.text, /SIZE_30x101/, "resize sent on open took effect");
  a.ws.close();
  await sleep(200);
});

test("PTY WS: flooding frames before attach closes ATTACH_QUEUE_FULL, never attaches", { skip: !tmuxInstalled, timeout: 30_000 }, async (t) => {
  const db = openDb(":memory:");
  const real = realTmux(SOCK + "h");
  await real.ensureGlobals();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let attaches = 0;
  const tmux = {
    ...real,
    detachOthers: async (id: string) => {
      await gate;
      return real.detachOthers(id);
    },
    attach: (id: string, c: number, r: number) => {
      attaches++;
      return real.attach(id, c, r);
    },
  };
  const app = await buildApp(db, tmux);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  t.after(async () => {
    await app.close();
    await execFileP("tmux", ["-L", SOCK + "h", "kill-server"]).catch(() => {});
  });

  const { token } = (
    await app.inject({ method: "POST", url: "/pair", payload: { code: createPairingCode(db), device_name: "t" } })
  ).json();
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p_ok", REPO_DIR, "vibemobile", "unknown");
  const id = (
    await app.inject({
      method: "POST",
      url: "/sessions",
      headers: { authorization: `Bearer ${token}` },
      payload: { project_id: "p_ok", kind: "terminal" },
    })
  ).json().id;

  const a = attach(port, id, token);
  await a.opened; // the route is parked in detachOthers
  const closed = new Promise<number>((resolve) => a.ws.on("close", (c) => resolve(c)));
  for (let i = 0; i < 65; i++) a.ws.send(frame(OP_INPUT, "x"));
  assert.equal(await closed, ATTACH_QUEUE_FULL, "65th early frame overflows the queue");
  release();
  await sleep(300);
  assert.equal(attaches, 0, "an overflowed socket is never attached");
});

test("PTY WS: attaching a nonexistent session closes 4404", { skip: !tmuxInstalled }, async (t) => {
  const db = openDb(":memory:");
  const tmux = realTmux(SOCK + "b");
  const app = await buildApp(db, tmux);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  t.after(async () => {
    await app.close();
    await execFileP("tmux", ["-L", SOCK + "b", "kill-server"]).catch(() => {});
  });

  const { token } = (
    await app.inject({ method: "POST", url: "/pair", payload: { code: createPairingCode(db), device_name: "t" } })
  ).json();

  const code = await new Promise<number>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/pty/s_ghost`, {
      headers: { authorization: `Bearer ${token}` },
    });
    ws.on("close", (c) => resolve(c));
    ws.on("error", () => {});
  });
  assert.equal(code, 4404, "missing session → 4404");
});

test("PTY WS: unauthenticated upgrade is rejected", { skip: !tmuxInstalled }, async (t) => {
  const db = openDb(":memory:");
  const app = await buildApp(db, realTmux(SOCK + "c"));
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  t.after(async () => {
    await app.close();
    await execFileP("tmux", ["-L", SOCK + "c", "kill-server"]).catch(() => {});
  });

  const rejected = await new Promise<boolean>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/pty/whatever`); // no token
    ws.on("open", () => resolve(false));
    ws.on("error", () => resolve(true)); // upgrade refused (401)
    ws.on("unexpected-response", () => resolve(true));
  });
  assert.equal(rejected, true, "no bearer token → upgrade refused");
});
