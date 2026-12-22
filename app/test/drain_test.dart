// "Restart safely" card (proposal 82). The JSON is the shape of drain.ts view().
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/core/theme.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/system/data/drain_api.dart';
import 'package:vibemobile/features/system/domain/drain_status.dart';
import 'package:vibemobile/features/system/presentation/drain_card.dart';

const idle = {'active': false, 'startedAt': null, 'deadline': null, 'ready': false, 'forced': false, 'sessions': [], 'work': []};

Map<String, dynamic> session(String id, String state, {String? title, String kind = 'claude'}) =>
    {'id': id, 'projectId': 'p', 'title': title, 'kind': kind, 'state': state};

Map<String, dynamic> active({
  bool ready = false,
  bool forced = false,
  List<Map<String, dynamic>> sessions = const [],
  List<Map<String, dynamic>> work = const [],
}) =>
    {
      'active': true,
      'startedAt': '2026-12-22T10:00:00.000Z',
      'deadline': '2026-12-22T10:10:00.000Z',
      'ready': ready,
      'forced': forced,
      'sessions': sessions,
      'work': work,
    };

/// Answers with [reply]: a JSON map, null (404) or an exception to throw.
class _FakeApi extends DrainApi {
  _FakeApi(this.reply) : super(Dio());
  Object? reply;
  int reads = 0, starts = 0, cancels = 0;

  Future<DrainStatus?> _answer() async {
    final r = reply;
    if (r is Exception) throw r;
    return r == null ? null : DrainStatus.fromJson(r as Map<String, dynamic>);
  }

  @override
  Future<DrainStatus?> status() {
    reads++;
    return _answer();
  }

  @override
  Future<DrainStatus?> start() {
    starts++;
    reply = active(sessions: [session('a', 'busy', title: 'Fix the bug')]);
    return _answer();
  }

  @override
  Future<DrainStatus?> cancel() {
    cancels++;
    reply = idle;
    return _answer();
  }
}

Future<void> pumpCard(WidgetTester tester, DrainApi api, {List<String>? opened, double width = 900}) async {
  await tester.binding.setSurfaceSize(Size(width, 1400));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await tester.pumpWidget(MaterialApp(
    theme: AppTheme.dark,
    home: Scaffold(
      body: ListView(children: [
        DrainCard(creds: const Creds('http://x', 't'), api: api, openSession: (id) async => opened?.add(id)),
      ]),
    ),
  ));
  await tester.pump();
}

Future<void> nextPoll(WidgetTester tester) async {
  await tester.pump(DrainCard.refresh);
  await tester.pump();
}

void main() {
  test('DrainStatus parses the daemon shape', () {
    final s = DrainStatus.fromJson(active(
      sessions: [session('a', 'waiting_owner'), session('t', 'terminal', kind: 'terminal')],
      work: [
        {'kind': 'verify', 'id': 't1', 'projectId': 'p', 'title': 'Step', 'state': 'verifying'},
        {'kind': 'merge', 'id': 'm1', 'projectId': 'p', 'title': null, 'state': 'testing'},
      ],
    ));
    expect(s.deadline, DateTime.utc(2026, 12, 22, 10, 10));
    expect(s.sessions.map((x) => x.title), ['Untitled chat', 'Untitled terminal']);
    expect([s.sessions[0].waitingOwner, s.sessions[0].running, s.sessions[1].running], [true, true, false]);
    expect(s.work.map((w) => '${w.title}: ${w.stateLabel}'), ['Step: Being verified', 'Untitled task: Being merged']);
    final i = DrainStatus.fromJson(idle);
    expect([i.active, i.ready, i.deadline], [false, false, null]);
  });

  testWidgets('idle: asks first, then starts; no polling while idle', (tester) async {
    final api = _FakeApi(idle);
    await pumpCard(tester, api);
    expect(find.text('Restart safely'), findsOneWidget);
    await nextPoll(tester);
    expect(api.reads, 1);

    await tester.tap(find.text('Prepare for restart'));
    await tester.pumpAndSettle();
    expect(find.textContaining('automatic work pauses'), findsOneWidget);
    await tester.tap(find.text('Not now'));
    await tester.pumpAndSettle();
    expect(api.starts, 0);

    await tester.tap(find.text('Prepare for restart'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Prepare'));
    await tester.pumpAndSettle();
    expect(api.starts, 1);
    expect(find.text('Fix the bug'), findsOneWidget);
    await nextPoll(tester);
    expect(api.reads, 2);
  });

  testWidgets('active: states in plain words, work items, deadline, no safe claim', (tester) async {
    await pumpCard(
      tester,
      _FakeApi(active(sessions: [
        session('a', 'busy', title: 'One'),
        session('b', 'safe', title: 'Two'),
        session('c', 'terminal', title: 'Shell', kind: 'terminal'),
      ], work: [
        {'kind': 'verify', 'id': 't1', 'projectId': 'p', 'title': 'Step', 'state': 'verifying'},
        {'kind': 'merge', 'id': 'm1', 'projectId': 'p', 'title': 'Branch', 'state': 'testing'},
      ])),
    );
    for (final t in ['One', 'Working', 'Two', 'Safe', 'Shell', 'Terminal', 'Step', 'Being verified', 'Branch', 'Being merged', 'Cancel']) {
      expect(find.text(t), findsOneWidget, reason: t);
    }
    expect(find.textContaining('Deadline: '), findsOneWidget);
    expect(find.text('Safe to restart'), findsNothing);
    expect(find.textContaining(RegExp('Restart now|Restart daemon')), findsNothing); // no restart button
  });

  testWidgets('a chat waiting for the owner opens on tap; others do not', (tester) async {
    final opened = <String>[];
    await pumpCard(tester, _FakeApi(active(sessions: [session('w', 'waiting_owner', title: 'Ask me'), session('b', 'busy', title: 'Busy one')])),
        opened: opened, width: 360);
    expect(find.text('Waiting for you'), findsOneWidget);
    await tester.tap(find.text('Busy one'));
    await tester.tap(find.text('Ask me'));
    expect(opened, ['w']);
  });

  testWidgets('ready and not forced: safe to restart, on the server', (tester) async {
    await pumpCard(tester, _FakeApi(active(ready: true, sessions: [session('a', 'safe', title: 'One')])));
    expect(find.text('Safe to restart'), findsOneWidget);
    expect(find.text('Restart the daemon on the server.'), findsOneWidget);
  });

  testWidgets('forced: names what is still running and never calls it safe', (tester) async {
    await pumpCard(
      tester,
      _FakeApi(active(ready: true, forced: true, sessions: [
        session('a', 'timed_out', title: 'Long test'),
        session('b', 'safe', title: 'Done'),
        session('c', 'terminal', title: 'Shell', kind: 'terminal'),
      ], work: [
        {'kind': 'merge', 'id': 'm1', 'projectId': 'p', 'title': 'Branch', 'state': 'testing'},
      ])),
      width: 360,
    );
    expect(find.text('Time ran out. Still running: Long test, Branch. Restarting now cuts this work off.'), findsOneWidget);
    expect(find.text('Ran out of time'), findsOneWidget);
    expect(find.textContaining('Safe to restart'), findsNothing);
  });

  testWidgets('cancel goes back to idle', (tester) async {
    final api = _FakeApi(active(sessions: [session('a', 'busy', title: 'One')]));
    await pumpCard(tester, api);
    await tester.tap(find.text('Cancel'));
    await tester.pump();
    expect(api.cancels, 1);
    expect(find.text('Prepare for restart'), findsOneWidget);
    expect(find.text('One'), findsNothing);
  });

  testWidgets('404 (older daemon): no card, no more polling', (tester) async {
    final api = _FakeApi(null);
    await pumpCard(tester, api);
    expect(find.text('Restart safely'), findsNothing);
    await nextPoll(tester);
    expect(api.reads, 1);
  });

  testWidgets('error: message shown, last state kept and marked old, recovers', (tester) async {
    final api = _FakeApi(active(ready: true, sessions: [session('a', 'safe', title: 'One')]));
    await pumpCard(tester, api);
    api.reply = Exception('server unreachable');
    await nextPoll(tester);
    expect(find.text('Old reading — server unreachable'), findsOneWidget);
    expect(find.text('One'), findsOneWidget);
    expect(find.text('Safe to restart'), findsNothing);
    expect(find.text('Was safe to restart at the last check'), findsOneWidget);
    api.reply = idle;
    await nextPoll(tester);
    expect(find.textContaining('Old reading'), findsNothing);
    expect(find.text('Prepare for restart'), findsOneWidget);
  });

  testWidgets('error on the first read: message, then the card', (tester) async {
    final api = _FakeApi(Exception('server unreachable'));
    await pumpCard(tester, api);
    expect(find.text('server unreachable'), findsOneWidget);
    api.reply = idle;
    await nextPoll(tester);
    expect(find.text('Prepare for restart'), findsOneWidget);
  });

  testWidgets('polling pauses under another route and stops on dispose', (tester) async {
    final api = _FakeApi(active(sessions: [session('a', 'busy', title: 'One')]));
    await pumpCard(tester, api);
    await nextPoll(tester);
    expect(api.reads, 2);
    final nav = tester.state<NavigatorState>(find.byType(Navigator));
    nav.push(MaterialPageRoute<void>(builder: (_) => const Scaffold()));
    await tester.pumpAndSettle();
    final covered = api.reads;
    await tester.pump(const Duration(seconds: 10));
    expect(api.reads, covered);
    nav.pop();
    await tester.pumpAndSettle();
    await nextPoll(tester);
    expect(api.reads, greaterThan(covered));
    await tester.pumpWidget(const SizedBox());
    final gone = api.reads;
    await tester.pump(const Duration(seconds: 10));
    expect(api.reads, gone);
  });
}
