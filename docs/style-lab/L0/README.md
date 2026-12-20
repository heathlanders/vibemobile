# Style lab L0: direction boards

[Proposal 84](../../proposals/84-style-lab.md), step L0. These are three candidate looks plus the shipped
theme as a baseline. Each one is drawn over the **real** Inbox, chat and Workspace widgets with fake
data, on a phone (412×915) and on desktop (1440×900, Windows platform). Nothing in `app/lib` changed.
The themes live in test code only:
- `app/test/style_lab/directions.dart`: the ThemeData and tokens.
- `app/test/style_lab/signature.dart`: mocks of the status strip and the Live Update notification.
- `app/test/style_lab/boards_test.dart`: the golden tests that draw the boards.

Regenerate (from `app/`): `flutter test test/style_lab --update-goldens`.

All three keep what the owner answered: the blue seed `#4F9DDE`, dark as the default, and a Windows
flavour on desktop. On desktop they ask for Segoe UI, use smaller radii, tighter density and a 48 px
app bar. Every direction has the same token shape, which is what L1 would ship:
- **5 text styles:** title, heading, body, label, mono. Every Material text slot maps onto one of them.
- **Status colour roles:** running, needs you, done, failed, strip background.
- **2 radii:** sm and md.
- **One density per form factor.**

Board numbers in every folder: `01` phone Workspace, `02` phone Inbox, `03` phone chat,
`04` desktop Workspace with an open chat, `05` desktop Inbox, `06` signature (status strip on phone and
desktop, the Live Update notification, the type scale and the colour roles). The status strip is drawn
as a band across the top of every A/B/C board. The baseline has no strip: it is the app as shipped.

## 00 · Current (baseline)
The shipped `AppTheme.dark`, unchanged, so you have something to compare against.

| Phone | Desktop |
|---|---|
| ![](00-current/01-phone-workspace.png) ![](00-current/02-phone-inbox.png) ![](00-current/03-phone-chat.png) | ![](00-current/04-desktop-workspace.png) ![](00-current/05-desktop-inbox.png) |

Signature tokens drawn in the baseline theme: ![](00-current/06-signature.png)

## A · Quiet (Linear)
1. Near-black neutral surfaces with almost no blue tint. Blue appears only on actions, links and live state.
2. Hairline-outlined cards instead of filled ones. Radii 10/6 on the phone, 6/4 on desktop. Compact density, which is tighter still on desktop.
3. Sans everywhere, a 20/14/14/12 type scale, and a semibold title with slight negative tracking.

| Phone | Desktop |
|---|---|
| ![](a-quiet/01-phone-workspace.png) ![](a-quiet/02-phone-inbox.png) ![](a-quiet/03-phone-chat.png) | ![](a-quiet/04-desktop-workspace.png) ![](a-quiet/05-desktop-inbox.png) |

![](a-quiet/06-signature.png)

**Borrows from Linear:** quiet chrome, colour that means state, dense lists. It is the smallest step away
from today's look, and the safest choice if "calm" matters more than "distinctive".

## B · Blocks (Warp)
1. Terminal-forward: titles, headers, labels, chips and nav use JetBrains Mono. Only chat prose stays sans.
2. Square shapes: radius 4/2 on the phone, 2/2 on desktop. The darkest surfaces of the three, with outlined blocks. The densest option (desktop density −4).
3. It reads as a dev tool at a glance, and pairs naturally with L2 (chat output as collapsible one-line blocks).

| Phone | Desktop |
|---|---|
| ![](b-blocks/01-phone-workspace.png) ![](b-blocks/02-phone-inbox.png) ![](b-blocks/03-phone-chat.png) | ![](b-blocks/04-desktop-workspace.png) ![](b-blocks/05-desktop-inbox.png) |

![](b-blocks/06-signature.png)

**Borrows from Warp:** a mono identity and the "block" framing for output. Risks:
- Mono labels are wider, so long names ellipsize sooner. See the Inbox chips and the desktop strip labels.
- On Windows, mono chrome looks least like the platform, which works against "feels native" (Raycast).

## C · Soft (Claude app)
1. A blue-tinted, layered scheme (the `fidelity` variant), so the primary containers sit close to the seed. Amber marks "needs you".
2. Rounder shapes on the phone (20/12) and standard density, so rows are roomier. Desktop still tightens to 8/6 and compact density, per the owner's Windows answer.
3. Bigger type: a 24 px title and 15 px body on the phone. It is the friendliest look and the least dense.

| Phone | Desktop |
|---|---|
| ![](c-soft/01-phone-workspace.png) ![](c-soft/02-phone-inbox.png) ![](c-soft/03-phone-chat.png) | ![](c-soft/04-desktop-workspace.png) ![](c-soft/05-desktop-inbox.png) |

![](c-soft/06-signature.png)

**Borrows from the Claude app's Code tab and Projects:** soft surfaces, and "needs you" made the warm colour.
Risk: it goes against DESIGN.md §1, which says "density is premium". Fewer sessions fit per screen.

## Signature elements (both owner picks, on every board)
- **Status strip (L5a):** a thin band with one segment per agent; the segment's fill is that agent's step progress.
  - Phone: segments plus one line ("Slow requests needs you · 2 running · 1 needs you"). It is 48 dp tall, so the whole band is one tap target.
  - Desktop: each segment is named, with a 3 px progress line under the name. It is 28 px tall (mouse).
- **Live Update notification (L5b):** the status-bar chip ("3/5") and a segmented progress card per run, with Open and Stop actions.

## Perf and a11y notes
- **No blur, no shaders, no per-frame effects** in any direction. All three are plain ThemeData. The strip is
  static boxes: it only rebuilds when a run changes state. None of these should cost frames; L7 measures it.
- **Contrast, measured from the schemes:**
  - Body text on the surface: 14.3–14.9:1 in all four.
  - Secondary text: at least 10.9:1.
  - "Done" on the strip: at least 5.4:1.
  - User bubble (onPrimaryContainer on primaryContainer): 7.2:1 in baseline, A and B, but **4.6:1 in C**, which only just passes 4.5:1.
- **Tap targets:** the phone keeps `MaterialTapTargetSize.padded` (48 dp). Desktop uses `shrinkWrap`, which is fine with a mouse; it is not checked against touch on Windows tablets.
- **Text scale:** B's mono labels are the first to truncate at 200%. L6 must check B harder than A or C.

## What this does not show faithfully
- **Segoe UI is drawn as Roboto.** The render box has no Segoe UI, and the shared harness maps `Segoe UI` to
  Roboto. Real Windows type will be a little narrower and lighter. Judge the desktop boards on density
  and shape, not on letterforms.
- **Radii and spacing only change where the theme drives them:** cards, chips, buttons, inputs, nav and list
  tiles. Widgets that use `Radii.*` or `Spacing.*` constants from `app/lib` directly keep today's values in
  every direction. Examples: the phone's project avatars, the chat bubbles and code blocks, the session tabs.
  That is why the phone boards differ less than the signature boards: L1 has to route those constants
  through the theme first.
- **The Live Update card is an approximation.** System UI draws the shade, the card shape and the type; the app
  only supplies the accent, the segment colours, the text and the actions. On a real Android 16 device it
  will look different. Also, whether `flutter_local_notifications` supports `ProgressStyle` is still
  unchecked (proposal 84, Case against).
- **Desktop Workspace and Inbox are drawn in the shell's default layout.** Tapping a project now opens the
  project page over the shell, so the boards show the restored tabs and the Inbox rail page instead.
