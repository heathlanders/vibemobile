import 'package:flutter/material.dart';

import '../../../core/providers.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../sessions/data/session_api.dart';
import '../../sessions/domain/session.dart';
import '../../runs/presentation/run_detail_screen.dart';
import '../../runs/presentation/runs_screen.dart';
import '../../settings/presentation/devices_screen.dart';
import '../../system/presentation/system_screen.dart';
import '../../tickets/presentation/ticket_detail_screen.dart';
import '../../tasks/presentation/tasks_panel.dart';
import '../../usage/presentation/usage_screen.dart';
import '../domain/inbox_item.dart';

/// Open what an inbox row points at. The host decides how a session opens (the phone
/// slides its panel away, the desktop pushes a route) and what "open a project" means.
///
/// - session: that chat or terminal (looked up on the daemon if the host's list lacks it)
/// - merge, task: the project's Tasks panel (it holds the merge queue)
/// - run: the run's detail
/// - system: Usage for `usage_reset`, Runs for the governor (`governor`, `budget-day`), Paired devices for
///   `device-paired`, else Server health
/// - ticket: the ticket's detail screen (fetched by id)
/// - anything else: the project, if there is one
Future<void> openInboxTarget(
  BuildContext context,
  Creds creds,
  InboxItem item, {
  required List<Project> projects,
  required List<Session> sessions,
  required void Function(Session) openSession,
  void Function(Project)? openProject,
}) async {
  final project = projects.where((p) => p.id == item.projectId).firstOrNull;
  switch (item.targetKind) {
    case 'session':
      var s = sessions.where((s) => s.id == item.targetId).firstOrNull;
      s ??= await SessionApi(dioFor(creds)).get(item.targetId).catchError((_) => null);
      if (s != null && s.canOpen) {
        openSession(s);
      } else if (context.mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(const SnackBar(content: Text('That session is no longer available.')));
      }
    case 'merge' || 'task':
      if (project != null) await showProjectTasks(context, creds, project);
    case 'run':
      await Navigator.of(context).push(sharedAxisRoute(RunDetailScreen(creds: creds, runId: item.targetId)));
    case 'system':
      final screen = item.kind == 'usage_reset'
          ? UsageScreen(creds: creds)
          : item.targetId == 'governor' || item.targetId == 'budget-day'
              ? RunsScreen(creds: creds)
              : isDevicePairedRow(item)
                  ? DevicesScreen(creds: creds)
                  : SystemScreen(creds: creds);
      await Navigator.of(context).push(sharedAxisRoute(screen));
    case 'ticket':
      final id = int.tryParse(item.targetId);
      if (id != null) {
        await Navigator.of(context).push(sharedAxisRoute(TicketDetailScreen(creds: creds, ticketId: id)));
      } else if (project != null) {
        openProject?.call(project);
      }
    default:
      if (project != null) openProject?.call(project);
  }
}
