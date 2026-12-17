import '../../inbox/domain/inbox_item.dart';
import '../../runs/domain/run.dart';
import '../../sessions/domain/session.dart';
import '../../tickets/domain/ticket.dart';

/// Ticket states in the order the Project page lists them (open work first).
const projectTicketStates = [
  'proposed',
  'in_review',
  'needs_info',
  'approved',
  'in_progress',
  'ready_for_review',
  'done_unconfirmed',
  'done_confirmed',
  'merged',
  'rejected',
];

/// What the Project page shows (proposal 79 U1b(d)), built from the daemon's lists.
/// A null list means that source failed to load; its part of the page shows "—".
class ProjectOverview {
  ProjectOverview({
    required this.project,
    List<InboxItem>? inbox,
    this.tickets,
    List<RunSummary>? runs,
    List<Session>? sessions,
    DateTime? now,
  })  : needsYou = inbox?.where((i) => i.projectId == project.id && i.isOpen(now ?? DateTime.now())).length,
        activeRuns = runs?.where((r) => r.projectId == project.id && r.state == 'running').toList(),
        liveSessions = sessions?.where((s) => s.projectId == project.id && s.isLive).toList(),
        oldSessions = sessions?.where((s) => s.projectId == project.id && !s.isLive).length,
        lastActivity = _newest([
          project.lastActive,
          for (final i in inbox ?? const <InboxItem>[])
            if (i.projectId == project.id) i.updatedAt,
          for (final t in tickets ?? const <TicketRow>[]) t.updatedAt,
          for (final r in runs ?? const <RunSummary>[])
            if (r.projectId == project.id) DateTime.tryParse(r.updatedAt ?? ''),
          for (final s in sessions ?? const <Session>[])
            if (s.projectId == project.id) DateTime.tryParse(s.createdAt),
        ]);

  final Project project;
  final List<TicketRow>? tickets;
  final int? needsYou;
  final List<RunSummary>? activeRuns;
  final List<Session>? liveSessions;
  final int? oldSessions;
  final DateTime? lastActivity;

  /// Ticket count per state, in [projectTicketStates] order; states with none are left out.
  Map<String, int> get ticketsByState {
    final by = <String, int>{};
    for (final t in tickets ?? const <TicketRow>[]) {
      by[t.state] = (by[t.state] ?? 0) + 1;
    }
    return {
      for (final s in projectTicketStates)
        if (by[s] != null) s: by[s]!,
      for (final e in by.entries)
        if (!projectTicketStates.contains(e.key)) e.key: e.value,
    };
  }

  static DateTime? _newest(List<DateTime?> ts) {
    DateTime? out;
    for (final t in ts) {
      if (t != null && (out == null || t.isAfter(out))) out = t;
    }
    return out;
  }
}
