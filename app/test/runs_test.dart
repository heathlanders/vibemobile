import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/dashboard/presentation/desktop_shell.dart';
import 'package:vibemobile/features/inbox/domain/inbox_item.dart';
import 'package:vibemobile/features/inbox/presentation/inbox_nav.dart';
import 'package:vibemobile/features/notifications/domain/inbox_push.dart';
import 'package:vibemobile/features/settings/presentation/devices_screen.dart';
import 'package:vibemobile/features/runs/data/runs_api.dart';
import 'package:vibemobile/features/runs/domain/governor.dart';
import 'package:vibemobile/features/runs/domain/run.dart';
import 'package:vibemobile/features/runs/presentation/budget_dialog.dart';
import 'package:vibemobile/features/runs/presentation/governor_gauge.dart';
import 'package:vibemobile/features/runs/presentation/run_detail_screen.dart';
import 'package:vibemobile/features/runs/presentation/runs_screen.dart';
import 'package:vibemobile/features/sessions/data/session_api.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';
import 'package:vibemobile/features/tasks/data/task_api.dart';
import 'package:vibemobile/features/tasks/domain/merge_item.dart';
import 'package:vibemobile/features/tasks/presentation/merge_approval_screen.dart';
import 'package:vibemobile/features/usage/presentation/plan_usage_meter.dart';
import 'package:vibemobile/features/usage/presentation/usage_screen.dart';

import 'inbox_fakes.dart';

const _creds = Creds('http://127.0.0.1:1', 't');

Map<String, dynamic> _step(String key, String state, {List<String> deps = const [], Object? verification, String? session, double cost = 0.5}) => {
      'task_id': 't_$key',
      'key': key,
      'title': 'Step $key',
      'state': state,
      'task_state': 'running',
      'session_id': session,
      'cost_usd': cost,
      'deps': deps,
      'scope': ['lib/'],
      'verification': verification,
    };

Map<String, dynamic> _run(String id, String state, {String project = 'p1', List<Map<String, dynamic>> steps = const []}) => {
      'id': id,
      'project_id': project,
      'orchestrator_session_id': 's_o',
      'title': 'Run $id',
      'state': state,
      'created_at': '2026-12-16T10:00:00Z',
      'updated_at': '2026-12-16T10:00:00Z',
      'steps': {'total': steps.length},
      'events': <Object>[],
    };

final _verification = {
  'cycle': 2,
  'decision': 'retry',
  'reason': 'Spec reviewer: missing the null case',
  'tests': 'pass',
  'reviewers': [
    {'reviewer': 'spec', 'verdict': 'fail', 'findings': []},
  ],
  'findings': [
    {'source': 'spec', 'severity': 'high', 'file': 'lib/a.dart', 'line': 7, 'claim': 'null not handled', 'evidence': 'x', 'judgement': 'confirmed', 'reason': 'seen'},
    {'source': 'standards', 'severity': 'low', 'file': 'lib/b.dart', 'claim': 'naming nit', 'evidence': 'y', 'judgement': 'rejected', 'reason': 'not in CLAUDE.md'},
  ],
  'cost_usd': 0.3,
};

Map<String, dynamic> _gov({Object? plan = const {'fiveHourPct': 42.0, 'weeklyPct': 17.0, 'maxPct': 90, 'paused': false}, Object? cgroup, List<Map<String, dynamic>> paused = const []}) => {
      'enabled': true,
      'readings': {
        'memTotal': 32 * 1024 * 1024 * 1024,
        'memAvailable': 8 * 1024 * 1024 * 1024,
        'swapUsedPct': 14.8,
        'cgroup': cgroup,
        'cgroupPct': null,
      },
      'headroom': {'ok': true, 'reasons': <String>[]},
      'heavy': {'used': 1, 'total': 2, 'waiting': 1},
      'queue': <Object>[],
      'plan': plan,
      'spend': {'day': null, 'pausedTasks': paused},
    };

MergeItem _merge(String taskId, {String state = 'awaiting_approval'}) =>
    MergeItem.fromJson({'id': 'm_$taskId', 'project_id': 'p1', 'task_id': taskId, 'state': state, 'tested_sha': 'b' * 40, 'result': {}});

class _Recorder extends Interceptor {
  _Recorder(this.body, {this.status = 200});
  final Object? body;
  final int status;
  final calls = <RequestOptions>[];

  @override
  void onRequest(RequestOptions o, RequestInterceptorHandler h) {
    calls.add(o);
    h.resolve(Response(requestOptions: o, statusCode: status, data: body));
  }
}

(RunsApi, _Recorder) _api(Object? body, {int status = 200}) {
  final rec = _Recorder(body, status: status);
  return (RunsApi(Dio()..interceptors.add(rec)), rec);
}

class _FakeRuns extends RunsApi {
  _FakeRuns({this.runs = const [], this.details = const {}, this.gov}) : super(Dio());
  final List<Map<String, dynamic>> runs;
  final Map<String, Map<String, dynamic>> details;
  Map<String, dynamic>? gov;
  final raised = <(String?, double)>[];

  @override
  Future<List<RunSummary>> list({String? projectId}) async => [for (final r in runs) RunSummary.fromJson(r)];
  @override
  Future<RunDetail> get(String id) async => RunDetail.fromJson(details[id]!);
  @override
  Future<Governor> governor() async => Governor.fromJson(gov ?? _gov());
  @override
  Future<void> raiseBudget({required String taskId, required double usd}) async => raised.add((taskId, usd));
}

class _FakeTasks extends TaskApi {
  _FakeTasks(this.queue) : super(Dio());
  final List<MergeItem> queue;
  @override
  Future<List<MergeItem>> listQueue(String projectId) async => queue;
}

class _FakeSessions extends SessionApi {
  _FakeSessions() : super(Dio());
  @override
  Future<List<Project>> projects() async => [const Project(id: 'p1', path: '/x/proj', name: 'Proj')];
}

void main() {
  group('parsing', () {
    test('a run with null verification, unknown states and missing fields', () {
      final d = RunDetail.fromJson({
        'id': 'r1',
        'project_id': 'p1',
        'title': 'T',
        'state': 'paused-by-future-daemon',
        'steps': [
          _step('a', 'brand_new_state'),
          {'key': 'b'}, // nearly empty
        ],
        'events': [
          {'id': 1, 'ts': '2026-12-16T10:00:00Z', 'kind': 'run_created', 'task_id': null, 'data': {}},
        ],
      });
      expect(d.run.state, 'paused-by-future-daemon');
      expect(d.steps[0].state, 'brand_new_state');
      expect(d.steps[0].verification, isNull);
      expect(d.steps[1].title, 'b');
      expect(d.steps[1].deps, isEmpty);
      expect(d.events.single.kind, 'run_created');
    });

    test('verification keeps findings, tests and the reason', () {
      final s = RunStep.fromJson(_step('a', 'running', verification: _verification));
      final v = s.verification!;
      expect(v.cycle, 2);
      expect(v.tests, 'pass');
      expect(v.reviewers, ['spec']);
      expect(v.findings.map((f) => f.judgement), ['confirmed', 'rejected']);
      expect(v.findings.first.line, 7);
      expect(v.findings.last.rejected, isTrue);
    });

    test('run list counts', () {
      final r = RunSummary.fromJson({..._run('r1', 'running'), 'steps': {'total': 3, 'running': 1, 'completed': 2}});
      expect(r.total, 3);
      expect(r.countsLabel, '3 steps · 1 running · 2 completed');
    });

    test('governor tolerates plan null, spend.day null and cgroup null', () {
      final g = Governor.fromJson(_gov(plan: null));
      expect(g.plan, isNull);
      expect(g.cgroupPct, isNull);
      expect(g.heavyWaiting, 1);
      expect(Governor.fromJson(const {}).headroomOk, isTrue);
    });

    test('Session.orchestrator reads the daemon row (0/1)', () {
      Map<String, dynamic> row(Object? o) => {'id': 's', 'project_id': 'p', 'kind': 'claude', 'status': 'live', 'created_at': 'x', 'orchestrator': o};
      expect(Session.fromJson(row(1)).orchestrator, isTrue);
      expect(Session.fromJson(row(0)).orchestrator, isFalse);
      expect(Session.fromJson({...row(0)}..remove('orchestrator')).orchestrator, isFalse);
    });

    test('stepsInOrder puts dependencies first and indents by depth', () {
      final steps = [
        RunStep.fromJson(_step('c', 'waiting', deps: ['b'])),
        RunStep.fromJson(_step('b', 'waiting', deps: ['a'])),
        RunStep.fromJson(_step('a', 'waiting')),
      ];
      expect(stepsInOrder(steps).map((e) => (e.$1.key, e.$2)).toList(), [('a', 0), ('b', 1), ('c', 2)]);
    });
  });

  group('lanes', () {
    RunStep st(String state) => RunStep.fromJson(_step('a', state));

    test('each rule', () {
      expect(laneOf(st('waiting'), paused: false), Lane.working);
      expect(laneOf(st('running'), paused: false), Lane.working);
      expect(laneOf(st('verifying'), paused: false), Lane.review);
      expect(laneOf(st('failed'), paused: false), Lane.needsYou);
      expect(laneOf(st('incomplete'), paused: false), Lane.needsYou);
      expect(laneOf(st('running'), paused: true), Lane.needsYou);
      expect(laneOf(st('completed'), paused: false), isNull);
      expect(laneOf(st('completed'), paused: false, mergeItem: _merge('t_a')), Lane.readyToMerge);
      expect(laneOf(st('completed'), paused: false, mergeItem: _merge('t_a', state: 'merged')), isNull);
      expect(laneOf(st('skipped'), paused: false), isNull);
      expect(laneOf(st('cancelled'), paused: false), isNull);
      expect(laneOf(st('something_new'), paused: false), isNull);
    });

    test('assignLanes: running, failed and done runs (done = all steps completed, merge still pending); queue and paused tasks applied', () {
      RunDetail d(String id, String state, List<Map<String, dynamic>> steps) => RunDetail.fromJson(_run(id, state, steps: steps)..['steps'] = steps);
      final lanes = assignLanes(
        [
          d('r1', 'running', [_step('a', 'running'), _step('b', 'completed'), _step('c', 'verifying')]),
          d('r2', 'failed', [_step('x', 'failed')]),
          d('r3', 'done', [_step('y', 'completed'), _step('z', 'completed')]),
          d('r4', 'cancelled', [_step('w', 'completed')]),
        ],
        pausedTaskIds: {'t_a'},
        queue: [_merge('t_b'), _merge('t_y'), _merge('t_w')],
      );
      final by = {for (final l in lanes) l.step.key: l};
      expect(by['a']!.lane, Lane.needsYou);
      expect(by['a']!.budgetPaused, isTrue);
      expect(by['b']!.lane, Lane.readyToMerge);
      expect(by['b']!.mergeItem!.id, 'm_t_b');
      expect(by['c']!.lane, Lane.review);
      expect(by['x']!.lane, Lane.needsYou);
      expect(by['y']!.lane, Lane.readyToMerge); // the O5 path: a one-step run is done before its merge is approved
      expect(by.containsKey('z'), isFalse); // completed, nothing awaiting approval (merged)
      expect(by.containsKey('w'), isFalse); // cancelled run
    });
  });

  group('screens', () {
    testWidgets('run detail renders steps in order, the reason, findings (rejected muted) and the log', (tester) async {
      tester.view.physicalSize = const Size(900, 1600);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final api = _FakeRuns(details: {
        'r1': {
          ..._run('r1', 'running'),
          'steps': [
            _step('b', 'verifying', deps: ['a'], verification: _verification, session: 's_b'),
            _step('a', 'completed'),
          ],
          'events': [
            {'id': 1, 'ts': '2026-12-16T10:00:00Z', 'kind': 'run_created', 'task_id': null, 'data': {}},
            {'id': 2, 'ts': '2026-12-16T10:01:00Z', 'kind': 'step_started', 'task_id': 't_a', 'data': {}},
          ],
        },
      });
      await tester.pumpWidget(MaterialApp(home: RunDetailScreen(creds: _creds, runId: 'r1', api: api)));
      await tester.pump();
      await tester.pump();

      expect(find.text('Run r1'), findsOneWidget);
      expect(tester.getTopLeft(find.text('Step a')).dy, lessThan(tester.getTopLeft(find.text('Step b')).dy));
      expect(find.textContaining('after a'), findsOneWidget);
      expect(find.textContaining('cycle 2'), findsOneWidget);
      expect(find.textContaining('tests pass'), findsOneWidget);
      expect(find.text('Spec reviewer: missing the null case'), findsOneWidget);
      expect(find.text('Open chat'), findsOneWidget);

      await tester.tap(find.text('Findings (2)'));
      await tester.pumpAndSettle();
      expect(find.text('null not handled'), findsOneWidget);
      expect(find.text('naming nit'), findsOneWidget);
      expect(find.text('rejected'), findsOneWidget);
      final muted = tester.widget<Opacity>(find.ancestor(of: find.text('naming nit'), matching: find.byType(Opacity)).first);
      expect(muted.opacity, lessThan(1));

      await tester.scrollUntilVisible(find.text('Event log (2)'), 200, scrollable: find.byType(Scrollable).first);
      await tester.tap(find.text('Event log (2)'));
      await tester.pumpAndSettle();
      expect(find.text('step_started'), findsOneWidget);

      await tester.pumpWidget(const SizedBox()); // cancels the poll timer
    });

    testWidgets('gauge renders a full reading', (tester) async {
      await tester.pumpWidget(MaterialApp(home: Scaffold(body: GovernorGauge(governor: Governor.fromJson(_gov())))));
      expect(find.text('Headroom ok'), findsOneWidget);
      expect(find.text('Memory available'), findsOneWidget);
      expect(find.text('Heavy slots'), findsOneWidget);
      expect(find.text('1/2 · 1 waiting'), findsOneWidget);
      expect(find.text('5-hour plan window'), findsOneWidget);
      expect(find.text('Weekly plan window'), findsOneWidget);
      expect(find.text('42%'), findsOneWidget);
      expect(find.text('Day spend'), findsNothing);
      expect(find.text('Raise day budget'), findsNothing);
    });

    testWidgets('gauge with no plan reading and no cgroup omits those rows; a blocked plan shows why', (tester) async {
      await tester.pumpWidget(MaterialApp(home: Scaffold(body: GovernorGauge(governor: Governor.fromJson(_gov(plan: null))))));
      expect(find.text('5-hour plan window'), findsNothing);
      expect(find.text('Daemon memory'), findsNothing);

      final g = Governor.fromJson({
        ..._gov(plan: {'fiveHourPct': 93.0, 'weeklyPct': null, 'maxPct': 90, 'paused': true}),
        'headroom': {'ok': false, 'reasons': ['plan 5-hour window 93%']},
      });
      await tester.pumpWidget(MaterialApp(home: Scaffold(body: GovernorGauge(governor: g))));
      expect(find.textContaining('plan 5-hour window 93%'), findsOneWidget);
      expect(find.text('93%'), findsOneWidget);
      expect(find.text('Weekly plan window'), findsNothing);
    });

    testWidgets('Runs screen: lanes, ready-to-merge opens the approval, needs-you raises a task budget', (tester) async {
      tester.view.physicalSize = const Size(1600, 1400);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final api = _FakeRuns(
        runs: [_run('r1', 'running', steps: [_step('a', 'running')])],
        details: {
          'r1': {
            ..._run('r1', 'running'),
            'steps': [
              _step('a', 'running'),
              _step('b', 'completed'),
              _step('c', 'verifying', verification: _verification),
              _step('d', 'failed'),
            ],
          },
        },
        gov: _gov(paused: [
          {'taskId': 't_a', 'spentUsd': 5.2, 'capUsd': 5},
        ]),
      );
      await tester.pumpWidget(MaterialApp(home: RunsScreen(creds: _creds, api: api, tasks: _FakeTasks([_merge('t_b')]), sessions: _FakeSessions())));
      await tester.pump();
      await tester.pump();

      expect(find.text('Needs you · 2'), findsOneWidget); // a (paused) and d (failed)
      expect(find.text('Working · 0'), findsOneWidget);
      expect(find.text('In review · 1'), findsOneWidget);
      expect(find.text('Ready to merge · 1'), findsOneWidget);
      expect(find.text('Spec reviewer: missing the null case'), findsOneWidget);

      await tester.tap(find.text('Raise budget'));
      await tester.pumpAndSettle();
      expect(find.text('Current cap: \$5'), findsOneWidget);
      await tester.tap(find.text('Raise'));
      await tester.pumpAndSettle();
      expect(api.raised, [('t_a', 10.0)]);

      await tester.tap(find.text('Step b'));
      await tester.pumpAndSettle();
      expect(find.byType(MergeApprovalScreen), findsOneWidget);

      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('Runs screen on a phone width stacks the lanes and hides empty ones', (tester) async {
      tester.view.physicalSize = const Size(400, 1600);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final api = _FakeRuns(
        runs: [_run('r1', 'running', steps: [_step('a', 'running')])],
        details: {
          'r1': {..._run('r1', 'running'), 'steps': [_step('a', 'running')]},
        },
      );
      await tester.pumpWidget(MaterialApp(home: RunsScreen(creds: _creds, api: api, tasks: _FakeTasks(const []), sessions: _FakeSessions())));
      await tester.pump();
      await tester.pump();
      expect(find.text('Working · 1'), findsOneWidget);
      expect(find.text('Needs you · 0'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('budget and orchestrator', () {
    test('raiseBudget sends the task scope', () async {
      final (api, rec) = _api({'ok': true});
      await api.raiseBudget(taskId: 't1', usd: 10);
      expect(rec.calls[0].method, 'POST');
      expect(rec.calls[0].path, '/governor/budget');
      expect(rec.calls[0].data, {'scope': 'task', 'taskId': 't1', 'usd': 10.0});
    });

    testWidgets('the dialog prefills cap + 5 and shows the 400 message inline', (tester) async {
      final (api, rec) = _api({'error': 'usd must be above the current cap'}, status: 400);
      await tester.pumpWidget(MaterialApp(
        home: Builder(builder: (c) => TextButton(onPressed: () => showRaiseBudget(c, api, taskId: 't1', currentCap: 40), child: const Text('go'))),
      ));
      await tester.tap(find.text('go'));
      await tester.pumpAndSettle();
      expect(find.widgetWithText(TextField, '45'), findsOneWidget);
      await tester.tap(find.text('Raise'));
      await tester.pumpAndSettle();
      expect(rec.calls.single.data, {'scope': 'task', 'taskId': 't1', 'usd': 45.0});
      expect(find.text('usd must be above the current cap'), findsOneWidget); // dialog stays open
      expect(find.text('Raise this task\'s budget'), findsOneWidget);
    });

    test('setOrchestrator sends PUT {on: true}', () async {
      final (api, rec) = _api({'id': 's1', 'orchestrator': true});
      expect(await api.setOrchestrator('s1', true), isTrue);
      expect(rec.calls.single.method, 'PUT');
      expect(rec.calls.single.path, '/sessions/s1/orchestrator');
      expect(rec.calls.single.data, {'on': true});
    });

    test('setOrchestrator surfaces the daemon error', () async {
      final (api, _) = _api({'error': 'orchestrator mode is only for Claude sessions'}, status: 400);
      expect(() => api.setOrchestrator('s1', true), throwsA(predicate((e) => '$e'.contains('only for Claude sessions'))));
    });
  });

  group('inbox', () {
    InboxItem item(String kind, {String target = 'task'}) => InboxItem.tryParse(ibJson('i', kind: kind, targetKind: target, targetId: 'x'))!;

    test('labels and icons for the four O1-O3 kinds', () {
      expect(inboxKindText('budget_paused'), 'Budget paused — raise?');
      expect(inboxKindText('headroom_wait'), 'Waiting for headroom');
      expect(inboxKindText('run_stalled'), 'Run step stalled');
      expect(inboxKindText('verify_failed'), 'Verification failed');
      final icons = {for (final k in ['budget_paused', 'headroom_wait', 'run_stalled', 'verify_failed']) k: inboxKindIcon(item(k))};
      expect(icons.values.toSet().length, 4);
      expect(icons.values, isNot(contains(Icons.notifications_none)));
    });

    test('a run target parses', () {
      final i = item('run_stalled', target: 'run');
      expect(i.targetKind, 'run');
      expect(i.targetId, 'x');
    });

    test('budget_paused and verify_failed are push kinds on the System channel', () {
      expect(pushKinds, containsAll(['budget_paused', 'verify_failed']));
      expect(channelForKind('budget_paused'), NoteChannel.system);
      expect(channelForKind('verify_failed'), NoteChannel.system);
    });

    Future<void> open(WidgetTester tester, InboxItem it) async {
      await tester.pumpWidget(MaterialApp(
        home: Builder(
          builder: (c) => TextButton(
            onPressed: () => openInboxTarget(c, _creds, it, projects: const [], sessions: const [], openSession: (_) {}),
            child: const Text('go'),
          ),
        ),
      ));
      await tester.tap(find.text('go'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
    }

    Future<void> drain(WidgetTester tester) async {
      await tester.pumpWidget(const SizedBox()); // cancels poll timers
      for (var round = 0; round < 3; round++) {
        await tester.pump(const Duration(milliseconds: 10));
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
      }
    }

    testWidgets('a new-device alert opens Paired devices', (tester) async {
      await open(tester, ib('ib1', kind: 'system_alert', targetKind: 'system', targetId: 'device-paired', project: null));
      expect(find.byType(DevicesScreen), findsOneWidget);
      await drain(tester);
    });

    testWidgets('target run opens the run detail', (tester) async {
      await open(tester, item('run_stalled', target: 'run'));
      expect(find.byType(RunDetailScreen), findsOneWidget);
      expect(tester.widget<RunDetailScreen>(find.byType(RunDetailScreen)).runId, 'x');
      await drain(tester);
    });

    testWidgets('system targets governor and budget-day open Runs', (tester) async {
      final it = InboxItem.tryParse(ibJson('i', kind: 'budget_paused', targetKind: 'system', targetId: 'budget-day'))!;
      await open(tester, it);
      expect(find.byType(RunsScreen), findsOneWidget);
      await drain(tester);

      final g = InboxItem.tryParse(ibJson('i', kind: 'headroom_wait', targetKind: 'system', targetId: 'governor'))!;
      await open(tester, g);
      expect(find.byType(RunsScreen), findsOneWidget);
      await drain(tester);
    });
  });

  group('desktop rail', () {
    Finder rail(String label) => find.descendant(of: find.byType(NavigationRail), matching: find.text(label));

    Future<void> drain(WidgetTester tester) async {
      for (var round = 0; round < 3; round++) {
        for (var i = 0; i < 5; i++) {
          await tester.pump(const Duration(milliseconds: 10));
        }
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
      }
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(milliseconds: 10));
    }

    testWidgets('Runs sits right after Inbox; the plan meter and the Usage item still open Usage', (tester) async {
      await tester.binding.setSurfaceSize(const Size(1280, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(const ProviderScope(child: MaterialApp(home: DesktopShell(creds: _creds))));

      final labels = tester.widgetList<Text>(find.descendant(of: find.byType(NavigationRail), matching: find.byType(Text))).map((t) => t.data).toList();
      expect(labels.indexOf('Runs'), labels.indexOf('Inbox') + 1);

      await tester.tap(rail('Runs'));
      await tester.pump();
      expect(find.byType(RunsScreen), findsOneWidget);

      // The meter's tap still lands on Usage, not on the page that shifted into its old index.
      // (The rail's meter; the Workspace sidebar has its own since 79 U1.)
      tester.widget<PlanUsageMeter>(find.descendant(of: find.byType(NavigationRail), matching: find.byType(PlanUsageMeter))).onTap!();
      await tester.pump();
      expect(find.byType(UsageScreen), findsOneWidget);
      expect(tester.widget<NavigationRail>(find.byType(NavigationRail)).selectedIndex, 5);

      await tester.tap(rail('System'));
      await tester.pump();
      expect(find.byType(RunsScreen), findsNothing);
      expect(tester.widget<NavigationRail>(find.byType(NavigationRail)).selectedIndex, 6);

      await drain(tester);
    });
  });
}
