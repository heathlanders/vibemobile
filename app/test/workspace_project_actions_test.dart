import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:vibemobile/core/theme.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/chat/presentation/chat_screen.dart';
import 'package:vibemobile/features/notes/presentation/notes_panel.dart';
import 'package:vibemobile/features/tasks/presentation/project_settings_dialog.dart';
import 'package:vibemobile/features/tasks/presentation/tasks_panel.dart';
import 'package:vibemobile/features/tickets/presentation/discord_admin_screen.dart';
import 'package:vibemobile/features/tickets/presentation/ticket_list_panel.dart';
import 'package:vibemobile/features/workspace/presentation/workspace_screen.dart';

/// Proposal 79 U1 slice: project actions in the workspace sidebar; only live
/// sessions listed, the rest in a searchable, lazily built Archived folder.
void main() {
  late HttpServer server;
  late List<String> requests; // "METHOD path?query", in order

  // flutter_test answers every HTTP request with a 400; these tests talk to a real local server.
  setUp(() {
    HttpOverrides.global = null;
    SharedPreferences.setMockInitialValues({});
  });

  Map<String, Object?> session(String id, String status,
          {String kind = 'claude', String? title, String createdAt = '2026-12-17T00:00:00Z'}) =>
      {
        'id': id,
        'project_id': 'p1',
        'kind': kind,
        'status': status,
        'created_at': createdAt,
        'title': title ?? 'title-$id',
        if (kind == 'claude') 'claude_session_id': 'c-$id',
      };

  /// A tiny daemon: one project with [sessions] (default: a live, a stale and a dead one).
  Future<Creds> startServer(WidgetTester t, {List<Map<String, Object?>>? sessions}) async {
    sessions ??= [
      session('live1', 'live', kind: 'terminal'),
      session('stale1', 'stale', title: 'Fix Login bug', createdAt: '2026-12-16T00:00:00Z'),
      session('dead1', 'dead', title: 'Refactor parser', createdAt: '2026-12-15T00:00:00Z'),
    ];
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
          req.response.write(jsonEncode(sessions));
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
    await t.pumpWidget(ProviderScope(child: MaterialApp(theme: AppTheme.dark, home: WorkspaceScreen(creds: creds))));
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
    testWidgets('$name: only live sessions listed; the rest in a searchable Archived folder', (t) async {
      final creds = await startServer(t);
      await pumpWorkspace(t, creds, size);
      await t.tap(find.byIcon(Icons.expand_more).first); // the name itself opens the project page
      await settle(t);

      expect(find.text('title-live1'), findsOneWidget);
      expect(find.text('Archived sessions (2)'), findsOneWidget);
      expect(find.text('Fix Login bug'), findsNothing);
      expect(find.text('Refactor parser'), findsNothing);
      expect(find.byType(TextField), findsNothing, reason: 'folder content is built only when opened');

      await t.tap(find.text('Archived sessions (2)'));
      await settle(t, 3);
      expect(find.text('Fix Login bug'), findsOneWidget);
      expect(find.text('Refactor parser'), findsOneWidget);
      // Newest first.
      expect(t.getTopLeft(find.text('Fix Login bug')).dy, lessThan(t.getTopLeft(find.text('Refactor parser')).dy));

      // Case-insensitive title filter, applied after the debounce.
      await t.enterText(find.byType(TextField), 'LOGIN');
      await t.pump(const Duration(milliseconds: 50));
      expect(find.text('Refactor parser'), findsOneWidget, reason: 'still debouncing');
      await t.pump(const Duration(milliseconds: 150));
      expect(find.text('Fix Login bug'), findsOneWidget);
      expect(find.text('Refactor parser'), findsNothing);
      await t.enterText(find.byType(TextField), 'zzz');
      await t.pump(const Duration(milliseconds: 200));
      expect(find.text('No matches'), findsOneWidget);
      await t.enterText(find.byType(TextField), '');
      await t.pump(const Duration(milliseconds: 200));
      expect(find.text('Fix Login bug'), findsOneWidget);
      expect(find.text('Refactor parser'), findsOneWidget);

      await t.tap(find.text('Refactor parser'));
      await settle(t, 3);
      expect(find.byType(ChatScreen), findsOneWidget, reason: 'tapping a result opens it as a tab');
      expect(requests.where((r) => !r.startsWith('GET ')), isEmpty, reason: 'nothing but reads hit the daemon');
      await release(t);
      await t.pump(const Duration(minutes: 1)); // the chat tab's reconnect backoff
    });
  }

  testWidgets('300 archived sessions: the folder builds only the visible rows', (t) async {
    final creds = await startServer(t, sessions: [
      session('live1', 'live', kind: 'terminal'),
      for (var i = 0; i < 300; i++)
        session('a$i', 'dead', title: 'archived ${i.toString().padLeft(3, '0')}',
            createdAt: '2026-01-01T00:00:${(i % 60).toString().padLeft(2, '0')}Z'),
    ]);
    await pumpWorkspace(t, creds, desktop);
    await t.tap(find.byIcon(Icons.expand_more).first); // the name itself opens the project page
    await settle(t);
    expect(find.text('Archived sessions (300)'), findsOneWidget);
    expect(find.textContaining('archived '), findsNothing);

    await t.tap(find.text('Archived sessions (300)'));
    await settle(t, 3);
    final built = find.textContaining('archived ').evaluate().length;
    expect(built, greaterThan(0));
    expect(built, lessThan(30), reason: 'ListView.builder builds only what fits (+ cache extent)');

    await t.enterText(find.byType(TextField), 'archived 299');
    await t.pump(const Duration(milliseconds: 200));
    expect(find.widgetWithText(ListTile, 'archived 299'), findsOneWidget);
    expect(find.widgetWithText(ListTile, 'archived 298'), findsNothing);
    await release(t);
  });

}
