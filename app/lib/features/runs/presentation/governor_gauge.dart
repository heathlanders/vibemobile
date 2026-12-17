import 'package:flutter/material.dart';

import '../../../core/spacing.dart';
import '../../system/domain/system_snapshot.dart';
import '../domain/governor.dart';

/// The headroom gauge (proposal 78, O1) from GET /governor: memory, swap, the daemon's
/// cgroup, heavy slots and the plan's 5-hour and weekly usage as bars (the look of the System page), and
/// whether the box has headroom or why not. A reading the box can't give is left out.
class GovernorGauge extends StatelessWidget {
  const GovernorGauge({super.key, required this.governor});
  final Governor governor;

  @override
  Widget build(BuildContext context) {
    final g = governor;
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final plan = g.plan;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(Spacing.md),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            Icon(g.headroomOk ? Icons.check_circle_outline : Icons.warning_amber_rounded, size: 18, color: g.headroomOk ? scheme.primary : scheme.error),
            const SizedBox(width: Spacing.sm),
            Expanded(
              child: Text(
                g.headroomOk ? 'Headroom ok' : 'No headroom: ${g.reasons.join('; ')}',
                style: theme.textTheme.titleSmall?.copyWith(color: g.headroomOk ? null : scheme.error),
              ),
            ),
          ]),
          if (g.memTotal > 0)
            _Bar(
              label: 'Memory available',
              frac: g.memUsedFrac,
              value: '${bytesLabel(g.memAvailable.round())} of ${bytesLabel(g.memTotal.round())}',
              over: g.memUsedFrac > 0.9,
            ),
          if (g.swapUsedPct != null) _Bar(label: 'Swap', frac: g.swapUsedPct! / 100, value: '${g.swapUsedPct!.toStringAsFixed(0)}%', over: g.swapUsedPct! > 50),
          if (g.cgroupPct != null) _Bar(label: 'Daemon memory', frac: g.cgroupPct! / 100, value: '${g.cgroupPct!.toStringAsFixed(0)}% of its limit', over: g.cgroupPct! >= 90),
          if (g.heavyTotal > 0)
            _Bar(
              label: 'Heavy slots',
              frac: g.heavyUsed / g.heavyTotal,
              value: '${g.heavyUsed}/${g.heavyTotal}${g.heavyWaiting > 0 ? ' · ${g.heavyWaiting} waiting' : ''}',
            ),
          if (plan?.fiveHourPct != null)
            _Bar(
              label: '5-hour plan window',
              frac: plan!.fiveHourPct! / 100,
              value: _planValue(plan.fiveHourPct!, plan.fiveHourResetsAt),
              over: plan.fiveHourPct! >= plan.maxPct,
            ),
          if (plan?.weeklyPct != null)
            _Bar(
              label: 'Weekly plan window',
              frac: plan!.weeklyPct! / 100,
              value: _planValue(plan.weeklyPct!, plan.weeklyResetsAt),
              over: plan.weeklyPct! >= plan.maxPct,
            ),
        ]),
      ),
    );
  }
}

String _planValue(double pct, DateTime? resets) {
  final at = resets == null ? '' : ' · resets ${resets.hour.toString().padLeft(2, '0')}:${resets.minute.toString().padLeft(2, '0')}';
  return '${pct.toStringAsFixed(0)}%$at';
}

class _Bar extends StatelessWidget {
  const _Bar({required this.label, required this.frac, required this.value, this.over = false});
  final String label;
  final double frac;
  final String value;
  final bool over;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    return Padding(
      padding: const EdgeInsets.only(top: Spacing.sm),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Expanded(child: Text(label, overflow: TextOverflow.ellipsis, style: theme.textTheme.bodyMedium)),
          const SizedBox(width: Spacing.sm),
          Expanded(flex: 2, child: Text(value, textAlign: TextAlign.right, overflow: TextOverflow.ellipsis, style: theme.textTheme.bodySmall)),
        ]),
        const SizedBox(height: Spacing.xs),
        ClipRRect(
          borderRadius: BorderRadius.circular(4),
          child: LinearProgressIndicator(
            value: frac.clamp(0.0, 1.0),
            minHeight: 8,
            backgroundColor: scheme.surfaceContainerHighest,
            color: over ? scheme.error : scheme.primary,
          ),
        ),
      ]),
    );
  }
}
