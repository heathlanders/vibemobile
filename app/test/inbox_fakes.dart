// Fakes for the inbox tests: no network, no sockets.
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/misc.dart' show Override;
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/inbox/data/events_socket.dart';
import 'package:vibemobile/features/inbox/data/inbox_actions.dart';
import 'package:vibemobile/features/inbox/data/inbox_api.dart';
import 'package:vibemobile/features/inbox/data/inbox_notifier.dart';
import 'package:vibemobile/features/inbox/domain/inbox_item.dart';
import 'package:vibemobile/features/inbox/presentation/inbox_view.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';
import 'package:vibemobile/features/runs/domain/run.dart';
import 'package:vibemobile/features/tasks/domain/merge_item.dart';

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
  String? section,
  String? title,
  String? context,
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
    'section': ?section,
    'title': ?title,
    'context': ?context,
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

  Object? snoozedError;

  /// The rows still snoozed, like the daemon's `state=snoozed` (not counted in [listCalls]).
  @override
  Future<List<InboxItem>> listSnoozed({int limit = 200}) async {
    if (snoozedError != null) throw snoozedError!;
    final now = DateTime.now();
    return [for (final r in rows) ?InboxItem.tryParse(r)].where((i) => i.doneAt == null && i.isSnoozed(now)).toList();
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

/// The primary actions (Allow / Approve / Merge / Raise) without a daemon.
class FakeInboxActions implements InboxActions {
  final calls = <String>[];
  bool permissionWaiting = true;
  MergeItem? queueItem;
  Object? error;

  void _log(String c) {
    calls.add(c);
    if (error != null) throw error!;
  }

  @override
  Future<bool> answerPermission(String sessionId, {required bool allow}) async {
    _log('permission $sessionId $allow');
    return permissionWaiting;
  }

  @override
  Future<void> approveTicket(int id) async => _log('approve $id');

  @override
  Future<MergeItem?> mergeItem(String projectId, String itemId) async {
    _log('queue $projectId $itemId');
    return queueItem;
  }

  @override
  Future<void> merge(MergeItem item) async => _log('merge ${item.id} ${item.testedSha}');

  @override
  Future<void> raiseBudget(String taskId, double usd) async => _log('raise $taskId $usd');
}

/// Overrides that put fakes under the real [InboxNotifier]. The Working line's runs and the
/// primary actions are faked too, so no test reaches for the network through the Inbox.
List<Override> inboxOverrides(FakeInboxApi api, FakeConnector connector, {FakeInboxActions? actions, List<RunSummary> runs = const []}) => [
      inboxApiFactoryProvider.overrideWithValue((_) => api),
      eventsConnectorProvider.overrideWithValue(connector.call),
      inboxBackoffProvider.overrideWithValue((_) => const Duration(milliseconds: 10)),
      inboxActionsFactoryProvider.overrideWithValue((_) => actions ?? FakeInboxActions()),
      inboxRunningRunsProvider.overrideWithValue((_) async => runs),
    ];

/// Let queued microtasks and short timers run (real time).
Future<void> settle([int ms = 40]) => Future<void>.delayed(Duration(milliseconds: ms));

const inboxTestProjects = [
  Project(id: 'p1', path: '/w/demo-app', name: 'demo-app'),
  Project(id: 'p2', path: '/w/docs-site', name: 'docs-site'),
];

const phoneSize = Size(360, 800);
const desktopSize = Size(1280, 800);

/// An [InboxView] on fakes, started and settled. [opened] logs what the host was asked to open.
class InboxHarness {
  InboxHarness(this.api, this.events, this.actions, this.container);
  final FakeInboxApi api;
  final FakeConnector events;
  final FakeInboxActions actions;
  final ProviderContainer container;
  final opened = <String>[];
}

Future<InboxHarness> pumpInboxView(
  WidgetTester tester, {
  List<Map<String, dynamic>> rows = const [],
  Size size = phoneSize,
  List<Session> sessions = const [],
  List<RunSummary> runs = const [],
  FakeInboxActions? actions,
}) async {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = size;
  addTearDown(tester.view.reset);
  final api = FakeInboxApi()..rows = rows;
  final events = FakeConnector();
  final acts = actions ?? FakeInboxActions();
  final container = ProviderContainer(overrides: inboxOverrides(api, events, actions: acts, runs: runs));
  addTearDown(container.dispose);
  final h = InboxHarness(api, events, acts, container);
  await tester.pumpWidget(UncontrolledProviderScope(
    container: container,
    child: MaterialApp(
      home: Scaffold(
        body: InboxView(
          projects: inboxTestProjects,
          sessions: sessions,
          onOpenItem: (i) => h.opened.add('item ${i.id}'),
          onOpenSession: (s) => h.opened.add('session ${s.id}'),
          onRefresh: () async {},
        ),
      ),
    ),
  ));
  container.read(inboxProvider.notifier).start(testCreds);
  await settleInbox(tester);
  return h;
}

/// Real time for the fakes' timers and futures, then frames for the UI.
Future<void> settleInbox(WidgetTester tester, {int ms = 60}) async {
  await tester.runAsync(() => settle(ms));
  await tester.pump(const Duration(milliseconds: 50));
  await tester.pump(const Duration(milliseconds: 400));
}
