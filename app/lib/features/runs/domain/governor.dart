// GET /governor (proposal 78, O1): the box's headroom, heavy slots and spend. Tolerant:
// every reading the box cannot give is null (no cgroup, no PSI, no plan meter). The dollar
// day budget is gone: `plan` carries the Max plan's 5-hour and weekly percent instead.

double? _n(Object? v) => v is num ? v.toDouble() : null;
Map<String, dynamic> _m(Object? v) => v is Map ? v.cast<String, dynamic>() : const {};

class PlanLimits {
  const PlanLimits({this.fiveHourPct, this.fiveHourResetsAt, this.weeklyPct, this.weeklyResetsAt, this.maxPct = 90, this.paused = false});
  final double? fiveHourPct;
  final DateTime? fiveHourResetsAt;
  final double? weeklyPct;
  final DateTime? weeklyResetsAt;

  /// Automatic starts wait while either window is at or above this.
  final double maxPct;
  final bool paused;
}

class PausedTask {
  const PausedTask({required this.taskId, required this.spentUsd, required this.capUsd});
  final String taskId;
  final double spentUsd;
  final double capUsd;
}

class Governor {
  const Governor({
    this.enabled = true,
    this.memTotal = 0,
    this.memAvailable = 0,
    this.swapUsedPct,
    this.cgroupPct,
    this.headroomOk = true,
    this.reasons = const [],
    this.heavyUsed = 0,
    this.heavyTotal = 0,
    this.heavyWaiting = 0,
    this.plan,
    this.pausedTasks = const [],
  });

  final bool enabled;
  final double memTotal;
  final double memAvailable;
  final double? swapUsedPct;
  final double? cgroupPct;
  final bool headroomOk;
  final List<String> reasons;
  final int heavyUsed;
  final int heavyTotal;
  final int heavyWaiting;
  final PlanLimits? plan;
  final List<PausedTask> pausedTasks;

  factory Governor.fromJson(Map<String, dynamic> j) {
    final r = _m(j['readings']);
    final h = _m(j['headroom']);
    final heavy = _m(j['heavy']);
    final spend = _m(j['spend']);
    final plan = j['plan'];
    return Governor(
      enabled: j['enabled'] != false,
      memTotal: _n(r['memTotal']) ?? 0,
      memAvailable: _n(r['memAvailable']) ?? 0,
      swapUsedPct: _n(r['swapUsedPct']),
      cgroupPct: _n(r['cgroupPct']),
      headroomOk: h['ok'] != false,
      reasons: [for (final x in (h['reasons'] as List? ?? const [])) '$x'],
      heavyUsed: _n(heavy['used'])?.toInt() ?? 0,
      heavyTotal: _n(heavy['total'])?.toInt() ?? 0,
      heavyWaiting: _n(heavy['waiting'])?.toInt() ?? 0,
      plan: plan is Map
          ? PlanLimits(
              fiveHourPct: _n(plan['fiveHourPct']),
              fiveHourResetsAt: DateTime.tryParse('${plan['fiveHourResetsAt']}')?.toLocal(),
              weeklyPct: _n(plan['weeklyPct']),
              weeklyResetsAt: DateTime.tryParse('${plan['weeklyResetsAt']}')?.toLocal(),
              maxPct: _n(plan['maxPct']) ?? 90,
              paused: plan['paused'] == true,
            )
          : null,
      pausedTasks: [
        for (final p in (spend['pausedTasks'] as List? ?? const []))
          if (p is Map && p['taskId'] is String) PausedTask(taskId: p['taskId'] as String, spentUsd: _n(p['spentUsd']) ?? 0, capUsd: _n(p['capUsd']) ?? 0),
      ],
    );
  }

  double get memUsedFrac => memTotal <= 0 ? 0 : ((memTotal - memAvailable) / memTotal).clamp(0.0, 1.0);

  PausedTask? pausedTask(String taskId) => pausedTasks.where((p) => p.taskId == taskId).firstOrNull;
  Set<String> get pausedTaskIds => {for (final p in pausedTasks) p.taskId};
}
