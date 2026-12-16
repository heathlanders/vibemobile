import 'package:flutter/material.dart';

import '../../sessions/domain/session.dart';

/// One row of the daemon's inbox (docs/protocols/inbox.md). Rows hold no text; the
/// client builds it from [kind] plus the target's own data.
class InboxItem {
  const InboxItem({
    required this.id,
    required this.kind,
    required this.targetKind,
    required this.targetId,
    required this.createdAt,
    required this.updatedAt,
    this.projectId,
    this.count = 1,
    this.readAt,
    this.doneAt,
    this.snoozedUntil,
  });

  final String id;
  final String kind;
  final String? projectId;

  /// `session` | `ticket` | `task` | `merge` | `run` | `system`.
  final String targetKind;
  final String targetId;
  final int count;
  final DateTime createdAt;
  final DateTime updatedAt;
  final DateTime? readAt;
  final DateTime? doneAt;
  final DateTime? snoozedUntil;

  /// Null when the row has no usable id (a malformed frame is dropped, not thrown).
  static InboxItem? tryParse(Object? json) {
    if (json is! Map) return null;
    final id = json['id'];
    if (id is! String || id.isEmpty) return null;
    DateTime? t(String k) => json[k] is String ? DateTime.tryParse(json[k] as String) : null;
    final created = t('createdAt') ?? t('updatedAt') ?? DateTime.fromMillisecondsSinceEpoch(0, isUtc: true);
    return InboxItem(
      id: id,
      kind: (json['kind'] as String?) ?? '',
      projectId: json['projectId'] as String?,
      targetKind: (json['targetKind'] as String?) ?? 'system',
      targetId: (json['targetId'] as String?) ?? '',
      count: json['count'] is int ? json['count'] as int : 1,
      createdAt: created,
      updatedAt: t('updatedAt') ?? created,
      readAt: t('readAt'),
      doneAt: t('doneAt'),
      snoozedUntil: t('snoozedUntil'),
    );
  }

  InboxItem copyWith({DateTime? readAt}) => InboxItem(
        id: id,
        kind: kind,
        projectId: projectId,
        targetKind: targetKind,
        targetId: targetId,
        count: count,
        createdAt: createdAt,
        updatedAt: updatedAt,
        readAt: readAt ?? this.readAt,
        doneAt: doneAt,
        snoozedUntil: snoozedUntil,
      );

  bool get isUnread => readAt == null;
  bool isSnoozed(DateTime now) => snoozedUntil != null && snoozedUntil!.isAfter(now);

  /// Belongs in the Needs-you list: not done and not hidden by a snooze.
  bool isOpen(DateTime now) => doneAt == null && !isSnoozed(now);
}

/// Newest `updatedAt` first, id as the tie-break so the order is stable.
int compareInbox(InboxItem a, InboxItem b) {
  final c = b.updatedAt.compareTo(a.updatedAt);
  return c != 0 ? c : a.id.compareTo(b.id);
}

/// A project's rows in the Needs-you section. [projectId] null = the "General" group.
class InboxGroup {
  const InboxGroup(this.projectId, this.name, this.items);
  final String? projectId;
  final String name;
  final List<InboxItem> items;
}

/// Group open rows by project, each group's rows newest first, groups ordered by
/// their newest row. A row with no project goes to "General"; one whose project is
/// not in [names] (deleted) to "Unknown project".
List<InboxGroup> groupInbox(List<InboxItem> items, Map<String, String> names) {
  final by = <String?, List<InboxItem>>{};
  for (final i in [...items]..sort(compareInbox)) {
    (by[i.projectId] ??= []).add(i);
  }
  return [
    for (final e in by.entries) InboxGroup(e.key, e.key == null ? 'General' : (names[e.key] ?? 'Unknown project'), e.value),
  ]..sort((a, b) => compareInbox(a.items.first, b.items.first));
}

/// What a row says, from its kind alone (the target's title, if any, is added by the view).
String inboxKindText(String kind) => switch (kind) {
      'permission' => 'Needs your approval',
      'question' => 'Asked you a question',
      'done' => 'Finished, waiting for next steps',
      'cli_permission' => 'CLI session needs approval',
      'cli_question' => 'CLI session asked a question',
      'cli_waiting' => 'CLI session is waiting for you',
      'limit_paused' => 'Paused at the usage limit',
      'limit_continued' => 'Continued after the usage limit',
      'limit_gave_up' => 'Gave up after the usage limit',
      'merge_ready' => 'Merge ready to approve',
      'merge_bounced' => 'Merge bounced',
      'task_review' => 'Task ready for review',
      'budget_paused' => 'Budget paused — raise?',
      'headroom_wait' => 'Waiting for headroom',
      'run_stalled' => 'Run step stalled',
      'verify_failed' => 'Verification failed',
      'system_alert' => 'System alert',
      'usage_reset' => 'Usage window resets soon',
      'ticket_awaiting_approval' => 'Ticket awaiting approval',
      'ticket_still_broken' => 'Ticket still broken',
      'ticket_urgent' => 'Urgent ticket',
      'ticket_reply' => 'New reply on a ticket',
      'ticket_confirmed' => 'Ticket confirmed',
      'ticket_auto_closed' => 'Ticket closed automatically',
      _ => 'Needs your attention',
    };

/// What a row says: its kind's phrase, except the `system_alert` row for the ticket files
/// size warning (75 G7), which names its cause.
String inboxRowText(InboxItem i) =>
    i.kind == 'system_alert' && i.targetKind == 'system' && i.targetId == 'ticket_files' ? 'Ticket attachments passed the size warning' : inboxKindText(i.kind);

IconData inboxKindIcon(InboxItem i) => switch (i.kind) {
      'permission' || 'cli_permission' => Icons.gpp_maybe_outlined,
      'question' || 'cli_question' => Icons.help_outline,
      'done' => Icons.check_circle_outline,
      'cli_waiting' => Icons.hourglass_empty,
      'limit_paused' || 'limit_continued' || 'limit_gave_up' || 'usage_reset' => Icons.timer_outlined,
      'merge_ready' || 'merge_bounced' => Icons.call_merge,
      'task_review' => Icons.task_alt,
      'budget_paused' => Icons.savings_outlined,
      'headroom_wait' => Icons.memory,
      'run_stalled' => Icons.hourglass_bottom,
      'verify_failed' => Icons.rule,
      'system_alert' => Icons.warning_amber_outlined,
      _ => switch (i.targetKind) {
          'ticket' => Icons.confirmation_number_outlined,
          'session' => Icons.chat_bubble_outline,
          _ => Icons.notifications_none,
        },
    };

/// "now", "5m", "3h", "2d".
String inboxAge(DateTime updatedAt, DateTime now) {
  final d = now.difference(updatedAt);
  if (d.inMinutes < 1) return 'now';
  if (d.inHours < 1) return '${d.inMinutes}m';
  if (d.inDays < 1) return '${d.inHours}h';
  return '${d.inDays}d';
}

/// Snooze targets: an hour from [now], and 9:00 local tomorrow.
DateTime snoozeInOneHour(DateTime now) => now.add(const Duration(hours: 1));
DateTime snoozeTomorrow(DateTime now) {
  final local = now.toLocal();
  return DateTime(local.year, local.month, local.day + 1, 9);
}

/// Title for a session row: its chat title, else its label, else a generic word.
String inboxSessionTitle(Session? s, Map<String, String> titles) => s == null ? 'Session' : (titles[s.id] ?? s.label);
