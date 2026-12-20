// Proposal 84 L5 mocks for the L0 boards: the status strip (L5a) and the
// Android Live Update notification (L5b). Drawn from LabTokens only; fake data.
import 'package:flutter/material.dart';

import 'directions.dart';

enum RunState { running, needsYou, done, failed }

class StripRun {
  const StripRun(this.name, this.state, this.step, this.steps);
  final String name;
  final RunState state;
  final int step, steps;
}

const stripRuns = [
  StripRun('Slow requests', RunState.needsYou, 2, 4),
  StripRun('Add token refresh', RunState.running, 3, 5),
  StripRun('Fix broken links', RunState.running, 1, 3),
  StripRun('Docs build', RunState.done, 4, 4),
];

Color stateColor(LabTokens t, RunState s) => switch (s) {
      RunState.running => t.running,
      RunState.needsYou => t.needsYou,
      RunState.done => t.done,
      RunState.failed => t.failed,
    };

/// L5a: one thin live band across the top, one segment per running agent.
/// Phone: segments + a one-line summary. Desktop: each segment carries its name.
class StatusStrip extends StatelessWidget {
  const StatusStrip({super.key, required this.desktop, this.runs = stripRuns});
  final bool desktop;
  final List<StripRun> runs;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final t = theme.extension<LabTokens>()!;
    final s = theme.colorScheme;
    final waiting = runs.where((r) => r.state == RunState.needsYou);
    final needs = waiting.length;
    final running = runs.where((r) => r.state == RunState.running).length;
    final summary = '$running running · $needs needs you';
    return Semantics(
      label: 'Agents: $summary',
      button: true,
      child: Container(
        color: t.stripBg,
        padding: EdgeInsets.symmetric(horizontal: 12, vertical: desktop ? 3 : 6),
        // 48 dp tall on the phone (one tap target), 28 on desktop (mouse).
        height: desktop ? 28 : 48,
        child: desktop ? _desktop(t, s) : _phone(t, s, summary, waiting.firstOrNull),
      ),
    );
  }

  Widget _segment(LabTokens t, StripRun r, {required double height}) {
    final c = stateColor(t, r.state);
    return Container(
      height: height,
      decoration: BoxDecoration(color: c.withValues(alpha: .25), borderRadius: BorderRadius.circular(t.radiusSm)),
      alignment: Alignment.centerLeft,
      child: FractionallySizedBox(
        widthFactor: r.step / r.steps,
        heightFactor: 1,
        child: DecoratedBox(decoration: BoxDecoration(color: c, borderRadius: BorderRadius.circular(t.radiusSm))),
      ),
    );
  }

  Widget _phone(LabTokens t, ColorScheme s, String summary, StripRun? first) => Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Row(children: [
            for (final (i, r) in runs.indexed) ...[
              if (i > 0) const SizedBox(width: 3),
              Expanded(child: _segment(t, r, height: 4)),
            ],
          ]),
          const SizedBox(height: 6),
          Row(children: [
            if (first != null) ...[
              Container(width: 6, height: 6, decoration: BoxDecoration(color: t.needsYou, shape: BoxShape.circle)),
              const SizedBox(width: 6),
              Text('${first.name} needs you', style: t.text.label.copyWith(color: s.onSurface, fontWeight: FontWeight.w600)),
            ],
            const Spacer(),
            Text(summary, style: t.text.label.copyWith(color: s.onSurfaceVariant)),
          ]),
        ],
      );

  Widget _desktop(LabTokens t, ColorScheme s) => Row(children: [
        for (final (i, r) in runs.indexed) ...[
          if (i > 0) const SizedBox(width: 6),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Expanded(
                child: Row(children: [
                  Container(width: 6, height: 6, decoration: BoxDecoration(color: stateColor(t, r.state), shape: BoxShape.circle)),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      '${r.name}  ${r.step}/${r.steps}',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: t.text.label.copyWith(color: s.onSurface),
                    ),
                  ),
                ]),
              ),
              _segment(t, r, height: 3),
            ]),
          ),
        ],
      ]);
}

/// Puts the strip above any screen, the way the real shell would host it.
Widget withStrip(Widget child, {required bool desktop}) => Builder(
      builder: (context) => Material(
        color: Theme.of(context).colorScheme.surface,
        child: Column(children: [StatusStrip(desktop: desktop), Expanded(child: child)]),
      ),
    );

/// L5b: what a run's Live Update (Android 16 ProgressStyle) notification would
/// show. The shade, card shape and type are drawn by System UI, not by us; only
/// the accent, segment colours, text and actions are ours. Approximated here.
class LiveUpdateMock extends StatelessWidget {
  const LiveUpdateMock({super.key, required this.run});
  final StripRun run;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context).extension<LabTokens>()!;
    final s = Theme.of(context).colorScheme;
    // System UI look: fixed Roboto, its own surface; our colours inside.
    const sys = TextStyle(fontFamily: 'Roboto', color: Color(0xFFE6E1E5));
    const sysDim = TextStyle(fontFamily: 'Roboto', color: Color(0xFFCAC4D0));
    final c = stateColor(t, run.state);
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
      // Status bar with the promoted chip.
      Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
        child: Row(children: [
          const Text('9:41', style: sys),
          const SizedBox(width: 8),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
            decoration: BoxDecoration(color: c, borderRadius: BorderRadius.circular(12)),
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              Icon(Icons.terminal, size: 12, color: s.onPrimary),
              const SizedBox(width: 4),
              Text('${run.step}/${run.steps}', style: sys.copyWith(fontSize: 11, color: s.onPrimary, fontWeight: FontWeight.w600)),
            ]),
          ),
          const Spacer(),
          const Icon(Icons.wifi, size: 14, color: Color(0xFFE6E1E5)),
          const SizedBox(width: 4),
          const Icon(Icons.battery_5_bar, size: 14, color: Color(0xFFE6E1E5)),
        ]),
      ),
      const SizedBox(height: 8),
      Container(
        margin: const EdgeInsets.symmetric(horizontal: 12),
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(color: const Color(0xFF2B2930), borderRadius: BorderRadius.circular(24)),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            CircleAvatar(radius: 10, backgroundColor: s.primary, child: Icon(Icons.terminal, size: 12, color: s.onPrimary)),
            const SizedBox(width: 8),
            Text('VibeMobile · demo-app · now', style: sysDim.copyWith(fontSize: 12)),
          ]),
          const SizedBox(height: 10),
          Text(run.name, style: sys.copyWith(fontSize: 16, fontWeight: FontWeight.w500)),
          const SizedBox(height: 2),
          Text('Step ${run.step} of ${run.steps} · running tests', style: sysDim.copyWith(fontSize: 14)),
          const SizedBox(height: 12),
          Row(children: [
            for (var i = 0; i < run.steps; i++) ...[
              if (i > 0) const SizedBox(width: 4),
              Expanded(
                child: Container(
                  height: 6,
                  decoration: BoxDecoration(
                    color: i < run.step ? c : c.withValues(alpha: .25),
                    borderRadius: BorderRadius.circular(3),
                  ),
                ),
              ),
            ],
          ]),
          const SizedBox(height: 12),
          Row(children: [
            Text('Open', style: sys.copyWith(fontSize: 14, fontWeight: FontWeight.w500, color: s.primary)),
            const SizedBox(width: 24),
            Text('Stop', style: sys.copyWith(fontSize: 14, fontWeight: FontWeight.w500, color: s.primary)),
          ]),
        ]),
      ),
    ]);
  }
}

/// The signature board: strip on phone and desktop, then the notification.
class SignatureBoard extends StatelessWidget {
  const SignatureBoard({super.key, required this.title});
  final String title;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context).extension<LabTokens>()!;
    final s = Theme.of(context).colorScheme;
    Widget caption(String text) => Padding(
          padding: const EdgeInsets.fromLTRB(16, 20, 16, 8),
          child: Text(text, style: t.text.heading.copyWith(color: s.onSurfaceVariant)),
        );
    return Scaffold(
      body: ListView(children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 0),
          child: Text(title, style: t.text.title.copyWith(color: s.onSurface)),
        ),
        caption('Status strip · phone'),
        const StatusStrip(desktop: false),
        caption('Status strip · desktop (Windows)'),
        const StatusStrip(desktop: true),
        caption('Live Update notification · Android 16'),
        ColoredBox(color: const Color(0xFF1C1B1F), child: LiveUpdateMock(run: stripRuns[1])),
        caption('Type scale'),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            for (final (name, style) in [
              ('Title', t.text.title),
              ('Heading', t.text.heading),
              ('Body · Claude read the plan and the login code.', t.text.body),
              ('Label · 5m · demo-app', t.text.label),
              ('Mono · src/auth/login.ts:42', t.text.mono),
            ])
              Padding(padding: const EdgeInsets.only(bottom: 6), child: Text(name, style: style.copyWith(color: s.onSurface))),
          ]),
        ),
        caption('Colour roles'),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: Wrap(spacing: 8, runSpacing: 8, children: [
            for (final (name, c) in [
              ('primary', s.primary),
              ('running', t.running),
              ('needs you', t.needsYou),
              ('done', t.done),
              ('failed', t.failed),
              ('surface', s.surface),
              ('container', s.surfaceContainerHigh),
            ])
              Column(mainAxisSize: MainAxisSize.min, children: [
                Container(
                  width: 40,
                  height: 28,
                  decoration: BoxDecoration(
                    color: c,
                    borderRadius: BorderRadius.circular(t.radiusSm),
                    border: Border.all(color: s.outlineVariant),
                  ),
                ),
                const SizedBox(height: 2),
                Text(name, style: t.text.label.copyWith(color: s.onSurfaceVariant)),
              ]),
          ]),
        ),
        const SizedBox(height: 24),
      ]),
    );
  }
}
