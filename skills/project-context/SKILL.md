---
name: project-context
description: Regenerate docs/context/CURRENT.md, the context pack a collaborator's claude.ai Project reads (pricing, features and their real status, recent changes, open questions), from the repo's main branch with source priority and citations. Use when asked to "update the context pack", "regenerate CURRENT.md", run /project-context, or when a change touches a fact source listed in docs/context/config.json.
---

# /project-context — build the context pack

You write `docs/context/CURRENT.md` for this project. A collaborator who never opens the repo
pastes it into one Google Doc; their claude.ai Project answers sales, pricing and planning
questions from that Doc alone. A wrong price or an overclaimed feature in this file becomes a
wrong promise to a customer. **Accuracy beats completeness: a missing row is fine, a made-up row
is not.**

Design and reasons: VibeMobile proposal 77.

## Inputs (and nothing else)

1. **`collect.sh` output.** Run it first:
   ```
   git fetch -q origin 2>/dev/null || true
   ~/.claude/skills/project-context/collect.sh --repo .
   ```
   It reads the ref from `docs/context/config.json` (`"ref"`, default `main`), never the
   checkout. It prints: ref + head, the "since" point, config, fact sources (present/missing,
   last change), stale docs, commits and merged PRs since the last CURRENT.md, Milestones, and
   proposal statuses.
2. **The fact sources listed in config `"sources"`, in that priority order**, read with
   `git show <ref>:<path>`. Never read them from the working tree; it may be another branch.
3. **`docs/context/business-facts.md`** at the ref: the people-written facts code can't know.
4. **Open tickets** if the project has them (`list_tickets` from vibe-peers): only tickets the
   owner approved. Skip this section when there is no ticket tool.

Never take a value from: files in config `"stale"`, model memory, this chat, other branches,
other repos. Stale docs are still read for one purpose: people may hold their old numbers, so a
stale doc that disagrees with a fact in the Doc is a conflict (rule 4).
If config has `"partial"` entries (a stale doc allowed for one topic), use that doc only for the
named topic and carry its as-of note on every row it feeds.

## Grounding rules

1. **Source priority.** When sources disagree, the higher one is the candidate first, but a
   disagreement is still a conflict (rule 4). Default order: code (plan catalog: prices, add-ons,
   trial, caps) > newest Decisions (ADRs; newer beats older) > product guide (feature labels) >
   Roadmap / PLAN (blockers, "waiting on a key") > spikes (only as *recommendation, not decided*).
   Config `"sources"` order overrides this default.
2. **Labels only go down.** Feature labels: **Live** / **Switching on soon** (built, waiting on
   an account, key or switch) / **In progress** / **Planned**. Start from the product guide's
   label. Any lower-ranked source that says it isn't fully live (a PLAN blocker, "needs a model
   key", "not live yet", an open Milestone box for it) lowers it. Nothing raises a label. A
   guide's "Live" contradicted by PLAN is both demoted *and* listed as a conflict. So is a
   "Live" row qualified by its own source ("being set up", "not live yet", "don't promise"):
   that is a conflict, not a footnote. A feature whose core works but one part waits (e.g. on
   a key) is split into two rows.
3. **No source, no row.** Every price, label, date, rule and change cites its source by short ID:
   `ADR 0014`, `proposal 31`, `PR #212`, `commit abc1234`, `ticket #9`, `guide`, `plan catalog`,
   `PLAN`, `business facts`. Sources without a number get a short name: the guide's name
   (`guide`, `plans sheet`), `spike: <topic>`, `older docs` for stale ones. Never a file
   path. No ID → leave it out.
4. **Conflicts are never resolved silently.** If two sources (including stale docs) give
   different values for the same fact, or code still has something a Decision removed, or a
   label is contradicted: the Doc shows a **"being confirmed"** row with all candidates and
   their IDs (`Trial: 7 days (plan catalog, ADR 0014) or 14 days (older docs) — being
   confirmed`), and the main section points to it instead of picking one. Every conflict
   also goes on the owner-check list.
   Sweep systematically, don't sample: (a) every plan, add-on and price key defined in code,
   including hidden or legacy ones, against the newest Decisions; anything a Decision removed,
   folded or retired that code still defines is a conflict; (b) trial, annual discount, caps
   and user counts across every source; (c) every Live label in every guide against PLAN's
   open boxes and blockers. A disagreement that only stale docs carry is still a row (people
   hold old numbers); the candidate is cited as `older docs`.
5. **Recently changed** comes only from collect.sh's commits and merged PRs. Group and reword
   for a business reader; drop pure refactors, tests, CI and docs-only noise; never add a change
   that isn't on that list. Cite PR numbers (commit IDs when there's no PR).
6. **Empty business facts** show as rows in **Not decided yet**, never guessed.
7. **Dates.** Every price, cost, margin and investor number has an effective or as-of date from
   its source. A source marked as needing refresh keeps that note.

## Privacy (the Doc goes to Google and claude.ai — both third parties)

Never in CURRENT.md: keys, tokens, passwords, connection strings; hostnames, domains of internal
services, IPs, ports; file paths or repo paths; personal contact details (phone, email, address);
**customer or prospect names** — write "founding <trade> contractor", "pilot customer 2"; staff
names other than the owner name and collaborator roles in config. Skip any source path listed in
config `"exclude"` entirely. Public product name and public website are fine.

**Self-check before you finish:** reread the whole file looking for each category above and fix
hits. Then run the project's secret scan if it has one (config `"secret_scan"`, e.g.
`scripts/secret-scan.sh`) on the branch, and grep CURRENT.md for `/home/`, `/data/`, `@`,
`://` and IP-shaped strings; explain or remove each hit.

## Output

1. Write `docs/context/CURRENT.md` from `templates/CURRENT.template.md` (next to this file).
   Keep every section heading; an empty section says "Nothing recorded yet." Fill the header from
   config (`product`, `doc_title`, `owner`) and collect.sh (`head:` short sha). The `head:` line
   format is fixed; the next run reads it. Keep the whole file short (aim under ~25 KB) so
   claude.ai keeps it fully in context; prefer tables and one-line rows.
2. **Owner check**, printed at the end of the session and pasted into the PR body:
   - every conflict found: the fact, each candidate value, and its source **with file path and
     line** (the owner fixes sources, so paths belong here, not in the Doc);
   - every label you lowered and why;
   - business facts still empty;
   - privacy self-check and secret-scan result.
   The only fix for a conflict is fixing the source and regenerating. Don't edit CURRENT.md by
   hand to resolve one.
3. Commit on a branch and open a PR (title `docs(context): regenerate CURRENT.md (<head>)`);
   the owner merges. Never merge it yourself. If the change that triggered this run is already on
   a branch, regenerate in that same PR.

## First-time setup in a project

If `docs/context/config.json` is missing, stop and offer to create it from
`templates/config.example.json` plus an empty `business-facts.md` from
`templates/business-facts.template.md`, asking the owner which docs are fact sources, which are
stale, and which paths to exclude. For the collaborator: `templates/project-instructions.md`
(pasted once into their claude.ai Project) and `templates/partner-setup-guide.md` (their
step-by-step guide). Fill the `<placeholders>` in both from config.
