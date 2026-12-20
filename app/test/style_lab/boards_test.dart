// ignore_for_file: invalid_use_of_visible_for_testing_member
// Proposal 84 L0: direction boards. Renders the real Inbox, chat and Workspace
// widgets on fake data under each candidate theme (directions.dart), phone
// 412x915 and desktop 1440x900, plus the signature mocks (signature.dart).
//
//   flutter test test/style_lab --update-goldens
//
// writes docs/style-lab/L0/<direction>/NN-<board>.png. Test-only: the real app's
// theme is not touched.
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:vibemobile/core/session_attention.dart';
import 'package:vibemobile/features/chat/presentation/chat_controller_pool.dart';
import 'package:vibemobile/features/dashboard/presentation/desktop_shell.dart';
import 'package:vibemobile/features/inbox/data/inbox_notifier.dart';
import 'package:vibemobile/features/phone/presentation/phone_shell.dart';

import '../../screenshots/fakes.dart';
import '../../screenshots/harness.dart';
import '../inbox_fakes.dart' show FakeConnector, FakeInboxApi, ibJson, inboxOverrides;
import 'directions.dart';
import 'signature.dart';

Map<String, dynamic> _session(String id, String project, String title, {String status = 'live'}) => {
      'id': id,
      'project_id': project,
      'kind': 'claude',
      'status': status,
      'created_at': '2026-10-01T09:00:00Z',
      'title': title,
      'claude_session_id': 'c-$id',
    };

final _routes = <String, Object>{
  '/projects': [
    {'id': 'p1', 'path': '/workspace/demo-app', 'name': 'demo-app', 'type': 'node', 'git_branch': 'main', 'last_active': '2026-10-10T09:00:00Z'},
    {'id': 'p2', 'path': '/workspace/docs-site', 'name': 'docs-site', 'type': 'node', 'git_branch': 'main', 'last_active': '2026-10-09T09:00:00Z'},
    {'id': 'p3', 'path': '/workspace/api', 'name': 'api', 'last_active': '2026-10-08T09:00:00Z'},
  ],
  '/sessions': [
    _session('s1', 'p1', 'Login flow'),
    _session('s2', 'p1', 'Slow requests'),
    _session('s4', 'p1', 'Add token refresh', status: 'idle'),
    _session('s3', 'p2', 'Fix broken links'),
  ],
  '/presets': {'presets': []},
  '/projects/p1/git-status': {
    'repo': true,
    'clean': false,
    'branch': 'main',
    'ahead': 1,
    'files': [
      {'path': 'src/auth/login.ts', 'index': ' ', 'worktree': 'M'},
      {'path': 'src/auth/refresh.ts', 'index': '?', 'worktree': '?'},
    ],
  },
  for (final id in ['s1', 's2'])
    '/sessions/$id/file-edits': [
      {'path': 'src/auth/login.ts', 'relPath': 'src/auth/login.ts', 'edits': 2, 'adds': 14, 'dels': 3, 'written': false, 'lastTs': '2026-10-10T09:30:00Z'},
      {'path': 'src/auth/refresh.ts', 'relPath': 'src/auth/refresh.ts', 'edits': 1, 'adds': 22, 'dels': 0, 'written': true, 'lastTs': '2026-10-10T09:31:00Z'},
    ],
};

/// Inbox rows aged against the clock so the labels read "5m", "2h", not dates.
List<Map<String, dynamic>> _inboxRows() {
  final now = DateTime.now();
  Duration m(int n) => Duration(minutes: n);
  return [
    ibJson('i1', targetId: 's2', project: 'p1', updated: now.subtract(m(5))),
    ibJson('i2', kind: 'merge_ready', targetKind: 'merge', targetId: 'm1', project: 'p1', count: 2, updated: now.subtract(m(40))),
    ibJson('i3', kind: 'task_review', targetKind: 'task', targetId: 't1', project: 'p2', updated: now.subtract(m(130))),
    ibJson('i4', kind: 'system_alert', targetKind: 'system', targetId: 'system', project: null, updated: now.subtract(m(300)), read: now),
  ];
}

/// Real time for the fake REST answers, then fake time for the widgets that wait on them.
Future<void> _load(WidgetTester tester) async {
  for (var round = 0; round < 3; round++) {
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<void> _board(WidgetTester tester, Direction d, int n, String name) async {
  await _load(tester);
  await settle(tester);
  final nn = '$n'.padLeft(2, '0');
  await expectLater(find.byType(WidgetsApp).first, matchesGoldenFile('../../../docs/style-lab/L0/${d.dir}/$nn-$name.png'));
}

/// The shell on fakes, under [d]'s theme. The baseline gets no strip: it is the app as shipped.
Future<void> _pumpShell(WidgetTester tester, Direction d, ShotSize size, Widget home) async {
  await startShot(tester, size);
  HttpOverrides.global = FakeHttp(_routes);
  addTearDown(() => HttpOverrides.global = null);
  SharedPreferences.setMockInitialValues({
    'workspace_tab_ids': ['s1', 's2'],
    'workspace_active_id': 's1',
  });
  final pool = FakePool({
    's1': fakeController('s1', overviewRows()),
    's2': fakeController('s2', [
      {'id': 'm1', 'role': 'user', 'content': 'The build is slow. Where should I look first?', 'ts': '2026-10-10T09:00:00Z'},
      {'id': 'm2', 'role': 'assistant', 'content': 'Start with the request log: `src/server/log.ts` shows the slowest routes.', 'ts': '2026-10-10T09:00:05Z'},
    ]),
  });
  addTearDown(() {
    for (final c in pool.controllers.values) {
      c.dispose();
    }
  });
  final api = FakeInboxApi()..rows = _inboxRows();
  final container = ProviderContainer(overrides: [
    chatControllerPoolProvider.overrideWithValue(pool),
    ...inboxOverrides(api, FakeConnector()),
  ]);
  addTearDown(container.dispose);
  final desktop = size != ShotSize.phone;
  final strip = d.dir != '00-current';
  await tester.pumpWidget(UncontrolledProviderScope(
    container: container,
    child: MaterialApp(
      debugShowCheckedModeBanner: false,
      theme: d.build(desktop ? FormFactor.desktop : FormFactor.phone),
      builder: strip ? (context, child) => withStrip(child!, desktop: desktop) : null,
      home: home,
    ),
  ));
  container.read(inboxProvider.notifier).start(creds);
  await _load(tester);
  container.read(sessionAttentionProvider.notifier).raise('s2', Attention.needsInput);
}

void main() {
  for (final d in directions) {
    group(d.name, () {
      testWidgets('phone: workspace, inbox, chat', (tester) async {
        await _pumpShell(tester, d, ShotSize.phone, const PhoneShell(creds: creds));
        await _board(tester, d, 1, 'phone-workspace');

        await tester.tap(find.widgetWithText(NavigationDestination, 'Inbox'));
        await _board(tester, d, 2, 'phone-inbox');

        await tester.tap(find.widgetWithText(NavigationDestination, 'Home'));
        await _load(tester);
        await tester.tap(find.text('Login flow').last);
        await _board(tester, d, 3, 'phone-chat');
        finishShot();
      });

      testWidgets('desktop: workspace with chat, inbox', (tester) async {
        await _pumpShell(tester, d, ShotSize.desktop, const DesktopShell(creds: creds));
        await _board(tester, d, 4, 'desktop-workspace');

        await tester.tap(find.byIcon(Icons.inbox_outlined).first);
        await _board(tester, d, 5, 'desktop-inbox');
        finishShot();
      });

      testWidgets('signature: status strip + Live Update', (tester) async {
        await startShot(tester, ShotSize.phone);
        await tester.pumpWidget(MaterialApp(
          debugShowCheckedModeBanner: false,
          theme: d.build(FormFactor.phone),
          home: SignatureBoard(title: d.name),
        ));
        await _board(tester, d, 6, 'signature');
        finishShot();
      });
    });
  }
}
