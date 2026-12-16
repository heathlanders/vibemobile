import '../../tasks/domain/merge_item.dart';

/// Orchestration runs (proposal 78, O2/O3): GET /runs and GET /runs/:id. Every parser is
/// tolerant: a missing or oddly typed field falls back to a default, an unknown state
/// word is kept as text, so a newer daemon never crashes the screen.

const stepStates = ['waiting', 'running', 'verifying', 'completed', 'failed', 'incomplete', 'skipped', 'cancelled'];

String _s(Object? v, [String d = '']) => v is String ? v : d;
double _d(Object? v) => v is num ? v.toDouble() : 0;
List<String> _strs(Object? v) => v is List ? v.whereType<String>().toList() : const [];
Map<String, dynamic> _m(Object? v) => v is Map ? v.cast<String, dynamic>() : const {};

/// A run from the list: `steps` holds the per-state counts plus `total`.
class RunSummary {
  const RunSummary({
    required this.id,
    required this.projectId,
    required this.title,
    required this.state,
    this.orchestratorSessionId = '',
    this.createdAt,
    this.updatedAt,
    this.stepCounts = const {},
  });

  final String id;
  final String projectId;
  final String title;

  /// `running | done | failed | cancelled` (kept as text if the daemon adds more).
  final String state;
  final String orchestratorSessionId;
  final String? createdAt;
  final String? updatedAt;
  final Map<String, int> stepCounts;

  factory RunSummary.fromJson(Map<String, dynamic> j) {
    final counts = <String, int>{};
    for (final e in _m(j['steps']).entries) {
      if (e.value is num) counts[e.key] = (e.value as num).toInt();
    }
    return RunSummary(
      id: _s(j['id']),
      projectId: _s(j['project_id']),
      title: _s(j['title'], 'Run'),
      state: _s(j['state'], 'running'),
      orchestratorSessionId: _s(j['orchestrator_session_id']),
      createdAt: j['created_at'] as String?,
      updatedAt: j['updated_at'] as String?,
      stepCounts: counts,
    );
  }

  int get total => stepCounts['total'] ?? 0;

  /// "3 steps · 1 running · 2 completed".
  String get countsLabel {
    final parts = [for (final s in stepStates) if ((stepCounts[s] ?? 0) > 0) '${stepCounts[s]} $s'];
    return ['$total step${total == 1 ? '' : 's'}', ...parts].join(' · ');
  }
}

class Finding {
  const Finding({this.source = '', this.severity = '', this.file = '', this.line, this.claim = '', this.evidence = '', this.judgement = '', this.reason = ''});
  final String source;
  final String severity;
  final String file;
  final int? line;
  final String claim;
  final String evidence;

  /// `confirmed | needs_validation | rejected`.
  final String judgement;
  final String reason;

  bool get rejected => judgement == 'rejected';

  factory Finding.fromJson(Map<String, dynamic> j) => Finding(
        source: _s(j['source']),
        severity: _s(j['severity']),
        file: _s(j['file']),
        line: (j['line'] as num?)?.toInt(),
        claim: _s(j['claim']),
        evidence: _s(j['evidence']),
        judgement: _s(j['judgement']),
        reason: _s(j['reason']),
      );
}

/// The latest verification cycle of a step; null on the step when it was never verified.
class Verification {
  const Verification({this.cycle = 0, this.decision = '', this.reason, this.tests, this.reviewers = const [], this.findings = const [], this.costUsd});
  final int cycle;

  /// `pass | retry | failed | incomplete | moved | verifying`.
  final String decision;
  final String? reason;

  /// `pass | fail | timeout | none`, null before the test run.
  final String? tests;
  final List<String> reviewers;
  final List<Finding> findings;
  final double? costUsd;

  static Verification? tryParse(Object? raw) {
    if (raw is! Map) return null;
    final j = raw.cast<String, dynamic>();
    return Verification(
      cycle: (j['cycle'] as num?)?.toInt() ?? 0,
      decision: _s(j['decision']),
      reason: j['reason'] as String?,
      tests: j['tests'] as String?,
      reviewers: [for (final r in (j['reviewers'] as List? ?? const [])) if (r is Map && r['reviewer'] is String) '${r['reviewer']}'],
      findings: [for (final f in (j['findings'] as List? ?? const [])) if (f is Map) Finding.fromJson(f.cast<String, dynamic>())],
      costUsd: (j['cost_usd'] as num?)?.toDouble(),
    );
  }
}

class RunStep {
  const RunStep({
    required this.taskId,
    required this.key,
    required this.title,
    required this.state,
    this.taskState = '',
    this.sessionId,
    this.costUsd = 0,
    this.deps = const [],
    this.scope = const [],
    this.verification,
  });

  final String taskId;
  final String key;
  final String title;
  final String state;
  final String taskState;
  final String? sessionId;
  final double costUsd;

  /// Step keys this step waits for.
  final List<String> deps;
  final List<String> scope;
  final Verification? verification;

  factory RunStep.fromJson(Map<String, dynamic> j) => RunStep(
        taskId: _s(j['task_id']),
        key: _s(j['key']),
        title: _s(j['title'], _s(j['key'], 'Step')),
        state: _s(j['state'], 'waiting'),
        taskState: _s(j['task_state']),
        sessionId: j['session_id'] as String?,
        costUsd: _d(j['cost_usd']),
        deps: _strs(j['deps']),
        scope: _strs(j['scope']),
        verification: Verification.tryParse(j['verification']),
      );
}

class RunEvent {
  const RunEvent({required this.id, required this.ts, required this.kind, this.taskId, this.data = const {}});
  final int id;
  final String ts;
  final String kind;
  final String? taskId;
  final Map<String, dynamic> data;

  factory RunEvent.fromJson(Map<String, dynamic> j) => RunEvent(
        id: (j['id'] as num?)?.toInt() ?? 0,
        ts: _s(j['ts']),
        kind: _s(j['kind']),
        taskId: j['task_id'] as String?,
        data: _m(j['data']),
      );
}

class RunDetail {
  const RunDetail({required this.run, this.steps = const [], this.events = const []});
  final RunSummary run;
  final List<RunStep> steps;
  final List<RunEvent> events;

  factory RunDetail.fromJson(Map<String, dynamic> j) => RunDetail(
        run: RunSummary.fromJson({...j, 'steps': null}),
        steps: [for (final s in (j['steps'] as List? ?? const [])) if (s is Map) RunStep.fromJson(s.cast<String, dynamic>())],
        events: [for (final e in (j['events'] as List? ?? const [])) if (e is Map) RunEvent.fromJson(e.cast<String, dynamic>())],
      );

  double get totalCost => steps.fold(0, (a, s) => a + s.costUsd);
}

/// Steps in dependency order (a step after every step it depends on), each with its depth
/// (longest dependency chain above it). Unknown dep keys are ignored; a cycle (the daemon
/// refuses them) is cut instead of looping.
List<(RunStep, int)> stepsInOrder(List<RunStep> steps) {
  final byKey = {for (final s in steps) s.key: s};
  final depth = <String, int>{};
  int depthOf(RunStep s, Set<String> seen) {
    final known = depth[s.key];
    if (known != null) return known;
    if (!seen.add(s.key)) return 0;
    var d = 0;
    for (final k in s.deps) {
      final p = byKey[k];
      if (p == null) continue;
      final pd = depthOf(p, seen) + 1;
      if (pd > d) d = pd;
    }
    seen.remove(s.key);
    return depth[s.key] = d;
  }

  final idx = {for (var i = 0; i < steps.length; i++) steps[i].key: i};
  final out = [for (final s in steps) (s, depthOf(s, <String>{}))];
  // Depth order puts every step after its dependencies; the daemon's order breaks ties.
  out.sort((a, b) => a.$2 != b.$2 ? a.$2.compareTo(b.$2) : idx[a.$1.key]!.compareTo(idx[b.$1.key]!));
  return out;
}

/// Run states whose steps can sit on a lane.
const laneRunStates = {'running', 'failed', 'done'};

/// The board lanes of the Runs view.
enum Lane {
  working('Working'),
  review('In review'),
  needsYou('Needs you'),
  readyToMerge('Ready to merge');

  const Lane(this.label);
  final String label;
}

/// A step shown on a lane with the run it belongs to.
class LaneStep {
  const LaneStep(this.run, this.step, this.lane, {this.mergeItem, this.budgetPaused = false});
  final RunSummary run;
  final RunStep step;
  final Lane lane;

  /// The `awaiting_approval` queue item of a Ready-to-merge step.
  final MergeItem? mergeItem;

  /// The step's task hit its spend cap (GET /governor `spend.pausedTasks`).
  final bool budgetPaused;
}

/// Lane of one step, or null when it is on none (done and merged, skipped, cancelled, a
/// finished step with no approval waiting).
///
/// - Working: waiting | running; In review: verifying
/// - Needs you: failed | incomplete, or any live step whose task is budget-paused
/// - Ready to merge: completed with an `awaiting_approval` merge-queue item
Lane? laneOf(RunStep s, {required bool paused, MergeItem? mergeItem}) {
  if (s.state == 'failed' || s.state == 'incomplete') return Lane.needsYou;
  if (paused && (s.state == 'waiting' || s.state == 'running' || s.state == 'verifying')) return Lane.needsYou;
  return switch (s.state) {
    'waiting' || 'running' => Lane.working,
    'verifying' => Lane.review,
    'completed' => mergeItem != null && mergeItem.state == 'awaiting_approval' ? Lane.readyToMerge : null,
    _ => null,
  };
}

/// Lane assignment for the steps of [runs]: running runs, failed runs (their
/// failed/incomplete steps land in Needs you) and done runs (the daemon marks a run done
/// when every step is completed, before the merges are approved). [pausedTaskIds] comes from the governor,
/// [queue] from the projects' merge queues.
List<LaneStep> assignLanes(List<RunDetail> runs, {required Set<String> pausedTaskIds, required List<MergeItem> queue}) {
  final out = <LaneStep>[];
  for (final d in runs) {
    if (!laneRunStates.contains(d.run.state)) continue;
    for (final s in d.steps) {
      final item = queue.where((m) => m.taskId == s.taskId && m.state == 'awaiting_approval').firstOrNull;
      final paused = pausedTaskIds.contains(s.taskId);
      final lane = laneOf(s, paused: paused, mergeItem: item);
      if (lane != null) out.add(LaneStep(d.run, s, lane, mergeItem: item, budgetPaused: paused));
    }
  }
  return out;
}

/// "$0.042" / "$1.20"; '' when nothing was spent.
String usdLabel(double v) => v <= 0 ? '' : '\$${v < 1 ? v.toStringAsFixed(3) : v.toStringAsFixed(2)}';
