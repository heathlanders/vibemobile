// Proposal 84 L4: pill diet. At most one status pill per row or header on the project page,
// ticket list and detail, phone panel, chat header, sessions list and runs; what left the pill
// is plain text or behind one tap. Fake APIs only; nothing here ran on a device.
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:vibemobile/core/reconnect.dart';
import 'package:vibemobile/core/theme.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/chat/presentation/chat_screen.dart';
import 'package:vibemobile/features/chat/presentation/chat_session_controller.dart';
import 'package:vibemobile/features/inbox/data/inbox_api.dart';
import 'package:vibemobile/features/inbox/domain/inbox_item.dart';
import 'package:vibemobile/features/phone/presentation/phone_shell.dart';
import 'package:vibemobile/features/projects/presentation/project_page.dart';
import 'package:vibemobile/features/runs/data/runs_api.dart';
import 'package:vibemobile/features/runs/domain/governor.dart';
import 'package:vibemobile/features/runs/domain/run.dart';
import 'package:vibemobile/features/runs/presentation/run_widgets.dart';
import 'package:vibemobile/features/runs/presentation/runs_screen.dart';
import 'package:vibemobile/features/sessions/data/session_api.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';
import 'package:vibemobile/features/sessions/presentation/project_sessions_screen.dart';
import 'package:vibemobile/features/tasks/data/task_api.dart';
import 'package:vibemobile/features/tasks/domain/merge_item.dart';
import 'package:vibemobile/features/tickets/data/ticket_api.dart';
import 'package:vibemobile/features/tickets/data/ticket_review_api.dart';
import 'package:vibemobile/features/tickets/domain/ticket.dart';
import 'package:vibemobile/features/tickets/presentation/ticket_detail_screen.dart';
import 'package:vibemobile/features/tickets/presentation/ticket_list_panel.dart';

import '../screenshots/fakes.dart';
import 'inbox_fakes.dart';

const _creds = Creds('http://127.0.0.1:1', 't');
const _project = Project(id: 'p1', path: '/srv/web-shop', name: 'web-shop');
final _t0 = DateTime.now().subtract(const Duration(hours: 1));

/// Status pills on screen: the pill widgets, not the filter chips and selection controls.
int _pills() =>
    find.byType(Chip).evaluate().length + find.byType(ActionChip).evaluate().length + find.byType(StateChip).evaluate().length;

int _pillsIn(Finder scope) =>
    find.descendant(of: scope, matching: find.byType(Chip)).evaluate().length +
    find.descendant(of: scope, matching: find.byType(ActionChip)).evaluate().length +
    find.descendant(of: scope, matching: find.byType(StateChip)).evaluate().length;


void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('project page', () {
    Future<void> pump(WidgetTester tester, {required int needsYou}) async {
      tester.view.physicalSize = const Size(400, 900);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(MaterialApp(
        home: ProjectPage(
          creds: _creds,
          project: _project,
          inboxApi: _FakeInbox(needsYou),
          ticketApi: _FakeTickets([_ticketRow(1, 'approved'), _ticketRow(2, 'proposed')]),
          runsApi: _FakeRuns(),
          sessionApi: _FakeSessions(),
        ),
      ));
      await tester.pumpAndSettle();
    }

    testWidgets('Needs you is the one pill; runs and sessions are quiet text', (tester) async {
      await pump(tester, needsYou: 2);
      expect(_pills(), 1);
      expect(find.widgetWithText(Chip, 'Needs you 2'), findsOneWidget);
      expect(find.text('Runs 1 active'), findsOneWidget);
      expect(find.text('Sessions 1 live'), findsOneWidget);
      expect(find.byType(Chip), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('nothing waiting: no pill at all, the zero is still stated', (tester) async {
      await pump(tester, needsYou: 0);
      expect(_pills(), 0);
      expect(find.text('Needs you 0'), findsOneWidget);
      expect(find.text('Runs 1 active'), findsOneWidget);
    });
  });

  // ---- tickets ----

  group('tickets', () {
    final built = '2026-12-19T10:00:00Z';
    Map<String, dynamic> row(int id, String state, {String? builtAt, String priority = 'none', int? mergedInto}) => {
          'id': id,
          'number': id,
          'type': 'bug',
          'state': state,
          'title': 'Ticket $id',
          'createdAt': '2026-12-01T10:00:00Z',
          'updatedAt': DateTime.now().subtract(const Duration(hours: 1)).toUtc().toIso8601String(),
          'hasChannel': true,
          'builtAt': builtAt,
          'priority': priority,
          'mergedInto': mergedInto,
        };

    Future<void> openDetail(WidgetTester tester, Map<String, dynamic> r, {int? mergedIntoId}) async {
      final api = _TicketDetailApi({
        'ticket': {...r, 'projectId': 'p1', 'summary': 's', 'text': 't', 'mergedIntoId': mergedIntoId, 'links': {'related': null, 'regressionOf': null}},
        'events': <Object>[],
        'hasMore': false,
      });
      tester.view.physicalSize = const Size(500, 1000);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(MaterialApp(home: TicketDetailScreen(creds: testCreds, ticketId: 7, api: api, reviewApi: _Review(), members: const {})));
      await tester.pumpAndSettle();
    }

    testWidgets('list rows carry no pill; the built mark and the filters stay', (tester) async {
      final api = _TicketDetailApi(null)..rows = [row(1, 'approved', builtAt: built), row(2, 'in_progress'), row(3, 'proposed', priority: 'urgent')];
      await tester.pumpWidget(MaterialApp(home: Scaffold(body: TicketListPanel(creds: testCreds, project: _project, api: api, reviewApi: _Review()))));
      await tester.pumpAndSettle();
      expect(find.byType(ListTile), findsNWidgets(3));
      for (final t in tester.widgetList<ListTile>(find.byType(ListTile))) {
        expect(_pillsIn(find.byWidget(t)), 0);
      }
      expect(find.byIcon(Icons.build_circle_outlined), findsOneWidget); // the built mark
      expect(find.widgetWithText(FilterChip, 'Built — awaiting review (1)'), findsOneWidget);
      expect(find.widgetWithText(FilterChip, 'Show rejected'), findsOneWidget);
      await tester.longPress(find.text('Ticket 1')); // selection still starts on a long press
      await tester.pumpAndSettle();
      expect(find.text('1 selected'), findsOneWidget);
      expect(find.text('Close as done'), findsOneWidget);
    });

    testWidgets('detail: one pill, the state; type and age are text', (tester) async {
      await openDetail(tester, row(7, 'approved'));
      expect(_pills(), 1);
      expect(find.widgetWithText(Chip, 'Approved'), findsOneWidget);
      expect(find.textContaining('Bug · '), findsOneWidget);
    });

    testWidgets('detail: built and open, the Built pill is the only one and the state is text', (tester) async {
      await openDetail(tester, row(7, 'approved', builtAt: built));
      expect(_pills(), 1);
      expect(find.widgetWithText(Chip, 'Built — awaiting your review'), findsOneWidget);
      expect(find.textContaining('Approved · Bug · '), findsOneWidget);
      expect(find.widgetWithText(FilledButton, 'Close'), findsOneWidget);
      expect(find.widgetWithText(OutlinedButton, 'Not done'), findsOneWidget);
    });

    testWidgets('detail: urgent stays visible at the top, merged-into is one tap', (tester) async {
      await openDetail(tester, row(7, 'merged', priority: 'urgent', mergedInto: 3), mergedIntoId: 30);
      expect(_pills(), 1);
      expect(find.text('Urgent'), findsOneWidget); // the priority control shows it
      expect(tester.widget<Icon>(find.byIcon(Icons.flag_outlined)).color, Theme.of(tester.element(find.byType(Scaffold).first)).colorScheme.error);
      expect(find.widgetWithText(TextButton, 'Merged into #3'), findsOneWidget);
      expect(tester.getSize(find.widgetWithText(TextButton, 'Merged into #3')).height, greaterThanOrEqualTo(40));
    });
  });

  // ---- phone panel and sessions list ----

  group('sessions', () {
    Map<String, dynamic> session(String id, String title, {String status = 'live', String tags = ''}) => {
          'id': id,
          'project_id': 'p1',
          'kind': 'claude',
          'status': status,
          'created_at': '2026-10-01T09:00:00Z',
          'title': title,
          'tags': tags,
        };
    final routes = <String, Object>{
      '/projects': [
        {'id': 'p1', 'path': '/workspace/demo-app', 'name': 'demo-app', 'last_active': '2026-10-10T09:00:00Z'},
      ],
      '/sessions': [
        session('s1', 'Login flow', tags: 'wip,auth'),
        session('s2', 'Dead end', status: 'idle'),
      ],
      '/presets': {'presets': []},
    };

    Future<void> settle(WidgetTester tester) async {
      for (var i = 0; i < 3; i++) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
        await tester.pump(const Duration(milliseconds: 100));
      }
      await tester.pump(const Duration(milliseconds: 300));
    }

    testWidgets('sessions list: tags are quiet text, no pill on any row; the tag filter is one tap', (tester) async {
      tester.view.physicalSize = const Size(412, 915);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      HttpOverrides.global = FakeHttp(routes);
      addTearDown(() => HttpOverrides.global = null);
      await tester.pumpWidget(MaterialApp(home: ProjectSessionsScreen(creds: creds, project: _project)));
      await settle(tester);
      expect(find.text('Login flow'), findsOneWidget);
      expect(_pills(), 0);
      expect(find.textContaining('#wip #auth'), findsOneWidget);
      // The tag filter chips are controls: one tap narrows the list.
      await tester.tap(find.widgetWithText(FilterChip, 'auth'));
      await tester.pump();
      expect(find.text('Dead end'), findsNothing);
      expect(find.text('Login flow'), findsOneWidget);
    });

    testWidgets('phone panel: each session row has one status mark and no pill', (tester) async {
      tester.view.physicalSize = const Size(412, 915);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      HttpOverrides.global = FakeHttp(routes);
      addTearDown(() => HttpOverrides.global = null);
      final inbox = FakeInboxApi();
      final container = ProviderContainer(overrides: inboxOverrides(inbox, FakeConnector()));
      addTearDown(container.dispose);
      await tester.pumpWidget(UncontrolledProviderScope(container: container, child: const MaterialApp(home: PhoneShell(creds: creds))));
      await settle(tester);
      final row = find.widgetWithText(ListTile, 'Login flow');
      expect(row, findsOneWidget);
      expect(_pillsIn(row), 0);
      expect(find.descendant(of: row, matching: find.byIcon(Icons.circle)), findsOneWidget); // the live dot
      expect(find.descendant(of: row, matching: find.byType(Chip)), findsNothing);
    });
  });

  // ---- chat header ----

  group('chat header', () {
    Future<ChatSessionController> pump(WidgetTester tester, {required ConnState state, bool limit = false, bool external = false, bool messages = true}) async {
      final c = ChatSessionController(url: Uri.parse('ws://x/session/s1'), token: 't');
      if (messages) {
        c.applyFrame({
          't': 'history',
          'messages': [
            {'role': 'user', 'content': 'go'},
          ],
        });
      }
      if (limit) c.applyFrame({'t': 'limit_wait', 'resetsAt': '2026-11-04T05:00:00.000Z', 'continueAt': null});
      if (external) c.applyFrame({'t': 'external', 'status': 'idle', 'canReply': true});
      c.state = state;
      addTearDown(c.dispose);
      await tester.pumpWidget(ProviderScope(
        child: MaterialApp(
          theme: AppTheme.dark,
          home: ChatScreen(
            creds: _creds,
            session: const Session(id: 's1', projectId: 'p', kind: 'claude', status: 'live', createdAt: 't'),
            controller: c,
          ),
        ),
      ));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pump(const Duration(milliseconds: 300));
      return c;
    }

    Color? fill(WidgetTester tester, Finder text) =>
        tester.widget<Container>(find.ancestor(of: text, matching: find.byType(Container)).first).color;

    testWidgets('live, limit and PC mirror: the limit is the one band, the PC line is quiet text', (tester) async {
      await pump(tester, state: ConnState.live, limit: true, external: true);
      final limit = find.textContaining('Usage limit hit');
      final pc = find.textContaining('Running on PC');
      expect(limit, findsOneWidget);
      expect(pc, findsOneWidget); // nothing hidden
      expect(fill(tester, limit), isNotNull);
      expect(fill(tester, pc), isNull);
      expect(_pillsIn(find.byType(AppBar)), 0);
    });

    testWidgets('reconnecting: the connection band wins; limit and offline fall to quiet lines', (tester) async {
      await pump(tester, state: ConnState.reconnecting, limit: true);
      expect(find.text('Reconnecting…'), findsOneWidget);
      expect(find.text('Retry now'), findsOneWidget); // the action stays one tap away
      expect(fill(tester, find.textContaining('Usage limit hit')), isNull);
      expect(find.text('Offline — showing cached transcript'), findsOneWidget);
      expect(fill(tester, find.text('Offline — showing cached transcript')), isNull);
    });

    testWidgets('a lone status keeps its band', (tester) async {
      await pump(tester, state: ConnState.live, external: true);
      expect(fill(tester, find.textContaining('Running on PC')), isNotNull);
    });
  });

  // ---- runs ----

  group('runs', () {
    Map<String, dynamic> step(String key, String state) => {
          'task_id': 't_$key',
          'key': key,
          'title': 'Step $key',
          'state': state,
          'task_state': 'running',
          'session_id': null,
          'cost_usd': 0.5,
          'deps': <String>[],
          'scope': ['lib/'],
          'verification': null,
        };

    testWidgets('a lane card shows one pill: budget paused outranks the step state, which turns to text', (tester) async {
      tester.view.physicalSize = const Size(1600, 1400);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final api = _RunsFake(
        runs: [
          {'id': 'r1', 'project_id': 'p1', 'orchestrator_session_id': 's_o', 'title': 'Run r1', 'state': 'running', 'created_at': '2026-12-16T10:00:00Z', 'updated_at': '2026-12-16T10:00:00Z', 'steps': {'total': 2}, 'events': <Object>[]},
        ],
        detail: {
          'id': 'r1',
          'project_id': 'p1',
          'title': 'Run r1',
          'state': 'running',
          'steps': [step('a', 'running'), step('b', 'running')],
          'events': <Object>[],
        },
        paused: [
          {'taskId': 't_a', 'spentUsd': 5.2, 'capUsd': 5},
        ],
      );
      await tester.pumpWidget(MaterialApp(home: RunsScreen(creds: _creds, api: api, tasks: _NoTasks(), sessions: _NoSessions())));
      await tester.pump();
      await tester.pump();
      final paused = find.byKey(const ValueKey('lane-t_a'));
      final plain = find.byKey(const ValueKey('lane-t_b'));
      expect(paused, findsOneWidget);
      expect(_pillsIn(paused), 1);
      expect(find.descendant(of: paused, matching: find.text('budget paused')), findsOneWidget);
      expect(find.descendant(of: paused, matching: find.text('running')), findsOneWidget); // now plain text
      expect(find.descendant(of: paused, matching: find.byType(StateChip)), findsOneWidget);
      expect(_pillsIn(plain), 1);
      expect(find.descendant(of: plain, matching: find.text('running')), findsOneWidget);
      expect(find.widgetWithText(TextButton, 'Raise budget'), findsOneWidget); // the action stays
      // Runs list rows: one pill each.
      expect(_pillsIn(find.widgetWithText(Card, 'Run r1')), 1);
    });
  });
}

// ---- fakes ----

TicketRow _ticketRow(int id, String state) =>
    TicketRow(id: id, number: id, type: 'bug', state: state, title: 'Ticket $id', createdAt: _t0, updatedAt: _t0);

class _FakeInbox extends Fake implements InboxApi {
  _FakeInbox(this.n);
  final int n;
  @override
  Future<List<InboxItem>> listOpen({int limit = 200}) async => [
        for (var i = 0; i < n; i++)
          InboxItem(id: 'i$i', kind: 'permission', projectId: 'p1', targetKind: 'session', targetId: 's1', createdAt: _t0, updatedAt: _t0),
      ];
}

class _FakeTickets extends Fake implements TicketApi {
  _FakeTickets(this.rows);
  final List<TicketRow> rows;
  @override
  Future<List<TicketRow>> list(String projectId, {bool includeRejected = false}) async => rows;
}

class _FakeRuns extends Fake implements RunsApi {
  @override
  Future<List<RunSummary>> list({String? projectId}) async => [const RunSummary(id: 'r1', projectId: 'p1', title: 'T1 build', state: 'running')];
}

class _FakeSessions extends Fake implements SessionApi {
  @override
  Future<List<Session>> sessions(String projectId) async =>
      [Session(id: 's1', projectId: 'p1', kind: 'claude', status: 'live', createdAt: _t0.toIso8601String(), title: 'lead')];
}

class _TicketDetailApi extends Fake implements TicketApi {
  _TicketDetailApi(this.detail);
  final Map<String, dynamic>? detail;
  List<Map<String, dynamic>> rows = [];
  @override
  Future<List<TicketRow>> list(String projectId, {bool includeRejected = false}) async => [for (final j in rows) ?TicketRow.tryParse(j)];
  @override
  Future<TicketDetail?> get(int id, {int? before, int? limit}) async => TicketDetail.tryParse(detail);
}

class _Review implements TicketReviewApi {
  @override
  Future<void> clearBuilt(int id) async {}
  @override
  Future<List<TicketBatchResult>> batch(String projectId, String action, List<int> ids) async => [];
}

class _RunsFake extends RunsApi {
  _RunsFake({required this.runs, required this.detail, this.paused = const []}) : super(Dio());
  final List<Map<String, dynamic>> runs;
  final Map<String, dynamic> detail;
  final List<Map<String, dynamic>> paused;
  @override
  Future<List<RunSummary>> list({String? projectId}) async => [for (final r in runs) RunSummary.fromJson(r)];
  @override
  Future<RunDetail> get(String id) async => RunDetail.fromJson(detail);
  @override
  Future<Governor> governor() async => Governor.fromJson({
        'enabled': true,
        'readings': {'memTotal': 1, 'memAvailable': 1, 'swapUsedPct': 1.0, 'cgroup': null, 'cgroupPct': null},
        'headroom': {'ok': true, 'reasons': <String>[]},
        'heavy': {'used': 1, 'total': 2, 'waiting': 1},
        'queue': <Object>[],
        'plan': {'fiveHourPct': 42.0, 'weeklyPct': 17.0, 'maxPct': 90, 'paused': false},
        'spend': {'day': null, 'pausedTasks': paused},
      });
}

class _NoTasks extends TaskApi {
  _NoTasks() : super(Dio());
  @override
  Future<List<MergeItem>> listQueue(String projectId) async => const [];
}

class _NoSessions extends SessionApi {
  _NoSessions() : super(Dio());
  @override
  Future<List<Project>> projects() async => [_project];
}
