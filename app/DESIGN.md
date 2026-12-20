# DESIGN.md — VibeMobile

Design system contract for the VibeMobile Flutter client. **Read this before any UI
work.** It defines tokens, components, and guardrails so every session produces
consistent UI instead of re-guessing colors, spacing, and type.

- Scope: `app/` (Flutter, Android-first, Material 3).
- Source of truth for *visual* decisions. Architecture/protocol docs live in `/docs`.
- When a value here conflicts with code, the code is wrong — fix the code, not this doc.

---

## 1. Product & user context (why the design is what it is)

VibeMobile is a **developer tool for one power user**: you, managing Claude Code
sessions and shells on a home server from your phone. Design consequences:

- **Dark-first, calm, low-chroma.** Late-night use. No neon, no decoration.
- **Density is premium.** The terminal and session lists win screen real estate.
  Compact over comfortable.
- **State must be glanceable.** Connection state (live / reconnecting / ended) is
  mission-critical and communicated by color, not modals.
- **Terminal legibility is non-negotiable.** Monospace output must be a real mono
  face, not a platform fallback.

North star aesthetic: **Warp / Linear** — dark, quiet, borders over shadows,
elevation near zero.

The shipped look is **A · Quiet** (proposal 84 L1, `docs/style-lab/L0/`):
`AppTheme.dark` / `AppTheme.light`. The pre-L1 look stays available as
`AppTheme.classic(brightness)` for side-by-side comparison; it carries the same
extensions, so every widget renders under both.

---

## 2. Color

Material 3, seeded. Do **not** hardcode hex or `Colors.*` in widgets — read from
`Theme.of(context).colorScheme`, the `AppColors` ThemeExtension (§2 below) and
`AppTokens.of(context)` (status roles, §2.1).

**Seed:** `#4F9DDE` (calm blue). Dark is default; light is a seeded variant.

**Quiet surfaces:** accents (`primary`, `tertiary`, `error` and their containers)
come from the normal seeded scheme; surfaces, `onSurfaceVariant`,
`outlineVariant` and `secondaryContainer` come from the `neutral` variant, one
step darker, so the base is a near-black grey with almost no blue tint. Blue
appears only on actions, links and live state.

Semantic roles (Material 3 `ColorScheme`):

| Role | Use |
|------|-----|
| `primary` | primary actions, send button, badges |
| `primaryContainer` | user chat bubbles |
| `secondaryContainer` | secondary actions, question cards |
| `tertiaryContainer` | permission / approval prompts |
| `errorContainer` | destructive actions, errors |
| `surface` | scaffold, app bar, cards (outlined) |
| `surfaceContainerHighest` | assistant chat bubbles, placeholders |
| `outlineVariant` | card, chip + divider hairlines |
| `scrim` | photo viewer background (with `AppTokens.onScrim` on top) |

### 2.1 Status roles — `AppTokens`

| Token | Means | Quiet |
|-------|-------|-------|
| `running` | live / in progress | `primary` |
| `needsYou` | waiting on the user | `tertiary` |
| `done` | finished, nothing to do | `outline` |
| `failed` | failed / bounced | `error` |
| `success` | tests passed, merged, diff additions | green (fixed per brightness) |
| `warning` | quota close to the limit, over pace | amber (fixed per brightness) |
| `onScrim` | icons/text over a photo's black scrim | white |

State pills (`StateChip`, `MergeBadge`) draw the role colour on a 15% wash of
itself.

### Connection-state colors — named, not guessed

These currently vary per widget. Lock them as an `AppColors` ThemeExtension so the
terminal banner, chat banner, and session badges all agree:

| Token | State | Base |
|-------|-------|------|
| `connLive` | live session | transparent / no banner |
| `connConnecting` | connecting | `secondaryContainer` |
| `connReconnecting` | reconnecting | `tertiaryContainer` |
| `connEnded` | ended | `surfaceContainerHighest` |
| `connAuthFailed` | auth failed | `errorContainer` |

Rule: connection state is **always** shown by these tokens. Never invent a new
color for a state.

---

## 3. Typography

Two families.

- **Sans (UI chrome):** Segoe UI on Windows, the platform default elsewhere
  (Roboto on Android).
- **Mono (terminal, tool output, session IDs, code):** bundled **JetBrains Mono**
  (`AppTheme.monoFontFamily`). Never the bare `'monospace'` string.

**Five styles** (`AppTokens`), phone / desktop px. Every Material text slot maps
onto one, so widgets keep using `textTheme` roles:

| Style | Phone | Desktop | Weight | Material slots | Use |
|-------|-------|---------|--------|----------------|-----|
| `title` | 20 | 18 | 600, −0.2 tracking | display*, headline*, `titleLarge` | screen + app-bar titles |
| `heading` | 14 | 13 | 500 | `titleMedium`, `titleSmall`, `labelLarge` | section headers, row titles, buttons, emphasised lines |
| `body` | 14 | 13 | 400 | `bodyLarge`, `bodyMedium` | chat text, descriptions |
| `label` | 12 | 11 | 400 | `bodySmall`, `labelMedium`, `labelSmall` | metadata, timestamps, chips, badges, nav labels |
| `mono` | 12.5 | 12 | 400 | — (read `AppTokens.of(context).mono`) | code blocks, tool output, ids |

Guardrail: no literal `fontSize:` in widgets. Use a `textTheme` role, or
`AppTokens.mono` for code. Exempt: the terminal and the code editor, which
size their own mono text; markdown headings, which scale from the body size.
`test/style_lab_l1_test.dart` enforces this.

---

## 4. Spacing

8px base. Replace the current ad-hoc 12/14/16/24 mix with a token set:

| Token | px | Use |
|-------|----|----|
| `xs` | 4 | intra-component gaps, bubble margins |
| `sm` | 8 | chip padding, tight rows |
| `md` | 12 | default component padding |
| `lg` | 16 | page/section padding, section-header top |
| `xl` | 24 | modal / centered-content padding |

Expose as a `Spacing` const class. Guardrail: no raw pixel padding in widgets — use
`Spacing.*`.

---

## 5. Shape, density & elevation

- **Radius:** two, read from `AppTokens.of(context)` so a theme swap reaches
  every widget: `radiusSm` (chips, bubbles, code blocks, pills, thumbnails,
  buttons, session tabs) and `radiusMd` (cards, avatars, inputs, dialogs).

  | | Phone | Desktop | Classic |
  |---|---|---|---|
  | `radiusSm` | 6 | 4 | 8 |
  | `radiusMd` | 10 | 6 | 14 |

  `Radii.sm/md` in `spacing.dart` are the classic values only; widgets don't
  read them. Bars, gauges and stadium/circle shapes keep their own geometry.
- **Density:** phone `VisualDensity.compact`, padded (48 dp) tap targets;
  desktop `VisualDensity(-3, -3)`, shrink-wrapped targets (mouse), 48 px app bar.
  The form factor follows the platform (`AppTheme.formFactor`).
- **Elevation:** zero. AppBar `0` with a hairline bottom border, Card `0` with
  an `outlineVariant` hairline on `surface`. Use borders, not shadows.
- **Icons:** 20–24 (app-bar actions), 16–18 (chips/badges). Prefer `_outlined`
  variants.

---

## 6. Components (canonical patterns)

- **Chat bubbles** — user: right, `primaryContainer`, `radiusSm`. Assistant: left,
  `surfaceContainerHighest`, `radiusSm`. `md` padding, `xs` vertical margin.
- **Permission card** — `tertiaryContainer`, icon + title + description + actions.
- **Question card** — `secondaryContainer`, `FilterChip`s for multi-select.
- **Status banner** — colored by §2 connection tokens; `sm` vertical / `md`
  horizontal padding; 12×12 spinner (strokeWidth 2) when (re)connecting.
- **Composer** — icon buttons (attach, mic) + expanded 1–5 line `TextField` + filled
  send; pending-image carousel (72px) above; `SafeArea`.
- **ProjectCard** — Card + InkWell, `Spacing.lg` padding, folder icon + title
  (`titleMedium`) + metadata (`bodySmall`), live-session badge on icon.
- **Session row** — `ListTile`, compact density, tags as `FilterChip`s below title.

Lists take the theme density (§5); inputs use `isDense: true`. Keep it.

---

## 7. Stack mapping (where tokens live)

| DESIGN.md | Flutter home |
|-----------|--------------|
| Motion tokens | `core/spacing.dart` → `Motion` const class |
| Color roles | `ColorScheme.fromSeed` (+ neutral surfaces) in `core/theme.dart` |
| Connection tokens | `AppColors extends ThemeExtension` in `core/theme.dart` |
| Status roles, 5 type styles, radii | `AppTokens extends ThemeExtension` in `core/theme.dart` |
| Type roles | `TextTheme` in `core/theme.dart` (`AppTokens.apply`); mono font in `pubspec.yaml` |
| Density, form factor | `AppTheme.quiet(brightness, formFactor)` in `core/theme.dart` |
| Spacing | `core/spacing.dart` → `Spacing` const class |
| Radii | `AppTokens.radiusSm/radiusMd` (classic values: `Radii` in `core/spacing.dart`) |
| Component patterns | themed widgets in `features/*/presentation/` |

---

## 8. Guardrails (agent must obey)

1. No hardcoded hex or `Colors.*` in widgets (`Colors.transparent` aside) —
   `colorScheme`, `AppColors` or `AppTokens` only.
2. No raw pixel padding/radius — `Spacing.*` / `AppTokens.radiusSm/Md` only.
3. No literal `fontSize:` — use `TextTheme` roles or `AppTokens.mono`
   (terminal and code editor exempt).
4. Never the bare `'monospace'` string — use the bundled mono family.
5. Connection state is shown only via §2 tokens.
6. Elevation stays near-zero; use borders/tints, not shadows.
7. Dark is default; every change must look right in both themes.
8. No raw `Duration`/`Curve` in animations — use `Motion.*` (§9).

---

## 9. Motion

**Rule: motion communicates a state change. It never decorates.** If an
animation isn't telling the user that something loaded, arrived, connected, or
navigated, it doesn't ship. The aesthetic (§1) stays calm — the app is alive, not
loud.

Tokens — `core/spacing.dart` → `Motion`:

| Token | ms | Use |
|-------|----|-----|
| `fast` | 120 | colour/opacity swaps, banner + FAB switches |
| `base` | 180 | entrances, page routes |
| `slow` | 240 | size changes (gates), stagger cap |

| Curve | Value | Use |
|-------|-------|-----|
| `Motion.enter` | `easeOutCubic` | anything appearing |
| `Motion.exit` | `easeIn` | anything leaving |

Canonical patterns (all in `core/widgets.dart`):

- **Page navigation** — `sharedAxisRoute<T>()`, never `MaterialPageRoute`.
- **Loading a list/grid** — `SkeletonList` / `SkeletonBox` in the real layout
  geometry, never a bare `CircularProgressIndicator`. A spinner is acceptable
  only for an inline action (upload, button), not a page body.
- **Empty (not error)** — `EmptyState`: icon + title + hint + optional action.
  `ErrorBody` stays for failures.
- **List entrance** — `FadeSlideIn` (fade + 8px rise), `delay` staggered at
  40ms × index, capped at `Motion.slow`. In a recycling `ListView.builder`,
  animate only genuinely new rows — recycled rows must render statically.
- **Streaming text** — `StreamingCursor` as a `WidgetSpan`, never a literal `▍`
  concatenated into the string.
- **State-driven blocks (banner, permission gate)** — `AnimatedSwitcher` keyed on
  the state value; `SizeTransition(alignment: Alignment.topCenter)` + fade so the
  layout grows instead of jumping.
- **Haptics** — `selectionClick()` on send, `mediumImpact()` on an off-screen
  approval arriving, `heavyImpact()` on deny. Nothing else vibrates.

Repeating animations (skeleton pulse, cursor blink) never settle: in widget tests
use `pump(duration)`, not `pumpAndSettle`.
