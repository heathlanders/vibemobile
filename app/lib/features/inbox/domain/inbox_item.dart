import 'package:flutter/material.dart';

import '../../runs/domain/run.dart' show Lane;
import '../../sessions/domain/session.dart';
import '../../tickets/domain/limited_markdown.dart' show cleanLine;

/// One row of the daemon's inbox (docs/protocols/inbox.md). Stored rows hold no text;
/// `GET /inbox` joins the target's [title] and a one-line [context] (79 U1b), and the
/// client falls back to text built from [kind] when they are empty (a live frame).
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
    this.section,
    this.title = '',
    this.context = '',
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

  /// As the daemon sent it; null when absent (an older daemon), see [sectionOfItem].
  final InboxSection? section;

  /// Target text joined by the daemon. Untrusted (ticket text comes from Discord):
  /// cleaned of invisible characters and newlines here, shown as plain text only.
  final String title;
  final String context;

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
      section: InboxSection.fromWire(json['section']),
      title: json['title'] is String ? cleanLine(json['title'] as String) : '',
      context: json['context'] is String ? cleanLine(json['context'] as String) : '',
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
        section: section,
        title: title,
        context: context,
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

/// The Inbox sections, top to bottom (proposal 79 U1b). The names reuse the Runs lane
/// vocabulary ([Lane]) where a lane exists; FYI has none. Working is not a row section:
/// the view builds it from the running sessions and runs.
enum InboxSection {
  needsYou('needs_you'),
  review('review'),
  fyi('fyi');

  const InboxSection(this.wire);
  final String wire;

  String get label => switch (this) {
        InboxSection.needsYou => Lane.needsYou.label,
        InboxSection.review => Lane.review.label,
        InboxSection.fyi => 'FYI',
      };

  static InboxSection? fromWire(Object? v) => InboxSection.values.where((s) => s.wire == v).firstOrNull;
}

/// The Working line's label, from the Runs lanes too.
String get inboxWorkingLabel => Lane.working.label;

/// The daemon's `sectionOf` (inbox.ts), for a row that came without `section`.
InboxSection inboxSectionOf(String kind) => switch (kind) {
      'task_review' || 'done' => InboxSection.review,
      'ticket_reply' || 'ticket_confirmed' || 'ticket_auto_closed' || 'usage_reset' || 'headroom_wait' => InboxSection.fyi,
      _ => InboxSection.needsYou,
    };

InboxSection sectionOfItem(InboxItem i) => i.section ?? inboxSectionOf(i.kind);

bool _isPermission(InboxItem i) => i.kind == 'permission' || i.kind == 'cli_permission';

/// Needs you: permissions first, then the longest waiting (oldest `createdAt`) first.
int compareNeedsYou(InboxItem a, InboxItem b) {
  final p = (_isPermission(b) ? 1 : 0) - (_isPermission(a) ? 1 : 0);
  if (p != 0) return p;
  final c = a.createdAt.compareTo(b.createdAt);
  return c != 0 ? c : a.id.compareTo(b.id);
}

/// Open rows split by section and sorted: Needs you by [compareNeedsYou], the others
/// newest first. Every section is present, empty or not.
Map<InboxSection, List<InboxItem>> sectionInbox(Iterable<InboxItem> items) {
  final out = {for (final s in InboxSection.values) s: <InboxItem>[]};
  for (final i in items) {
    out[sectionOfItem(i)]!.add(i);
  }
  out[InboxSection.needsYou]!.sort(compareNeedsYou);
  out[InboxSection.review]!.sort(compareInbox);
  out[InboxSection.fyi]!.sort(compareInbox);
  return out;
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

/// A few words for line 2 of a row, before the context: what kind of attention it is.
String inboxKindShort(String kind) => switch (kind) {
      'permission' || 'cli_permission' => 'Approval',
      'question' || 'cli_question' => 'Question',
      'done' => 'Finished',
      'cli_waiting' => 'Waiting',
      'limit_paused' => 'Paused at limit',
      'limit_continued' => 'Continued',
      'limit_gave_up' => 'Gave up at limit',
      'merge_ready' => 'Ready to merge',
      'merge_bounced' => 'Merge bounced',
      'task_review' => 'Review',
      'budget_paused' => 'Budget paused',
      'headroom_wait' => 'Waiting for headroom',
      'run_stalled' => 'Stalled',
      'verify_failed' => 'Verify failed',
      'system_alert' => 'Alert',
      'usage_reset' => 'Usage',
      'ticket_awaiting_approval' => 'New ticket',
      'ticket_still_broken' => 'Still broken',
      'ticket_urgent' => 'Urgent requested',
      'ticket_reply' => 'Reply',
      'ticket_confirmed' => 'Confirmed',
      'ticket_auto_closed' => 'Auto-closed',
      _ => 'Attention',
    };

final _snowflake = RegExp(r'^\d{17,20}$');

/// The row's context as shown: the daemon's line, with a ticket's author made readable (the
/// daemon sends the raw Discord id, which the app never shows in full). Empty when none.
String inboxContextText(InboxItem i) {
  if (i.context.isEmpty || i.targetKind != 'ticket') return i.context;
  return i.context
      .split(' · ')
      .map((p) => p == 'owner' ? 'You' : _snowflake.hasMatch(p) ? 'Discord user …${p.substring(p.length - 4)}' : p)
      .join(' · ');
}

/// Line 1 of a row: the target's title from the daemon, else (a live frame, a gone
/// target) the session's own title for a session row, else the kind's phrase.
String inboxTitle(InboxItem i, {Session? session, Map<String, String> titles = const {}}) {
  if (i.targetKind == 'session' && titles[i.targetId] != null) return titles[i.targetId]!;
  if (i.title.isNotEmpty) return i.title;
  if (i.targetKind == 'session' && session != null) return inboxSessionTitle(session, titles);
  return inboxRowText(i);
}

/// The one action a row can take in place (proposal 79 U1b "Actions").
enum InboxPrimary { allow, answer, approve, merge, raise }

InboxPrimary? inboxPrimaryOf(InboxItem i) => switch ((i.kind, i.targetKind)) {
      ('permission', 'session') => InboxPrimary.allow,
      ('question', 'session') => InboxPrimary.answer,
      ('ticket_awaiting_approval', 'ticket') => InboxPrimary.approve,
      ('merge_ready', 'merge') => InboxPrimary.merge,
      ('budget_paused', 'task') => InboxPrimary.raise,
      _ => null,
    };

/// The new-device alert (security.md #48).
bool isDevicePairedRow(InboxItem i) => i.kind == 'system_alert' && i.targetKind == 'system' && i.targetId == 'device-paired';

/// What a row says: its kind's phrase, except the `system_alert` rows for the ticket files
/// size warning (75 G7) and a new device, which name their cause.
String inboxRowText(InboxItem i) => isDevicePairedRow(i)
    ? 'A new device was paired'
    : i.kind == 'system_alert' && i.targetKind == 'system' && i.targetId == 'ticket_files'
        ? 'Ticket attachments passed the size warning'
        : inboxKindText(i.kind);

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
