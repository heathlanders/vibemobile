// Project page (proposal 79 U1b(d)): counts from fake APIs, ticket-state tap opens the
// filtered list, only live sessions listed, phone and desktop widths.

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/inbox/data/inbox_api.dart';
import 'package:vibemobile/features/inbox/domain/inbox_item.dart';
import 'package:vibemobile/features/projects/domain/project_overview.dart';
import 'package:vibemobile/features/projects/presentation/project_page.dart';
import 'package:vibemobile/features/runs/data/runs_api.dart';
import 'package:vibemobile/features/runs/domain/run.dart';
import 'package:vibemobile/features/sessions/data/session_api.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';
import 'package:vibemobile/features/tickets/data/ticket_api.dart';
import 'package:vibemobile/features/tickets/domain/ticket.dart';

const _creds = Creds('http://127.0.0.1:1', 't');
const _project = Project(id: 'p1', path: '/srv/web-shop', name: 'web-shop');

class _FakeInbox extends Fake implements InboxApi {
  _FakeInbox(this.items);
  final List<InboxItem> items;
  @override
  Future<List<InboxItem>> listOpen({int limit = 200}) async => items;
}

class _FakeTickets extends Fake implements TicketApi {
  _FakeTickets(this.rows);
  final List<TicketRow> rows;
  final calls = <String>[];
  @override
  Future<List<TicketRow>> list(String projectId, {bool includeRejected = false}) async {
    calls.add('list $projectId');
    return rows;
  }
}

class _FakeRuns extends Fake implements RunsApi {
  _FakeRuns(this.runs, {this.fail = false});
  final List<RunSummary> runs;
  final bool fail;
  @override
  Future<List<RunSummary>> list({String? projectId}) async => fail ? throw Exception('404') : runs;
}

class _FakeSessions extends Fake implements SessionApi {
  _FakeSessions(this.list);
  final List<Session> list;
  @override
  Future<List<Session>> sessions(String projectId) async => list;
}

final _t0 = DateTime.now().subtract(const Duration(hours: 1));

InboxItem _inbox(String id, String? project, {DateTime? done}) => InboxItem(
      id: id,
      kind: 'permission',
      projectId: project,
      targetKind: 'session',
      targetId: 's1',
      createdAt: _t0,
      updatedAt: _t0,
      doneAt: done,
    );

TicketRow _ticket(int id, String state) =>
    TicketRow(id: id, number: id, type: 'bug', state: state, title: 'Ticket $id', createdAt: _t0, updatedAt: _t0);

Session _session(String id, String status, {String? title}) =>
    Session(id: id, projectId: 'p1', kind: 'claude', status: status, createdAt: _t0.toIso8601String(), title: title);

final _tickets = [
  _ticket(1, 'proposed'),
  _ticket(2, 'proposed'),
  _ticket(3, 'approved'),
  _ticket(4, 'ready_for_review'),
];

final _sessions = [
  _session('s1', 'live', title: 'lead'),
  _session('s2', 'live', title: 'nightly ci'),
  _session('s3', 'exited', title: 'old one'),
  _session('s4', 'exited', title: 'older one'),
];

Future<_FakeTickets> _pump(WidgetTester tester, Size size, {bool runsFail = false, void Function(Project)? onArchived, void Function(Session)? onSession}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final tickets = _FakeTickets(_tickets);
  await tester.pumpWidget(MaterialApp(
    home: ProjectPage(
      creds: _creds,
      project: _project,
      onOpenArchivedSessions: onArchived,
      onOpenSession: onSession,
      inboxApi: _FakeInbox([
        _inbox('a', 'p1'),
        _inbox('b', 'p1'),
        _inbox('c', 'p1', done: _t0),
        _inbox('d', 'other'),
      ]),
      ticketApi: tickets,
      runsApi: _FakeRuns([
        const RunSummary(id: 'r1', projectId: 'p1', title: 'T1 build', state: 'running'),
        const RunSummary(id: 'r2', projectId: 'p1', title: 'finished', state: 'done'),
      ], fail: runsFail),
      sessionApi: _FakeSessions(_sessions),
    ),
  ));
  await tester.pumpAndSettle();
  return tickets;
}

const _phone = Size(400, 900);
const _desktop = Size(1200, 900);

void main() {
  for (final (name, size) in [('phone', _phone), ('desktop', _desktop)]) {
    testWidgets('$name: header counts render from the fakes', (tester) async {
      await _pump(tester, size);
      expect(find.text('Needs you 2'), findsOneWidget); // done row and other project left out
      expect(find.text('Runs 1 active'), findsOneWidget);
      expect(find.text('Sessions 2 live'), findsOneWidget);
      expect(find.text('Last activity 1h'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('$name: tickets by state, in order, with counts', (tester) async {
      await _pump(tester, size);
      final proposed = find.byKey(const Key('ticket-state-proposed'));
      expect(find.descendant(of: proposed, matching: find.text('Proposed')), findsOneWidget);
      expect(find.descendant(of: proposed, matching: find.text('2')), findsOneWidget);
      expect(find.byKey(const Key('ticket-state-approved')), findsOneWidget);
      expect(find.byKey(const Key('ticket-state-ready_for_review')), findsOneWidget);
      expect(find.byKey(const Key('ticket-state-in_progress')), findsNothing);
      expect(tester.getTopLeft(proposed).dy, lessThan(tester.getTopLeft(find.byKey(const Key('ticket-state-approved'))).dy));
    });

    testWidgets('$name: only live sessions are listed; old ones are a count', (tester) async {
      await _pump(tester, size);
      expect(find.text('lead'), findsOneWidget);
      expect(find.text('nightly ci'), findsOneWidget);
      expect(find.text('old one'), findsNothing);
      expect(find.text('older one'), findsNothing);
      expect(find.text('Old sessions (2)'), findsOneWidget);
      expect(find.text('T1 build'), findsOneWidget);
      expect(find.text('finished'), findsNothing);
    });

    testWidgets('$name: links to Tasks, Notes, Settings and Discord admin', (tester) async {
      await _pump(tester, size);
      for (final l in ['Tasks', 'Notes', 'Settings (test command)', 'Discord admin']) {
        expect(find.text(l), findsOneWidget);
      }
    });
  }

  testWidgets('desktop puts tickets and runs side by side; phone stacks them', (tester) async {
    await _pump(tester, _desktop);
    final t = tester.getTopLeft(find.byKey(const Key('ticket-state-proposed')));
    final s = tester.getTopLeft(find.byKey(const Key('project-session-s1')));
    expect(s.dx, greaterThan(t.dx));

    await _pump(tester, _phone);
    final t2 = tester.getTopLeft(find.byKey(const Key('ticket-state-proposed')));
    final s2 = tester.getTopLeft(find.byKey(const Key('project-session-s1')));
    expect(s2.dx, t2.dx);
    expect(s2.dy, greaterThan(t2.dy));
  });

  testWidgets('tapping a ticket state opens the list filtered to that state', (tester) async {
    final api = await _pump(tester, _phone);
    await tester.tap(find.byKey(const Key('ticket-state-proposed')));
    await tester.pumpAndSettle();
    expect(find.byType(ProjectTicketsByStateScreen), findsOneWidget);
    expect(find.text('Proposed · web-shop'), findsOneWidget);
    expect(find.text('Ticket 1'), findsOneWidget);
    expect(find.text('Ticket 2'), findsOneWidget);
    expect(find.text('Ticket 3'), findsNothing);
    expect(find.text('Ticket 4'), findsNothing);
    expect(api.calls, contains('list p1'));
  });

  testWidgets('old sessions count calls the archived-sessions callback', (tester) async {
    Project? opened;
    await _pump(tester, _phone, onArchived: (p) => opened = p);
    await tester.tap(find.text('Old sessions (2)'));
    await tester.pump();
    expect(opened?.id, 'p1');
  });

  testWidgets('tapping a live session calls the host session opener', (tester) async {
    Session? opened;
    await _pump(tester, _phone, onSession: (s) => opened = s);
    await tester.tap(find.text('lead'));
    await tester.pump();
    expect(opened?.id, 's1');
  });

  testWidgets('a failing source blanks only its count', (tester) async {
    await _pump(tester, _phone, runsFail: true);
    expect(find.text('Runs — active'), findsOneWidget);
    expect(find.text("Couldn't load runs"), findsOneWidget);
    expect(find.text('Sessions 2 live'), findsOneWidget);
  });

  test('ticketsByState keeps unknown states after the known ones', () {
    final o = ProjectOverview(project: _project, tickets: [_ticket(1, 'weird'), _ticket(2, 'merged'), _ticket(3, 'proposed')]);
    expect(o.ticketsByState.keys, ['proposed', 'merged', 'weird']);
  });
}
