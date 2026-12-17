import 'package:dio/dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/providers.dart';
import '../../../core/token_store.dart';
import '../../notifications/data/push_api.dart';
import '../../runs/data/runs_api.dart';
import '../../runs/domain/run.dart';
import '../../tasks/data/task_api.dart';
import '../../tasks/domain/merge_item.dart';
import '../../tickets/data/ticket_api.dart';

/// The Inbox's in-place primary actions (proposal 79 U1b): each goes through the target's
/// own route, so the daemon resolves the row as it would from the target's screen. The
/// Inbox adds no answer path of its own (docs/protocols/inbox.md "REST").
class InboxActions {
  InboxActions(Dio dio)
      : _push = PushApi(dio),
        _tickets = TicketApi(dio),
        _tasks = TaskApi(dio),
        _runs = RunsApi(dio);
  final PushApi _push;
  final TicketApi _tickets;
  final TaskApi _tasks;
  final RunsApi _runs;

  /// Allow or deny the session's first waiting permission request. False when none waits
  /// any more (answered elsewhere, timed out).
  Future<bool> answerPermission(String sessionId, {required bool allow}) async {
    final pending = await _push.pending(sessionId);
    final first = (pending?['permissions'] as List<dynamic>? ?? const []).whereType<Map<String, dynamic>>().firstOrNull;
    final id = first?['toolUseID'];
    if (id is! String) return false;
    final code = await _push.answerPermission(sessionId, id, allow);
    if (code == 410 || code == 404) return false;
    if (code == null || code >= 300) throw Exception('HTTP $code');
    return true;
  }

  Future<void> approveTicket(int id) => _tickets.setState(id, 'approved');

  /// The merge-queue item a `merge_ready` row points at; null when it is gone.
  Future<MergeItem?> mergeItem(String projectId, String itemId) async =>
      (await _tasks.listQueue(projectId)).where((m) => m.id == itemId).firstOrNull;

  /// Approve exactly the tested commit the owner was shown.
  Future<void> merge(MergeItem item) => _tasks.approve(item.id, item.testedSha!);

  Future<void> raiseBudget(String taskId, double usd) => _runs.raiseBudget(taskId: taskId, usd: usd);
}

/// Test seam; the app builds the real one from the paired creds.
final inboxActionsFactoryProvider = Provider<InboxActions Function(Creds)>((_) => (c) => InboxActions(dioFor(c)));

/// The Working line's runs: those still running. A test seam like the one above.
final inboxRunningRunsProvider = Provider<Future<List<RunSummary>> Function(Creds)>(
  (_) => (c) async => [for (final r in await RunsApi(dioFor(c)).list()) if (r.state == 'running') r],
);
