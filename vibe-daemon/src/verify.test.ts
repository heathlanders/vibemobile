// Verification gate (proposal 78, O3): tests, fresh read-only reviewers, disprover, the retry loop,
// the budget reserve. Fake query function and fake test runner; real temp git repos and worktrees.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = mkdtempSync(join(tmpdir(), "vibe-verify-"));
process.env.VIBE_PROJECT_ROOTS = ROOT;
process.env.VIBE_CLAUDE_PROJECTS_DIR = "/nonexistent/vibe-test-claude-projects";
process.env.VIBE_RUN_START_GAP_MS = "5";
process.env.VIBE_VERIFY_RETIRE_POLL_MS = "5";

import { openDb } from "./db.js";
import { createSession } from "./sessions.js";
import { completeTask, insertTask } from "./tasks.js";
import { resetPeerLimits } from "./peer-tools.js";
import { cancelRun, configureRuns, createRun, onStepCompleted, runDetail, sweepRuns, type StepInput } from "./runs.js";
import { readOnlyGuard, readOnlyHook, reviewBrief } from "./verify.js";
import type { TestRun } from "./merge-queue.js";

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" }).toString();
let n = 0;
function repo() {
  const dir = join(ROOT, `r${++n}`);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "one\n");
  writeFileSync(join(dir, "CLAUDE.md"), "PROJECT-STANDARDS-MARKER\n");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  return dir;
}

const WORKER_SUMMARY = "SECRET-WORKER-REASONING I decided to do it this way because";
const stepIn = (key: string): StepInput => ({ key, title: `Step ${key}`, brief: { objective: "add feature X", acceptance: "feature X works", boundaries: "only src/" }, deps: [], scope: [] });
type Reply = { structured: unknown; cost?: number } | "throw";
const clean = { verdict: "pass", findings: [] };
const finding = (severity: string, claim = "something is wrong") => ({ severity, file: "a.txt", line: 2, claim, evidence: "see the diff" });

async function setup(opts: { tests?: boolean } = {}) {
  resetPeerLimits();
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p1", repo(), "p", "unknown");
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at, mode, orchestrator) VALUES (?,?,?,?,?,?,?)").run("orch", "p1", "claude", "live", new Date().toISOString(), "auto", 1);
  if (opts.tests) db.prepare("INSERT INTO project_settings (project_id, test_command, updated_at, updated_by) VALUES (?,?,?,?)").run("p1", JSON.stringify(["npm", "test"]), new Date().toISOString(), null);
  const injected: { id: string; text: string }[] = [];
  const queries: { kind: string; prompt: string; options: any }[] = [];
  const enqueued: string[] = [];
  const ctl = {
    tests: { ok: true, code: 0, timedOut: false, output: "all good" } as TestRun,
    testRuns: 0,
    reply: (_kind: string): Reply => ({ structured: clean, cost: 0.01 }),
    stop: (_id: string) => true, // stopWorker: false while the worker is busy
    onQuery: (_kind: string) => {}, // runs as a reviewer query starts
    stopCalls: 0,
  };
  const kindOf = (o: any) => (/axis is SPEC/.test(o.systemPrompt) ? "spec" : /axis is STANDARDS/.test(o.systemPrompt) ? "standards" : "disprover");
  configureRuns({
    spawn: (input) => createSession(db, {} as any, input, null),
    start: () => {},
    inject: (id, text) => (injected.push({ id, text }), true),
    admit: () => true,
    stopWorker: (id) => (ctl.stopCalls++, ctl.stop(id)),
    enqueueMerge: async (id) => (enqueued.push(id), null),
    verify: {
      runTests: async () => (ctl.testRuns++, ctl.tests),
      queryFn: ({ prompt, options }: { prompt: string; options: any }) => {
        const kind = kindOf(options);
        queries.push({ kind, prompt, options });
        ctl.onQuery(kind);
        const r = ctl.reply(kind);
        return (async function* () {
          if (r === "throw") throw new Error("boom");
          yield { type: "result", subtype: "success", structured_output: r.structured, total_cost_usd: r.cost ?? 0, modelUsage: { "test-model": { inputTokens: 10, outputTokens: 5, costUSD: r.cost ?? 0 } } };
        })();
      },
    },
  });
  const created = await createRun({ db, selfId: "orch", getMode: () => "auto" }, { title: "R", steps: [stepIn("a")] });
  const rid = created.ok ? /Run ([0-9a-f-]{36})/.exec(created.text)![1] : "";
  const step = () => db.prepare("SELECT * FROM tasks WHERE run_id = ? AND step_key = 'a'").get(rid) as any;
  const commit = (file = "feature.txt", body = "feature\n") => {
    const wt = (db.prepare("SELECT worktree_path FROM sessions WHERE id = ?").get(step().session_id) as any).worktree_path;
    writeFileSync(join(wt, file), body);
    git(wt, "add", "-A");
    git(wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "work");
    return wt;
  };
  const finish = async (summary = WORKER_SUMMARY) => {
    const t = step();
    const r = completeTask(db, t.session_id, t.id, summary);
    assert.ok(r.ok, r.ok ? "" : r.error);
    await onStepCompleted(db, t.id, summary);
  };
  const events = (kind?: string) =>
    (db.prepare("SELECT kind, data FROM run_events WHERE run_id = ? ORDER BY id").all(rid) as any[]).filter((e) => !kind || e.kind === kind).map((e) => ({ kind: e.kind, ...JSON.parse(e.data) }));
  return { db, rid, injected, queries, enqueued, ctl, step, commit, finish, events, created };
}

test("pass: tests ok, clean reviewers -> completed and enqueued; reviewers get only brief + diff, read-only", async () => {
  const s = await setup({ tests: true });
  const wt = s.commit();
  s.ctl.reply = () => ({ structured: clean, cost: 0.02 });
  await s.finish();
  assert.equal(s.step().step_state, "completed");
  assert.deepEqual(s.enqueued, [s.step().id]);
  assert.equal(s.ctl.testRuns, 1);
  const kinds = s.events().map((e) => e.kind);
  for (const k of ["verify_started", "verify_tests", "verify_reviewed", "verify_result", "step_completed", "merge_enqueued"]) assert.ok(kinds.includes(k), k);
  assert.equal(s.events("verify_started")[0].cycle, 1);
  assert.deepEqual(s.queries.map((q) => q.kind).sort(), ["spec", "standards"], "no findings, no disprover");
  for (const q of s.queries) {
    assert.ok(!q.prompt.includes("SECRET-WORKER-REASONING"), "the worker's summary never reaches a reviewer");
    assert.ok(!q.options.systemPrompt.includes("SECRET-WORKER-REASONING"));
    assert.match(q.prompt, /add feature X/);
    assert.match(q.prompt, /feature X works/);
    assert.match(q.prompt, /feature\.txt/, "the diff");
    assert.match(q.prompt, /BEGIN DATA/);
    assert.deepEqual(q.options.tools, ["Read", "Grep", "Glob"]);
    assert.deepEqual(q.options.settingSources, []);
    assert.deepEqual(q.options.mcpServers, {});
    assert.equal(q.options.persistSession, false);
    assert.equal(q.options.permissionMode, "default");
    assert.equal(q.options.cwd, wt);
    assert.equal(q.options.outputFormat.type, "json_schema");
    assert.ok(q.options.maxTurns <= 25);
    assert.equal((await q.options.canUseTool("Bash", { command: "ls" })).behavior, "deny");
    assert.equal((await q.options.canUseTool("Read", { file_path: join(wt, "a.txt") })).behavior, "allow");
    assert.equal((await q.options.canUseTool("Read", { file_path: "/etc/passwd" })).behavior, "deny");
  }
  assert.match(s.queries.find((q) => q.kind === "standards")!.prompt, /PROJECT-STANDARDS-MARKER/);
  assert.ok(!s.queries.find((q) => q.kind === "spec")!.prompt.includes("PROJECT-STANDARDS-MARKER"));
  // Spend: the ledger holds it against the worker's session, so the task's total (and the day's) include it.
  const sid = s.step().session_id;
  const spent = (s.db.prepare("SELECT SUM(cost_usd) AS c FROM usage_events WHERE session_id = ?").get(sid) as any).c;
  assert.ok(Math.abs(spent - 0.04) < 1e-9);
  assert.ok(Math.abs((s.db.prepare("SELECT total_cost_usd FROM sessions WHERE id = ?").get(sid) as any).total_cost_usd - 0.04) < 1e-9);
});

test("no test command: recorded as tests: none, not a silent pass", async () => {
  const s = await setup();
  s.commit();
  await s.finish();
  assert.equal(s.step().step_state, "completed");
  assert.equal(s.ctl.testRuns, 0);
  assert.equal(s.events("verify_tests")[0].status, "none");
  assert.equal((runDetail(s.db, s.rid) as any).steps[0].verification.tests, "none");
});

test("test failure: reviewers skipped, tail injected into the worker, step back to running, next completion is cycle 2", async () => {
  const s = await setup({ tests: true });
  s.commit();
  s.ctl.tests = { ok: false, code: 1, timedOut: false, output: "FAIL: expected 1 got 2" };
  await s.finish();
  assert.equal(s.queries.length, 0, "no reviewer spend while tests fail");
  const t = s.step();
  assert.equal(t.step_state, "running");
  assert.equal(t.state, "running", "complete_task can be called again");
  assert.equal(s.enqueued.length, 0);
  const fb = s.injected.find((i) => i.id === t.session_id)!;
  assert.match(fb.text, /not typed by the user/);
  assert.match(fb.text, /FAIL: expected 1 got 2/);
  assert.match(fb.text, /BEGIN DATA/);
  assert.equal(s.events("verify_result")[0].decision, "retry");
  s.ctl.tests = { ok: true, code: 0, timedOut: false, output: "" };
  await s.finish("fixed");
  assert.equal(s.step().step_state, "completed");
  assert.deepEqual(s.events("verify_started").map((e) => e.cycle), [1, 2]);
});

test("a confirmed high finding fails the cycle and reaches the worker; a finding the disprover rejects does not", async () => {
  const s = await setup();
  s.commit();
  s.ctl.reply = (kind) =>
    kind === "spec" ? { structured: { verdict: "fail", findings: [finding("high", "acceptance not met")] }, cost: 0.01 }
    : kind === "disprover" ? { structured: { results: [{ index: 0, judgement: "confirmed", reason: "really missing" }] }, cost: 0.01 }
    : { structured: clean, cost: 0.01 };
  await s.finish();
  assert.equal(s.step().step_state, "running");
  assert.deepEqual(s.queries.map((q) => q.kind).sort(), ["disprover", "spec", "standards"]);
  const fb = s.injected.find((i) => i.id === s.step().session_id)!;
  assert.match(fb.text, /acceptance not met/);
  assert.match(fb.text, /not typed by the user/);
  assert.ok(!s.queries.find((q) => q.kind === "disprover")!.prompt.includes("SECRET-WORKER-REASONING"));

  const r = await setup();
  r.commit();
  r.ctl.reply = (kind) =>
    kind === "spec" ? { structured: { verdict: "fail", findings: [finding("high", "bogus claim")] }, cost: 0.01 }
    : kind === "disprover" ? { structured: { results: [{ index: 0, judgement: "rejected", reason: "handled in a.txt" }] }, cost: 0.01 }
    : { structured: clean, cost: 0.01 };
  await r.finish();
  assert.equal(r.step().step_state, "completed", "a rejected finding burns no retry");
  assert.equal(r.enqueued.length, 1);
  const v = (runDetail(r.db, r.rid) as any).steps[0].verification;
  assert.equal(v.decision, "pass");
  assert.equal(v.findings[0].judgement, "rejected", "rejected findings stay visible");
  assert.match(v.findings[0].reason, /handled/);
});

test("needs_validation counts as confirmed for high only; low and medium-unconfirmed pass", async () => {
  const run = async (sev: string, judgement: string) => {
    const s = await setup();
    s.commit();
    s.ctl.reply = (kind) =>
      kind === "spec" ? { structured: { verdict: "fail", findings: [finding(sev)] }, cost: 0.01 }
      : kind === "disprover" ? { structured: { results: [{ index: 0, judgement, reason: "r" }] }, cost: 0.01 }
      : { structured: clean, cost: 0.01 };
    await s.finish();
    return s.step().step_state;
  };
  assert.equal(await run("high", "needs_validation"), "running");
  assert.equal(await run("medium", "needs_validation"), "completed");
  assert.equal(await run("medium", "confirmed"), "running");
  assert.equal(await run("low", "confirmed"), "completed");
});

test("unreadable reviewer output is retried once, then fails (never passes)", async () => {
  const s = await setup();
  s.commit();
  s.ctl.reply = (kind) => (kind === "spec" ? { structured: { nonsense: true } } : { structured: clean });
  await s.finish();
  assert.equal(s.queries.filter((q) => q.kind === "spec").length, 2, "one retry");
  assert.equal(s.step().step_state, "running");
  assert.equal(s.enqueued.length, 0);
  assert.match(s.injected.find((i) => i.id === s.step().session_id)!.text, /reviewer output unreadable/);
  const s2 = await setup();
  s2.commit();
  s2.ctl.reply = (kind) => (kind === "standards" ? "throw" : { structured: clean });
  await s2.finish();
  assert.equal(s2.step().step_state, "running", "a crashed reviewer is a failure too");
});

test("max cycles reached: step failed with a reason, orchestrator told, verify_failed Inbox item", async () => {
  process.env.VIBE_VERIFY_MAX_CYCLES = "2";
  try {
    const s = await setup({ tests: true });
    s.commit();
    s.ctl.tests = { ok: false, code: 1, timedOut: false, output: "FAIL" };
    await s.finish();
    assert.equal(s.step().step_state, "running");
    await s.finish("again");
    const t = s.step();
    assert.equal(t.step_state, "failed");
    assert.ok(s.events("step_failed").some((e) => e.reason === "verification failed after 2 cycles"));
    assert.ok(s.injected.some((i) => i.id === "orch" && /FAILED: verification failed after 2 cycles/.test(i.text)));
    const row = s.db.prepare("SELECT kind, target_kind, target_id FROM inbox WHERE kind = 'verify_failed'").get() as any;
    assert.deepEqual(row, { kind: "verify_failed", target_kind: "task", target_id: t.id });
    assert.equal(s.enqueued.length, 0);
    assert.equal((s.db.prepare("SELECT state FROM runs WHERE id = ?").get(s.rid) as any).state, "failed");
  } finally {
    delete process.env.VIBE_VERIFY_MAX_CYCLES;
  }
});

test("uncommitted work or an empty branch fails the cycle without spending on reviewers", async () => {
  const s = await setup();
  await s.finish(); // nothing committed
  assert.equal(s.queries.length, 0);
  assert.equal(s.step().step_state, "running");
  assert.match(s.injected.find((i) => i.id === s.step().session_id)!.text, /no changes/);
  const wt = s.commit();
  writeFileSync(join(wt, "dirty.txt"), "x");
  await s.finish();
  assert.equal(s.queries.length, 0);
  assert.match(s.injected.filter((i) => i.id === s.step().session_id).pop()!.text, /uncommitted changes/);
});

test("work committed on a branch of the worker's own is fast-forwarded onto the step branch, not reported as an empty diff", async () => {
  // Seen on 2026-12-17: workers ran `git checkout -b feat/...` in their worktree, so the step branch stayed at its base.
  const s = await setup();
  const wt = (s.db.prepare("SELECT worktree_path FROM sessions WHERE id = ?").get(s.step().session_id) as any).worktree_path;
  const branch = (s.db.prepare("SELECT worktree_branch FROM sessions WHERE id = ?").get(s.step().session_id) as any).worktree_branch;
  git(wt, "checkout", "-q", "-b", "feat/own-branch");
  s.commit();
  await s.finish();
  const r = s.events("verify_result")[0];
  assert.equal(r.decision, "pass", r.reason);
  assert.equal(s.step().step_state, "completed");
  assert.equal(git(wt, "rev-parse", `refs/heads/${branch}`), git(wt, "rev-parse", "feat/own-branch"), "the step branch holds the work");
  const f = s.events("verify_branch_forwarded")[0];
  assert.equal(f.from_ref, "feat/own-branch");
  assert.match(s.queries[0].prompt, /feature\.txt/, "reviewers see the work");
});

test("a checkout that diverged from the step branch fails with its own reason; an own branch with no commits is still an empty diff", async () => {
  const s = await setup();
  const wt = (s.db.prepare("SELECT worktree_path FROM sessions WHERE id = ?").get(s.step().session_id) as any).worktree_path;
  git(wt, "checkout", "-q", "-b", "feat/empty");
  await s.finish();
  assert.equal(s.events("verify_result")[0].reason, "empty diff");
  s.commit("side.txt"); // on feat/empty
  git(wt, "checkout", "-q", "-");
  s.commit("other.txt"); // on the step branch
  git(wt, "checkout", "-q", "feat/empty");
  await s.finish();
  assert.equal(s.events("verify_result")[1].reason, "work not on the step branch");
  assert.equal(s.queries.length, 0);
  assert.match(s.injected.filter((i) => i.id === s.step().session_id).pop()!.text, /not on the step branch/);
});

test("budget reserve: a step that cannot afford its verification is deferred, not started", async () => {
  process.env.VIBE_VERIFY_RESERVE_USD = "9";
  try {
    const s = await setup();
    assert.equal(s.step().step_state, "waiting");
    assert.equal(s.step().session_id, null, "no worker was started");
    const d = s.events("step_deferred")[0];
    assert.match(d.reason, /can't afford verification/);
    assert.ok(s.injected.some((i) => i.id === "orch" && /can't afford verification/.test(i.text)), "orchestrator told");
  } finally {
    delete process.env.VIBE_VERIFY_RESERVE_USD;
  }
});

test("budget runs out mid-verification: step incomplete, budget_paused Inbox item, nothing queued", async () => {
  const s = await setup();
  s.commit();
  s.ctl.reply = (kind) => (kind === "spec" ? { structured: { verdict: "fail", findings: [finding("high")] }, cost: 3 } : { structured: clean, cost: 3 });
  await s.finish(); // reviewers spend 6 of the $5 cap, so the disprover cannot run
  assert.equal(s.step().step_state, "incomplete");
  assert.equal(s.queries.filter((q) => q.kind === "disprover").length, 0);
  assert.equal(s.enqueued.length, 0);
  assert.ok(s.events("step_incomplete").length);
  assert.ok(s.db.prepare("SELECT 1 FROM inbox WHERE kind = 'budget_paused' AND target_kind = 'task' AND target_id = ?").get(s.step().id));
  assert.equal((runDetail(s.db, s.rid) as any).steps[0].state, "incomplete");
  assert.equal((s.db.prepare("SELECT state FROM runs WHERE id = ?").get(s.rid) as any).state, "failed", "a run with an unverified step does not report done");
});

test("a restart during verification leaves the step incomplete, never completed", async () => {
  const s = await setup();
  s.db.prepare("UPDATE tasks SET step_state='verifying' WHERE run_id = ?").run(s.rid);
  sweepRuns(s.db, () => false);
  assert.equal(s.step().step_state, "incomplete");
});

test("non-run tasks are unchanged: no verification, no queries", async () => {
  const s = await setup();
  const id = insertTask(s.db, "p1", "plain", "", [], []);
  await onStepCompleted(s.db, id, "done");
  assert.equal(s.queries.length, 0);
  assert.equal(s.ctl.testRuns, 0);
});

test("readOnlyGuard: Read/Grep/Glob inside the checkout only", async () => {
  const dir = repo();
  const out = mkdtempSync(join(tmpdir(), "vibe-outside-"));
  writeFileSync(join(out, "secret"), "s");
  symlinkSync(join(out, "secret"), join(dir, "link"));
  const g = readOnlyGuard(dir);
  assert.equal((await g("Read", { file_path: "a.txt" })).behavior, "allow");
  assert.equal((await g("Grep", { pattern: "one" })).behavior, "allow");
  assert.equal((await g("Grep", { pattern: "x", path: "../" })).behavior, "deny");
  assert.equal((await g("Read", { file_path: join(dir, "link") })).behavior, "deny", "symlink out");
  assert.equal((await g("Glob", { pattern: "../*" })).behavior, "deny");
  assert.equal((await g("Glob", { pattern: "/etc/*" })).behavior, "deny");
  for (const t of ["Bash", "Edit", "Write", "WebFetch", "Task"]) assert.equal((await g(t, {})).behavior, "deny", t);
});

test("reviewBrief keeps objective, acceptance and boundaries; drops the worker's appended Result", () => {
  const b = reviewBrief("## Objective\nO\n\n## Acceptance check\nA\n\n## Files\n- f\n\n## Boundaries\nB\n\n## Result\nSECRET");
  assert.match(b, /Objective\nO/);
  assert.match(b, /Acceptance check\nA/);
  assert.match(b, /Boundaries\nB/);
  assert.ok(!/SECRET|- f/.test(b));
});

test("a run step sends no task_review on complete_task; a plain task still does", async () => {
  const s = await setup();
  s.commit();
  await s.finish();
  assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE kind = 'task_review'").get() as any).n, 0);
  const id = insertTask(s.db, "p1", "plain", "", [], []);
  s.db.prepare("UPDATE tasks SET state='running', session_id='orch' WHERE id = ?").run(id);
  assert.ok(completeTask(s.db, "orch", id, "done").ok);
  assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE kind = 'task_review' AND target_id = ?").get(id) as any).n, 1);
});

test("identical file + claim findings from both reviewers reach the disprover once", async () => {
  const s = await setup();
  s.commit();
  s.ctl.reply = (kind) =>
    kind === "disprover" ? { structured: { results: [{ index: 0, judgement: "rejected", reason: "r" }] } } : { structured: { verdict: "fail", findings: [finding("high", "Same claim")] } };
  await s.finish();
  const list = s.queries.find((q) => q.kind === "disprover")!.prompt;
  assert.equal(list.split('"index"').length - 1, 1);
  assert.equal(s.step().step_state, "completed");
});

test("a disprover that fails or is unreadable cannot clear a finding: it stays confirmed and the step does not complete", async () => {
  for (const bad of ["throw", { structured: { nonsense: 1 } }, { structured: { results: [] } }] as Reply[]) {
    const s = await setup();
    s.commit();
    s.ctl.reply = (kind) => (kind === "disprover" ? bad : { structured: { verdict: "fail", findings: [kind === "spec" ? finding("medium", "needs a check") : finding("low", "nit")] } });
    await s.finish();
    assert.equal(s.step().step_state, "running", JSON.stringify(bad));
    assert.equal(s.enqueued.length, 0);
    assert.equal((runDetail(s.db, s.rid) as any).steps[0].verification.findings.find((f: any) => f.claim === "needs a check").judgement, "confirmed");
  }
});

test("reviewer queries carry a deny-only PreToolUse hook as well as canUseTool", async () => {
  const s = await setup();
  const wt = s.commit();
  await s.finish();
  for (const q of s.queries) {
    const hook = q.options.hooks.PreToolUse[0].hooks[0];
    assert.equal(typeof q.options.canUseTool, "function");
    assert.deepEqual(await hook({ tool_name: "Read", tool_input: { file_path: join(wt, "a.txt") } }), {}, "pass-through, never an allow");
    const bash = await hook({ tool_name: "Bash", tool_input: { command: "ls" } });
    assert.equal(bash.hookSpecificOutput.permissionDecision, "deny");
  }
});

test("read-only guard: symlinks resolve, .git is denied, the project's docs are allowed", async () => {
  const dir = repo();
  const project = repo();
  mkdirSync(join(project, "docs"));
  writeFileSync(join(project, "docs", "guide.md"), "g");
  const out = mkdtempSync(join(tmpdir(), "vibe-outside-"));
  writeFileSync(join(out, "secret"), "s");
  symlinkSync(join(out, "secret"), join(dir, "link"));
  symlinkSync(join(dir, ".git", "config"), join(dir, "gitlink"));
  const hook = readOnlyHook(dir, project);
  const decision = async (tool: string, ti: Record<string, unknown>) => ((await hook({ tool_name: tool, tool_input: ti })) as any).hookSpecificOutput?.permissionDecision ?? "pass";
  assert.equal(await decision("Read", { file_path: join(dir, "link") }), "deny", "symlink to a file outside the repo");
  assert.equal(await decision("Read", { file_path: join(dir, "gitlink") }), "deny", "symlink into .git");
  assert.equal(await decision("Read", { file_path: join(dir, ".git", "config") }), "deny");
  assert.equal(await decision("Grep", { pattern: "x", path: ".git" }), "deny");
  assert.equal(await decision("Read", { file_path: join(project, "docs", "guide.md") }), "pass", "the project's docs");
  assert.equal(await decision("Read", { file_path: join(project, "a.txt") }), "deny", "the rest of the project checkout is not the reviewed tree");
  assert.equal(await decision("Read", { file_path: join(dir, "a.txt") }), "pass");
  assert.equal(await decision("StructuredOutput", { verdict: "pass" }), "pass", "the SDK's own answer tool must not be denied");
  const g = readOnlyGuard(dir, project);
  assert.equal((await g("Read", { file_path: join(dir, ".git", "HEAD") })).behavior, "deny");
});

test("the branch moving during verification is not a failed cycle: it re-verifies the new commit", async () => {
  const s = await setup();
  s.commit();
  let moved = false;
  s.ctl.onQuery = () => {
    if (!moved) {
      moved = true;
      s.commit("sneaky.txt", "late\n"); // the branch moves while the reviewers work
    }
  };
  await s.finish();
  assert.equal(s.step().step_state, "completed");
  assert.deepEqual(s.events("verify_started").map((e) => e.cycle), [1], "no extra cycle counted");
  const res = s.events("verify_result");
  assert.equal(res[0].decision, "moved");
  assert.equal(res[0].reason, "branch moved during verification");
  assert.equal(res.at(-1).decision, "pass");
  assert.ok(s.queries.at(-1)!.prompt.includes("sneaky.txt"), "the last verification saw the new commit");
});

test("the worker's engine is stopped, and waited for, before the reviewers start", async () => {
  const s = await setup();
  s.commit();
  let busy = 3;
  s.ctl.stop = () => --busy <= 0;
  const before = s.ctl.stopCalls;
  s.ctl.onQuery = () => assert.ok(busy <= 0, "no reviewer while the worker is still running");
  await s.finish();
  assert.ok(s.ctl.stopCalls - before >= 3);
  assert.equal(s.step().step_state, "completed");
});

test("reviewers each get half of what the task and day can spend; the disprover the remainder", async () => {
  const s = await setup();
  s.commit();
  s.ctl.reply = (kind) => (kind === "spec" ? { structured: { verdict: "fail", findings: [finding("high")] }, cost: 0.5 } : kind === "disprover" ? { structured: { results: [{ index: 0, judgement: "rejected", reason: "r" }] } } : { structured: clean, cost: 0.5 });
  await s.finish();
  const cap = 5; // default task budget
  const budgets = Object.fromEntries(s.queries.map((q) => [q.kind, q.options.maxBudgetUsd]));
  assert.ok(Math.abs(budgets.spec - cap / 2) < 1e-9 && Math.abs(budgets.standards - cap / 2) < 1e-9, JSON.stringify(budgets));
  assert.ok(Math.abs(budgets.disprover - (cap - 1)) < 1e-9, "the disprover gets what is left after the reviewers' $1");
});

test("a run cancelled while verification runs: the result is recorded, nothing is injected or enqueued", async () => {
  const s = await setup();
  s.commit();
  s.ctl.onQuery = () => cancelRun(s.db, s.rid, { selfId: "orch" });
  s.ctl.reply = () => ({ structured: { verdict: "fail", findings: [] } }); // would be a failed cycle
  const injectedBefore = s.injected.length;
  await s.finish();
  assert.equal(s.injected.length, injectedBefore, "no feedback to the worker");
  assert.equal(s.enqueued.length, 0);
  assert.equal(s.step().step_state, "verifying", "state untouched");
  assert.equal(s.events("verify_result").at(-1).ignored, true);
});
