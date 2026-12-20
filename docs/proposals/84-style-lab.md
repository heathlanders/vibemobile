# 84 — Style lab: a new UI look, tried on a test branch first

**Status:** accepted 2026-12-20 (questions answered; L0 first) (owner: "plan a new UI style, more cool … a test branch to see what we like/don't
like"). This is [79](79-ui-overhaul.md) U2 (design pass), run as an experiment. Nothing here reaches the
released app until the owner keeps it, item by item.

## Why
The app works, but it reads as stock Material: lots of text up front, rows of chips, one seed colour. The
owner wants it to look distinctive and calm, feel native, and stay fast. A big-bang restyle is risky
(Sonos 2024: a redesign shipped before it was ready, features lost, an apology tour), and "cooler" has
no yardstick. So we build the new look in a lab build that installs **next to** the real app, use both
for a few days, and keep only what wins.

## Goals (from the owner's brief, adapted to this app)
- **Native feel per platform:** Material 3 on Android (system back, predictive back, NavigationBar),
  Windows-appropriate density and type on desktop. Not iOS "liquid glass": neither target platform uses
  it, and blur costs frames on a desktop build that already lags (79 U0).
- **Progressive disclosure:** less text in top-level views, nothing important removed: detail one tap
  away. At most one status pill per row; the rest behind a tap.
- **One signature layout**, unconventional but minimal, chosen with the owner (candidates below).
- **Accessible:** respects Remove animations, large text (200%), contrast 4.5:1, 48 dp targets,
  screen-reader labels on custom controls.
- **Small, consistent tokens:** about 5 text styles, colour only from theme roles, the existing
  `Spacing`/`Radii`/`Motion` scale. No new design system.
- **Fast:** no blur or shader backgrounds, no per-frame effects; 60 fps on the phone, no regression on
  desktop.

The brief's "remove the green flux shader background" does not apply: the app has no shader.

## What exists (checked 2026-12-19)
**In the repo.** `app/DESIGN.md` already defines tokens and guardrails. `core/theme.dart` is
`ColorScheme.fromSeed` (blue, M3, dark default). `core/spacing.dart` holds Spacing, Radii and Motion.
Code mostly follows them:
- 1 hex colour, in the theme only.
- 26 `Colors.*` in 10 files (chat image, chat, plan meter, merge approval, run detail).
- 43 inline `TextStyle` and 12 literal `fontSize` (4 sizes).
- 22 Material chips in 8 files, plus 7 custom pill/badge widgets. The phone panel and chat screen have
  the most.

Gaps:
- **Reduce motion:** checked once (`session_attention.dart`). `SkeletonBox`, `StreamingCursor` and
  `FadeSlideIn` ignore it.
- **Screen readers:** 0 `Semantics` widgets.
- **Text scale:** no handling.
- **Tests:** no `meetsGuideline` tests.
- **Builds:** no flavors, no feature flags.

**Apps worth learning from** (researcher pass; ratings verified where marked):
- **Linear mobile** (iOS 4.8 / 2.5K, verified): inbox triage (tap to act, swipe, snooze), a compact
  reading view, a companion rather than a desktop port. Don't copy: reviewers say it cut too many
  features.
- **Warp** (praise from Product Hunt and reviews, snippets only): output as collapsible blocks, one
  header line per command. This is the model for progressive disclosure in chat and terminal.
- **Claude app Code tab / Projects** (same domain): grouped by "finished / needs you", push on "needs a
  decision".
- **Happy**, Claude Code client (iOS 4.9 / 1.1K, verified): what users complain about is function, not
  looks: unresponsive approval buttons, long chats. Keep approvals instant and long transcripts fast.
- **Termius** (Play 4.7, snippet): its 2025 Android redesign for phones and foldables. Don't copy:
  cramped chrome over the terminal.
- **Raycast for Windows**: "feels like it belongs here, not ported".

Skipped:
- Arc (sunset 2026-12-22).
- Vibe Kanban (sunsetting).
- Omnara (App Store page gone).
- Spatial-canvas tools (new, unreviewed).

**Libraries:**
- Material 3 Expressive: official Flutter support (`material_ui`) is still in progress. The community
  packages are weeks old, with 1 and 63 likes. Adapt its ideas by hand (shape and size emphasis on the
  primary action only); revisit when `material_ui` ships it.
- `fluent_ui` (3.2K likes) would mean a second widget set to maintain. Instead, tune the Material theme
  per platform.
- `flutter_acrylic` (Mica): 2 years stale, unverified publisher. Skip.

Verdict: **adapt.** Restyle through tokens and the theme. Build the two disclosure patterns (blocks,
grouped Inbox) and one signature element. Add no new UI framework.

## The lab build
- Branch `ui/style-lab`, rebased on main weekly. Each experiment is its own commit, so keeping one is a
  cherry-pick.
- **Android:** a `lab` debug-signed build with `applicationIdSuffix ".lab"` and the name "VibeMobile Lab".
  It installs beside the real app and pairs as its own device. The gradle change lives only on the branch.
- **Windows:** the branch's CI zip, unzipped to its own folder. The self-updater is off in lab builds, so
  it never replaces the real app.
- A **"Compare" switch** in the lab's Settings flips between the old and new theme live, so the owner can
  judge each screen side by side.
- **Not touched:** `scripts/release.sh`, `/dl/`, main. A lab build is never published as a release.

## Experiments
| # | Experiment | Learn from | Keep if |
|---|---|---|---|
| L0 | **Direction boards:** 2–3 looks (colour, type, shape, density) shown as golden-test PNGs of Inbox, Chat and Workspace on phone and desktop. The owner picks one before any code beyond the theme. | Linear, Raycast | Owner picks one |
| L1 | **Tokens:** apply the chosen look in `theme.dart` plus one ThemeExtension. A 5-style type scale; status colours as roles (replaces the 26 `Colors.*`); fold the 43 inline `TextStyle`; desktop density tighter than phone. | DESIGN.md | No screen looks broken; style count down |
| L2 | **Chat blocks:** each tool call or command collapses to one header line (icon, name, status, time) and expands on tap. Long outputs stay folded. Approval buttons stay instant. | Warp, Happy's complaints | Owner reads chats faster; no lag on long transcripts |
| L3 | **Inbox by state:** "Needs you / Running / Done" groups (overlaps 79 U1b). Swipe to done or snooze on the phone. At most one pill per row. | Linear, Claude Projects | Fewer taps to clear the Inbox |
| L4 | **Pill diet:** project page, ticket detail, phone panel and chat header show one primary status. Tags and counts move behind a tap or into a detail sheet. | — | Less text, nothing missing |
| L5 | **Signature element (owner picks one):** (a) *Status strip*: one thin live band across the top showing every running agent as a segment, tap to jump. (b) *Live Update notification*: Android 16 progress notification per run, with segments as steps (status-bar chip). (c) *Focus card*: home is the single most urgent thing, full width, with the rest as a quiet list below. | Android 16 ProgressStyle, Claude Projects | The owner uses it daily |
| L6 | **Accessibility pass:** `disableAnimations` gates in the shared animated widgets (`SkeletonBox`, `StreamingCursor`, `FadeSlideIn`, route transitions). `Semantics` labels on custom controls. Layouts checked at 200% text. A `meetsGuideline` (tap target, labels, contrast) widget test on the main screens. | Flutter a11y docs | Tests pass; usable at 200% |
| L7 | **Performance check:** frame timings (`flutter run --profile`, DevTools) on the phone and Windows for scrolling Inbox, a long chat and the Workspace, before and after. | 79 U0 | No regression |

L6 and L7 are not optional: they gate keeping anything.

## Keep / drop
After L0–L5 the owner uses the lab build for about 3 days and fills a keep/drop table in this doc
(one row per experiment, with a note). Kept items land on main as small PRs, one per experiment,
re-tested there. Dropped items are deleted from the branch. Then the branch is closed.

## Owner answers (2026-12-20)
1. Colour: keep the blue seed; dark stays the default.
2. Desktop: Windows-flavoured (Segoe UI type on Windows, smaller radii, tighter density), via the Material theme per platform, not fluent_ui.
3. Signature: **both** the status strip (L5a) and the Android Live Update notification per run (L5b).
4. Timing: start now. L0 boards run in parallel with proposal 85.
5. Lab app: explained (a second, never-released copy beside the real app); needed only from L1, owner confirmed 2026-12-20.
6. **L0 pick (2026-12-20): A · Quiet** as the colour/type base, plus the status strip. Boards: `docs/style-lab/L0/`.
   Reviewer note: all three boards changed only theme-reachable bits (type, shape, surface); the bigger gains are
   layout (L3 Inbox, L4 pill diet) and routing the hard-coded `Radii`/`Spacing` uses through the theme (L1).

## Case against / risks
- **Merge churn:** 79 U1b and other work touch the same screens. Mitigate with a weekly rebase, one
  commit per experiment, and a lab that is short (about 2 weeks), not long-lived.
- **"Cooler" has no metric:** that is why there's a keep/drop table per experiment, a side-by-side
  Compare switch, and no ship without the owner's tick.
- **Material 3 Expressive split users:** 46% skeptical in a poll of about 7K. Borrow its emphasis
  sparingly; don't adopt it wholesale.
- **Cost:** L0–L4 and L6 are mostly theme and widget work. L2 and L5(b) are the medium-sized pieces.
  L5(b) needs a small Kotlin bridge unless `flutter_local_notifications` supports `ProgressStyle`
  (unchecked).
