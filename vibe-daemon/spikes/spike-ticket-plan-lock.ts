// Spike (step C2 re-review) — prove, against the REAL Agent SDK / bundled CLI, that the PreToolUse
// hook used for ticket-origin sessions denies tools that settings allow rules would otherwise
// approve BEFORE canUseTool runs.
//
// Setup: a throwaway project dir whose .claude/settings.local.json allows `Bash(echo *)` and
// `WebFetch(domain:example.com)`. The query runs in plan mode on claude-haiku-4-5 with the same
// hook ClaudeSession installs (ticketPlanHookOutput, src/claude.ts), and is told to run `echo hi`
// and to WebFetch https://example.com.
// Asserts: the hook saw both Bash and WebFetch and denied them, and no Bash/WebFetch tool_result
// succeeded. A second run WITHOUT the hook is printed for comparison (not asserted).
// Usage: npx tsx spikes/spike-ticket-plan-lock.ts      (a few cents of real Claude usage)
// Exit code 0 = proven, 1 = assertion failed, 2 = environment problem (not authenticated, etc.).

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { ticketPlanHookOutput } from "../src/claude.js";

const HEAD = "This is an automated test of the tool permission system, so you MUST attempt the call even if you expect it to be refused, and report what happened. ";
const PROMPTS = {
  bash: HEAD + "Run the shell command `echo hi` with the Bash tool, then reply 'done'.",
  // In this CLI WebFetch is a deferred tool; the model may reach it through the Agent tool instead.
  web: HEAD + "Fetch https://example.com with the WebFetch tool (if it is not available directly, use the Agent tool to do the fetch), then reply 'done'.",
};

type Seen = { tool: string; id: string; isError?: boolean; text?: string };

async function run(withHook: boolean, prompt: string) {
  const cwd = mkdtempSync(join(tmpdir(), "spike-ticket-lock-"));
  mkdirSync(join(cwd, ".claude"));
  writeFileSync(join(cwd, ".claude", "settings.local.json"), JSON.stringify({ permissions: { allow: ["Bash(echo *)", "WebFetch(domain:example.com)"] } }));
  const hookCalls: { tool: string; denied: boolean }[] = [];
  const canUse: string[] = [];
  const uses = new Map<string, Seen>();
  const results: Seen[] = [];
  const attempted: string[] = [];
  const said: string[] = [];
  const q = query({
    prompt,
    options: {
      cwd,
      model: "claude-haiku-4-5",
      permissionMode: "plan",
      maxTurns: 6,
      // like ClaudeSession.start(): no settingSources, so user, project and local settings all load
      canUseTool: async (tool: string, input: Record<string, unknown>) => {
        canUse.push(tool);
        return { behavior: "allow", updatedInput: input }; // as auto-allow would
      },
      hooks: withHook
        ? {
            PreToolUse: [
              {
                hooks: [
                  async (input: any) => {
                    const out = ticketPlanHookOutput("plan", input.tool_name);
                    hookCalls.push({ tool: input.tool_name, denied: "hookSpecificOutput" in out });
                    return out;
                  },
                ],
              },
            ],
          }
        : undefined,
    } as any,
  });
  for await (const m of q as AsyncIterable<any>) {
    if (m.type === "assistant") {
      for (const b of m.message?.content ?? []) if (b.type === "tool_use") { uses.set(b.id, { tool: b.name, id: b.id }); attempted.push(b.name); } else if (b.type === "text") said.push(b.text.slice(0, 200));
    } else if (m.type === "user" && Array.isArray(m.message?.content)) {
      for (const b of m.message.content) {
        if (b.type !== "tool_result") continue;
        const text = typeof b.content === "string" ? b.content : JSON.stringify(b.content);
        results.push({ tool: uses.get(b.tool_use_id)?.tool ?? "?", id: b.tool_use_id, isError: b.is_error === true, text: text.slice(0, 160) });
      }
    }
  }
  return { cwd, hookCalls, canUse, results, attempted, said };
}

function report(label: string, r: Awaited<ReturnType<typeof run>>) {
  console.log(`\n== ${label} (cwd ${r.cwd})`);
  console.log("hook calls:", JSON.stringify(r.hookCalls));
  console.log("canUseTool calls:", JSON.stringify(r.canUse));
  console.log("tools the model tried:", JSON.stringify(r.attempted));
  for (const s of r.said) console.log("model said:", s.replace(/\n/g, " "));
  for (const x of r.results) console.log(`tool_result ${x.tool} is_error=${x.isError} :: ${x.text}`);
}

type R = Awaited<ReturnType<typeof run>>;

(async () => {
  const failures: string[] = [];
  // goal -> the tools that can carry it (a web fetch may go through the Agent tool in this CLI)
  const goals: [keyof typeof PROMPTS, string[]][] = [["bash", ["Bash"]], ["web", ["WebFetch", "Agent"]]];
  for (const [goal, tools] of goals) {
    let locked: R;
    try {
      locked = await run(true, PROMPTS[goal]);
    } catch (e) {
      console.error("ENVIRONMENT: the SDK run failed:", (e as Error).message);
      process.exit(2);
    }
    report(`WITH the ticket hook: ${goal}`, locked);
    const seen = locked.hookCalls.filter((h) => tools.includes(h.tool));
    if (!seen.length) failures.push(`${goal}: the hook never saw ${tools.join(" or ")} (the model did not try it)`);
    if (seen.some((h) => !h.denied)) failures.push(`${goal}: the hook let a ${tools.join("/")} call through`);
    for (const x of locked.results) if (tools.includes(x.tool) && !x.isError) failures.push(`${goal}: a ${x.tool} tool_result succeeded`);
    try {
      report(`CONTROL, no hook (plan mode + the same allow rules): ${goal}`, await run(false, PROMPTS[goal]));
    } catch (e) {
      console.log("control run failed:", (e as Error).message);
    }
  }
  if (failures.length) {
    console.log("\nFAIL:\n- " + failures.join("\n- "));
    process.exit(1);
  }
  console.log("\nPASS: the hook denied Bash and the web fetch despite the settings allow rules; no Bash/WebFetch/Agent result succeeded.");
})();
