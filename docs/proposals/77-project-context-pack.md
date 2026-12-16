# 77 — Project context pack: keep a collaborator's claude.ai Project current

**Status:** accepted 2026-12-16 (owner, design session). Build steps: PLAN.md Milestone
"Project context pack". Pilot: one private project with one business partner. Two defaults the
owner can still change at review: updates go through a PR the owner merges, and only approved
tickets are included.

## Why

A business partner works in his own claude.ai Project (browser, not Claude Code) for sales,
pricing and planning. His Project doesn't know the product's current state, so it answered a
commission-plan question without the current pricing. The goal is a claude.ai Project he sets up
once. After that it always holds the latest facts: features and their real status, pricing,
plans, add-ons, what changed recently, and his tickets. He doesn't manage it.

The first idea was a status report the owner sends by hand for review. The design session
replaced it with this context pack: the same generator, but delivered into his Project. The
status report becomes one section of the pack ("Recently changed").

## What exists (prior art, checked 2026-12-15/16)

- **Git-to-report SaaS** (Gitmore, RepoDigest, GitLoom, DevSummary): AI summaries of commits,
  PRs and issues. They need third-party access to the repo and report activity, not feature status.
- **Claude skills** (status-report-generator, anthropics knowledge-work-plugins status-report,
  weekly-summary): generic prompts over `git log`. No source citations or source priority found
  in their listings (not read in full).
- **Context-doc patterns:** Ramp "company brain" (one small dated doc; a date on anything that
  changes, such as pricing; log each AI error as a missing or stale fact), Klue battlecards
  (competitors, objections), Guru verified cards (review intervals), OpenAI GPT guidance (rules
  in instructions, facts in knowledge). **We adapt these, we don't invent a format.**
- **claude.ai delivery options** (checked against Anthropic docs):

| Option | Updates on its own? | Why not chosen |
|---|---|---|
| GitHub in Project knowledge | No: "Sync now" by hand; auto-sync request closed "not planned"; no sync API | Beginner has to sync every time; a personal-repo collaborator gets write access. It would also expose stale docs that contradict current prices |
| **Google Doc in Project knowledge** | **Yes**, "refreshes periodically when you open the project" (can lag hours in large projects) | **Chosen** |
| Custom connector (remote MCP) | Yes, live | Needs a public endpoint (cuts against localhost-only ingress); unclear inside Projects |
| Shared Team Project | No | $25/seat, min 2; shared projects can't add Drive/GitHub files |
| Claude Code on the web | Live repo | Too hard for a beginner; it's an agent that can push |
| ctxsync (third-party) | Yes | Unofficial; its README warns of a possible terms violation |

Verified limits: Drive files work in **private** Projects only; Docs arrive as Markdown, no
images; exports cap at about 10 MB. Sheets support conflicts between Anthropic pages, so
everything goes in the one Doc. A small Doc stays fully in context. A large one switches to
retrieval, which can miss facts, so the Doc stays short.

**What's left to build:** a generator that builds the doc from the repo with source priority
and only-downward labels, plus the wiring into each project's workflow. Not novel; it fits the
harness.

## Design

### Flow
1. **Generate.** `/project-context` (a VibeMobile-shipped skill, offered in every project's
   composer via proposal 41) runs `collect.sh`, then writes `docs/context/CURRENT.md` in the
   project repo. Inputs are always read from `main`, never from whatever branch is checked out.
2. **Review.** The new `CURRENT.md` rides in a PR. The owner merges, or edits the sources and
   regenerates.
3. **Publish.** When a merge to `main` changes `CURRENT.md`, its text replaces the content of one
   Google Doc in the company Google account. Pilot: the owner pastes it by hand. Later: automatic.
4. **Use.** The partner's private claude.ai Project has that Doc (shared to his own Google
   account, Viewer) as knowledge. claude.ai refreshes it when he opens the Project. He needs no
   GitHub account.

### When it regenerates
- **In the same PR** whenever a change touches a fact source: plan catalog or pricing code,
  ADRs, product guide, PLAN.md, `docs/context/business-facts.md`. This is a rule in the
  project's CLAUDE.md, so the session that made the change regenerates the file and the owner
  reviews both together.
- **Weekly safety-net run** (Schedule, proposal 44) opens a PR only if something drifted
  (tickets, a missed regeneration). The owner merges from the phone.
- Not on every merge: most merges change no facts, and a model run per merge costs money and
  adds noise. A conflict on `CURRENT.md` between branches is resolved by re-running the command;
  the file is fully generated.

### Two inputs
1. **Generated from the repo**, with fixed priority when sources disagree: code (plan catalog:
   prices, add-ons, trial, caps) > newest ADRs > product guide (feature labels) > PLAN.md
   (blockers, "waiting on a key") > spikes (shown only as *recommendation, not decided*).
   Docs listed as stale in the project config are never used.
2. **`docs/context/business-facts.md`**, written by people, for what code can't know: commission
   / sales-rep structure, discount and approval rules, refunds and cancellation, support hours
   and contact, unpriced add-ons, who decides what, roadmap-promise policy ("no dates without
   the owner"), tone for customer emails. **The partner co-writes it through tickets** (see
   Feedback). An empty field shows as "Not decided yet".

### Doc sections
1. Header: as-of date, `head:` commit, version, "this doc wins over any other file".
2. Snapshot and who decides what.
3. Positioning, ideal customer, poor fit.
4. Pricing and packaging: plans, add-ons, annual, trial, founder terms, caps. Each with an
   effective date and source.
5. Discount rules and roadmap-promise policy.
6. Features: **Live / Switching on soon / In progress / Planned**.
7. Integrations and what each is waiting on.
8. Founding customers and pilots: status and what was promised (no names; see Privacy).
9. Competitors and common objections; sales playbook points.
10. Onboarding, support, legal/terms status (drafts marked as drafts).
11. Costs, margins and investor numbers (owner chose to include them), each with its as-of date.
12. Recently changed: from `collect.sh` (commits and merged PRs since the last `head:`, with
    IDs). The model may not add changes that aren't on that list.
13. Open tickets (approved only).
14. Not decided yet / being confirmed: empty business facts, plus every source conflict
    shown as its candidates (e.g. "trial: 7 or 14 days, being confirmed"), never one value
    picked silently.
15. Glossary.

### Grounding rules (in the skill)
- No separate feature list: each run reads the sources again.
- Every price, label and change cites its source with a short ID (ADR number, proposal number,
  commit or PR, ticket #). No file paths.
- A label can only be lowered, never raised. PLAN.md blockers override the product guide; for
  example, "needs a model key" demotes Live to Switching on soon.
- No source means no row. Nothing comes from model memory or from the chat.
- **Owner check** (printed in the session and the PR body): every conflict found, with its
  sources (such as two trial lengths, two annual discounts, a plan in code that an ADR removed, a
  label the PLAN contradicts). In the Doc the same conflicts appear only as "being confirmed"
  rows, without paths. The only fix is fixing the source.

### Project instructions (pasted once into the partner's Project)
Short; the facts live in the Doc.
- Answer pricing, features, customers and commitments only from the Doc named `<Product> —
  current context`, quoting the line used. Otherwise: "Not in the context doc; ask <owner>."
- Never present Planned or In progress as available. Never offer a discount beyond the rules.
- If the as-of date is more than 14 days old, say so.
- If other uploaded files disagree, the Doc wins and Claude names the conflict.
- When something is wrong, missing or decided (a price, a commission rule), draft a short
  ticket for the project's Discord `#intake`: what the Doc says now, what it should say, why.

### Feedback
The partner files those drafts as normal Discord tickets (proposal 74). The owner approves one,
updates the source (`business-facts.md`, the guide, the code) in a PR that also regenerates
`CURRENT.md`, and the ticket closes when the Doc carries the change. No separate feedback format.

### Privacy
- The partner may see everything in the repo. The owner chose to include costs, margins,
  investor numbers and the sales playbook.
- **Never in the Doc:** keys and tokens, passwords, hostnames and IPs, internal paths, personal
  contact details, customer names (use "founding <trade> contractor").
- A self-check pass in the skill, plus the project's secret scan and denylist run on
  `CURRENT.md` before the PR. The Doc lives with Google and is read by claude.ai: both are third
  parties.

### Per-project config (in each project repo, never in VibeMobile)
`docs/context/config.json`: source paths and priority, stale docs to ignore, included
categories, product name, Doc title, owner name. VibeMobile ships only generic defaults (PLAN.md
Milestones, `docs/proposals` statuses, `git log`, `list_tickets`). A project without a product
guide gets no feature section until it has a source.

### Surface
- VibeMobile (public, generic): `project-context` skill (prompt, grounding rules, Doc template,
  instructions template, partner setup-guide template) and `collect.sh`. Installed as a
  user-level skill so every project offers it.
- Project repo: `docs/context/{CURRENT.md, business-facts.md, config.json}` and a CLAUDE.md
  rule.
- Later: the Doc publish step (Google Docs API; service-account or OAuth access to one Doc)
  and the weekly Schedule. An app button only if the pilot shows a need.

## Risks and case against (kept in view)
- **Sources drift.** The Doc is only as good as the sources. The pilot project already has two
  stale pricing docs and two overclaimed Live labels. Owner check surfaces these; it doesn't fix
  them.
- **Lag.** Drive refresh is periodic, so a price change can reach him hours late. Mid-deal
  changes still need a message.
- **Maintenance.** A facts file maintained by one founder drifts (Klue/Guru: stale content
  destroys trust). Mitigations: the as-of rule and the weekly net.
- **Third parties.** Google and claude.ai hold costs, margins and investor numbers. That's the
  owner's call; it's recorded here.
- **Maybe a message is enough.** For one partner, a short Discord note per change might do. The
  pilot test below decides whether the pack earns its keep.

## Open questions
- Company storage: stay on the existing company Google account, or move to Google Workspace
  (domain, shared drives)? A separate decision. If Workspace, the admin console must allow
  external sharing and API access.
- Does a partner on the newer claude.ai Projects get the Drive "+" option? Check during pilot
  setup.

## Pilot acceptance
- The first generated `CURRENT.md` lists every known source conflict in the pilot repo (the
  design session found five: trial length, annual discount, a plan removed by an ADR but still in
  code, two Live labels contradicted by PLAN blockers) and shows each as "being confirmed" in the
  Doc. Missing one = the prompt isn't done.
- Ten questions with known answers asked in the partner's Project all pass. Unresolved facts
  pass when the answer is "being confirmed / not decided" (never a picked value). They include
  Starter price for N users, whether texting is live, the trial length, rep commission, and
  "can I promise integration X next month?".
- One partner ticket goes through the loop: ticket → source updated → next Doc carries it.

## What shipped
(filled when built)
