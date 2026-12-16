// Summarise a spike-o0b JSONL log: drop the noisy rows, trim the rest.
//   node spikes/spike-o0b-view.mjs /tmp/o0b.jsonl [--all]
import { readFileSync } from "node:fs";
const [file, flag] = process.argv.slice(2);
const noisy = (o) => o.type === "stream_event" || /thinking_tokens|hook_|^status$/.test(o.subtype ?? "") || o.kind === "commands" || o.subtype === "init" || o.type === "rate_limit_event" || o.content?.[0]?.thinking;
for (const l of readFileSync(file, "utf8").trim().split("\n")) {
  const o = JSON.parse(l);
  if (flag !== "--all" && noisy(o)) continue;
  console.log(l.slice(0, 450));
}
