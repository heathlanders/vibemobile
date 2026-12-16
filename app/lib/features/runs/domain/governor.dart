// GET /governor (proposal 78, O1): the box's headroom, heavy slots and spend. Tolerant:
// every reading the box cannot give is null (no cgroup, no PSI), `spend.day` is null when
// no day cap applies.

double? _n(Object? v) => v is num ? v.toDouble() : null;
Map<String, dynamic> _m(Object? v) => v is Map ? v.cast<String, dynamic>() : const {};

class DaySpend {
  const DaySpend({required this.spentUsd, required this.capUsd, required this.paused});
  final double spentUsd;
  final double capUsd;
  final bool paused;

  /// Spent at or above 80% of the cap.
  bool get nearCap => capUsd > 0 && spentUsd / capUsd >= 0.8;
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
    this.day,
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
  final DaySpend? day;
  final List<PausedTask> pausedTasks;

  factory Governor.fromJson(Map<String, dynamic> j) {
    final r = _m(j['readings']);
    final h = _m(j['headroom']);
    final heavy = _m(j['heavy']);
    final spend = _m(j['spend']);
    final day = spend['day'];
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
      day: day is Map ? DaySpend(spentUsd: _n(day['spentUsd']) ?? 0, capUsd: _n(day['capUsd']) ?? 0, paused: day['paused'] == true) : null,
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
