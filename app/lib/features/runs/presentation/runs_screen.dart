import 'dart:async';

import 'package:flutter/material.dart';

import '../../../core/providers.dart';
import '../../../core/spacing.dart';
import '../../../core/theme.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../sessions/data/session_api.dart';
import '../../sessions/domain/session.dart';
import '../../tasks/data/task_api.dart';
import '../../tasks/domain/merge_item.dart';
import '../../tasks/presentation/merge_approval_screen.dart';
import '../data/runs_api.dart';
import '../domain/governor.dart';
import '../domain/run.dart';
import 'budget_dialog.dart';
import 'governor_gauge.dart';
import 'run_detail_screen.dart';
import 'run_widgets.dart';

/// Runs view (proposal 78, O4): the governor's headroom gauge, four lanes over the steps of
/// running, failed and done runs, and the run list. The daemon pushes nothing for runs, so it
/// polls every [refresh] while it is the visible route, and on pull-to-refresh.
class RunsScreen extends StatefulWidget {
  const RunsScreen({super.key, required this.creds, this.api, this.tasks, this.sessions});
  final Creds creds;

  /// Test seams; default to the paired daemon.
  final RunsApi? api;
  final TaskApi? tasks;
  final SessionApi? sessions;

  static const refresh = Duration(seconds: 5);

  /// Width from which the lanes sit side by side.
  static const wideFrom = 760.0;

  @override
  State<RunsScreen> createState() => _RunsScreenState();
}

class _RunsScreenState extends State<RunsScreen> {
  late final RunsApi _api = widget.api ?? RunsApi(dioFor(widget.creds));
  late final TaskApi _tasks = widget.tasks ?? TaskApi(dioFor(widget.creds));
  late final SessionApi _sessions = widget.sessions ?? SessionApi(dioFor(widget.creds));

  List<Project>? _projects;
  String? _project; // null = all projects
  Governor? _gov;
  List<RunSummary>? _runs;
  List<LaneStep> _lanes = const [];
  Object? _error;
  bool _loading = false;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _load();
    _timer = Timer.periodic(RunsScreen.refresh, (_) {
      // A screen pushed on top (run detail) polls for itself.
      if (mounted && (ModalRoute.of(context)?.isCurrent ?? true)) _load();
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    if (_loading) return;
    _loading = true;
    try {
      _projects ??= await _sessions.projects().catchError((_) => <Project>[]);
      final gov = await _api.governor().then<Governor?>((g) => g).catchError((_) => _gov);
      final runs = await _api.list(projectId: _project);
      final active = runs.where((r) => laneRunStates.contains(r.state)).take(30).toList();
      final details = await Future.wait(active.map((r) => _api.get(r.id)));
      final queue = <MergeItem>[
        for (final items in await Future.wait({for (final r in active) r.projectId}.map((p) => _tasks.listQueue(p).catchError((_) => <MergeItem>[])))) ...items,
      ];
      final lanes = assignLanes(details, pausedTaskIds: gov?.pausedTaskIds ?? const {}, queue: queue);
      if (!mounted) return;
      setState(() {
        _gov = gov;
        _runs = runs;
        _lanes = lanes;
        _error = null;
      });
    } catch (e) {
      if (mounted) setState(() => _error = e);
    } finally {
      _loading = false;
    }
  }

  void _pick(String? id) {
    setState(() {
      _project = id;
      _runs = null;
      _lanes = const [];
    });
    _load();
  }

  String _projectName(String id) => _projects?.where((p) => p.id == id).firstOrNull?.label ?? id;

  Future<void> _openRun(RunSummary run) async {
    await Navigator.of(context).push(sharedAxisRoute(RunDetailScreen(creds: widget.creds, runId: run.id, api: widget.api, sessions: widget.sessions)));
    if (mounted) _load();
  }

  Future<void> _raiseTask(LaneStep s) async {
    final cap = _gov?.pausedTask(s.step.taskId)?.capUsd;
    if (cap != null && await showRaiseBudget(context, _api, taskId: s.step.taskId, currentCap: cap)) _load();
  }

  Future<void> _tap(LaneStep s) async {
    final item = s.mergeItem;
    if (s.lane == Lane.readyToMerge && item != null) {
      final acted = await showMergeApproval(context, _tasks, item, taskTitle: s.step.title);
      if (acted == true && mounted) _load();
    } else {
      await _openRun(s.run);
    }
  }

  @override
  Widget build(BuildContext context) {
    final runs = _runs;
    return Scaffold(
      appBar: AppBar(title: const Text('Runs'), actions: [
        IconButton(tooltip: 'Refresh', icon: const Icon(Icons.refresh), onPressed: _load),
      ]),
      body: runs == null
          ? (_error != null ? ErrorBody(message: errorText(_error!)) : const SkeletonList(rows: 5))
          : RefreshIndicator(
              onRefresh: _load,
              child: LayoutBuilder(builder: (context, c) {
                final wide = c.maxWidth >= RunsScreen.wideFrom;
                return ListView(padding: const EdgeInsets.all(Spacing.lg), children: [
                  if (_error != null)
                    Padding(
                      padding: const EdgeInsets.only(bottom: Spacing.md),
                      child: Text('Showing the last good reading — refresh failed.', style: Theme.of(context).textTheme.labelSmall),
                    ),
                  if (_gov != null) GovernorGauge(governor: _gov!),
                  const SizedBox(height: Spacing.md),
                  _picker(),
                  const SizedBox(height: Spacing.md),
                  if (wide)
                    Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      for (final l in Lane.values) Expanded(child: Padding(padding: const EdgeInsets.only(right: Spacing.sm), child: _lane(l, showEmpty: true))),
                    ])
                  else
                    for (final l in Lane.values) _lane(l, showEmpty: false),
                  const SizedBox(height: Spacing.lg),
                  Text('Runs', style: Theme.of(context).textTheme.titleMedium),
                  const SizedBox(height: Spacing.sm),
                  if (runs.isEmpty) const Padding(padding: EdgeInsets.all(Spacing.md), child: Text('No runs yet. An orchestrator session starts one.')),
                  for (final r in runs)
                    Card(
                      child: ListTile(
                        title: Text(r.title, maxLines: 1, overflow: TextOverflow.ellipsis),
                        subtitle: Text('${_projectName(r.projectId)} · ${r.countsLabel}'),
                        trailing: StateChip(r.state),
                        onTap: () => _openRun(r),
                      ),
                    ),
                ]);
              }),
            ),
    );
  }

  Widget _picker() => Row(children: [
        const Text('Project'),
        const SizedBox(width: Spacing.md),
        Expanded(
          child: DropdownButton<String?>(
            isExpanded: true,
            value: _project,
            items: [
              const DropdownMenuItem<String?>(value: null, child: Text('All projects')),
              for (final p in _projects ?? const <Project>[]) DropdownMenuItem<String?>(value: p.id, child: Text(p.label, overflow: TextOverflow.ellipsis)),
            ],
            onChanged: _pick,
          ),
        ),
      ]);

  Widget _lane(Lane lane, {required bool showEmpty}) {
    final items = _lanes.where((s) => s.lane == lane).toList();
    if (items.isEmpty && !showEmpty) return const SizedBox.shrink();
    final theme = Theme.of(context);
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Padding(
        padding: const EdgeInsets.symmetric(vertical: Spacing.sm),
        child: Text('${lane.label} · ${items.length}', style: theme.textTheme.titleSmall),
      ),
      if (items.isEmpty) Text('Nothing here', style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.outline)),
      for (final s in items) _LaneCard(key: ValueKey('lane-${s.step.taskId}'), item: s, projectName: _projectName(s.run.projectId), onTap: () => _tap(s), onRaise: s.budgetPaused ? () => _raiseTask(s) : null),
    ]);
  }
}

class _LaneCard extends StatelessWidget {
  const _LaneCard({super.key, required this.item, required this.projectName, required this.onTap, this.onRaise});
  final LaneStep item;
  final String projectName;
  final VoidCallback onTap;
  final VoidCallback? onRaise;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final s = item.step;
    final reason = s.verification?.reason;
    final cost = usdLabel(s.costUsd);
    return Card(
      child: InkWell(
        borderRadius: BorderRadius.circular(AppTokens.of(context).radiusMd),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.all(Spacing.md),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(s.title, style: theme.textTheme.titleSmall),
            const SizedBox(height: Spacing.xs),
            Text('${item.run.title} · $projectName', style: theme.textTheme.bodySmall, maxLines: 2, overflow: TextOverflow.ellipsis),
            const SizedBox(height: Spacing.sm),
            Wrap(spacing: Spacing.sm, runSpacing: Spacing.xs, crossAxisAlignment: WrapCrossAlignment.center, children: [
              // One pill: a budget pause needs the owner, so it takes the pill and the step
              // state drops to plain text (proposal 84 L4).
              if (item.budgetPaused) const StateChip('budget paused') else StateChip(s.state),
              if (item.budgetPaused) Text(s.state, style: theme.textTheme.labelSmall),
              if (cost.isNotEmpty) Text(cost, style: theme.textTheme.labelSmall),
            ]),
            if (reason != null && reason.isNotEmpty) ...[
              const SizedBox(height: Spacing.sm),
              Text(reason, style: theme.textTheme.bodySmall, maxLines: 3, overflow: TextOverflow.ellipsis),
            ],
            if (onRaise != null) Align(alignment: Alignment.centerRight, child: TextButton(onPressed: onRaise, child: const Text('Raise budget'))),
          ]),
        ),
      ),
    );
  }
}
