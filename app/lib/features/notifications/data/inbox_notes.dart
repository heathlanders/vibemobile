import 'dart:async';

import '../../inbox/data/inbox_api.dart';
import '../../inbox/data/inbox_notifier.dart';
import '../../inbox/domain/inbox_item.dart';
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
  Future<void> cancel(String inboxId);
}

/// React to a live `/events` frame. A removed row, and a row that turned done, snoozed or
/// read (here or on another device), cancels its notification on every platform. On the
/// desktop (no FCM) an unread push-kind row that is new or stacked toasts while the
/// window is unfocused.
Future<void> handleLive(InboxLive e, {required bool desktop, required InboxNoteSink sink, DateTime? now}) async {
  final item = e.item;
  if (item == null) return sink.cancel(e.id!);
  final t = now ?? DateTime.now();
  if (!item.isOpen(t) || !item.isUnread) return sink.cancel(item.id);
  if (desktop && shouldToast(prev: e.prev, next: item, focused: e.focused, now: t)) await sink.toast(item);
}

/// The note for [item]: details from the target's own data (a session's pending
/// permission or question, its title), generic text when the daemon is slow or
/// unreachable. Null = show nothing: the request it was about is already gone.
Future<PushNote?> noteForRow(InboxItem item, {required PushApi push, bool fetchDetail = true, Duration wait = noteFetchTimeout}) async {
  PushNote? detail;
  if (fetchDetail && item.targetKind == 'session') {
    try {
      final pending = await push.pending(item.targetId).timeout(wait);
      if (pending != null) {
        final notes = buildNotes(item.kind, item.targetId, pending);
        if (notes.isNotEmpty) {
          detail = notes.first;
        } else if (item.kind == 'permission' || item.kind == 'question') {
          return null; // answered or timed out between the push and the fetch
        }
      }
    } catch (_) {} // unreachable or slow: generic text
  }
  return rowNote(item, detail: detail);
}

/// The note for an FCM push that carries an `inboxId`. Null = show nothing (and cancel
/// any note already shown): the row is gone or done, or its request is.
Future<PushNote?> noteForPush(PushData d, {required InboxApi inbox, required PushApi push, Duration wait = noteFetchTimeout}) async {
  final id = d.inboxId!;
  InboxItem? row;
  var reachable = true;
  try {
    row = await inbox.get(id).timeout(wait);
    if (row == null || row.doneAt != null) return null;
  } catch (_) {
    reachable = false;
  }
  final target = d.target ?? (d.sessionId != null ? 'session' : 'system');
  final item = row ??
      InboxItem(
        id: id,
        kind: d.type,
        targetKind: target,
        targetId: d.targetId ?? d.sessionId ?? '',
        createdAt: DateTime.now(),
        updatedAt: DateTime.now(),
      );
  return noteForRow(item, push: push, fetchDetail: reachable, wait: wait);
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
