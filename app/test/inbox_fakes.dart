// Fakes for the inbox tests: no network, no sockets.
import 'dart:async';

import 'package:flutter_riverpod/misc.dart' show Override;
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/inbox/data/events_socket.dart';
import 'package:vibemobile/features/inbox/data/inbox_api.dart';
import 'package:vibemobile/features/inbox/data/inbox_notifier.dart';
import 'package:vibemobile/features/inbox/domain/inbox_item.dart';

const testCreds = Creds('https://box.tailnet.ts.net', 'demo-token');

/// Wire JSON of one row (what both REST and `inbox.upsert` carry).
Map<String, dynamic> ibJson(
  String id, {
  String kind = 'permission',
  String? project = 'p1',
  String targetKind = 'session',
  String? targetId,
  int count = 1,
  DateTime? updated,
  DateTime? read,
  DateTime? done,
  DateTime? snoozed,
}) {
  final u = (updated ?? DateTime.utc(2026, 10, 10, 9)).toUtc().toIso8601String();
  return {
    'id': id,
    'kind': kind,
    'projectId': project,
    'targetKind': targetKind,
    'targetId': targetId ?? 's-$id',
    'count': count,
    'createdAt': u,
    'updatedAt': u,
    'readAt': read?.toUtc().toIso8601String(),
    'doneAt': done?.toUtc().toIso8601String(),
    'snoozedUntil': snoozed?.toUtc().toIso8601String(),
  };
}

InboxItem ib(String id, {String kind = 'permission', String? project = 'p1', String targetKind = 'session', String? targetId, int count = 1, DateTime? updated, DateTime? read}) =>
    InboxItem.tryParse(ibJson(id, kind: kind, project: project, targetKind: targetKind, targetId: targetId, count: count, updated: updated, read: read))!;

class FakeInboxApi implements InboxApi {
  List<Map<String, dynamic>> rows = [];
  int listCalls = 0;
  final calls = <String>[];
  Object? listError;
  Object? actionError;
  Set<String> gone = {};
  Completer<void>? listGate; // holds the fetch open while a test sends frames

  @override
  Future<List<InboxItem>> listOpen({int limit = 200}) async {
    listCalls++;
    final gate = listGate;
    if (gate != null) await gate.future;
    if (listError != null) throw listError!;
    return rows.map(InboxItem.tryParse).whereType<InboxItem>().toList();
  }

  Object? getError;

  @override
  Future<InboxItem?> get(String id) async {
    calls.add('get $id');
    if (getError != null) throw getError!;
    final row = rows.where((r) => r['id'] == id).firstOrNull;
    return row == null ? null : InboxItem.tryParse(row);
  }

  Future<bool> _act(String call, String id) async {
    calls.add('$call $id');
    if (actionError != null) throw actionError!;
    return !gone.contains(id);
  }

  @override
  Future<bool> read(String id) => _act('read', id);
  @override
  Future<bool> done(String id) => _act('done', id);
  @override
  Future<bool> snooze(String id, DateTime until) => _act('snooze', id);
}

class FakeConn implements EventsConnection {
  final _frames = StreamController<Map<String, dynamic>>();
  final focus = <bool>[];
  @override
  int? closeCode;

  @override
  Stream<Map<String, dynamic>> get frames => _frames.stream;
  @override
  void sendFocus(bool focused) => focus.add(focused);
  @override
  Future<void> close() async {
    if (!_frames.isClosed) await _frames.close();
  }

  void send(Map<String, dynamic> frame) => _frames.add(frame);
  void upsert(Map<String, dynamic> row) => send({'t': 'inbox.upsert', 'item': row});
  void remove(String id) => send({'t': 'inbox.remove', 'id': id});

  /// The server hangs up.
  Future<void> drop() => _frames.close();
}

class FakeConnector {
  final conns = <FakeConn>[];
  int failures = 0; // connects that fail before one succeeds

  FakeConn get last => conns.last;

  Future<EventsConnection> call(Creds creds) async {
    if (failures > 0) {
      failures--;
      throw Exception('unreachable');
    }
    final c = FakeConn();
    conns.add(c);
    return c;
  }
}

/// Overrides that put fakes under the real [InboxNotifier].
List<Override> inboxOverrides(FakeInboxApi api, FakeConnector connector) => [
      inboxApiFactoryProvider.overrideWithValue((_) => api),
      eventsConnectorProvider.overrideWithValue(connector.call),
      inboxBackoffProvider.overrideWithValue((_) => const Duration(milliseconds: 10)),
    ];

/// Let queued microtasks and short timers run (real time).
Future<void> settle([int ms = 40]) => Future<void>.delayed(Duration(milliseconds: ms));
