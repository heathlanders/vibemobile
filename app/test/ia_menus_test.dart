import 'dart:convert';
import 'dart:io';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:vibemobile/core/theme.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/chat/presentation/file_browser_screen.dart';
import 'package:vibemobile/features/multichat/presentation/multi_chat_screen.dart';
import 'package:vibemobile/features/projects/presentation/new_project_screen.dart';
import 'package:vibemobile/features/projects/presentation/project_page.dart';
import 'package:vibemobile/features/terminal/presentation/terminal_screen.dart';
import 'package:vibemobile/features/workspace/presentation/workspace_screen.dart';

/// Proposal 79 U1: the Workspace sidebar's project and session menus (right-click and ⋮),
/// '+ Project', the plan meter and the Ctrl+K route to Multi-chat. A real local server
/// stands in for the daemon and records every request.
void main() {
  late HttpServer server;
  late List<String> requests; // "METHOD path?query", in order
  late List<String> bodies; // request bodies of non-GETs, same order as they arrive
  late List<Map<String, Object?>> sessions;

  setUp(() {
    HttpOverrides.global = null; // flutter_test answers every HTTP request with a 400
    SharedPreferences.setMockInitialValues({});
  });

  Map<String, Object?> session(String id, String status, {String kind = 'claude', String createdAt = '2026-12-17T00:00:00Z'}) => {
        'id': id,
        'project_id': 'p1',
        'kind': kind,
        'status': status,
        'created_at': createdAt,
        'title': 'title-$id',
        if (kind == 'claude') 'claude_session_id': 'c-$id',
      };

  Future<Creds> startServer(WidgetTester t) async {
    sessions = [
      session('live1', 'live'),
      session('old1', 'stale', createdAt: '2026-12-10T00:00:00Z'),
    ];
    requests = [];
    bodies = [];
    server = (await t.runAsync(() => HttpServer.bind('127.0.0.1', 0)))!;
    await t.runAsync(() async {
      server.listen((req) async {
        requests.add('${req.method} ${req.uri}');
        final body = await utf8.decoder.bind(req).join();
        if (req.method != 'GET') bodies.add(body);
        final p = req.uri.path;
        final res = req.response..headers.contentType = ContentType.json;
        if (p == '/projects') {
          res.write(jsonEncode([
            {'id': 'p1', 'path': '/src/one', 'name': 'Project One'},
          ]));
        } else if (p == '/sessions' && req.method == 'GET') {
          res.write(jsonEncode(sessions));
        } else if (p == '/sessions' && req.method == 'POST') {
          final kind = (jsonDecode(body) as Map)['kind'] as String;
          final s = session('new${sessions.length}', 'live', kind: kind);
          sessions.add(s);
          res.write(jsonEncode(s));
        } else if (p == '/sessions/live1/stop') {
          // Stop keeps the session; the daemon reports it as no longer live.
          sessions[0] = session('live1', 'stale');
          res.write('{"ok":true}');
        } else if (p == '/sessions/live1' && req.method == 'DELETE') {
          sessions.removeAt(0);
          res.write('{"ok":true}');
        } else if (p == '/sessions/prune') {
          res.write('{"deleted":1}');
        } else if (p == '/presets') {
          res.write('{"presets":[{"id":"codex","label":"Codex"}]}');
        } else if (p == '/prompts' || p == '/scaffolds') {
          res.write('[]');
        } else {
          res.statusCode = 404;
          res.write('{"error":"not found"}');
        }
        await res.close();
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

  Future<void> pumpWorkspace(WidgetTester t, Creds creds) async {
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.resetDevicePixelRatio);
    t.view.physicalSize = const Size(1280, 800);
    addTearDown(t.view.resetPhysicalSize);
    await t.pumpWidget(ProviderScope(child: MaterialApp(theme: AppTheme.dark, home: WorkspaceScreen(creds: creds))));
    await settle(t);
  }

  Future<void> release(WidgetTester t) async {
    await t.pumpWidget(const SizedBox());
    await t.pump(const Duration(minutes: 1)); // poll timers, any tab's reconnect backoff
  }

  Future<void> rightClick(WidgetTester t, Finder f) async {
    await t.tap(f, buttons: kSecondaryButton);
    await settle(t, 4);
  }

  Future<void> expand(WidgetTester t) async {
    await t.tap(find.byIcon(Icons.expand_more).first);
    await settle(t);
  }

  const projectItems = ['Overview', 'Tasks', 'Tickets', 'Notes', 'Files', 'Settings', 'Discord admin', 'New', 'Clean up old sessions'];
  const sessionItems = ['Open', 'Rename', 'Edit tags', 'Copy session ID', 'Stop', 'Delete'];

  void expectMenu(List<String> items) {
    for (final i in items) {
      expect(find.widgetWithText(MenuItemButton, i).evaluate().isNotEmpty || find.widgetWithText(SubmenuButton, i).evaluate().isNotEmpty,
          isTrue,
          reason: '"$i" in the menu');
    }
  }

  testWidgets('right-click and ⋮ on a project open the same full menu', (t) async {
    final creds = await startServer(t);
    await pumpWorkspace(t, creds);

    await rightClick(t, find.text('Project One'));
    expectMenu(projectItems);
    await t.tapAt(const Offset(900, 700)); // outside: closes it
    await settle(t, 3);
    expect(find.widgetWithText(MenuItemButton, 'Overview'), findsNothing);

    await t.tap(find.byTooltip('Project actions'));
    await settle(t, 4);
    expectMenu(projectItems);

    await t.tap(find.text('New'));
    await settle(t, 4);
    expectMenu(['Claude', 'Isolated Claude (worktree)', 'Terminal', 'From template…', 'Agent CLI']);
    await t.tap(find.text('Agent CLI'));
    await settle(t, 4);
    expect(find.widgetWithText(MenuItemButton, 'Codex'), findsOneWidget);
    await release(t);
  });

  testWidgets('clicking the project name, or Overview, opens the project page', (t) async {
    final creds = await startServer(t);
    await pumpWorkspace(t, creds);
    await t.tap(find.text('Project One'));
    await settle(t, 4);
    expect(find.byType(ProjectPage), findsOneWidget);
    Navigator.of(t.element(find.byType(ProjectPage))).pop();
    await settle(t, 4);

    await t.tap(find.byTooltip('Project actions'));
    await settle(t, 4);
    await t.tap(find.text('Overview'));
    await settle(t, 4);
    expect(find.byType(ProjectPage), findsOneWidget);
    await release(t);
  });

  testWidgets('Files opens the browser; New ▸ Terminal and Agent CLI ▸ Codex create sessions', (t) async {
    final creds = await startServer(t);
    await pumpWorkspace(t, creds);

    await t.tap(find.byTooltip('Project actions'));
    await settle(t, 4);
    await t.tap(find.text('Files'));
    await settle(t, 4);
    expect(find.byType(FileBrowserScreen), findsOneWidget);
    Navigator.of(t.element(find.byType(FileBrowserScreen))).pop();
    await settle(t, 4);

    await t.tap(find.byTooltip('Project actions'));
    await settle(t, 4);
    await t.tap(find.text('New'));
    await settle(t, 4);
    await t.tap(find.text('Terminal'));
    await settle(t);
    expect(requests, contains('POST /sessions'));
    expect(jsonDecode(bodies.last), containsPair('kind', 'terminal'));
    expect(find.byType(TerminalScreen), findsOneWidget, reason: 'the new session opens as a tab');

    await t.tap(find.byTooltip('Project actions'));
    await settle(t, 4);
    await t.tap(find.text('New'));
    await settle(t, 4);
    await t.tap(find.text('Agent CLI'));
    await settle(t, 4);
    await t.tap(find.text('Codex'));
    await settle(t);
    expect(jsonDecode(bodies.last), allOf(containsPair('kind', 'terminal'), containsPair('preset', 'codex')));
    await release(t);
  });

  testWidgets('New ▸ From template… lists the templates', (t) async {
    final creds = await startServer(t);
    await pumpWorkspace(t, creds);
    await t.tap(find.byTooltip('Project actions'));
    await settle(t, 4);
    await t.tap(find.text('New'));
    await settle(t, 4);
    await t.tap(find.text('From template…'));
    await settle(t);
    expect(requests, contains('GET /prompts?project_id=p1'));
    expect(find.textContaining('No templates yet'), findsOneWidget);
    await release(t);
  });

  testWidgets('Clean up ▸ older than 7 days asks, then calls prune', (t) async {
    final creds = await startServer(t);
    await pumpWorkspace(t, creds);
    Future<void> pick(String item) async {
      await t.tap(find.byTooltip('Project actions'));
      await settle(t, 4);
      await t.tap(find.text('Clean up old sessions'));
      await settle(t, 4);
      await t.tap(find.text(item));
      await settle(t);
    }

    await pick('Older than 7 days');
    expect(find.text('Clear stale sessions?'), findsOneWidget);
    await t.tap(find.text('Cancel'));
    await settle(t, 4);
    expect(requests.where((r) => r.startsWith('POST')), isEmpty, reason: 'cancel calls nothing');

    await pick('Older than 7 days');
    await t.tap(find.text('Clear'));
    await settle(t);
    expect(requests, contains('POST /sessions/prune'));
    expect(jsonDecode(bodies.last), {'project_id': 'p1', 'older_than_days': 7});
    expect(find.text('Cleared 1 stale sessions'), findsOneWidget);

    await pick('All stale');
    await t.tap(find.text('Clear'));
    await settle(t);
    expect(jsonDecode(bodies.last), {'project_id': 'p1'});
    await release(t);
  });

  testWidgets('+ Project opens the new-project flow', (t) async {
    final creds = await startServer(t);
    await pumpWorkspace(t, creds);
    await t.tap(find.widgetWithText(TextButton, 'Project'));
    await settle(t, 4);
    expect(find.byType(NewProjectScreen), findsOneWidget);
    await release(t);
  });

  testWidgets('session menu: right-click and ⋮; Stop moves the row to Archived', (t) async {
    final creds = await startServer(t);
    await pumpWorkspace(t, creds);
    await expand(t);
    expect(find.text('title-live1'), findsOneWidget);
    expect(find.text('Archived sessions (1)'), findsOneWidget);

    await rightClick(t, find.text('title-live1'));
    expectMenu(sessionItems);
    expect(find.widgetWithText(MenuItemButton, 'Open in new split'), findsOneWidget, reason: 'desktop extra');
    await t.tapAt(const Offset(900, 700));
    await settle(t, 3);

    await t.tap(find.byTooltip('Session actions'));
    await settle(t, 4);
    expectMenu(sessionItems);
    await t.tap(find.text('Stop'));
    await settle(t);
    expect(requests, contains('POST /sessions/live1/stop'));
    expect(requests.where((r) => r.startsWith('DELETE')), isEmpty, reason: 'stop keeps the session');
    expect(find.text('title-live1'), findsNothing);
    expect(find.text('Archived sessions (2)'), findsOneWidget);
    await release(t);
  });

  testWidgets('session menu: Delete asks first, then deletes', (t) async {
    final creds = await startServer(t);
    await pumpWorkspace(t, creds);
    await expand(t);
    await t.tap(find.byTooltip('Session actions'));
    await settle(t, 4);
    // Danger styling: the item's text uses the error colour.
    final delete = t.widget<Text>(find.descendant(of: find.widgetWithText(MenuItemButton, 'Delete'), matching: find.text('Delete')));
    expect(delete.style?.color, AppTheme.dark.colorScheme.error);
    await t.tap(find.text('Delete'));
    await settle(t, 4);
    expect(find.text('Kill session?'), findsOneWidget);
    await t.tap(find.text('Cancel'));
    await settle(t, 4);
    expect(requests.where((r) => r.startsWith('DELETE')), isEmpty);

    // One tap reopens it after an item ran (the menu must not think it is still open).
    await t.tap(find.byTooltip('Session actions'));
    await settle(t, 4);
    await t.tap(find.text('Delete'));
    await settle(t, 4);
    await t.tap(find.text('Kill'));
    await settle(t);
    expect(requests, contains('DELETE /sessions/live1'));
    expect(find.text('title-live1'), findsNothing);
    await release(t);
  });

  testWidgets('Stop is disabled on an archived session; Copy session ID copies it', (t) async {
    final creds = await startServer(t);
    String? clip;
    t.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') clip = (call.arguments as Map)['text'] as String;
      return null;
    });
    addTearDown(() => t.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, null));
    await pumpWorkspace(t, creds);
    await expand(t);
    await t.tap(find.text('Archived sessions (1)'));
    await settle(t, 4);
    await rightClick(t, find.text('title-old1'));
    expect(t.widget<MenuItemButton>(find.widgetWithText(MenuItemButton, 'Stop')).onPressed, isNull);
    await t.tap(find.text('Copy session ID'));
    await settle(t, 4);
    expect(clip, 'old1');
    expect(find.text('Session ID copied'), findsOneWidget);
    await release(t);
  });

  testWidgets('sidebar footer has the plan meter; Ctrl+K still reaches Multi-chat', (t) async {
    final creds = await startServer(t);
    await pumpWorkspace(t, creds);
    expect(requests, contains('GET /usage/plan'), reason: 'the footer meter polls the plan usage');

    await t.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await t.sendKeyEvent(LogicalKeyboardKey.keyK);
    await t.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await settle(t, 4);
    await t.enterText(find.byType(TextField), 'multi');
    await settle(t, 2);
    await t.tap(find.text('Multi-chat'));
    await settle(t, 4);
    expect(find.byType(MultiChatScreen), findsOneWidget);
    await release(t);
  });
}
