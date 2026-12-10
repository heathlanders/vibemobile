import '../../inbox/domain/inbox_item.dart';
import 'push_note.dart';

/// Inbox-driven notification logic (ADR 0033, docs/protocols/inbox.md "Client
/// behavior"): push payload parsing, channels, text, ids and the desktop toast rule.
/// Pure Dart (no plugin imports) so it is unit-testable.

/// The four Android notification channels, grouped by what the row is about. Muting is
/// in OS settings only.
enum NoteChannel {
  approvals('vibe_approvals', 'Approvals & questions', 'Claude or a CLI session is waiting on you.'),
  tickets('vibe_tickets', 'Tickets', 'Tickets that need a decision or a look.'),
  merges('vibe_merges', 'Merges', 'A merge is ready to approve or bounced.'),
  system('vibe_system', 'System', 'Server alerts and usage limits.');

  const NoteChannel(this.id, this.title, this.description);
  final String id;
  final String title;
  final String description;
}

/// Channels of earlier builds; deleted on startup (Android).
const legacyChannelIds = ['vibe_prompts', 'vibe_done'];

/// Which channel a kind belongs in. Feed-only kinds never arrive as push; if one does
/// (or the kind is unknown) it goes to System.
NoteChannel channelForKind(String kind) {
  return switch (kind) {
    'ticket_awaiting_approval' || 'ticket_still_broken' || 'ticket_urgent' => NoteChannel.tickets,
    'permission' || 'question' || 'cli_permission' || 'cli_question' => NoteChannel.approvals,
    'merge_ready' || 'merge_bounced' => NoteChannel.merges,
    _ => NoteChannel.system,
  };
}

/// Kinds the daemon pushes; the desktop toasts the same set.
const pushKinds = {
  'permission',
  'question',
  'cli_permission',
  'cli_question',
  'ticket_awaiting_approval',
  'ticket_still_broken',
  'ticket_urgent',
  'merge_ready',
  'merge_bounced',
  'limit_paused',
  'limit_gave_up',
  'system_alert',
};

/// FCM `data` of a push: `{type, inboxId, target, targetId}` plus `sessionId` for old
/// builds. An old push has no [inboxId].
class PushData {
  const PushData({required this.type, this.inboxId, this.target, this.targetId, this.sessionId});

  final String type;
  final String? inboxId;
  final String? target;
  final String? targetId;
  final String? sessionId;

  /// Null when there is no `type` (nothing to show).
  static PushData? parse(Map<String, dynamic> data) {
    String? s(String k) {
      final v = data[k];
      return v is String && v.isNotEmpty ? v : null;
    }

    final type = s('type');
    if (type == null) return null;
    return PushData(type: type, inboxId: s('inboxId'), target: s('target'), targetId: s('targetId'), sessionId: s('sessionId'));
  }
}

/// One notification per inbox row: a stable id from the row id, so a stacked or newer
/// push replaces it in place and `inbox.remove` can cancel it.
int inboxNoteId(String inboxId) => stableNoteId('inbox:$inboxId');

const genericTitle = 'VibeMobile needs you';

/// Text with no daemon data: used when the daemon is unreachable or slow.
(String, String) genericText(String kind) => (genericTitle, inboxKindText(kind));

/// What a notification needs to route a tap back to its row.
class InboxRef {
  const InboxRef({required this.id, required this.kind, required this.targetKind, required this.targetId, this.projectId});
  final String id;
  final String kind;
  final String targetKind;
  final String targetId;
  final String? projectId;

  /// A row built from the payload alone (a tap does not wait for the daemon).
  InboxItem toItem(DateTime now) => InboxItem(
        id: id,
        kind: kind,
        projectId: projectId,
        targetKind: targetKind,
        targetId: targetId,
        createdAt: now,
        updatedAt: now,
      );
}

/// The notification for one inbox row. [detail] is the richer note built from the
/// target's own data (a permission's command, a question's choices, a session's title),
/// if it could be fetched; without it the text is generic per kind. The id, channel
/// and payload always come from the row.
PushNote rowNote(InboxItem item, {PushNote? detail}) {
  final (gTitle, gBody) = genericText(item.kind);
  final stacked = item.count > 1 ? ' (×${item.count})' : '';
  final base = detail == null ? null : NotePayload.decode(detail.payload);
  final channel = channelForKind(item.kind);
  return PushNote(
    id: inboxNoteId(item.id),
    title: detail?.title ?? gTitle,
    body: '${detail?.body ?? gBody}$stacked',
    actions: detail?.actions ?? const [],
    payload: NotePayload(
      sessionId: item.targetKind == 'session' ? item.targetId : '',
      kind: base?.kind ?? item.kind,
      requestId: base?.requestId,
      questions: base?.questions,
      inbox: InboxRef(id: item.id, kind: item.kind, targetKind: item.targetKind, targetId: item.targetId, projectId: item.projectId),
    ).encode(),
    prompt: channel == NoteChannel.approvals,
    channel: channel,
  );
}

/// Desktop toast rule: a push-kind row that is new or stacked (count up, or a newer
/// `updatedAt`), unread and open, while the window is not focused. The caller only asks
/// for live frames, never for the initial fetch or a reconnect refetch.
bool shouldToast({InboxItem? prev, required InboxItem next, required bool focused, required DateTime now}) {
  if (focused || !pushKinds.contains(next.kind)) return false;
  if (!next.isUnread || !next.isOpen(now)) return false;
  return prev == null || next.count > prev.count || next.updatedAt.isAfter(prev.updatedAt);
}
