import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/notes/presentation/notes_panel.dart';
import 'package:vibemobile/features/tasks/presentation/project_settings_dialog.dart';
import 'package:vibemobile/features/tasks/presentation/tasks_panel.dart';
import 'package:vibemobile/features/tickets/presentation/discord_admin_screen.dart';
import 'package:vibemobile/features/tickets/presentation/ticket_list_panel.dart';
import 'package:vibemobile/features/workspace/presentation/workspace_screen.dart';

/// Proposal 79 U1 slice: project actions in the workspace sidebar, and old
/// sessions collapsed / cleared locally.
void main() {
  late HttpServer server;
  late List<String> requests; // "METHOD path?query", in order

  // flutter_test answers every HTTP request with a 400; these tests talk to a real local server.
  setUp(() {
    HttpOverrides.global = null;
    SharedPreferences.setMockInitialValues({});
  });

  Map<String, Object?> session(String id, String status, {String kind = 'claude'}) => {
        'id': id,
        'project_id': 'p1',
        'kind': kind,
        'status': status,
        'created_at': '2026-12-17T00:00:00Z',
        'title': 'title-$id',
        if (kind == 'claude') 'claude_session_id': 'c-$id',
      };

  /// A tiny daemon: one project with a live, a stale and a dead session.
  Future<Creds> startServer(WidgetTester t) async {
    requests = [];
    server = (await t.runAsync(() => HttpServer.bind('127.0.0.1', 0)))!;
    await t.runAsync(() async {
      server.listen((req) {
        requests.add('${req.method} ${req.uri}');
        final p = req.uri.path;
        req.response.headers.contentType = ContentType.json;
        if (p == '/projects') {
          req.response.write(jsonEncode([
            {'id': 'p1', 'path': '/src/one', 'name': 'Project One'},
          ]));
        } else if (p == '/sessions') {
          req.response.write(jsonEncode([
            session('live1', 'live', kind: 'terminal'),
            session('stale1', 'stale'),
            session('dead1', 'dead'),
          ]));
        } else if (p == '/presets') {
          req.response.write('[]');
        } else {
          req.response.statusCode = 404;
          req.response.write('{"error":"not found"}');
        }
        req.response.close();
      });
    });
    addTearDown(() => server.close(force: true));
    return Creds('http://127.0.0.1:${server.port}', 't');
  }

  Future<void> settle(WidgetTester t, [int rounds = 10]) async {
    for (var i = 0; i < rounds; i++) {
      await t.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 40)));
      await t.pump(const Duration(milliseconds: 100));
    }
  }

  Future<void> pumpWorkspace(WidgetTester t, Creds creds, Size size) async {
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.resetDevicePixelRatio);
    t.view.physicalSize = size; // MediaQuery follows the view, which picks compact vs. wide
    addTearDown(t.view.resetPhysicalSize);
    await t.pumpWidget(ProviderScope(child: MaterialApp(home: WorkspaceScreen(creds: creds))));
    await settle(t);
    if (size.width < 1000) {
      await t.tap(find.byTooltip('Projects')); // compact: the sidebar lives in a drawer
      await settle(t, 4);
    }
  }

  Future<void> release(WidgetTester t) async {
    await t.pumpWidget(const SizedBox());
    await t.pump(const Duration(seconds: 5));
  }

  const desktop = Size(1280, 800);
  const phone = Size(412, 870); // the tab strip needs ~405 px

  for (final (name, size) in [('desktop', desktop), ('phone', phone)]) {
    final cases = <String, Type>{
      'Tasks': TasksPanel,
      'Settings': ProjectSettingsDialog,
      'Notes': NotesPanel,
      'Tickets': TicketListPanel,
      'Discord admin': DiscordAdminScreen,
    };
    for (final MapEntry(key: action, value: screen) in cases.entries) {
      testWidgets('$name: project action "$action" opens $screen', (t) async {
        final creds = await startServer(t);
        await pumpWorkspace(t, creds, size);
        expect(find.byType(screen), findsNothing);
        await t.tap(find.byTooltip('Project actions'));
        await settle(t, 6); // let the menu finish opening
        await t.tap(find.text(action).last);
        await settle(t, 4);
        expect(find.byType(screen), findsOneWidget);
        if (size == phone && screen == TicketListPanel) {
          // Known, outside this feature: showProjectTickets' desktop dialog is a fixed 520 px wide
          // and overflows in a narrow window (real phones get the bottom sheet instead).
          expect(t.takeException(), isFlutterError);
        }
        await release(t);
      });
    }
  }

  for (final (name, size) in [('desktop', desktop), ('phone', phone)]) {
    testWidgets('$name: only live sessions by default; Clear hides old ones locally, Show hidden restores', (t) async {
      final creds = await startServer(t);
      await pumpWorkspace(t, creds, size);
      await t.tap(find.text('Project One'));
      await settle(t);

      expect(find.text('title-live1'), findsOneWidget);
      expect(find.text('Old sessions (2)'), findsOneWidget);
      expect(find.text('title-stale1'), findsNothing);
      expect(find.text('title-dead1'), findsNothing);

      await t.tap(find.text('Old sessions (2)'));
      await settle(t, 3);
      expect(find.text('title-stale1'), findsOneWidget);
      expect(find.text('title-dead1'), findsOneWidget);

      final before = List.of(requests);
      await t.tap(find.text('Clear'));
      await settle(t, 3);
      expect(requests, before, reason: 'Clear must not call the daemon');
      expect(find.textContaining('Old sessions'), findsNothing);
      expect(find.text('title-stale1'), findsNothing);
      expect(find.text('Show hidden (2)'), findsOneWidget);
      expect(find.text('title-live1'), findsOneWidget);
      await release(t);

      // Survives a reload: a fresh workspace reads the hidden set back from prefs.
      await pumpWorkspace(t, creds, size);
      await t.tap(find.text('Project One'));
      await settle(t);
      expect(find.textContaining('Old sessions'), findsNothing);
      expect(find.text('Show hidden (2)'), findsOneWidget);

      await t.tap(find.text('Show hidden (2)'));
      await settle(t, 3);
      expect(find.text('Old sessions (2)'), findsOneWidget);
      expect(find.textContaining('Show hidden'), findsNothing);
      expect(requests.where((r) => !r.startsWith('GET ')), isEmpty, reason: 'nothing but reads hit the daemon');
      await release(t);
    });
  }
}
