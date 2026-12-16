// O0b spike: run one prompt through an Agent SDK session started the daemon's way
// (claude.ts start(): streaming-input prompt, includePartialMessages, canUseTool,
// enableFileCheckpointing, claude_code preset) and log EVERY stream message as JSONL.
//
//   node spikes/spike-o0b.mjs --prompt "/goal ..." [--timeout 120] [--model haiku]
//        [--effort low] [--mode default] [--hold] [--then "90:text"] [--out /tmp/o0b.jsonl]
//
// --hold    keep the input iterable open after the first `result` (until --timeout)
// --then    "SECONDS:TEXT" sends another user message that many seconds after start (repeatable)
// --abort   SECONDS: abort the whole query (like stop()) at that time
// --interrupt SECONDS: q.interrupt() at that time (like interrupt(); session stays open)
// Always run with an empty scratch git repo as --cwd, never a real project.
import { query } from "@anthropic-ai/claude-agent-sdk";
import { appendFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: a } = parseArgs({
  options: {
    prompt: { type: "string" }, cwd: { type: "string", default: "/tmp/o0b-scratch" },
    timeout: { type: "string", default: "120" }, model: { type: "string" }, effort: { type: "string" },
    mode: { type: "string", default: "default" }, hold: { type: "boolean", default: false },
    then: { type: "string", multiple: true, default: [] }, abort: { type: "string" },
    interrupt: { type: "string" },
    out: { type: "string", default: "/tmp/o0b.jsonl" },
  },
});
writeFileSync(a.out, "");
const t0 = Date.now();
const log = (kind, o) => appendFileSync(a.out, JSON.stringify({ t: +((Date.now() - t0) / 1000).toFixed(1), kind, ...o }) + "\n");
const trim = (v, n = 400) => { const s = typeof v === "string" ? v : JSON.stringify(v); return s && s.length > n ? s.slice(0, n) + "..." : s; };

const queue = []; let wake = null; let closed = false; let results = 0;
const push = (text) => { queue.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null }); wake?.(); wake = null; log("sent", { text }); };
async function* input() {
  while (!closed) {
    if (queue.length) { yield queue.shift(); continue; }
    await new Promise((r) => (wake = r));
  }
}
const abort = new AbortController();
const q = query({
  prompt: input(),
  options: {
    cwd: a.cwd, includePartialMessages: true, permissionMode: a.mode, enableFileCheckpointing: true,
    effort: a.effort, model: a.model, abortController: abort,
    canUseTool: async (tool, inp, opts) => { log("canUseTool", { tool, input: trim(inp), agentID: opts?.agentID }); return { behavior: "allow", updatedInput: inp }; },
  },
});
q.supportedCommands?.().then((c) => log("commands", { names: c.map((x) => x.name) })).catch(() => {});
push(a.prompt);
for (const t of a.then) { const i = t.indexOf(":"); setTimeout(() => push(t.slice(i + 1)), +t.slice(0, i) * 1000); }
if (a.abort) setTimeout(() => { log("abort", {}); abort.abort(); }, +a.abort * 1000);
if (a.interrupt) setTimeout(() => { log("interrupt", {}); void q.interrupt(); }, +a.interrupt * 1000);
const killer = setTimeout(() => { log("timeout", {}); closed = true; abort.abort(); }, +a.timeout * 1000);

try {
  for await (const m of q) {
    // stream_event deltas are noisy: keep only the event type
    if (m.type === "stream_event") { log("msg", { type: m.type, ev: m.event?.type, delta: m.event?.delta?.type, parent: m.parent_tool_use_id }); continue; }
    const base = { type: m.type, subtype: m.subtype, parent: m.parent_tool_use_id, ...(m.isSynthetic ? { synthetic: true } : {}), ...(m.origin ? { origin: m.origin } : {}), ...(m.priority ? { priority: m.priority } : {}) };
    if (m.type === "system" && m.subtype === "init") log("msg", { ...base, tools: m.tools, slash_commands: m.slash_commands, skills: m.skills, model: m.model });
    else if (m.type === "result") { results++; log("msg", { ...base, is_error: m.is_error, cost: m.total_cost_usd, turns: m.num_turns, ms: m.duration_ms, result: trim(m.result, 600) }); if (!a.hold) { closed = true; wake?.(); } }
    else if (m.type === "assistant" || m.type === "user") log("msg", { ...base, content: Array.isArray(m.message?.content) ? m.message.content.map((b) => b.type === "text" ? { text: trim(b.text) } : b.type === "tool_use" ? { tool_use: b.name, input: trim(b.input) } : b.type === "tool_result" ? { tool_result: trim(b.content, 300) } : { [b.type]: 1 }) : trim(m.message?.content) });
    else log("msg", { ...base, payload: trim({ ...m, type: undefined, subtype: undefined, session_id: undefined, uuid: undefined }, 600) });
  }
} catch (e) { log("error", { message: String(e?.message ?? e) }); }
clearTimeout(killer);
log("end", { results });
process.exit(0);
