import 'dart:async';

import 'package:flutter/material.dart';

import '../../../core/providers.dart';
import '../../../core/spacing.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../sessions/data/session_api.dart';
import '../data/runs_api.dart';
import '../domain/governor.dart';
import '../domain/run.dart';
import 'budget_dialog.dart';
import 'run_widgets.dart';

/// One run as a tree (proposal 78, O4): steps in dependency order, indented by depth with
/// the steps they wait for named, each with state, cost, verification cycle, test result and
/// the reviewer's reason; findings expand (rejected ones stay, muted); the event log
/// collapses. Polls every 5 s while open.
class RunDetailScreen extends StatefulWidget {
  const RunDetailScreen({super.key, required this.creds, required this.runId, this.api, this.sessions});
  final Creds creds;
  final String runId;

  /// Test seams; default to the paired daemon.
  final RunsApi? api;
  final SessionApi? sessions;

  @override
  State<RunDetailScreen> createState() => _RunDetailScreenState();
}

class _RunDetailScreenState extends State<RunDetailScreen> {
  late final RunsApi _api = widget.api ?? RunsApi(dioFor(widget.creds));
  RunDetail? _detail;
  Governor? _gov;
  Object? _error;
  bool _loading = false;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _load();
    _timer = Timer.periodic(const Duration(seconds: 5), (_) {
      if (mounted) _load();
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
      final gov = await _api.governor().then<Governor?>((g) => g).catchError((_) => _gov);
      final d = await _api.get(widget.runId);
      if (mounted) {
        setState(() {
          _detail = d;
          _gov = gov;
          _error = null;
        });
      }
    } catch (e) {
      if (mounted) setState(() => _error = e);
    } finally {
      _loading = false;
    }
  }

  Future<void> _raise(RunStep s) async {
    final cap = _gov?.pausedTask(s.taskId)?.capUsd;
    if (cap != null && await showRaiseBudget(context, _api, taskId: s.taskId, currentCap: cap)) _load();
  }

  @override
  Widget build(BuildContext context) {
    final d = _detail;
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(d?.run.title ?? 'Run'), actions: [
        IconButton(tooltip: 'Refresh', icon: const Icon(Icons.refresh), onPressed: _load),
      ]),
      body: d == null
          ? (_error != null ? ErrorBody(message: errorText(_error!)) : const SkeletonList(rows: 4))
          : RefreshIndicator(
              onRefresh: _load,
              child: ListView(padding: const EdgeInsets.all(Spacing.lg), children: [
                if (_error != null)
                  Padding(
                    padding: const EdgeInsets.only(bottom: Spacing.md),
                    child: Text('Showing the last good reading — refresh failed.', style: theme.textTheme.labelSmall),
                  ),
                Row(children: [
                  StateChip(d.run.state),
                  const SizedBox(width: Spacing.md),
                  Expanded(child: Text('${d.steps.length} steps · ${usdLabel(d.totalCost).isEmpty ? 'no spend' : usdLabel(d.totalCost)}', style: theme.textTheme.bodyMedium)),
                ]),
                const SizedBox(height: Spacing.md),
                for (final (s, depth) in stepsInOrder(d.steps))
                  Padding(
                    padding: EdgeInsets.only(left: depth * Spacing.lg),
                    child: _StepCard(
                      key: ValueKey('step-${s.key}'),
                      step: s,
                      paused: _gov?.pausedTask(s.taskId) != null,
                      onOpen: s.sessionId == null ? null : () => openRunSession(context, widget.creds, s.sessionId!, api: widget.sessions),
                      onRaise: _gov?.pausedTask(s.taskId) == null ? null : () => _raise(s),
                    ),
                  ),
                const SizedBox(height: Spacing.md),
                _EventLog(events: d.events, titles: {for (final s in d.steps) s.taskId: s.title}),
              ]),
            ),
    );
  }
}

class _StepCard extends StatelessWidget {
  const _StepCard({super.key, required this.step, required this.paused, this.onOpen, this.onRaise});
  final RunStep step;
  final bool paused;
  final VoidCallback? onOpen;
  final VoidCallback? onRaise;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final v = step.verification;
    final cost = usdLabel(step.costUsd);
    final facts = [
      if (step.deps.isNotEmpty) 'after ${step.deps.join(', ')}',
      if (v != null && v.cycle > 0) 'cycle ${v.cycle}',
      if (v?.tests != null) 'tests ${v!.tests}',
      if (v != null && v.decision.isNotEmpty) v.decision,
    ];
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(Spacing.md),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            if (step.deps.isNotEmpty) ...[const Icon(Icons.subdirectory_arrow_right, size: 18), const SizedBox(width: Spacing.xs)],
            Expanded(child: Text(step.title, style: theme.textTheme.titleSmall)),
            StateChip(step.state),
          ]),
          const SizedBox(height: Spacing.xs),
          Text([step.key, if (cost.isNotEmpty) cost, ...facts].join(' · '), style: theme.textTheme.bodySmall),
          if (paused) ...[
            const SizedBox(height: Spacing.xs),
            Text('Budget paused: this task hit its spend cap.', style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.error)),
          ],
          if (v?.reason != null && v!.reason!.isNotEmpty) ...[
            const SizedBox(height: Spacing.sm),
            Text(v.reason!, style: theme.textTheme.bodyMedium),
          ],
          if (v != null && v.findings.isNotEmpty) _Findings(findings: v.findings),
          if (onOpen != null || onRaise != null)
            Align(
              alignment: Alignment.centerRight,
              child: Wrap(spacing: Spacing.sm, children: [
                if (onRaise != null) TextButton(onPressed: onRaise, child: const Text('Raise budget')),
                if (onOpen != null) TextButton(onPressed: onOpen, child: const Text('Open chat')),
              ]),
            ),
        ]),
      ),
    );
  }
}

class _Findings extends StatelessWidget {
  const _Findings({required this.findings});
  final List<Finding> findings;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Theme(
      data: theme.copyWith(dividerColor: Colors.transparent),
      child: ExpansionTile(
        tilePadding: EdgeInsets.zero,
        childrenPadding: EdgeInsets.zero,
        title: Text('Findings (${findings.length})', style: theme.textTheme.labelLarge),
        children: [
          for (final f in findings)
            Opacity(
              opacity: f.rejected ? 0.55 : 1,
              child: Padding(
                padding: const EdgeInsets.only(bottom: Spacing.sm),
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Wrap(spacing: Spacing.sm, crossAxisAlignment: WrapCrossAlignment.center, children: [
                    StateChip(f.judgement.isEmpty ? 'unjudged' : f.judgement),
                    if (f.severity.isNotEmpty) Text(f.severity, style: theme.textTheme.labelSmall),
                    if (f.source.isNotEmpty) Text(f.source, style: theme.textTheme.labelSmall),
                    if (f.file.isNotEmpty) Text(f.line == null ? f.file : '${f.file}:${f.line}', style: theme.textTheme.labelSmall),
                  ]),
                  const SizedBox(height: Spacing.xs),
                  Text(f.claim, style: f.rejected ? theme.textTheme.bodyMedium?.copyWith(decoration: TextDecoration.lineThrough) : theme.textTheme.bodyMedium),
                  if (f.reason.isNotEmpty) Text(f.reason, style: theme.textTheme.bodySmall),
                ]),
              ),
            ),
        ],
      ),
    );
  }
}

class _EventLog extends StatelessWidget {
  const _EventLog({required this.events, required this.titles});
  final List<RunEvent> events;
  final Map<String, String> titles;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Card(
      child: Theme(
        data: theme.copyWith(dividerColor: Colors.transparent),
        child: ExpansionTile(
          title: Text('Event log (${events.length})'),
          children: [
            for (final e in events)
              ListTile(
                dense: true,
                title: Text(e.kind),
                subtitle: Text([e.ts, if (e.taskId != null) titles[e.taskId] ?? e.taskId!].join(' · ')),
              ),
          ],
        ),
      ),
    );
  }
}
