import 'dart:async';

import '../../inbox/data/inbox_api.dart';
import '../../inbox/data/inbox_notifier.dart';
import '../../inbox/domain/inbox_item.dart';
import '../../tickets/domain/limited_markdown.dart';
import '../domain/inbox_push.dart';
import '../domain/push_note.dart';
import 'push_api.dart';

/// Plugin-free glue between the inbox and local notifications (docs/protocols/inbox.md
/// "Client behavior"). [PushService] supplies the real sink and the clock; tests supply
/// fakes.

/// How long a push or toast waits for the daemon before showing generic text.
const noteFetchTimeout = Duration(seconds: 4);

/// Shows and cancels the local notification of an inbox row.
abstract class InboxNoteSink {
  Future<void> toast(InboxItem item);

  /// Cancel the row's notification, and any row-less local note of its requests
  /// ([sessionId]: the session whose local prompt notes to drop).
  Future<void> cancel(String inboxId, {String? sessionId});
}

/// Which requests the notifications on screen stand for, so a stacked row re-renders
/// the newest unanswered request and a cancel also drops the older row-less local note.
class NoteRegistry {
  final _byRow = <String, Set<String>>{}; // inbox id -> request ids already shown for it
  final _bySession = <String, Set<String>>{}; // session id -> request ids of row-less local notes

  /// Request ids already shown for [inboxId].
  Set<String> shownFor(String inboxId) => _byRow[inboxId] ?? const {};

  void shown(String inboxId, String? requestId) {
    if (requestId != null) (_byRow[inboxId] ??= {}).add(requestId);
  }

  /// The request was answered; it no longer counts as shown.
  void answered(String inboxId, String? requestId) => _byRow[inboxId]?.remove(requestId);

  void localNote(String sessionId, String requestId) => (_bySession[sessionId] ??= {}).add(requestId);

  /// A request's local note is gone (answered or cancelled).
  void localGone(String requestId) {
    for (final s in _bySession.values) {
      s.remove(requestId);
    }
  }

  /// The row is gone: forget it and return the request ids whose `stableNoteId` notes
  /// should be cancelled with it.
  Set<String> clear(String inboxId, {String? sessionId}) {
    final ids = <String>{...?_byRow.remove(inboxId)};
    if (sessionId != null) ids.addAll(_bySession.remove(sessionId) ?? const {});
    return ids;
  }
}

/// React to a live `/events` frame. A removed row, and a row that turned done, snoozed or
/// read (here or on another device), cancels its notification on every platform. On the
/// desktop (no FCM) an unread push-kind row that is new or stacked toasts while the
/// window is unfocused.
Future<void> handleLive(InboxLive e, {required bool desktop, required InboxNoteSink sink, DateTime? now}) async {
  final item = e.item;
  if (item == null) {
    final p = e.prev;
    return sink.cancel(e.id!, sessionId: p?.targetKind == 'session' ? p!.targetId : null);
  }
  final t = now ?? DateTime.now();
  if (!item.isOpen(t) || !item.isUnread) {
    return sink.cancel(item.id, sessionId: item.targetKind == 'session' ? item.targetId : null);
  }
  if (desktop && shouldToast(prev: e.prev, next: item, focused: e.focused, now: t)) await sink.toast(item);
}

/// The note for [item]: details from the target's own data (a session's pending
/// permission or question, its title), generic text when the daemon is slow or
/// unreachable. Null = show nothing: the request it was about is already gone.
///
/// A `permission` row only takes permission notes and a `question` row only question
/// notes, so a stray request of the other kind never stands in for it. Of several
/// matching requests it shows the first one not yet in [shown] (the newest unseen), else
/// the first, and records it there.
Future<PushNote?> noteForRow(
  InboxItem item, {
  required PushApi push,
  NoteRegistry? shown,
  bool fetchDetail = true,
  Duration wait = noteFetchTimeout,
}) async {
  PushNote? detail;
  if (fetchDetail && item.targetKind == 'session') {
    try {
      final pending = await push.pending(item.targetId).timeout(wait);
      if (pending != null) {
        final request = item.kind == 'permission' || item.kind == 'question';
        final notes = [
          for (final n in buildNotes(item.kind, item.targetId, pending))
            if (!request || NotePayload.decode(n.payload)?.kind == item.kind) n,
        ];
        if (notes.isNotEmpty) {
          final seen = shown?.shownFor(item.id) ?? const <String>{};
          detail = notes.firstWhere((n) => !seen.contains(NotePayload.decode(n.payload)?.requestId), orElse: () => notes.first);
        } else if (request) {
          return null; // answered or timed out between the push and the fetch
        }
      }
    } catch (_) {} // unreachable or slow: generic text
  }
  if (fetchDetail && item.targetKind == 'ticket' && isSafeId(item.targetId)) {
    // Like a session row's title: the ticket's own title, or generic text if the daemon is slow.
    try {
      final title = cleanLine(await push.ticketTitle(item.targetId).timeout(wait) ?? '');
      if (title.isNotEmpty) {
        detail = PushNote(
          id: 0,
          title: title.length > 80 ? '${title.substring(0, 80)}…' : title,
          body: inboxRowText(item),
          actions: const [],
          payload: NotePayload(sessionId: '', kind: item.kind).encode(),
          prompt: false,
        );
      }
    } catch (_) {} // unreachable or slow: generic text
  }
  final note = rowNote(item, detail: detail);
  if (detail != null) shown?.shown(item.id, NotePayload.decode(note.payload)?.requestId);
  return note;
}

/// After a button answered a request on an inbox note: what the row's note should show
/// now (the next request still waiting). Null = nothing is left, cancel it.
Future<PushNote?> noteAfterAnswer(
  NotePayload p, {
  required InboxApi inbox,
  required PushApi push,
  NoteRegistry? shown,
  Duration wait = noteFetchTimeout,
  DateTime? now,
}) async {
  final ref = p.inbox!;
  shown?.answered(ref.id, p.requestId);
  var item = ref.toItem(now ?? DateTime.now());
  try {
    final row = await inbox.get(ref.id).timeout(wait);
    if (row == null || row.doneAt != null) return null;
    item = row;
  } catch (_) {}
  return noteForRow(item, push: push, shown: shown, wait: wait);
}

/// The note for an FCM push that carries an `inboxId`. Null = show nothing (and cancel
/// any note already shown): the row is gone or done, or its request is. The new-device alert
/// always shows, from the push alone: the new device could have marked its row done.
Future<PushNote?> noteForPush(
  PushData d, {
  required InboxApi inbox,
  required PushApi push,
  NoteRegistry? shown,
  Duration wait = noteFetchTimeout,
}) async {
  final id = d.inboxId!;
  final target = d.target ?? (d.sessionId != null ? 'session' : 'system');
  final fromPush = InboxItem(
    id: id,
    kind: d.type,
    targetKind: target,
    targetId: d.targetId ?? d.sessionId ?? '',
    createdAt: DateTime.now(),
    updatedAt: DateTime.now(),
  );
  if (isDevicePairedRow(fromPush)) return rowNote(fromPush);
  InboxItem? row;
  var reachable = true;
  try {
    row = await inbox.get(id).timeout(wait);
    if (row == null || row.doneAt != null) return null;
  } catch (_) {
    reachable = false;
  }
  final item = row ?? fromPush;
  return noteForRow(item, push: push, shown: shown, fetchDetail: reachable, wait: wait);
}

/// A tap on an inbox notification: open the row's target and mark it read. The row is
/// fetched first (briefly) for its project, which the payload does not carry; without it
/// the payload's own copy opens the target.
Future<void> handleInboxTap(
  InboxRef ref, {
  required InboxApi api,
  required void Function(InboxItem) open,
  Duration wait = const Duration(seconds: 3),
  DateTime? now,
}) async {
  InboxItem? row;
  try {
    row = await api.get(ref.id).timeout(wait);
  } catch (_) {}
  open(row ?? ref.toItem(now ?? DateTime.now()));
  try {
    await api.read(ref.id);
  } catch (_) {} // 404 / 409 (gone or done) or offline: the target still opened
}

/// Send the REST call an action maps to; the HTTP status (204 ok, 410 gone).
Future<int?> sendAnswer(PushApi api, String sessionId, NoteAnswer answer) => switch (answer) {
      PermissionAnswer(:final toolUseID, :final allow) => api.answerPermission(sessionId, toolUseID, allow),
      DialogAnswer(:final dialogId, :final result) => api.answerDialog(sessionId, dialogId, result),
    };
