import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handoffFileUnder, handoffPathFrom, resumePrompt, HANDOFF_INSTRUCTION } from "./rollover.js";

test("handoffPathFrom: plain, backticked, absolute; last wins; none → null", () => {
  assert.equal(handoffPathFrom("docs/handoffs/2026-12-17-a.md"), "docs/handoffs/2026-12-17-a.md");
  assert.equal(handoffPathFrom("Committed. `docs/handoffs/2026-12-17-a.md`"), "docs/handoffs/2026-12-17-a.md");
  assert.equal(handoffPathFrom("/home/user/p/docs/handoffs/a.md"), "/home/user/p/docs/handoffs/a.md");
  assert.equal(handoffPathFrom("docs/handoffs/a.md then docs/handoffs/b.md"), "docs/handoffs/b.md");
  assert.equal(handoffPathFrom("See docs/WORKFLOW.md"), null);
  assert.equal(handoffPathFrom(""), null);
  assert.equal(handoffPathFrom(null), null);
});

test("handoffFileUnder: exists under cwd → relative path; missing or outside → null", () => {
  const root = mkdtempSync(join(tmpdir(), "rollover-"));
  mkdirSync(join(root, "docs/handoffs"), { recursive: true });
  writeFileSync(join(root, "docs/handoffs/a.md"), "x");
  assert.equal(handoffFileUnder(root, "docs/handoffs/a.md"), "docs/handoffs/a.md");
  assert.equal(handoffFileUnder(root, join(root, "docs/handoffs/a.md")), "docs/handoffs/a.md");
  assert.equal(handoffFileUnder(root, "docs/handoffs/missing.md"), null);
  assert.equal(handoffFileUnder(root, "../x/docs/handoffs/a.md"), null);
  assert.equal(handoffFileUnder(root, "/etc/docs/handoffs/a.md"), null);
  assert.equal(handoffFileUnder(root, "~/docs/handoffs/a.md"), null);
  assert.equal(handoffFileUnder(root, "docs/handoffs"), null); // a directory, not a file
});

test("prompts name the standard files", () => {
  assert.match(HANDOFF_INSTRUCTION, /docs\/handoffs\//);
  assert.equal(resumePrompt("docs/handoffs/a.md"), "Read docs/handoffs/a.md and continue from it.");
});
