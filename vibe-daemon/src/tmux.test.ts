// tmux manager — integration vs REAL tmux on a throwaway -L socket. The headline
// property: killing the attach pty DETACHES (session survives), only killSession
// kills. Everything M2's durability rests on. Skipped automatically if tmux isn't
// installed. Tears down its own tmux server.

import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { realTmux } from "./tmux.js";

const execFileP = promisify(execFile);
const SOCK = "vibetest-" + randomBytes(4).toString("hex");
const tmux = realTmux(SOCK);

const tmuxInstalled = await execFileP("tmux", ["-V"]).then(
  () => true,
  () => false,
);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Poll until `ok()` holds or the deadline passes; fixed sleeps flaked under load.
async function waitFor(ok: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok()) && Date.now() < end) await sleep(50);
}

test("tmux session: create → attach → detach (survives) → kill", { skip: !tmuxInstalled }, async (t) => {
  t.after(() => execFileP("tmux", ["-L", SOCK, "kill-server"]).catch(() => {}));

  await tmux.ensureGlobals();
  const id = randomBytes(4).toString("hex");

  assert.equal(await tmux.hasSession(id), false, "no session before create");
  await tmux.createSession(id, process.env.HOME ?? "/tmp");
  assert.equal(await tmux.hasSession(id), true, "session exists after create");

  // Attach, drop a marker into the shell, confirm it round-trips through tmux.
  const term = tmux.attach(id, 80, 24);
  let buf = "";
  term.onData((d) => (buf += d));
  await waitFor(() => buf.length > 0); // the attach drew
  term.write("echo VIBE_MARKER_$((6*7))\n");
  await waitFor(() => /VIBE_MARKER_42/.test(buf));
  assert.match(buf, /VIBE_MARKER_42/, "marker echoed back through the attach");

  // Kill the attach pty = detach. Session MUST survive.
  term.kill();
  await sleep(300);
  assert.equal(await tmux.hasSession(id), true, "session survives the attach pty being killed (detach ≠ kill)");

  // Re-attach: scrollback still has the marker (tmux redraw, no replay buffer).
  const term2 = tmux.attach(id, 80, 24);
  let buf2 = "";
  term2.onData((d) => (buf2 += d));
  await waitFor(() => /VIBE_MARKER_42/.test(buf2));
  assert.match(buf2, /VIBE_MARKER_42/, "reattach redraws prior scrollback");
  term2.kill();
  await sleep(200);

  // Explicit kill = gone.
  await tmux.killSession(id);
  assert.equal(await tmux.hasSession(id), false, "killSession ends it");
});

// security.md #38: a `claude` typed into a daemon terminal must not join Claude Code's
// cross-session messaging, so the shell starts with the CLI's switch set.
test("tmux session shell has cross-session messaging switched off", { skip: !tmuxInstalled }, async (t) => {
  const sock = SOCK + "-env";
  const tmux = realTmux(sock);
  t.after(() => execFileP("tmux", ["-L", sock, "kill-server"]).catch(() => {}));
  await tmux.createSession("s_env", "/tmp");
  const { stdout } = await execFileP("tmux", ["-L", sock, "show-environment", "-t", "vibe-s_env", "CLAUDE_CODE_HARBOR_KITE"]);
  assert.equal(stdout.trim(), "CLAUDE_CODE_HARBOR_KITE=0");
});

// ADR 0037: a terminal never sees a model API key — neither from a server the daemon forks nor from
// one already running with keys in its global environment.
const globalVar = (sock: string, k: string) =>
  execFileP("tmux", ["-L", sock, "show-environment", "-g", k]).then(
    (r) => r.stdout.trim(),
    () => "(unset)",
  );
test("tmux terminals start without model API keys", { skip: !tmuxInstalled }, async (t) => {
  const fresh = SOCK + "-keys";
  const old = SOCK + "-oldkeys";
  t.after(async () => {
    for (const s of [fresh, old]) await execFileP("tmux", ["-L", s, "kill-server"]).catch(() => {});
  });
  const name = "OPENAI_API_KEY";
  const saved = process.env[name];
  const savedGw = process.env.VIBE_GATEWAY_URL;
  const savedTok = process.env.ANTHROPIC_AUTH_TOKEN;
  process.env[name] = "fake-value";
  // Caught by pattern, not by the fixed list (ADR 0037): any key-shaped name and the cloud-provider switches.
  const patterned = ["ACME_API_KEY", "CLAUDE_CODE_USE_BEDROCK"];
  for (const k of patterned) process.env[k] = "1";
  // Gateway mode must not let the daemon env's own token into a terminal either.
  process.env.VIBE_GATEWAY_URL = "http://127.0.0.1:4000";
  process.env.ANTHROPIC_AUTH_TOKEN = "fake-value";
  try {
    await realTmux(fresh).createSession("s_keys", "/tmp");
    assert.equal(await globalVar(fresh, name), "(unset)", "a server forked by the daemon never had the key");
    assert.equal(await globalVar(fresh, "ANTHROPIC_AUTH_TOKEN"), "(unset)", "nor the token, in gateway mode");
    assert.equal(await globalVar(fresh, "PATH"), `PATH=${process.env.PATH}`, "the rest of the env is kept");

    // A server started before this change, keys and all.
    await execFileP("tmux", ["-L", old, "new-session", "-d", "-s", "pre"], { env: process.env });
    assert.equal(await globalVar(old, name), `${name}=fake-value`);
    await realTmux(old).ensureGlobals();
    assert.ok(["(unset)", `-${name}`].includes(await globalVar(old, name)), "dropped from the running server's global env");
    for (const k of patterned) {
      assert.equal(await globalVar(fresh, k), "(unset)", k);
      assert.ok(["(unset)", `-${k}`].includes(await globalVar(old, k)), k);
    }
  } finally {
    for (const k of patterned) delete process.env[k];
    for (const [k, v] of [[name, saved], ["VIBE_GATEWAY_URL", savedGw], ["ANTHROPIC_AUTH_TOKEN", savedTok]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

// Proposal 69 R4: a tmux server forked by the daemon used to live in the daemon's
// own cgroup, so `systemctl restart` (KillMode=control-group) killed every terminal.
// Started inside its own `systemd-run --user --scope`, it outlives the service.
const systemdUser = await execFileP("systemd-run", ["--user", "--scope", "--quiet", "--collect", "--", "/bin/true"]).then(
  () => true,
  () => false,
);
test("tmux server runs in its own systemd scope, not the caller's cgroup", { skip: !tmuxInstalled || !systemdUser }, async (t) => {
  const sock = SOCK + "-scope";
  const tmux = realTmux(sock);
  t.after(async () => {
    await execFileP("tmux", ["-L", sock, "kill-server"]).catch(() => {});
  });
  await tmux.createSession("s_scope", "/tmp");
  const { stdout } = await execFileP("tmux", ["-L", sock, "display-message", "-p", "#{pid}"]);
  const serverCg = readFileSync(`/proc/${stdout.trim()}/cgroup`, "utf8").trim();
  const ownCg = readFileSync("/proc/self/cgroup", "utf8").trim();
  assert.notEqual(serverCg, ownCg, "not in the daemon's cgroup");
  assert.match(serverCg, /\.scope$/);
});
